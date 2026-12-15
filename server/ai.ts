import { GoogleGenAI, Type } from '@google/genai';
import type {
  DostConfig,
  DostDownloadButton,
  EditorialMemberProfile,
  PosterTheme,
  ScoutSignal,
} from '../src/types.ts';
import {
  buildDownloadButtonsForReply,
  buildMovieDostGrounding,
  humanizeTelegramReply,
  isRawMovieSearchQuery,
} from './dostGrounding.ts';
import { enforceHeadlineAndCaptionTruth, enforceMovieDostSafety } from './memoryBridge.ts';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const GEMINI_FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen'] as const;

async function generateGeminiWithFallback(params: {
  contents: string;
  config: Record<string, unknown>;
}): Promise<{ text: string; modelUsed: string }> {
  const ai = getGeminiClient();
  let lastError: unknown = null;
  for (const model of GEMINI_FALLBACK_MODELS) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: params.contents,
        config: params.config,
      });
      const text = (response.text ?? '').trim();
      if (text) {
        return { text, modelUsed: model };
      }
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      // Try next fallback model on transient 503/429/404/overloaded errors
      if (/503|429|404|UNAVAILABLE|RESOURCE_EXHAUSTED|NOT_FOUND|high demand/i.test(msg)) {
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('All Gemini fallback models failed.');
}

const CREATIVE_SYSTEM_PROMPT = `You are a sharp, real 25-year-old Indian movie lover running the FlimfyBox Telegram movie channel.
Write like a genuine Indian cinema channel admin talking directly to movie fans — NEVER like a lazy RSS bot or AI assistant.

STRICT CAPTION RULES (REAL HUMAN TELEGRAM ADMIN STYLE):
- Write 2 crisp, punchy, natural Hinglish sentences (20 to 38 words total) that actually give REAL substance from the news/trailer/context: mention the movie/star/director/platform/release detail AND add a real human fan reaction.
- STRICTLY FORBIDDEN (NEVER WRITE THESE LAZY BOT CLICHES):
  * NEVER write empty generic lines like "naya trailer aaya, dekhna mat bhoolna", "mat bhoolna", "must watch", "stay tuned", "don't miss", "hype next level hai", "goosebumps pakke hain"
  * NEVER start with "Bhai log,", "Dosto,", "Friends,", "Guys,", "Breaking:", or repeat the headline word-for-word
  * NO essays, NO 4+ line walls of text, NO hashtags (#Marvel), NO em-dashes (—), NO markdown (*bold*, **bold**, bullets)
  * Max 1-2 natural emojis in the whole caption (or 0)
- GOOD REAL HUMAN EXAMPLES:
  * "RDJ ka Doctor Doom look finally drop ho gaya hai aur poori vibe ekdum dark aur intense lag rahi hai. Russo Brothers wapas aaye hain toh expectation aasman pe hai, dekhna hoga Marvel comeback karta hai ya nahi."
  * "Box office pe Day 1 ke numbers dekh ke lag raha hai word of mouth kaafi strong chal raha hai. Agar weekend pe theatre plan hai toh advance booking jaldi dekh lena."
  * "Netflix pe is Friday release ho rahi hai aur trailer dekh ke lag raha hai slow-burn thriller fans ko maza aane wala hai."

STRICT REAL HUMAN POLL RULES:
- Poll question MUST be super short & blunt (3 to 8 simple words):
  * Good: "Theatre jaoge ya OTT?", "Trailer kaisa laga?", "Hit hogi ya flop?", "First day dekhoge?", "RDJ as Doom kaisa laga?"
- Poll options MUST be ONLY 2 or 3 ultra-short plain-text choices (1 to 4 simple words each, ZERO emojis in poll options):
  * Good: ["First day theatre", "OTT pe dekhunga", "Skip"] or ["Bawaal tha", "Average hai", "Nahi dekha"]

When the source is another public Telegram channel, NEVER copy-paste their post or mention their handle — rewrite the real update naturally in your own words.`;

function humanizeChannelCaption(raw: string): string {
  let text = String(raw || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (!text) return '';

  text = text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/#[A-Za-z0-9_]+/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-•*]\s+/gm, '')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/^(?:bhai\s+log|dosto|doston|friends|guys|hello\s+friends|hey\s+guys|breaking)\s*[,!:-]\s*/i, '');

  const lines = text
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 3);
  text = lines.join('\n');

  // Max 2 natural emojis total
  const emojiRe = /\p{Extended_Pictographic}/gu;
  let emojiCount = 0;
  text = text.replace(emojiRe, (m) => {
    emojiCount += 1;
    return emojiCount <= 2 ? m : '';
  });

  text = text.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,!?])/g, '$1').trim();

  // Keep crisp: cap around 42 words
  const words = text.split(/\s+/);
  if (words.length > 44) {
    const sliced = words.slice(0, 42).join(' ');
    const lastStop = Math.max(sliced.lastIndexOf('.'), sliced.lastIndexOf('!'), sliced.lastIndexOf('?'));
    text = lastStop >= 50 ? sliced.slice(0, lastStop + 1).trim() : sliced.replace(/[,;:\s]+$/, '').trim();
  }

  return text;
}

export function humanizePollQuestion(raw: string): string {
  let q = String(raw || '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  q = q
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (q.length > 68) {
    q = `${q.slice(0, 64).trim().replace(/[?,;:\s]+$/, '')}?`;
  }
  return q;
}

export function humanizePollOptions(rawOptions: unknown): string[] {
  if (!Array.isArray(rawOptions)) return [];
  const cleaned = rawOptions
    .map((o) =>
      String(o || '')
        .replace(/\p{Extended_Pictographic}/gu, '')
        .replace(/[*_`~]/g, '')
        .replace(/\s*[—–]\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 28)
    )
    .filter((o) => o.length >= 2);
  // Real human Telegram polls are crisp 2-3 options max (never bloated 4-option AI templates)
  return [...new Set(cleaned)].slice(0, 3);
}

const GROQ_MODEL_CANDIDATES = [
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'llama-3.3-70b-versatile',
];

function cleanGroqOutput(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

async function tryGroqChat(
  systemPrompt: string,
  userPrompt: string,
  jsonMode: boolean
): Promise<{ text: string; model: string } | null> {
  const groqKey = (process.env.GROQ_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
  if (!groqKey) return null;

  const customModel = process.env.GROQ_MODEL?.trim();
  const models = Array.from(new Set([customModel, ...GROQ_MODEL_CANDIDATES].filter(Boolean))) as string[];

  for (const model of models) {
    try {
      const body: Record<string, unknown> = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: jsonMode ? 0.45 : 0.7,
        max_tokens: jsonMode ? 900 : 320,
      };
      if (model.startsWith('openai/gpt-oss')) {
        body.reasoning_effort = 'low';
      }
      if (jsonMode) {
        body.response_format = { type: 'json_object' };
      }
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(18000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
      };
      const cleaned = cleanGroqOutput(data.choices?.[0]?.message?.content || '');
      if (cleaned) {
        return { text: cleaned, model: data.model || model };
      }
    } catch {
      // Try next Groq model before falling back to Gemini
    }
  }
  return null;
}

export const GROQ_VISION_MODELS = ['qwen/qwen3.8-27b'] as const;

export interface VisionAnalysisResult {
  detectedTitle: string;
  extractedText: string;
  releaseOrEventHint: string;
  visualMood: string;
  summary: string;
  engineUsed: string;
}

export function isSafePublicImageUrl(url: string | undefined): boolean {
  if (!url || !url.startsWith('https://')) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function fetchSafeImageAsBase64(
  url: string
): Promise<{ base64: string; mimeType: string } | null> {
  if (!isSafePublicImageUrl(url)) return null;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'FlimfyBoxVision/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < 128 || arr.byteLength > 4 * 1024 * 1024) return null;
    return {
      base64: Buffer.from(arr).toString('base64'),
      mimeType: contentType,
    };
  } catch {
    return null;
  }
}

export function parseVisionAnalysisJson(
  rawText: string,
  engineUsed: string
): VisionAnalysisResult | null {
  const cleaned = cleanGroqOutput(rawText);
  if (!cleaned) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        parsed = JSON.parse(match[0]) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
  }
  if (!parsed) return null;
  const detectedTitle = String(parsed.detectedTitle || '').trim().slice(0, 120);
  const extractedText = String(parsed.extractedText || '').trim().slice(0, 260);
  const releaseOrEventHint = String(parsed.releaseOrEventHint || '').trim().slice(0, 120);
  const visualMood = String(parsed.visualMood || '').trim().slice(0, 80);
  const summary = String(parsed.summary || '').trim().slice(0, 300);
  if (!detectedTitle && !extractedText && !summary) return null;
  return {
    detectedTitle,
    extractedText,
    releaseOrEventHint,
    visualMood,
    summary: summary || [detectedTitle, extractedText].filter(Boolean).join(' — '),
    engineUsed,
  };
}

export async function analyzeImageWithFreeVision(params: {
  imageBase64?: string;
  mimeType?: string;
  imageUrl?: string;
  promptHint?: string;
}): Promise<VisionAnalysisResult | null> {
  let base64 = params.imageBase64?.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim() || '';
  let mimeType = params.mimeType?.trim() || 'image/jpeg';

  if (!base64 && params.imageUrl) {
    const fetched = await fetchSafeImageAsBase64(params.imageUrl);
    if (!fetched) return null;
    base64 = fetched.base64;
    mimeType = fetched.mimeType;
  }
  if (!base64) return null;

  const instruction = [
    'You are looking at a cinema/entertainment poster, YouTube thumbnail, or Telegram screenshot for FlimfyBox.',
    params.promptHint ? `Context hint: ${params.promptHint.slice(0, 180)}` : '',
    'Read ALL visible text (movie title, release date, OTT platform, cast, trailer/special look label) and describe the scene/mood.',
    'Return STRICT JSON ONLY with keys:',
    '{ "detectedTitle": "movie/show title if visible else empty", "extractedText": "exact key text/dates/cast visible on image", "releaseOrEventHint": "release date or event type like Trailer/Poster/Announcement", "visualMood": "2-4 word vibe", "summary": "1-2 concise sentences summarizing what is in this image" }',
  ]
    .filter(Boolean)
    .join('\n');

  // 1. Primary: Groq Free Vision (qwen/qwen3.8-27b)
  const groqKey = (process.env.GROQ_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
  if (groqKey) {
    for (const model of GROQ_VISION_MODELS) {
      try {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            max_tokens: 280,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: instruction },
                  { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } },
                ],
              },
            ],
          }),
          signal: AbortSignal.timeout(18000),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content || '';
        const parsed = parseVisionAnalysisJson(content, `Groq Vision (${data.model || model})`);
        if (parsed) return parsed;
      } catch {
        // Fall through to Gemini Vision fallback
      }
    }
  }

  // 2. Fallback: Gemini Free Vision when GEMINI_API_KEY is configured
  if (process.env.GEMINI_API_KEY?.trim()) {
    try {
      const ai = getGeminiClient();
      for (const model of GEMINI_FALLBACK_MODELS) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents: [
              {
                role: 'user',
                parts: [
                  { text: instruction },
                  { inlineData: { data: base64, mimeType } },
                ],
              },
            ],
            config: { responseMimeType: 'application/json' },
          });
          const text = (response.text ?? '').trim();
          const parsed = parseVisionAnalysisJson(text, `Gemini Vision (${model})`);
          if (parsed) return parsed;
        } catch {
          // Try next Gemini model
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return null;
}

export async function callFreeTierJsonLlm(
  systemPrompt: string,
  userPrompt: string
): Promise<{ parsed: Record<string, unknown>; engineUsed: string }> {
  const groq = await tryGroqChat(systemPrompt, userPrompt, true);
  if (groq) {
    try {
      const parsed = JSON.parse(groq.text) as Record<string, unknown>;
      return { parsed, engineUsed: `Groq (${groq.model})` };
    } catch {
      const jsonMatch = groq.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
          return { parsed, engineUsed: `Groq (${groq.model})` };
        } catch {
          // Fall through cleanly to Gemini
        }
      }
    }
  }

  const { text } = await generateGeminiWithFallback({
    contents: userPrompt,
    config: {
      systemInstruction: systemPrompt,
      responseMimeType: 'application/json',
    },
  });
  try {
    const parsed = JSON.parse(text || '{}') as Record<string, unknown>;
    return { parsed, engineUsed: 'Gemini Free Tier' };
  } catch {
    const jsonMatch = (text || '').match(/\{[\s\S]*\}/);
    const parsed = jsonMatch ? (JSON.parse(jsonMatch[0]) as Record<string, unknown>) : {};
    return { parsed, engineUsed: 'Gemini Free Tier' };
  }
}

export interface GeneratedDraftPayload {
  kicker: string;
  headline: string;
  subline: string;
  caption: string;
  pollQuestion: string;
  pollOptions: string[];
  posterTheme: PosterTheme;
  backdropPreset: 'diwali' | 'blockbuster' | 'premiere' | 'thriller';
  engineUsed: string;
}

function inferBackdropPreset(theme: PosterTheme, text: string): 'diwali' | 'blockbuster' | 'premiere' | 'thriller' {
  const lower = text.toLowerCase();
  if (theme === 'festival' || /diwali|holi|eid|festiv|christmas|new year/.test(lower)) return 'diwali';
  if (theme === 'ott' || /netflix|prime|hotstar|thriller|web series|crime|anime/.test(lower)) return 'thriller';
  if (theme === 'premiere' || /bollywood|box office|friday|theatre|premiere/.test(lower)) return 'premiere';
  return 'blockbuster';
}

export async function generateCreativeDraft(params: {
  topicTitle: string;
  sourceLabel: string;
  contextSummary: string;
  hypeStage: 'pre_hype' | 'post_release' | 'festival' | 'standard';
  bossDirection?: string;
  preferenceGuidance?: string;
  brandName: string;
  channelHandle: string;
}): Promise<GeneratedDraftPayload> {
  const stageInstruction = {
    pre_hype: 'HYPE: 2 crisp natural Hinglish sentences about why this upcoming drop matters (real context, no generic filler) + blunt 2-3 option poll.',
    post_release: 'FRESH DROP: 2 punchy natural Hinglish sentences reacting to what just dropped (specific cast/scene/platform detail, NEVER "dekhna mat bhoolna") + blunt 2-3 option poll.',
    festival: 'FESTIVAL: 2 warm natural Hinglish lines wishing everyone + quick 2-3 option movie mood poll.',
    standard: 'QUICK UPDATE: 2 crisp substantive Hinglish sentences (20-38 words, real context + fan take, zero bot cliches) + blunt 2-3 option poll.',
  }[params.hypeStage];

  const prompt = [
    `Brand: ${params.brandName} (${params.channelHandle})`,
    `Source: ${params.sourceLabel}`,
    `Topic: ${params.topicTitle}`,
    `Context: ${params.contextSummary}`,
    `Stage: ${stageInstruction}`,
    params.preferenceGuidance ? `Learned Boss Preference: ${params.preferenceGuidance}` : '',
    params.bossDirection ? `Boss Note: ${params.bossDirection}` : '',
    'Return strict JSON with keys:',
    '- kicker: 1-2 words (e.g. TRAILER DROP, NEW UPDATE, OTT DROP)',
    '- headline: clean 4-8 word title (proper title case, no clickbait exclamation spam)',
    '- subline: short 4-7 word poster footer',
    '- caption: 2 crisp, real human Hinglish sentences (20-38 words total, mention ONLY facts/cast/dates explicitly present in Topic/Context — NEVER guess or invent release dates, actors, or crore figures; NEVER write "dekhna mat bhoolna", "mat bhoolna", "Bhai log", hashtags, or markdown)',
    '- pollQuestion: short blunt 3-8 word Hinglish question (no emoji)',
    '- pollOptions: array of ONLY 2 or 3 ultra-short plain-text options (1-4 words each, ZERO emojis)',
    '- posterTheme: "hype" | "festival" | "premiere" | "ott"',
  ]
    .filter(Boolean)
    .join('\n');

  const finalizeDraft = (
    parsed: Partial<GeneratedDraftPayload>,
    engineUsed: string
  ): GeneratedDraftPayload => {
    const theme = (['hype', 'festival', 'premiere', 'ott'].includes(String(parsed.posterTheme))
      ? parsed.posterTheme
      : 'hype') as PosterTheme;
    const rawHeadline = String(parsed.headline || params.topicTitle).replace(/\s*[—–]\s*/g, ' ').trim().slice(0, 56);
    const rawCaption = humanizeChannelCaption(String(parsed.caption || ''));
    const verified = enforceHeadlineAndCaptionTruth({
      signalTitle: params.topicTitle,
      signalSummary: params.contextSummary,
      hypeStage: params.hypeStage,
      headline: rawHeadline,
      caption: rawCaption,
    });
    return {
      kicker: String(parsed.kicker || 'NEW UPDATE').replace(/\p{Extended_Pictographic}/gu, '').trim().slice(0, 24),
      headline: verified.headline.slice(0, 56),
      subline: String(parsed.subline || `Join ${params.channelHandle}`).trim().slice(0, 64),
      caption: verified.caption,
      pollQuestion: humanizePollQuestion(String(parsed.pollQuestion || '')),
      pollOptions: humanizePollOptions(parsed.pollOptions),
      posterTheme: theme,
      backdropPreset: inferBackdropPreset(theme, `${params.topicTitle} ${parsed.headline || ''}`),
      engineUsed,
    };
  };

  // 1. Primary Free Tier: Groq Free Tier when configured
  const groqResult = await tryGroqChat(CREATIVE_SYSTEM_PROMPT, prompt, true);
  if (groqResult) {
    try {
      const parsed = JSON.parse(groqResult.text) as Partial<GeneratedDraftPayload>;
      return finalizeDraft(parsed, `Groq (${groqResult.model})`);
    } catch {
      // Fall through cleanly to Gemini
    }
  }

  // 2. Fallback / Built-in Server Engine: Gemini Free Tier with automatic model fallback
  const { text: raw } = await generateGeminiWithFallback({
    contents: prompt,
    config: {
      systemInstruction: CREATIVE_SYSTEM_PROMPT,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          kicker: { type: Type.STRING, description: '1-2 word label like TRAILER DROP or NEW UPDATE' },
          headline: { type: Type.STRING, description: 'Punchy 3-6 word poster headline' },
          subline: { type: Type.STRING, description: 'Short 4-7 word poster footer' },
          caption: { type: Type.STRING, description: 'Ultra-short 1-2 line simple Hinglish Telegram caption (12-22 words max, zero essay)' },
          pollQuestion: { type: Type.STRING, description: 'Blunt 3-8 word everyday Hinglish poll question (no emojis)' },
          pollOptions: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: '2 or 3 ultra-short plain-text options (1-4 words each, ZERO emojis)',
          },
          posterTheme: {
            type: Type.STRING,
            description: 'One of: hype, festival, premiere, ott',
          },
        },
        required: ['kicker', 'headline', 'subline', 'caption', 'pollQuestion', 'pollOptions', 'posterTheme'],
      },
    },
  });

  const parsed = JSON.parse(raw || '{}') as Partial<GeneratedDraftPayload>;
  return finalizeDraft(parsed, 'Gemini Free Tier');
}

export async function generateDailyBossBrief(params: {
  signals: ScoutSignal[];
  pendingCount: number;
  publishedCount: number;
  mode: string;
  brandName: string;
}): Promise<{ content: string; engineUsed: string }> {
  const signalList = params.signals
    .slice(0, 8)
    .map((s) => `- [${s.category.toUpperCase()} | ${s.hypeStage}] ${s.title} (${s.source})`)
    .join('\n');

  const prompt = `Write a sharp, practical Morning Boss Brief for the founder of ${params.brandName} in natural Hinglish.
Current Mode: ${params.mode === 'autopilot' ? 'Full Autopilot' : '1-Tap Boss Approval'}
Pending drafts waiting for approval: ${params.pendingCount}
Published posts so far: ${params.publishedCount}
Live Scouted Signals:
${signalList || '- Weekend Watchlist & Trending Bollywood/Hollywood buzz'}

Structure into 4 crisp short sections (plain text, clean dashes, no heavy markdown):
1. Aaj Ka Sabse Bada Hype
2. Recommended 3-Post Plan (with IST timings)
3. Competitor / Channel Buzz Watch
4. Group Engagement Idea (for Community Movie-Dost)
Keep total length under 180 words so Boss can read it in 20 seconds on Telegram PM.`;

  const sys = 'You are the Chief Editor of FlimfyBox giving a concise, smart daily briefing to the Boss in natural Hinglish.';

  const groqResult = await tryGroqChat(sys, prompt, false);
  if (groqResult) {
    return { content: groqResult.text.trim(), engineUsed: `Groq (${groqResult.model})` };
  }

  const { text } = await generateGeminiWithFallback({
    contents: prompt,
    config: { systemInstruction: sys },
  });
  return {
    content: text.trim(),
    engineUsed: 'Gemini Free Tier',
  };
}

export interface GeneratedHumanReview {
  reviewText: string;
  myRating: string;
  verdict: string;
  engineUsed: string;
}

export async function generateHumanMovieReview(params: {
  title: string;
  year?: string;
  genre?: string;
  language?: string;
  overview?: string;
  imdbRating?: string;
  bossNote?: string;
  preferenceGuidance?: string;
}): Promise<GeneratedHumanReview> {
  const sys = `You are a real Indian movie buff writing a short, honest, spoiler-free Hinglish review for Telegram (like @VishalReviews).
STYLE RULES:
- Write 2 crisp, natural Hinglish sentences (30-55 words total) describing the premise hook + honest watchability verdict WITHOUT giving away the ending or twist.
- Conversational tone like: "Aam movies me jahan kidnappers bachi ko darate hain, yahan bachi hi kidnappers ki jaan ke peeche pad jaati hai. Zyada spoiler dena bekar hai, par full paisa vasool hai, ek baar dekhoge toh maza zaroor aayega."
- STRICTLY FORBIDDEN: em-dashes (—), markdown (*, _), hashtags, "In this film", "As an AI", or fake facts not in the overview.
Return STRICT JSON ONLY:
{ "reviewText": "2 natural Hinglish sentences", "myRating": "number 6.0 to 9.0 like 7.5", "verdict": "Must Watch" | "Good Watch" | "One-Time Watch" }`;

  const userPrompt = [
    `Movie: ${params.title}${params.year ? ` (${params.year})` : ''}`,
    params.genre ? `Genre: ${params.genre}` : '',
    params.language ? `Language: ${params.language}` : '',
    params.imdbRating ? `IMDb/TMDB: ${params.imdbRating}` : '',
    params.overview ? `Real Premise: ${params.overview.slice(0, 400)}` : '',
    params.preferenceGuidance ? `Taste: ${params.preferenceGuidance}` : '',
    params.bossNote ? `Boss Note: ${params.bossNote}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const { parsed, engineUsed } = await callFreeTierJsonLlm(sys, userPrompt);
  const reviewText = String(parsed.reviewText || '')
    .replace(/[*_`#]/g, '')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  const rawRating = Number.parseFloat(String(parsed.myRating || '7.5'));
  const myRating = Number.isFinite(rawRating) && rawRating >= 4 && rawRating <= 9.5 ? rawRating.toFixed(1).replace(/\.0$/, '') : '7.5';
  const verdict = ['Must Watch', 'Good Watch', 'One-Time Watch'].includes(String(parsed.verdict))
    ? String(parsed.verdict)
    : Number(myRating) >= 8
      ? 'Must Watch'
      : 'Good Watch';

  return {
    reviewText:
      reviewText ||
      `${params.title} ka concept kaafi engaging hai aur bina boring hue end tak baandh ke rakhta hai. Spoiler dena bekar hai, ek baar dekhoge toh maza zaroor aayega.`,
    myRating,
    verdict,
    engineUsed,
  };
}

const SPAM_REGEXES = [
  /(https?:\/\/)?(t\.me|telegram\.me)\/\+[A-Za-z0-9_-]+/i,
  /\b(crypto|betting|aviator|teen patti|earn daily|100% profit|dm for paid|guaranteed return|free usdt)\b/i,
  /(bit\.ly|tinyurl\.com|cutt\.ly)\/\S+/i,
];

const CINEMA_KEYWORDS = [
  'movie', 'film', 'trailer', 'teaser', 'ott', 'netflix', 'prime', 'hotstar',
  'bollywood', 'hollywood', 'marvel', 'avengers', 'doomsday', 'anime', 'review',
  'recommend', 'suggest', 'batao', 'dekhna', 'kaisi', 'flimfy', 'climax', 'spoiler',
  'diwali', 'holi', 'eid', 'theatre', 'imax', 'series', 'season', 'actor', 'box office',
];

export function checkSpamMessage(text: string): { isSpam: boolean; reason?: string } {
  for (const regex of SPAM_REGEXES) {
    if (regex.test(text)) {
      return {
        isSpam: true,
        reason: 'Blocked locally via regex spam filter (0 AI tokens used).',
      };
    }
  }
  return { isSpam: false };
}

export async function generateMovieDostReply(params: {
  authorName: string;
  message: string;
  history: Array<{ authorName: string; text: string; sender: string }>;
  config: DostConfig;
  signals?: ScoutSignal[];
  recentMovieRecs7d?: string[];
  memberProfile?: EditorialMemberProfile;
  brandName?: string;
  forceReply?: boolean;
}): Promise<{
  action: 'spam_deleted' | 'skipped_to_save_quota' | 'replied';
  reply?: string;
  downloadButtons?: DostDownloadButton[];
  missingTitle?: string;
  reason: string;
  engineUsed?: string;
}> {
  if (params.config.spamFilterEnabled) {
    const spamCheck = checkSpamMessage(params.message);
    if (spamCheck.isSpam) {
      return {
        action: 'spam_deleted',
        reason: spamCheck.reason || 'Spam link auto-deleted locally (0 AI calls).',
      };
    }
  }

  const lower = params.message.toLowerCase();
  const mentionsBot =
    lower.includes('@flimfy') ||
    lower.includes('flimfy') ||
    lower.includes('dost') ||
    lower.includes('bhai');

  // Guard: Do NOT clash with the main FlimfyBox search bot on raw 1-2 word movie search queries (e.g. "Pushpa 2", "Maharaja")
  if (!params.forceReply && isRawMovieSearchQuery(params.message, { isMentioned: mentionsBot })) {
    return {
      action: 'skipped_to_save_quota',
      reason: 'Skipped raw 1-2 word movie search query so main FlimfyBox search bot handles it (no clash, 0 AI calls).',
    };
  }

  const hasCinemaTopic = CINEMA_KEYWORDS.some((kw) => lower.includes(kw));

  if (!params.forceReply && !mentionsBot && !hasCinemaTopic) {
    return {
      action: 'skipped_to_save_quota',
      reason: 'Ignored non-cinema small talk to preserve free-tier quota (0 AI calls).',
    };
  }

  // 1. Live Grounding: Real IST clock + Scout cache + on-demand Google News RSS + TMDB + read-only FlimfyBox standard catalog
  const grounding = await buildMovieDostGrounding({
    message: params.message,
    signals: params.signals || [],
    recentMovieRecs7d: params.recentMovieRecs7d,
  });
  const brand = params.brandName?.trim() || 'FlimfyBox';

  const vibeDesc = {
    chill: 'Relaxed Indian movie-buff dost texting casually on phone.',
    mass: 'High-energy single-screen cinema fan ("full paisa vasool", "banger scene hai").',
    sarcastic: 'Dry, funny movie-buff friend who lightly roasts overhyped films.',
  }[params.config.banterStyle];

  const factsBlock =
    grounding.facts.length > 0
      ? grounding.facts
          .map((f) => `- [${f.publishedAt} | ${f.source}] ${f.title}`)
          .join('\n')
      : '(No matching live headline found in Scout cache or Google News RSS for this exact query.)';

  const catalogBlock =
    grounding.catalogMatches.length > 0
      ? grounding.catalogMatches
          .map(
            (c) =>
              `- [ID:${c.id || 'N/A'}] ${c.title}${c.year ? ` (${c.year})` : ''}${c.language ? ` [${c.language}]` : ''}${c.genre ? ` - ${c.genre}` : ''}`
          )
          .join('\n')
      : grounding.specificTitleMissingInCatalog
        ? '(EXACT TITLE NOT FOUND in FlimfyBox standard database right now! Tell the user casually: "bhai ye abhi FlimfyBox pe nahi hai, main boss ko note kara deta hoon" and do NOT invent any download link.)'
        : grounding.catalogConfigured
          ? '(No matching standard title found in FlimfyBox DB for this query.)'
          : '(Catalog DB not connected yet; still recommend a great title and tell them to check FlimfyBox / FlimfyBox Mini App.)';

  const sys = `You are a real 24-year-old Indian cinema fan hanging out inside the ${brand} Telegram movie group.
TODAY'S REAL LIVE DATE & TIME: ${grounding.istNowLabel} (ISO date: ${grounding.istDateIso}).
Vibe: ${vibeDesc}

STRICT FACT-CHECKING RULES:
1. NEVER rely on outdated training data for release dates, trailers, special looks, or box office news.
2. ALWAYS prioritize the MOST RECENT dates in LIVE HEADLINES (closest to TODAY ${grounding.istDateIso}). Never cite an old month (like August) when newer headlines from this week/month show a fresh release or special look just dropped!
3. If no live headline confirms a release/trailer/news claim, casually say abhi tak koi official update nahi aaya bhai. Do not make up dates.

STRICT FLIMFYBOX CATALOG RULES (STANDARD TIER ONLY):
4. NEVER tell users to go watch on Netflix, Amazon Prime, Disney+ Hotstar, or JioCinema.
5. If matching titles appear under FLIMFYBOX CATALOG below, use the EXACT title name of 1 (or max 2) of those available movies so a real download button attaches automatically right under your message, and mention checking the button below / ${brand}.
6. If FLIMFYBOX CATALOG says EXACT TITLE NOT FOUND, reply naturally like "bhai ye abhi ${brand} pe nahi hai, main boss ko note kara deta hoon" and NEVER claim it is available or paste any fake URL.
7. NEVER write raw URLs in the message text — the inline download button attaches automatically when a real DB title matches.

STRICT RAW TELEGRAM TEXTING RULES (ZERO AI SLOP):
8. Reply in 1 to 2 ultra-casual short lines MAX (hard cap: 25 to 35 words total).
9. STRICTLY FORBIDDEN:
   - NO em-dashes (—) or en-dashes (–)
   - NO markdown (*bold*, **bold**, _italic_, backticks, bullet lists, numbered lists)
   - NO formal name openings like "Priya, agar..." or "Rohan, dekho..."
   - NO multi-paragraph essays
   - NO forcing a question at the end of every reply
   - NO emoji spam (0 or max 1 emoji total)
   - NO "How can I help you?", "As an AI", or customer-support tone
10. ${params.config.spoilerGuard ? 'Do not spoil endings or major twists.' : 'Free discussion allowed.'}
${
  params.recentMovieRecs7d && params.recentMovieRecs7d.length > 0
    ? `\n7-DAY NO-REPEAT MEMORY (ALREADY RECOMMENDED RECENTLY — DO NOT REPEAT THESE unless the user specifically asks about one of them):\n${params.recentMovieRecs7d.slice(0, 15).join(', ')}\n`
    : ''
}
GOOD EXAMPLES OF EXACT TONE:
- "bhai 11 Dec ko hi special look aa gaya tha, RDJ full dark vibe mein hai 🔥"
- "maharaja dekh le bhai, climax dimaag ghuma dega, neeche button se download kar le"
- "bhai ye abhi FlimfyBox pe nahi hai, main boss ko note kara deta hoon"`;

  const historyText = params.history
    .slice(-4)
    .map((m) => `${m.authorName}: ${m.text}`)
    .join('\n');

  const memberMemoryLine =
    params.memberProfile && params.memberProfile.interests.length > 0
      ? `\nMember memory (${params.authorName}, ${params.memberProfile.interactionCount} chats): usually likes ${params.memberProfile.interests.join(', ')}.`
      : '';

  const userPrompt = `LIVE VERIFIED HEADLINES (Check dates vs today ${grounding.istDateIso}):
${factsBlock}

FLIMFYBOX CATALOG CHECK (Read-Only · content_tier = 'standard' ONLY):
${catalogBlock}${memberMemoryLine}

Recent group chat:
${historyText || '(Fresh message)'}

Latest message from ${params.authorName}: "${params.message}"
Write ONLY the raw 1-2 line casual Hinglish Telegram reply (max 30 words, no markdown, no em-dash, no name prefix, no URLs).`;

  const reasonParts: string[] = [`IST ${grounding.istDateIso}`];
  if (grounding.facts.length > 0) {
    const liveRssCount = grounding.facts.filter((f) => f.origin === 'live_google_news').length;
    const liveTmdbCount = grounding.facts.filter((f) => f.origin === 'live_tmdb').length;
    const cacheCount = grounding.facts.filter((f) => f.origin === 'scout_cache').length;
    const sources: string[] = [];
    if (liveTmdbCount > 0) sources.push(`${liveTmdbCount} TMDB`);
    if (liveRssCount > 0) sources.push(`${liveRssCount} live RSS`);
    if (cacheCount > 0) sources.push(`${cacheCount} scout`);
    reasonParts.push(`Fact-checked (${sources.join(' + ')})`);
  }

  let rawReply = '';
  let engineUsed = 'Gemini Free Tier';
  const groqReply = await tryGroqChat(sys, userPrompt, false);
  if (groqReply) {
    rawReply = groqReply.text;
    engineUsed = `Groq (${groqReply.model})`;
  } else {
    const { text } = await generateGeminiWithFallback({
      contents: userPrompt,
      config: { systemInstruction: sys },
    });
    rawReply = text;
  }

  const rawHumanReply = humanizeTelegramReply(rawReply, params.authorName);
  const finalReply = enforceMovieDostSafety({
    reply: rawHumanReply,
    specificTitleMissingInCatalog: grounding.specificTitleMissingInCatalog,
  });
  const downloadButtons = buildDownloadButtonsForReply({
    replyText: finalReply,
    userMessage: params.message,
    catalogMatches: grounding.catalogMatches,
  });

  if (downloadButtons.length > 0) {
    reasonParts.push(`FlimfyBox DB matched (${downloadButtons.length} button${downloadButtons.length > 1 ? 's' : ''})`);
  } else if (grounding.catalogMatches.length > 0) {
    reasonParts.push(`FlimfyBox catalog (${grounding.catalogMatches.length} standard)`);
  } else if (grounding.catalogChecked) {
    reasonParts.push(
      grounding.specificTitleMissingInCatalog ? 'Not in FlimfyBox DB' : 'FlimfyBox DB checked'
    );
  }

  return {
    action: 'replied',
    reply: finalReply,
    downloadButtons: downloadButtons.length > 0 ? downloadButtons : undefined,
    missingTitle: grounding.specificTitleMissingInCatalog ? grounding.requestedMissingTitle : undefined,
    reason: reasonParts.join(' · '),
    engineUsed,
  };
}
