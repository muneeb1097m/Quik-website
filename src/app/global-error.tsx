'use client';

import { useEffect } from 'react';

// Catches errors thrown by the root layout itself (Navigation, footer), which error.tsx cannot.
// Must render its own <html> and <body>, and cannot rely on globals.css.
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
    useEffect(() => {
        console.error('[Quik] Global error:', error);
        const stale = /ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed|Failed to load chunk/i.test(
            `${error.name} ${error.message}`
        );
        if (stale && !sessionStorage.getItem('quik-chunk-reload')) {
            sessionStorage.setItem('quik-chunk-reload', '1');
            window.location.reload();
        }
    }, [error]);

    return (
        <html lang="en">
            <body style={{ margin: 0, fontFamily: 'system-ui, -apple-system, sans-serif', background: '#f8fafc', color: '#0f172a' }}>
                <main style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
                    <div style={{ maxWidth: 520, textAlign: 'center' }}>
                        <h1 style={{ fontSize: 28, marginBottom: 12 }}>Quik News didn&apos;t load properly</h1>
                        <p style={{ color: '#475569', marginBottom: 28 }}>Please try again.</p>
                        <button
                            onClick={() => {
                                sessionStorage.removeItem('quik-chunk-reload');
                                reset();
                            }}
                            style={{ padding: '10px 20px', borderRadius: 999, border: 0, background: '#0f172a', color: '#fff', fontWeight: 600, cursor: 'pointer', marginRight: 8 }}
                        >
                            Try again
                        </button>
                        {/* Full page load on purpose: the client app is in a broken state here */}
                        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                        <a href="/" style={{ padding: '10px 20px', borderRadius: 999, border: '1px solid #cbd5e1', color: '#0f172a', fontWeight: 600, textDecoration: 'none' }}>
                            Homepage
                        </a>
                        <p style={{ marginTop: 32, fontSize: 12, color: '#94a3b8', fontFamily: 'monospace', wordBreak: 'break-word' }}>
                            {error.name}: {error.message}
                            {error.digest ? ` (ref ${error.digest})` : ''}
                        </p>
                    </div>
                </main>
            </body>
        </html>
    );
}
