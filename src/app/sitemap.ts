import { MetadataRoute } from 'next';
import pg from 'pg';
import { getNewsUrl } from '@/lib/utils';
import { getAllAuthors } from '@/lib/authors';
import { getAllTopics } from '@/lib/topics';
import { getBaseUrl, STALE_COPY_DAYS, STALE_COPY_SOURCES, THIN_ARTICLE_CHARS } from '@/lib/seo';

export const revalidate = 43200; // 12 hours

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
    const baseUrl = getBaseUrl();

    // 1. Static Routes
    const staticRoutes: MetadataRoute.Sitemap = [
        '',
        '/news',
        '/about',
        '/editorial-policy',
        '/authors',
        '/archive',
        '/site-directory',
        '/privacy',
        '/terms',
    ].map((route) => ({
        url: `${baseUrl}${route}`,
        changeFrequency: 'daily' as const,
        priority: route === '' ? 1.0 : 0.8,
    }));

    // 2. Category Hub Routes
    const categoryRoutes: MetadataRoute.Sitemap = [
        '/tech',
        '/business',
        '/global',
        '/ai',
        '/auto',
        '/pakistan',
        '/sports',
    ].map((route) => ({
        url: `${baseUrl}${route}`,
        changeFrequency: 'daily' as const,
        priority: 0.9,
    }));

    // 3. Topic Hub Routes
    const topicRoutes: MetadataRoute.Sitemap = getAllTopics().map((topic) => ({
        url: `${baseUrl}/topic/${topic.slug}`,
        changeFrequency: 'daily' as const,
        priority: 0.85,
    }));

    // 4. Author Profile Routes
    const authorRoutes: MetadataRoute.Sitemap = getAllAuthors().map((author) => ({
        url: `${baseUrl}/author/${author.slug}`,
        changeFrequency: 'weekly' as const,
        priority: 0.7,
    }));

    // 5. Dynamic Indexable News Articles
    // Exclude articles younger than 48 hours from standard sitemap so they are served exclusively by news-sitemap.xml (prevents "Page in multiple sitemaps")
    const newsRoutes: MetadataRoute.Sitemap = [];
    try {
        const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
        // Only articles long enough to be indexed (thin ones are noindexed on the page itself).
        // Length is checked in Postgres so we never download 20k+ full article bodies.
        const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
        let allSignals: { id: string; headline: string | null; generatedAt: Date | null }[] = [];
        try {
            const { rows } = await pool.query(
                `select id, headline, "generatedAt"
                   from "Signal"
                  where "generatedAt" < $1
                    and length(coalesce("fullReport", '')) >= $2
                    -- same rule as isStaleCopy(): old, still-verbatim copies are noindexed
                    and not ("generatedAt" < $3
                             and "eventId" in (select "eventId" from "Source" where name = any($4))
                             and left("fullReport", 40) = left(summary, 40))
                  order by "generatedAt" desc
                  limit 45000`,
                [fortyEightHoursAgo, THIN_ARTICLE_CHARS, new Date(Date.now() - STALE_COPY_DAYS * 86_400_000).toISOString(), STALE_COPY_SOURCES]
            );
            allSignals = rows;
        } finally {
            await pool.end();
        }

        if (allSignals && allSignals.length > 0) {
            const seenUrls = new Set<string>([
                ...staticRoutes.map(r => r.url),
                ...categoryRoutes.map(r => r.url),
                ...topicRoutes.map(r => r.url),
                ...authorRoutes.map(r => r.url),
            ]);

            for (const signal of allSignals) {
                if (!signal.id) continue;
                const path = getNewsUrl({ id: signal.id, headline: signal.headline ?? undefined });
                const fullUrl = `${baseUrl}${path}`;

                if (!seenUrls.has(fullUrl)) {
                    seenUrls.add(fullUrl);
                    const lastMod = signal.generatedAt ? new Date(signal.generatedAt) : undefined;
                    newsRoutes.push({
                        url: fullUrl,
                        ...(lastMod && !isNaN(lastMod.getTime()) ? { lastModified: lastMod } : {}),
                        changeFrequency: 'weekly' as const,
                        priority: 0.75,
                    });
                }
            }
        }
    } catch (error) {
        console.error('Sitemap dynamic fetch error:', error);
    }

    return [
        ...staticRoutes,
        ...categoryRoutes,
        ...topicRoutes,
        ...authorRoutes,
        ...newsRoutes,
    ];
}
