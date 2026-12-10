'use client';

import { useEffect } from 'react';
import Link from 'next/link';

// A stale tab or cached HTML can ask for JS chunks from an older deployment.
// One automatic hard reload fixes that; the session flag prevents a reload loop.
function isStaleDeployError(error: Error) {
    return /ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed|Failed to load chunk/i.test(
        `${error.name} ${error.message}`
    );
}

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
    useEffect(() => {
        console.error('[Quik] Page error:', error);
        if (isStaleDeployError(error) && !sessionStorage.getItem('quik-chunk-reload')) {
            sessionStorage.setItem('quik-chunk-reload', '1');
            window.location.reload();
        }
    }, [error]);

    return (
        <main className="min-h-[70vh] flex items-center justify-center px-6 py-24 bg-slate-50">
            <div className="max-w-lg text-center">
                <h1 className="text-2xl md:text-3xl font-extrabold text-slate-900 mb-3">This page didn&apos;t load properly</h1>
                <p className="text-slate-600 mb-8">Please try again. If it keeps happening, go back to the homepage.</p>
                <div className="flex flex-wrap items-center justify-center gap-3">
                    <button
                        onClick={() => {
                            sessionStorage.removeItem('quik-chunk-reload');
                            reset();
                        }}
                        className="px-5 py-2.5 rounded-full bg-slate-900 text-white font-semibold hover:bg-slate-700 transition-colors"
                    >
                        Try again
                    </button>
                    <Link href="/" className="px-5 py-2.5 rounded-full border border-slate-300 text-slate-800 font-semibold hover:bg-white transition-colors">
                        Go to homepage
                    </Link>
                </div>
                {/* Shown small so a screenshot tells us what actually failed */}
                <p className="mt-8 text-xs text-slate-400 font-mono break-words">
                    {error.name}: {error.message}
                    {error.digest ? ` (ref ${error.digest})` : ''}
                </p>
            </div>
        </main>
    );
}
