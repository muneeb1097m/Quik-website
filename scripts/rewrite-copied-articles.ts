/**
 * Rewrites articles whose body is a near-verbatim copy of the source
 * (copied rows start their body with the summary) using the Gemini writer.
 * Same row id, so the URL stays; an old slug 308-redirects to the new one.
 *
 * Paced for the Gemini free tier (--rpm, default 12/min).
 *
 * Resumable: a rewritten row no longer matches the "copied" test.
 *
 *   npx tsx scripts/rewrite-copied-articles.ts --limit=20            (free models)
 *   npx tsx scripts/rewrite-copied-articles.ts --limit=20 --paid     (Claude Haiku via OpenRouter credits)
 */
import 'dotenv/config';
import pg from 'pg';
import { GeminiSynthesizer } from '../src/lib/qie/gemini';
import { getNewsUrl } from '../src/lib/utils';
import { THIN_ARTICLE_CHARS } from '../src/lib/seo';

const arg = (name: string, def: number) => {
    const a = process.argv.find(x => x.startsWith(`--${name}=`));
    return a ? parseInt(a.split('=')[1], 10) : def;
};
const LIMIT = arg('limit', 20);
// With an OpenRouter key: Claude Haiku (cheap, no daily cap). Otherwise: Gemini free tier, paced.
const USE_OPENROUTER = !!process.env.OPENROUTER_API_KEY?.trim();
const PAID = process.argv.includes('--paid');
const CONCURRENCY = arg('concurrency', PAID ? 8 : 3);
const RPM = arg('rpm', PAID ? 120 : 12);
const MAX_SOURCE_CHARS = 12000;
const HOST = 'www.quiknews.online';
const INDEXNOW_KEY = '83b4c92a5d9146df';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function submitIndexNow(urls: string[]) {
    if (!urls.length) return;
    try {
        const res = await fetch('https://api.indexnow.org/indexnow', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ host: HOST, key: INDEXNOW_KEY, keyLocation: `https://${HOST}/${INDEXNOW_KEY}.txt`, urlList: urls }),
        });
        console.log(`IndexNow: ${urls.length} URLs -> HTTP ${res.status}`);
    } catch (e: any) {
        console.warn('IndexNow failed:', e.message);
    }
}

// Article pages are cached for 30 days, so refresh the old and new slug of a rewritten
// article. Targeted on purpose: a full purge would regenerate every page (ISR writes).
async function refreshArticle(id: string, oldHeadline: string, newHeadline: string) {
    const secret = (process.env.CRON_SECRET || '').trim();
    if (!secret) return;
    const paths = [...new Set([getNewsUrl({ id, headline: oldHeadline }), getNewsUrl({ id, headline: newHeadline })])];
    for (const path of paths) {
        try {
            const res = await fetch(`https://${HOST}/api/revalidate?secret=${encodeURIComponent(secret)}&signal=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`, { method: 'POST' });
            if (!res.ok) console.warn(`revalidate ${path} -> HTTP ${res.status}`);
        } catch (e: any) {
            console.warn('revalidate failed:', e.message);
        }
    }
}

async function main() {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: CONCURRENCY + 1 });
    const writer = new GeminiSynthesizer();

    db.on('error', e => console.warn('pg pool error:', e.message));

    const BATCH = 200;
    const skip = new Set<string>(); // rows that failed this run, so they are not refetched
    let queue: any[] = [];
    let fetched = 0;
    async function refill() {
        if (fetched >= LIMIT) return;
        const { rows } = await db.query(
            `select s.id, s.headline, s.summary, s."fullReport",
                    (select so.name from "Source" so where so."eventId" = s."eventId" limit 1) as source
               from "Signal" s
              where left(s."fullReport", 40) = left(s.summary, 40)
                and length(s."fullReport") >= $1
                and not (s.id = any($2::text[]))
              order by s."generatedAt" desc
              limit $3`,
            [THIN_ARTICLE_CHARS, [...skip], Math.min(BATCH, LIMIT - fetched)]
        );
        fetched += rows.length;
        if (!rows.length) fetched = LIMIT; // nothing left
        queue = rows;
    }
    console.log(`Rewriting up to ${LIMIT} copied articles (concurrency ${CONCURRENCY})`);

    let done = 0, ok = 0, failed = 0;
    let pendingUrls: string[] = [];

    // Free tier: 15 requests/min per model. Space request starts out so we stay
    // under that on the first model, and leave gemini-3.5-flash-lite (the
    // writer's last fallback) untouched so the live news cron keeps working.
    const GEMINI = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash'];
    // Free OpenRouter models (checked 2026-12-11; ~50 free requests/day without credits),
    // then the Gemini free tier. --paid uses Claude Haiku (needs OpenRouter credits).
    const FREE_OR = ['nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-31b-it:free'];
    const MODELS = !USE_OPENROUTER ? GEMINI
        : PAID ? ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5']
        : [...FREE_OR, ...GEMINI];
    console.log(`Models: ${MODELS.join(' > ')}`);
    const MIN_GAP_MS = Math.ceil(60_000 / RPM);
    let nextSlot = 0;
    async function paced() {
        const now = Date.now();
        const wait = Math.max(0, nextSlot - now);
        nextSlot = Math.max(now, nextSlot) + MIN_GAP_MS;
        if (wait) await sleep(wait);
    }

    async function worker() {
        while (queue.length) {
            const row = queue.shift()!;
            let attempts = 0;
            while (true) {
                await paced();
                try {
                    const out = await writer.rewriteStory(row.headline, row.fullReport.slice(0, MAX_SOURCE_CHARS), row.source || undefined, { minWords: 280, models: MODELS });
                    if (out.fullReport.length < THIN_ARTICLE_CHARS) throw new Error('rewrite too short');
                    if (!out.summary || out.summary.length < 40) throw new Error('missing summary');
                    // A body that opens with the summary would still look like a copy (and be picked again)
                    if (out.fullReport.trim().slice(0, 40) === out.summary.trim().slice(0, 40)) throw new Error('body starts with summary');

                    await db.query(
                        `update "Signal" set headline = $1, summary = $2, "fullReport" = $3 where id = $4`,
                        [out.headline.trim(), out.summary.trim(), out.fullReport.trim(), row.id]
                    );
                    ok++;
                    await refreshArticle(row.id, row.headline, out.headline.trim());
                    pendingUrls.push(`https://${HOST}${getNewsUrl({ id: row.id, headline: out.headline })}`);
                    break;
                } catch (e: any) {
                    const msg = String(e?.message || e);
                    // 402 = out of credits: nothing else will succeed, stop cleanly
                    if (msg.includes('[402]')) {
                        console.error('Out of OpenRouter credits. Stopping; rerun after topping up (it resumes).');
                        await submitIndexNow(pendingUrls);
                        process.exit(2);
                    }
                    // 429 = rate limit, 503 / fetch failed = Google overloaded or network blip: retry
                    if (/429|503|fetch failed/.test(msg) && attempts < 20) {
                        attempts++;
                        // Daily quota: wait an hour and try again. Per-minute: short wait.
                        const ms = /PerDay/i.test(msg) ? 3_600_000 : 30_000;
                        if (ms > 60_000) console.warn(`Daily quota hit, sleeping 1h (${new Date().toISOString()})`);
                        await sleep(ms);
                        continue;
                    }
                    failed++;
                    skip.add(row.id);
                    console.warn(`FAIL ${row.id}: ${msg.slice(0, 150)}`);
                    break;
                }
            }
            done++;
            if (done % 25 === 0) console.log(`progress ${done}/${LIMIT} ok=${ok} failed=${failed} ${new Date().toISOString()}`);
            if (pendingUrls.length >= 200) {
                const batch = pendingUrls; pendingUrls = [];
                await submitIndexNow(batch);
            }
        }
    }

    // Fetch a batch, let workers drain it, repeat (keeps every query small)
    while (true) {
        await refill();
        if (!queue.length) break;
        await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    }
    await submitIndexNow(pendingUrls);
    console.log(`DONE ok=${ok} failed=${failed}`);
    await db.end();
}

main().catch(e => { console.error(e); process.exit(1); });
