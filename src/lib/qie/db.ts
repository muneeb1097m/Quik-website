import { generateNewsImage } from '../image-gen';
import { triggerIndexNow } from '../indexnow';
import { unstable_cache } from 'next/cache';
import { createClient } from '@supabase/supabase-js';
import { deduplicateSignals, getNewsUrl, decodeHtmlEntities } from '@/lib/utils';

// Initialize Supabase client
const getSupabaseConfig = () => {
    const projectId = process.env.SUPABASE_PROJECT_ID;
    const url = projectId 
        ? `https://${projectId}.supabase.co` 
        : (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL);
    
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || 
                process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 
                process.env.SUPABASE_ANON_KEY;

    return { 
        url: url || 'https://dummy-build.supabase.co', 
        key: key || 'dummy_key' 
    };
};

const { url: supabaseUrl, key: supabaseKey } = getSupabaseConfig();
export const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
    },
    global: {
        fetch: (url, options) => fetch(url, options),
    },
});

// Cached read. Query functions THROW on database errors so a failed query is never stored in the
// data cache (Vercel keeps it across deploys). On failure we retry once uncached, then fall back
// (lists) or rethrow (single records -> the page errors with a 5xx, which Google retries, instead of a cached 404).
const NO_FALLBACK = Symbol('no-fallback');
const cachedOrRaw = async <T>(
    fn: () => Promise<T>,
    keys: string[],
    opts?: any,
    fallback: T | typeof NO_FALLBACK = NO_FALLBACK
): Promise<T> => {
    try {
        return await unstable_cache(fn, keys, opts)();
    } catch (cacheErr) {
        try {
            return await fn();
        } catch (err) {
            console.error(`[db] ${keys[0]} failed:`, err ?? cacheErr);
            if (fallback !== NO_FALLBACK) return fallback;
            throw err;
        }
    }
};

// Some stored headlines contain raw HTML entities from RSS feeds (e.g. "&#8217;").
// Decode text fields once here so every page renders clean text.
const TEXT_FIELDS = ['headline', 'summary', 'title', 'fullReport'] as const;
function cleanText<T>(row: T): T {
    if (!row || typeof row !== 'object') return row;
    const out: any = { ...(row as any) };
    for (const f of TEXT_FIELDS) if (typeof out[f] === 'string') out[f] = decodeHtmlEntities(out[f]);
    if (out.event && typeof out.event === 'object' && !Array.isArray(out.event)) out.event = cleanText(out.event);
    if (Array.isArray(out.event)) out.event = out.event.map(cleanText);
    return out;
}
const cleanRows = <T>(rows: T[] | null | undefined): T[] => (rows || []).map(cleanText);

// PostgREST "no rows" from .single(): a real not-found, safe to cache as null
const isNotFound = (error: { code?: string } | null) => error?.code === 'PGRST116';

// Helper accessor for Supabase Events
export const db = {
    getEvents: async (limit?: number) => {
        let query = supabase.from('NewsEvent').select('*, sources:Source(*)').order('detectedAt', { ascending: false });
        if (limit) query = query.limit(limit);
        const { data, error } = await query;
        if (error) { console.error(error); return []; }
        return data || [];
    },

    getRecentHeadlines: async (limit: number = 200) => {
        const { data, error } = await supabase.from('NewsEvent').select('title').order('detectedAt', { ascending: false }).limit(limit);
        if (error) { console.error(error); return []; }
        return (data || []).map((e: any) => e.title);
    },

    getEvent: async (id: string) => {
        return cachedOrRaw(
            async () => {
                const { data, error } = await supabase.from('NewsEvent')
                    .select('*, sources:Source(*), signals:Signal(*)')
                    .eq('id', id)
                    .single();
                if (isNotFound(error)) return null;
                if (error) throw error;
                return cleanText(data);
            },
            [`event-${id}-v11`],
            { revalidate: 86400 }
        );
    },

    getSignal: async (id: string) => {
        return cachedOrRaw(
            async () => {
                const { data, error } = await supabase.from('Signal')
                    .select('id, headline, summary, fullReport, imageUrl, generatedAt, eventId, event:NewsEvent(id, title, category, status, detectedAt, lastUpdatedAt, confidenceScore, sources:Source(*))')
                    .eq('id', id)
                    .single();
                if (isNotFound(error)) return null;
                if (error) throw error;
                return cleanText(data);
            },
            [`signal-${id}-v13`],
            { revalidate: 2592000, tags: [`signal-${id}`] }
        );
    },

    getAdjacentSignals: async (generatedAt: string, currentId: string) => {
        return cachedOrRaw(
            async () => {
                const [prevRes, nextRes] = await Promise.all([
                    supabase.from('Signal')
                        .select('id, headline, imageUrl, generatedAt')
                        .lt('generatedAt', generatedAt)
                        .order('generatedAt', { ascending: false })
                        .limit(1)
                        .maybeSingle(),
                    supabase.from('Signal')
                        .select('id, headline, imageUrl, generatedAt')
                        .gt('generatedAt', generatedAt)
                        .order('generatedAt', { ascending: true })
                        .limit(1)
                        .maybeSingle()
                ]);
                if (prevRes.error) throw prevRes.error;
                if (nextRes.error) throw nextRes.error;
                return {
                    prev: prevRes.data ? cleanText(prevRes.data) : null,
                    next: nextRes.data ? cleanText(nextRes.data) : null
                };
            },
            [`adjacent-${currentId}-v2`],
            { revalidate: 604800 },
            { prev: null, next: null }
        );
    },

    getPaginatedSignals: async (cursor: string | undefined, limit: number = 20) => {
        const { data, error } = await supabase.from('Signal')
            .select(`
                *,
                event:NewsEvent(id, title, category, status, detectedAt, lastUpdatedAt, confidenceScore, sources:Source(*))
            `)
            .order('generatedAt', { ascending: false })
            .limit(limit);
        if (error) { console.error(error); return []; }
        return data || [];
    },

    getSignals: async (category?: string, limit?: number, skip: number = 0) => {
        let targetCategories: string[] = [];
        if (category) {
            const c = category.toLowerCase();
            if (c === 'tech') targetCategories = ['Technology', 'technology', 'Tech'];
            else if (c === 'business') targetCategories = ['Business', 'business', 'Economy', 'economy', 'Business & Finance', 'Markets', 'Finance', 'Startups', 'startups'];
            else if (c === 'global') targetCategories = ['Global', 'global', 'International', 'international', 'World'];
            else if (c === 'ai') targetCategories = ['AI', 'ai', 'Artificial Intelligence', 'Robotics'];
            else if (c === 'auto') targetCategories = ['Auto', 'auto', 'Automotive', 'EV', 'Electric Vehicles', 'Cars'];
            else if (c === 'pakistan') targetCategories = ['Pakistan', 'pakistan', 'Startup Pakistan', 'Startups'];
            else if (c === 'sports') targetCategories = ['Sports', 'sports'];
            else targetCategories = [category, c, c.charAt(0).toUpperCase() + c.slice(1)];
        }

        return cachedOrRaw(
            async () => {
                const selectQuery = targetCategories.length > 0
                    ? `
                        id, headline, summary, imageUrl, generatedAt, eventId,
                        event:NewsEvent!inner(id, title, category, status, detectedAt, lastUpdatedAt, confidenceScore, sources:Source(*))
                    `
                    : `
                        id, headline, summary, imageUrl, generatedAt, eventId,
                        event:NewsEvent(id, title, category, status, detectedAt, lastUpdatedAt, confidenceScore, sources:Source(*))
                    `;

                let query = supabase.from('Signal')
                    .select(selectQuery)
                    .order('generatedAt', { ascending: false });

                if (targetCategories.length > 0) {
                    query = query.in('event.category', targetCategories);
                }

                if (limit) {
                    query = query.range(skip, skip + limit - 1);
                }

                const { data, error } = await query;
                if (error) throw error;
                
                const cleanData = deduplicateSignals(cleanRows(data as any[]));
                return cleanData;
            },
            [`signals-${category || 'all'}-${limit || 0}-${skip || 0}-v17`],
            { revalidate: 3600, tags: ['lists'] }, // lists only; article pages are not tagged so a new-news purge doesn't regenerate them
            []
        );
    },

    getHomePageData: async () => {
        return cachedOrRaw(
            async () => {
                const commonSignalSelect = `id, headline, summary, imageUrl, generatedAt, eventId, event:NewsEvent(id, title, category, sources:Source(*))`;

                const [trendingReq, signalsReq, eventsReq] = await Promise.all([
                    supabase.from('Signal').select(commonSignalSelect).order('generatedAt', { ascending: false }).limit(10),
                    supabase.from('Signal').select(commonSignalSelect).order('generatedAt', { ascending: false }).limit(20),
                    supabase.from('NewsEvent').select('id, title, category, sources:Source(*)').order('detectedAt', { ascending: false }).limit(20)
                ]);

                const failed = trendingReq.error || signalsReq.error || eventsReq.error;
                if (failed) throw failed;

                return {
                    trending: deduplicateSignals(cleanRows(trendingReq.data)),
                    signals: deduplicateSignals(cleanRows(signalsReq.data)),
                    events: cleanRows(eventsReq.data)
                };
            },
            ['home-page-data-v12'],
            { revalidate: 3600, tags: ['lists'] }
        ).catch((err: any) => {
            console.error("getHomePageData caught error:", err);
            return { trending: [], signals: [], events: [] };
        });
    },

    getTrending: async (limit: number = 3) => {
        const { data, error } = await supabase.from('Signal')
            .select('*, event:NewsEvent(*)')
            .order('generatedAt', { ascending: false })
            .limit(limit);
        if (error) { console.error(error); return []; }
        return data || [];
    },

    getExistingUrls: async (urls: string[]) => {
        const { data, error } = await supabase.from('Source')
            .select('url')
            .in('url', urls);
        if (error) { console.error(error); return new Set(); }
        return new Set((data || []).map((s: any) => s.url));
    },

    addEvent: async (data: any) => {
        try {
            let { id, title, category, status, detectedAt, sources, imageUrl } = data;

            if (!imageUrl) {
                imageUrl = generateNewsImage(title, category);
            }

            // Insert Event
            const { error: eventError } = await supabase.from('NewsEvent').insert({
                id,
                title,
                category,
                status,
                detectedAt: new Date(detectedAt).toISOString(),
                confidenceScore: 0.9,
                imageUrl
            });

            if (eventError) {
                console.error("DB Add Event Error (insert event):", eventError);
                return;
            }

            // Insert Sources
            if (sources && sources.length > 0) {
                const sourcesData = sources.map((s: any) => ({
                    id: `src_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
                    eventId: id,
                    name: s.name,
                    url: s.url,
                    reliabilityScore: s.reliabilityScore,
                    type: s.type
                }));
                const { error: sourceError } = await supabase.from('Source').insert(sourcesData);
                if (sourceError) {
                    console.error("DB Add Event Sources Error:", sourceError);
                }
            }
        } catch (e) {
            console.error("DB Add Event Error", e);
        }
    },

    addSignal: async (data: any) => {
        try {
            const { error } = await supabase.from('Signal').insert({
                id: data.id,
                eventId: data.eventId,
                headline: decodeHtmlEntities(data.headline),
                summary: decodeHtmlEntities(data.summary || ''),
                generatedAt: new Date(data.generatedAt).toISOString(),
                imageUrl: data.imageUrl,
                fullReport: data.fullReport ? decodeHtmlEntities(data.fullReport) : data.fullReport
            });

            if (error) {
                console.error("DB Add Signal Error:", error);
                return;
            }

            triggerIndexNow(`https://www.quiknews.online${getNewsUrl(data)}`);
        } catch (e) {
            console.error("DB Add Signal Error", e);
        }
    },

    getTodayCount: async () => {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const { count, error } = await supabase.from('NewsEvent')
            .select('*', { count: 'exact', head: true })
            .gte('detectedAt', startOfDay.toISOString());

        if (error) { console.error(error); return 0; }
        return count || 0;
    }
};
