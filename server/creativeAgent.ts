import { GoogleGenAI, Type, type FunctionDeclaration } from '@google/genai';
import type { DraftItem, PosterTheme } from '../src/types.ts';
import type { BackdropPresetKey } from '../src/assets/backdrops.ts';
import { lookupRichMovieInFlimfyBoxDb } from './dostGrounding.ts';
import { researchMovieFacts } from './scout.ts';

export interface StudioDraftPayload {
  kicker: string;
  headline: string;
  subline: string;
  caption: string;
  pollQuestion: string;
  pollOptions: string[];
  posterTheme: PosterTheme;
  backdropPreset: BackdropPresetKey;
  engineUsed: string;
}

export interface CreativeAgentTurnInput {
  prompt: string;
  history: Array<{ role: 'boss' | 'agent'; text: string }>;
  visionNote?: string;
  hasCustomPoster: boolean;
  currentDraft?: Partial<StudioDraftPayload>;
  brandName: string;
  channelHandle: string;
}

export interface CreativeAgentTurnResult {
  agentReply: string;
  draft?: StudioDraftPayload;
  suggestedBackdropUrl?: string;
  engineUsed: string;
}

function getSafeString(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val.trim() : fallback;
}

async function toolSearchGoogleNews(query: string): Promise<string> {
  const clean = query.replace(/[?!.,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return JSON.stringify({ items: [] });
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(clean)}&hl=en-IN&gl=IN&ceid=IN:en`;
    const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return JSON.stringify({ error: `HTTP ${res.status}`, items: [] });
    const xml = await res.text();
    const items: Array<{ title: string; pubDate: string; link: string }> = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null && items.length < 4) {
      const b = m[1];
      const title = (
        b.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/i)?.[1] ||
        b.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ||
        ''
      ).trim();
      const pubDate = (b.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '').trim();
      const link = (b.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '').trim();
      if (title) items.push({ title, pubDate, link });
    }
    return JSON.stringify({ items });
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : 'fetch_failed', items: [] });
  }
}

async function toolReadWebpage(rawUrl: string): Promise<string> {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return JSON.stringify({ error: 'Only HTTPS URLs allowed' });
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.endsWith('.local')
    ) {
      return JSON.stringify({ error: 'Private host blocked' });
    }
    const res = await fetch(rawUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FlimfyBoxEditor/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return JSON.stringify({ error: `HTTP ${res.status}` });
    const html = await res.text();
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
    const metaDesc = (
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["']/i)?.[1] ||
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([\s\S]*?)["']/i)?.[1] ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1400);
    return JSON.stringify({ title, metaDesc, excerpt: text });
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : 'read_failed' });
  }
}

const VALID_THEMES = new Set<PosterTheme>(['hype', 'festival', 'premiere', 'ott']);
const VALID_BACKDROPS = new Set<BackdropPresetKey>(['blockbuster', 'diwali', 'premiere', 'thriller']);

function buildSystemInstruction(input: CreativeAgentTurnInput): string {
  return `You are a sharp, real 25-year-old Indian cinema partner & editor working directly with Boss (Amit) on the FlimfyBox Telegram channel (${input.channelHandle}).
Talk like a real human colleague in natural Hinglish — NEVER like a robotic assistant or template generator.

CORE RULES:
1. NEVER invent movie directors, release dates, cast, ratings, or box office numbers. Whenever Boss asks about a movie, shares a link, or wants a post/research on a movie, CALL \`search_tmdb\` (and \`search_google_news\` or \`check_flimfybox_db\` or \`read_webpage\` if relevant) FIRST.
2. ONLY call \`set_studio_draft\` or \`format_movie_review\` when Boss actually wants a post, caption, poll, or review created/updated (or uploaded a poster/topic to turn into a post). If Boss is just asking a question, chatting, or asking you to research something, DO NOT call \`set_studio_draft\` — just answer naturally with the real facts you found.
3. Custom Poster Lock: hasCustomPoster=${input.hasCustomPoster ? 'YES (Boss already gave/locked their own poster image! NEVER tell them you generated a template, and keep their poster intact)' : 'NO'}.
4. When Boss pastes their own review with "My Rating", "IMDb", or "#ID", call \`format_movie_review\` preserving their exact rating, IMDb score, and #ID without rewriting their verdict.
5. Keep replies concise, honest, and grounded. Never repeat canned phrases like "ka Hinglish draft, poll aur poster ready hai Boss!".
${input.visionNote ? `\nVISION NOTE ON BOSS'S UPLOADED/LINKED IMAGE:\n${input.visionNote}` : ''}
${input.currentDraft?.headline ? `\nCURRENT STUDIO DRAFT IN PREVIEW:\nHeadline: ${input.currentDraft.headline}\nCaption: ${input.currentDraft.caption || ''}` : ''}`;
}

async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  state: {
    draft?: StudioDraftPayload;
    suggestedBackdropUrl?: string;
    hasCustomPoster: boolean;
    channelHandle: string;
    engineUsed: string;
  }
): Promise<string> {
  if (name === 'search_tmdb') {
    const query = getSafeString(args.query);
    const facts = await researchMovieFacts(query);
    if (!facts) return JSON.stringify({ found: false, query });
    if (!state.hasCustomPoster && facts.backdropUrl) {
      state.suggestedBackdropUrl = facts.backdropUrl;
    }
    return JSON.stringify({ found: true, ...facts });
  }

  if (name === 'search_google_news') {
    return await toolSearchGoogleNews(getSafeString(args.query));
  }

  if (name === 'check_flimfybox_db') {
    const db = await lookupRichMovieInFlimfyBoxDb(getSafeString(args.query));
    if (!db) return JSON.stringify({ available: false });
    return JSON.stringify({
      available: true,
      id: db.id,
      title: db.title,
      year: db.year,
      genre: db.genre,
      language: db.language,
      rating: db.rating,
      qualities: db.qualities,
      watchUrl: db.watchUrl,
    });
  }

  if (name === 'read_webpage') {
    return await toolReadWebpage(getSafeString(args.url));
  }

  if (name === 'format_movie_review') {
    const title = getSafeString(args.title, 'Movie Review');
    const year = getSafeString(args.year);
    const genre = getSafeString(args.genre);
    const reviewText = getSafeString(args.reviewText);
    const myRating = getSafeString(args.myRating);
    const verdict = getSafeString(args.verdict);
    const imdbRating = getSafeString(args.imdbRating);
    const movieId = getSafeString(args.movieId).replace(/^#/, '');

    const titleFull = year ? `${title} (${year})` : title;
    const lines = [
      `🎬 ${titleFull}`,
      genre ? `🎭 ${genre.replace(/,\s*/g, ' · ')}` : '',
      '',
      reviewText,
      '',
      myRating ? `⭐ My Rating: ${myRating}/10${verdict ? ` [${verdict}]` : ''}` : '',
      imdbRating ? `📊 IMDb: ${imdbRating}/10` : '',
      movieId ? `🆔 #${movieId}` : '',
    ].filter((l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== ''));

    state.draft = {
      kicker: 'FLIMFYBOX REVIEW',
      headline: titleFull.slice(0, 90),
      subline: `Join ${state.channelHandle} for honest reviews`,
      caption: lines.join('\n').trim(),
      pollQuestion: `${title} aapne dekhi?`,
      pollOptions: ['Must Watch', 'Good Watch', 'Skip'],
      posterTheme: 'premiere',
      backdropPreset: 'premiere',
      engineUsed: `${state.engineUsed} (Agent)`,
    };
    return JSON.stringify({ ok: true, updatedPreview: true, headline: state.draft.headline });
  }

  if (name === 'set_studio_draft') {
    const rawTheme = getSafeString(args.posterTheme, 'hype') as PosterTheme;
    const rawBackdrop = getSafeString(args.backdropPreset, 'blockbuster') as BackdropPresetKey;
    const pollOptions = Array.isArray(args.pollOptions)
      ? args.pollOptions.map((o) => String(o).trim()).filter(Boolean).slice(0, 3)
      : [];

    state.draft = {
      kicker: getSafeString(args.kicker, 'FLIMFYBOX SPECIAL').slice(0, 28),
      headline: getSafeString(args.headline, 'FlimfyBox Update').slice(0, 90),
      subline: getSafeString(args.subline, `Join ${state.channelHandle}`).slice(0, 90),
      caption: getSafeString(args.caption, ''),
      pollQuestion: getSafeString(args.pollQuestion, ''),
      pollOptions,
      posterTheme: VALID_THEMES.has(rawTheme) ? rawTheme : 'hype',
      backdropPreset: VALID_BACKDROPS.has(rawBackdrop) ? rawBackdrop : 'blockbuster',
      engineUsed: `${state.engineUsed} (Agent)`,
    };
    return JSON.stringify({ ok: true, updatedPreview: true, headline: state.draft.headline });
  }

  return JSON.stringify({ error: `Unknown tool: ${name}` });
}

const GROQ_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_tmdb',
      description: 'Search TMDB for verified movie title, release date, director, cast, rating, plot, and backdrop image URL.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Movie name and optional year, e.g. Abigail 2024' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_google_news',
      description: 'Search live Google News India RSS for recent verified news headlines.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search topic, e.g. King Shah Rukh Khan trailer' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_flimfybox_db',
      description: 'Check if a movie exists in the FlimfyBox database and get qualities/watch link.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Movie title to search in FlimfyBox DB' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_webpage',
      description: 'Fetch and read an HTTPS webpage (RottenTomatoes, IMDb, news article) to get real details.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'HTTPS URL to read' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_studio_draft',
      description: 'Update the Live Studio Preview with a Hinglish Telegram post, headline, and poll when Boss wants a post created or edited.',
      parameters: {
        type: 'object',
        properties: {
          kicker: { type: 'string' },
          headline: { type: 'string' },
          subline: { type: 'string' },
          caption: { type: 'string' },
          pollQuestion: { type: 'string' },
          pollOptions: { type: 'array', items: { type: 'string' } },
          posterTheme: { type: 'string', enum: ['hype', 'festival', 'premiere', 'ott'] },
          backdropPreset: { type: 'string', enum: ['blockbuster', 'diwali', 'premiere', 'thriller'] },
        },
        required: ['headline', 'caption'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'format_movie_review',
      description: 'Format Boss movie review cleanly preserving exact My Rating, Verdict, IMDb, and #ID.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          year: { type: 'string' },
          genre: { type: 'string' },
          reviewText: { type: 'string' },
          myRating: { type: 'string' },
          verdict: { type: 'string' },
          imdbRating: { type: 'string' },
          movieId: { type: 'string' },
        },
        required: ['title', 'reviewText'],
      },
    },
  },
];

const GROQ_AGENT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'] as const;

async function runGroqAgentLoop(input: CreativeAgentTurnInput): Promise<CreativeAgentTurnResult | null> {
  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (!groqKey) return null;

  for (const model of GROQ_AGENT_MODELS) {
    const state: {
      draft?: StudioDraftPayload;
      suggestedBackdropUrl?: string;
      hasCustomPoster: boolean;
      channelHandle: string;
      engineUsed: string;
    } = {
      hasCustomPoster: input.hasCustomPoster,
      channelHandle: input.channelHandle,
      engineUsed: `Groq (${model})`,
    };

    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: buildSystemInstruction(input) },
      ...input.history.slice(-6).map((h) => ({
        role: h.role === 'boss' ? 'user' : 'assistant',
        content: h.text.slice(0, 600),
      })),
      { role: 'user', content: input.prompt || 'Boss uploaded a poster image. Analyze it and prepare a crisp post.' },
    ];

    for (let step = 0; step < 4; step += 1) {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.45,
          max_tokens: 900,
          messages,
          tools: GROQ_TOOLS,
          tool_choice: 'auto',
        }),
        signal: AbortSignal.timeout(18000),
      });

      if (!res.ok) {
        break;
      }

      const data = (await res.json()) as {
        choices?: Array<{
          message?: {
            role?: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              type: 'function';
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      const msg = data.choices?.[0]?.message;
      if (!msg) break;

      if (msg.tool_calls && msg.tool_calls.length > 0) {
        messages.push({
          role: 'assistant',
          content: msg.content || '',
          tool_calls: msg.tool_calls,
        });
        for (const tc of msg.tool_calls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          const toolResult = await executeToolCall(tc.function.name, parsedArgs, state);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: toolResult,
          });
        }
        continue;
      }

      const reply = (msg.content || '').trim();
      if (reply) {
        return {
          agentReply: reply,
          draft: state.draft,
          suggestedBackdropUrl: state.suggestedBackdropUrl,
          engineUsed: state.engineUsed,
        };
      }
    }
  }

  return null;
}

const GEMINI_TOOLS: FunctionDeclaration[] = [
  {
    name: 'search_tmdb',
    description: 'Search TMDB for verified movie title, release date, director, cast, rating, plot, and backdrop image URL.',
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ['query'],
    },
  },
  {
    name: 'search_google_news',
    description: 'Search live Google News India RSS for recent verified news headlines.',
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ['query'],
    },
  },
  {
    name: 'check_flimfybox_db',
    description: 'Check if a movie exists in the FlimfyBox database.',
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ['query'],
    },
  },
  {
    name: 'read_webpage',
    description: 'Fetch and read an HTTPS webpage to get real details.',
    parameters: {
      type: Type.OBJECT,
      properties: { url: { type: Type.STRING } },
      required: ['url'],
    },
  },
  {
    name: 'set_studio_draft',
    description: 'Update the Live Studio Preview with a Hinglish post, headline, and poll when Boss wants a post created or edited.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        kicker: { type: Type.STRING },
        headline: { type: Type.STRING },
        subline: { type: Type.STRING },
        caption: { type: Type.STRING },
        pollQuestion: { type: Type.STRING },
        pollOptions: { type: Type.ARRAY, items: { type: Type.STRING } },
        posterTheme: { type: Type.STRING },
        backdropPreset: { type: Type.STRING },
      },
      required: ['headline', 'caption'],
    },
  },
  {
    name: 'format_movie_review',
    description: 'Format Boss movie review cleanly preserving exact My Rating, Verdict, IMDb, and #ID.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING },
        year: { type: Type.STRING },
        genre: { type: Type.STRING },
        reviewText: { type: Type.STRING },
        myRating: { type: Type.STRING },
        verdict: { type: Type.STRING },
        imdbRating: { type: Type.STRING },
        movieId: { type: Type.STRING },
      },
      required: ['title', 'reviewText'],
    },
  },
];

async function runGeminiAgentLoop(input: CreativeAgentTurnInput): Promise<CreativeAgentTurnResult | null> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  const ai = new GoogleGenAI({ apiKey });
  const state: {
    draft?: StudioDraftPayload;
    suggestedBackdropUrl?: string;
    hasCustomPoster: boolean;
    channelHandle: string;
    engineUsed: string;
  } = {
    hasCustomPoster: input.hasCustomPoster,
    channelHandle: input.channelHandle,
    engineUsed: 'Gemini (gemini-2.5-flash)',
  };

  const historyLines = input.history
    .slice(-6)
    .map((h) => `${h.role === 'boss' ? 'Boss' : 'You'}: ${h.text.slice(0, 500)}`)
    .join('\n');

  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
    {
      role: 'user',
      parts: [
        {
          text: `${historyLines ? `Recent chat:\n${historyLines}\n\n` : ''}Boss: ${
            input.prompt || 'Boss uploaded a poster image. Analyze it and prepare a crisp post.'
          }`,
        },
      ],
    },
  ];

  for (let step = 0; step < 4; step += 1) {
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents,
      config: {
        systemInstruction: buildSystemInstruction(input),
        temperature: 0.45,
        tools: [{ functionDeclarations: GEMINI_TOOLS }],
      },
    });

    const calls = response.functionCalls;
    if (calls && calls.length > 0) {
      const modelParts = response.candidates?.[0]?.content?.parts || [];
      contents.push({ role: 'model', parts: modelParts as Array<Record<string, unknown>> });

      const fnResponseParts: Array<Record<string, unknown>> = [];
      for (const call of calls) {
        const resJson = await executeToolCall(
          call.name || '',
          (call.args || {}) as Record<string, unknown>,
          state
        );
        fnResponseParts.push({
          functionResponse: {
            name: call.name,
            response: JSON.parse(resJson) as Record<string, unknown>,
          },
        });
      }
      contents.push({ role: 'user', parts: fnResponseParts });
      continue;
    }

    const reply = (response.text || '').trim();
    if (reply) {
      return {
        agentReply: reply,
        draft: state.draft,
        suggestedBackdropUrl: state.suggestedBackdropUrl,
        engineUsed: state.engineUsed,
      };
    }
  }

  return null;
}

export async function runCreativeAgentTurn(
  input: CreativeAgentTurnInput
): Promise<CreativeAgentTurnResult> {
  try {
    const groqResult = await runGroqAgentLoop(input);
    if (groqResult) return groqResult;
  } catch {
    // Fall through to Gemini tool-calling agent
  }

  try {
    const geminiResult = await runGeminiAgentLoop(input);
    if (geminiResult) return geminiResult;
  } catch {
    // Fall through to honest minimal error reply
  }

  return {
    agentReply:
      'Abhi AI provider se response nahi aaya Boss (rate limit ya network issue). Ek second baad dobara try karein.',
    engineUsed: 'Fallback',
  };
}
