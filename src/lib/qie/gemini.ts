import { GoogleGenerativeAI } from '@google/generative-ai';
import { stripHtml, decodeHtmlEntities } from '@/lib/utils';

// Article writing: strongest Flash models first, Lite only as a last resort
const WRITER_MODELS = [
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
];

// OpenRouter models are written as "vendor/model" (e.g. anthropic/claude-sonnet-5.5).
// When OPENROUTER_API_KEY is set, the writer tries that model first and keeps Gemini as fallback.
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const isOpenRouterModel = (model: string) => model.includes('/');

function defaultWriterModels(): string[] {
    if (!process.env.OPENROUTER_API_KEY?.trim()) return WRITER_MODELS;
    return [process.env.OPENROUTER_WRITER_MODEL?.trim() || 'anthropic/claude-sonnet-5.5', ...WRITER_MODELS];
}

// Small utility tasks (pick a story, image keyword): cheap and fast is enough
const UTILITY_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
];

const SYSTEM_INSTRUCTION = `You are a senior news editor at "Quik News", a Pakistan-based publication covering technology, AI, business, startups and world affairs for readers in Pakistan and South Asia.

Your job: turn one source report into an original, accurate, genuinely useful news article that adds value beyond the source.

HARD RULES (never break these):
1. Facts come ONLY from the source text. Never invent quotes, numbers, dates, names, studies or "experts". If the source does not say it, you do not say it.
2. Attribute the reporting: mention the original outlet by name once early in the article (e.g. "according to Reuters").
3. Never pad. If the source is short, write a shorter article. A tight 450-word article beats a padded 900-word one.
4. Added value must be analysis, not invented fact: explain why it matters, who is affected, and, where it genuinely applies, what it means for Pakistan (users, businesses, prices, policy). Skip the Pakistan angle if it would be forced.
5. Plain, specific, journalistic English. No AI cliches ("delve", "leverage", "game-changer", "in today's fast-paced world", "landscape", "testament to", "unlock", "seamless"). No hype, no clickbait.
`;

export class GeminiSynthesizer {
    private getApiKey(): string {
        return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
    }

    private getGenAI(): GoogleGenerativeAI | null {
        const key = this.getApiKey();
        if (!key) return null;
        return new GoogleGenerativeAI(key);
    }

    private async callWithModelFallback<T>(
        models: string[],
        executor: (modelName: string, genAI: GoogleGenerativeAI) => Promise<T>
    ): Promise<T> {
        const genAI = this.getGenAI();
        let lastError: any = null;

        for (const modelName of models) {
            if (!isOpenRouterModel(modelName) && !genAI) {
                lastError = new Error('GEMINI_API_KEY or GOOGLE_API_KEY is not configured.');
                continue;
            }
            try {
                return await executor(modelName, genAI as GoogleGenerativeAI);
            } catch (err: any) {
                const errMsg = err?.message || String(err);
                console.warn(`[Model Fallback] Model "${modelName}" failed (${errMsg.replace(/Error fetching from \S+/, '').slice(0, 160)}). Trying next model...`);
                lastError = err;
            }
        }

        throw lastError || new Error('All candidate models failed.');
    }

    /** One completion from either OpenRouter ("vendor/model") or Gemini. */
    private async generateText(
        modelName: string,
        genAI: GoogleGenerativeAI | null,
        system: string,
        prompt: string,
        opts: { json?: boolean; temperature?: number } = {}
    ): Promise<string> {
        if (isOpenRouterModel(modelName)) {
            const key = process.env.OPENROUTER_API_KEY?.trim();
            if (!key) throw new Error('OPENROUTER_API_KEY is not configured.');
            const res = await fetch(OPENROUTER_URL, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${key}`,
                    'Content-Type': 'application/json',
                    'HTTP-Referer': 'https://www.quiknews.online',
                    'X-Title': 'Quik News',
                },
                body: JSON.stringify({
                    model: modelName,
                    temperature: opts.temperature ?? 0.5,
                    max_tokens: 4000,
                    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
                    messages: [
                        { role: 'system', content: system },
                        { role: 'user', content: prompt },
                    ],
                }),
            });
            if (!res.ok) {
                throw new Error(`[${res.status}] OpenRouter: ${(await res.text()).slice(0, 200)}`);
            }
            const data = await res.json();
            const text = data?.choices?.[0]?.message?.content;
            if (!text) throw new Error('OpenRouter returned an empty response.');
            return text;
        }

        if (!genAI) throw new Error('GEMINI_API_KEY or GOOGLE_API_KEY is not configured.');
        const model = genAI.getGenerativeModel({
            model: modelName,
            systemInstruction: system,
            generationConfig: {
                ...(opts.json ? { responseMimeType: 'application/json' } : {}),
                temperature: opts.temperature ?? 0.5,
            },
        });
        const result = await model.generateContent(prompt);
        return result.response.text();
    }

    async rewriteStory(
        rawHeadline: string,
        rawSnippet: string,
        sourceName?: string,
        opts: { minWords?: number; models?: string[] } = {}
    ): Promise<{ headline: string; summary: string; category: string; fullReport: string; wordCount: number }> {
        const cleanedSnippet = stripHtml(rawSnippet)
            .replace(/The post .* appeared first on .*/gi, '')
            .replace(/Read More\s*.*/gi, '')
            .trim();

        const minWords = opts.minWords ?? 400;
        const sourceLine = sourceName ? `SOURCE OUTLET: ${sourceName}\n` : '';
        const prompt = `${sourceLine}RAW HEADLINE: "${rawHeadline}"
RAW SOURCE CONTENT:
"${cleanedSnippet}"

TASK: Write an original news article based only on the source above. Return JSON with these fields:

1. "headline": 50-70 characters. Put the main keyword (person, company, product, place) in the first few words. Factual, specific, no clickbait, no "Here's why".
2. "summary": 2 sentences (40-70 words): what happened and why it matters.
3. "category": one of "Technology" | "Business" | "Pakistan" | "Global" | "Sports" | "AI" | "Auto" | "Startups"
4. "fullReport": Markdown article, 450-900 words depending on how much real information the source has.
   - Open with 2 short paragraphs that answer who, what, when, where (the most important fact first). Name the source outlet here.
   - Then 2 to 4 sections, each starting with a "## " heading WRITTEN FOR THIS STORY (for example "## What the new PTA rule changes for users", never generic headings like "Key Developments" or "Background").
   - Use a bullet list only where it genuinely helps (figures, steps, specs).
   - End with a short "## What happens next" section ONLY if the source gives real next steps or dates.
   - No invented quotes. A ">" blockquote is allowed only for a real quote that appears in the source.`;

        try {
            const parsed = await this.callWithModelFallback(opts.models ?? defaultWriterModels(), async (modelName, genAI) => {
                const text = await this.generateText(modelName, genAI, SYSTEM_INSTRUCTION, prompt, { json: true, temperature: 0.5 });
                
                let json: any;
                try {
                    json = JSON.parse(text);
                } catch {
                    const cleaned = text
                        .replace(/```json/gi, '')
                        .replace(/```/gi, '')
                        .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
                        .trim();
                    json = JSON.parse(cleaned);
                }

                if (!json.fullReport || typeof json.fullReport !== 'string') {
                    throw new Error('Gemini response missing valid fullReport property.');
                }

                const words = json.fullReport.split(/\s+/).filter(Boolean).length;
                if (words < minWords) {
                    throw new Error(`Generated fullReport is too short (${words} words). Minimum is ${minWords}.`);
                }

                return {
                    headline: decodeHtmlEntities(json.headline || rawHeadline),
                    summary: decodeHtmlEntities(json.summary || ''),
                    category: json.category || 'Technology',
                    fullReport: decodeHtmlEntities(json.fullReport),
                    wordCount: words,
                };
            });

            return parsed;
        } catch (error) {
            console.error('[Gemini Synthesis Error]: All models failed or produced substandard length:', error);
            throw error; // Re-throw so caller knows NOT to publish incomplete 30-word snippet
        }
    }

    async selectTrendingStory(items: { headline: string; contentSnippet: string }[]): Promise<number> {
        if (items.length <= 1) return 0;

        try {
            const list = items
                .map((item, index) => `${index}: ${item.headline} - ${item.contentSnippet.slice(0, 100)}`)
                .join('\n');
            const prompt = `From the following list of news articles, pick the SINGLE story that readers in Pakistan interested in technology, AI, business, startups and world affairs are most likely to search for today.
Prefer: major tech/AI launches and policy, Pakistani tech, telecom, startup and economy news, and global business news with a clear impact on Pakistan.
Avoid: minor local incidents, celebrity gossip, and stories with very little factual content.

ARTICLES:
${list}

Return ONLY the index number (0, 1, 2, etc.) of the selected article. No text, just the number.`;

            return await this.callWithModelFallback(UTILITY_MODELS, async (modelName, genAI) => {
                const model = genAI.getGenerativeModel({ model: modelName });
                const result = await model.generateContent(prompt);
                const text = result.response.text().trim();
                const index = parseInt(text, 10);

                if (isNaN(index) || index < 0 || index >= items.length) {
                    return 0;
                }
                return index;
            });
        } catch (error) {
            console.error('[Gemini Selection Error]:', error);
            return 0;
        }
    }

    async extractVisualKeyword(headline: string): Promise<string> {
        try {
            const prompt = `Extract a single, 2-word visual keyword from this headline for an image search.
Headline: "${headline}"
Output (Just the 2 words):`;

            return await this.callWithModelFallback(UTILITY_MODELS, async (modelName, genAI) => {
                const model = genAI.getGenerativeModel({ model: modelName });
                const result = await model.generateContent(prompt);
                return result.response.text().trim() || 'Technology';
            });
        } catch {
            return 'Technology';
        }
    }
}

