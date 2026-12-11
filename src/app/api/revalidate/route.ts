import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath, revalidateTag } from 'next/cache';

// Purges are targeted on purpose: purging every /news/[id] page forces each one to
// regenerate on its next crawl, which burns ISR writes (Hobby cap: 200K/month).
export async function POST(req: NextRequest) {
    const { searchParams } = new URL(req.url);
    const secret = searchParams.get('secret')?.trim();
    const expectedSecret = (process.env.CRON_SECRET || process.env.REVALIDATE_SECRET || '').trim();

    if (!expectedSecret || secret !== expectedSecret) {
        return NextResponse.json({ message: 'Invalid token' }, { status: 401 });
    }

    try {
        const path = searchParams.get('path')?.trim();
        const signalId = searchParams.get('signal')?.trim();
        if (path || signalId) {
            // One article changed: refresh just that page and its data.
            if (path) revalidatePath(path);
            if (signalId) (revalidateTag as any)(`signal-${signalId}`);
            return NextResponse.json({ revalidated: true, path, signalId, now: Date.now() });
        }
        // New articles arrived: refresh the listing pages only.
        revalidatePath('/', 'page');
        revalidatePath('/news', 'page');
        revalidatePath('/rss.xml');
        (revalidateTag as any)('lists');
        return NextResponse.json({ revalidated: true, now: Date.now() });
    } catch (err: any) {
        return NextResponse.json({ message: 'Error revalidating', error: err.message }, { status: 500 });
    }
}

export async function GET(req: NextRequest) {
    return POST(req);
}
