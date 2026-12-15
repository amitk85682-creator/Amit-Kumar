import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeImageWithFreeVision,
  generateCreativeDraft,
  generateHumanMovieReview,
} from './ai.ts';
import {
  buildOfficialFlimfyBoxButtons,
  cleanOneLineHinglishHook,
  FLIMFYBOX_CHANNEL_URL,
  formatCinemaMinimalHtml,
  formatCleanMovieReviewHtml,
} from './cinemaMinimal.ts';
import { lookupRichMovieInFlimfyBoxDb, type RichDbMovie } from './dostGrounding.ts';
import {
  buildPreferenceGuidanceForDraft,
  maybeSendGroupBridgeTeaser,
  recordBossFeedback,
  recordMemory7d,
} from './memoryBridge.ts';
import { researchMovieFacts, resolveVisualBackdropForTopic } from './scout.ts';
import { loadWorkspace, saveWorkspace } from './store.ts';

const DATA_DIR = path.resolve(process.cwd(), '.flimfybox-data');
const STUDIO_FILE = path.join(DATA_DIR, 'boss-pm-studio.json');
const PENDING_MEDIA_TTL_MS = 3 * 60 * 1000; // 3 minutes window for follow-up context after forwarded media

const DB_CHECK_INTENT_RE =
  /\b(db\s*me(?:in)?|database\s*me(?:in)?|db\s+check|check\s+kar(?:o|na)?|flimfybox\s*(?:db|pe|par)\s*(?:hai|check)|hai\s+ya\s+nahi|available\s+hai\s+kya|db\s+mein\s+hai|mil\s+jayegi\s+kya)\b/i;

export const RESEARCH_OR_QUESTION_RE =
  /\b(research|kya khayal|kaisi hai|kaisa hai|batao|bata|details|info|cast|director|release date|kab aayegi|kab aayi|plot|story)\b|\?/i;

function escapeHtmlBasic(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function fetchGoogleNewsBrief(rawQuery: string): Promise<Array<{ title: string; link: string }>> {
  const clean = rawQuery
    .replace(/\b(research|karo|ke bare me|ke baare me|kya khayal hai|kaisi hai|kaisa hai|batao|details|info|please|bro)\b/gi, ' ')
    .replace(/[?!.,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean.length < 2) return [];
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(clean + ' movie')}&hl=en-IN&gl=IN&ceid=IN:en`;
    const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: Array<{ title: string; link: string }> = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRegex.exec(xml)) !== null && items.length < 2) {
      const block = m[1];
      const title = (block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i)?.[1] ||
        block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ||
        '').trim();
      const link = (block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '').trim();
      if (title && link) items.push({ title, link });
    }
    return items;
  } catch {
    return [];
  }
}

export interface BossPmStudioPost {
  postId: string;
  kind: 'db_movie' | 'media' | 'raw_text' | 'text_post';
  isRaw: boolean;
  bossPrompt: string;
  headline: string;
  caption: string;
  parseMode?: 'HTML';
  mediaType?: 'photo' | 'video' | 'animation' | 'document';
  mediaFileId?: string;
  mediaFilename?: string;
  posterUrl?: string;
  downloadLabel?: string;
  downloadUrl?: string;
  movie?: RichDbMovie;
}

interface PendingMediaEntry {
  mediaType: 'photo' | 'video' | 'animation' | 'document';
  mediaFileId: string;
  mediaFilename?: string;
  visionSummary?: string;
  visionTitle?: string;
  receivedAtMs: number;
}

interface BossPmStudioStore {
  posts: Record<string, BossPmStudioPost>;
  pendingMediaByAdmin: Record<string, PendingMediaEntry>;
}

function loadStudioStore(): BossPmStudioStore {
  // Prefer restart-safe WorkspaceState (synced to PostgreSQL ai_media_team_state)
  try {
    const ws = loadWorkspace();
    const pgStudio = ws.bossStudioState;
    if (
      pgStudio &&
      (Object.keys(pgStudio.posts || {}).length > 0 ||
        Object.keys(pgStudio.pendingMediaByAdmin || {}).length > 0)
    ) {
      return {
        posts: (pgStudio.posts || {}) as unknown as Record<string, BossPmStudioPost>,
        pendingMediaByAdmin: pgStudio.pendingMediaByAdmin || {},
      };
    }
  } catch {
    // Fall back to local file below
  }

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STUDIO_FILE)) {
    return { posts: {}, pendingMediaByAdmin: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STUDIO_FILE, 'utf-8')) as Partial<BossPmStudioStore>;
    return {
      posts: parsed.posts && typeof parsed.posts === 'object' ? parsed.posts : {},
      pendingMediaByAdmin:
        parsed.pendingMediaByAdmin && typeof parsed.pendingMediaByAdmin === 'object'
          ? parsed.pendingMediaByAdmin
          : {},
    };
  } catch {
    return { posts: {}, pendingMediaByAdmin: {} };
  }
}

function saveStudioStore(store: BossPmStudioStore): void {
  // Keep latest 50 posts
  const keys = Object.keys(store.posts);
  if (keys.length > 50) {
    for (const oldKey of keys.slice(0, keys.length - 50)) {
      delete store.posts[oldKey];
    }
  }

  // Persist into WorkspaceState (PostgreSQL restart-safe) + local JSON mirror
  try {
    const ws = loadWorkspace();
    ws.bossStudioState = {
      posts: store.posts as unknown as Record<string, Record<string, unknown>>,
      pendingMediaByAdmin: store.pendingMediaByAdmin,
    };
    saveWorkspace(ws);
  } catch {
    // Non-fatal
  }

  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(STUDIO_FILE, JSON.stringify(store, null, 2), 'utf-8');
  } catch {
    // Non-fatal on ephemeral / read-only disks
  }
}

async function tgApi(
  token: string,
  method: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; result?: Record<string, unknown>; description?: string }> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as { ok: boolean; result?: Record<string, unknown>; description?: string };
  } catch {
    return { ok: false, description: text };
  }
}

export async function fetchTelegramPhotoBase64(
  token: string,
  fileId: string
): Promise<{ base64: string; mimeType: string } | null> {
  try {
    const fileInfo = await tgApi(token, 'getFile', { file_id: fileId });
    const filePath = String(fileInfo.result?.file_path || '').trim();
    if (!fileInfo.ok || !filePath || filePath.includes('..')) return null;

    const dlUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
    const res = await fetch(dlUrl, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < 128 || arr.byteLength > 4 * 1024 * 1024) return null;

    const lower = filePath.toLowerCase();
    const mimeType = lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
    return { base64: Buffer.from(arr).toString('base64'), mimeType };
  } catch {
    return null;
  }
}

async function tgSendPhotoUrlOrBytes(params: {
  token: string;
  chatId: string;
  posterUrl?: string;
  caption: string;
  parseMode?: 'HTML';
  replyMarkup?: Record<string, unknown>;
}): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  if (params.posterUrl && /^https?:\/\//i.test(params.posterUrl)) {
    // Download raw original poster bytes cleanly first so Telegram never fails on slow third-party hosts
    try {
      const imgRes = await fetch(params.posterUrl, {
        headers: { 'User-Agent': 'FlimfyBoxBot/1.0' },
        signal: AbortSignal.timeout(10000),
      });
      if (imgRes.ok) {
        const arr = new Uint8Array(await imgRes.arrayBuffer());
        if (arr.byteLength > 800) {
          const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
          const ext = contentType.includes('png') ? 'png' : 'jpg';
          const form = new FormData();
          form.append('chat_id', params.chatId);
          form.append('caption', params.caption.slice(0, 1024));
          if (params.parseMode) {
            form.append('parse_mode', params.parseMode);
          }
          if (params.replyMarkup) {
            form.append('reply_markup', JSON.stringify(params.replyMarkup));
          }
          form.append('photo', new Blob([arr], { type: contentType }), `poster.${ext}`);
          const upRes = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(20000),
          });
          const upJson = (await upRes.json()) as {
            ok?: boolean;
            result?: { message_id?: number };
            description?: string;
          };
          if (upJson.ok) {
            return { ok: true, messageId: upJson.result?.message_id };
          }
        }
      }
    } catch {
      // Fall through to URL or message fallback
    }

    const direct = await tgApi(params.token, 'sendPhoto', {
      chat_id: params.chatId,
      photo: params.posterUrl,
      caption: params.caption.slice(0, 1024),
      ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
      ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
    });
    if (direct.ok) {
      return { ok: true, messageId: Number(direct.result?.message_id || 0) || undefined };
    }
  }

  const msgRes = await tgApi(params.token, 'sendMessage', {
    chat_id: params.chatId,
    text: params.caption.slice(0, 4096),
    ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
    ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
  });
  return {
    ok: msgRes.ok,
    messageId: Number(msgRes.result?.message_id || 0) || undefined,
    description: msgRes.description,
  };
}

function buildStudioKeyboard(postId: string, rewriteLabel: string, allowRewrite = true) {
  const row0 = [{ text: '🚀 Post to Channel + Group', callback_data: `boss_post:both:${postId}` }];
  const row1 = [
    { text: '📢 Post to Channel', callback_data: `boss_post:channel:${postId}` },
    { text: '💬 Post to Group', callback_data: `boss_post:group:${postId}` },
  ];
  const row2 = allowRewrite
    ? [
        { text: rewriteLabel, callback_data: `boss_post:rewrite:${postId}` },
        { text: '❌ Cancel', callback_data: `boss_post:cancel:${postId}` },
      ]
    : [{ text: '❌ Cancel', callback_data: `boss_post:cancel:${postId}` }];
  return { inline_keyboard: [row0, row1, row2] };
}

function buildDbMoviePreviewKeyboard(postId: string, watchUrl: string) {
  return {
    inline_keyboard: [
      [{ text: '📤 Click Here To Download 📤', url: watchUrl }],
      [{ text: 'Join Channel', url: FLIMFYBOX_CHANNEL_URL }],
      [{ text: '🚀 Post to Channel + Group', callback_data: `boss_post:both:${postId}` }],
      [
        { text: '📢 Post to Channel', callback_data: `boss_post:channel:${postId}` },
        { text: '💬 Post to Group', callback_data: `boss_post:group:${postId}` },
      ],
      [
        { text: '🔄 Rewrite', callback_data: `boss_post:rewrite:${postId}` },
        { text: '❌ Cancel', callback_data: `boss_post:cancel:${postId}` },
      ],
    ],
  };
}

function extractDbMovieTitle(text: string): string {
  const quoted = text.match(/["'“”]([^"'“”]{2,80})["'“”]/);
  if (quoted?.[1]) return quoted[1].trim();

  const beforeClause = text.split(
    /\b(?:ko\s+)?(?:db|database|flimfybox)\b|\bcheck\s+kar|\bhai\s+ya\s+nahi|\bavailable\s+hai/i
  )[0];
  const cleaned = (beforeClause || '')
    .replace(/^(?:bhai|boss|yaar|please|pls|plz|zara|ek\s+bar|ek\s+baar|check\s+karo|dekhna|dekho)\s+/i, '')
    .replace(/^[\s,:-?]+|[\s,:-?]+$/g, '')
    .trim();
  return cleaned || text.slice(0, 60).trim();
}

async function sendBossStudioPost(params: {
  token: string;
  chatId: string;
  post: BossPmStudioPost;
  captionOverride?: string;
  replyMarkup?: Record<string, unknown>;
}): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  const caption = params.captionOverride ?? params.post.caption;
  const markup =
    params.replyMarkup ??
    (params.post.kind === 'db_movie' && params.post.downloadUrl
      ? buildOfficialFlimfyBoxButtons(params.post.downloadUrl)
      : params.post.downloadUrl && params.post.downloadLabel
        ? { inline_keyboard: [[{ text: params.post.downloadLabel, url: params.post.downloadUrl }]] }
        : undefined);

  if (params.post.kind === 'media' && params.post.mediaFileId) {
    const methodMap = {
      photo: { method: 'sendPhoto', field: 'photo' },
      video: { method: 'sendVideo', field: 'video' },
      animation: { method: 'sendAnimation', field: 'animation' },
      document: { method: 'sendDocument', field: 'document' },
    } as const;
    const spec = methodMap[params.post.mediaType || 'photo'];
    const res = await tgApi(params.token, spec.method, {
      chat_id: params.chatId,
      [spec.field]: params.post.mediaFileId,
      caption: caption.slice(0, 1024),
      ...(params.post.parseMode ? { parse_mode: params.post.parseMode } : {}),
      ...(markup ? { reply_markup: markup } : {}),
    });
    return {
      ok: res.ok,
      messageId: Number(res.result?.message_id || 0) || undefined,
      description: res.description,
    };
  }

  if (params.post.kind === 'db_movie') {
    return tgSendPhotoUrlOrBytes({
      token: params.token,
      chatId: params.chatId,
      posterUrl: params.post.posterUrl,
      caption,
      parseMode: params.post.parseMode ?? 'HTML',
      replyMarkup: markup,
    });
  }

  const res = await tgApi(params.token, 'sendMessage', {
    chat_id: params.chatId,
    text: caption.slice(0, 4096),
    ...(params.post.parseMode ? { parse_mode: params.post.parseMode } : {}),
    ...(markup ? { reply_markup: markup } : {}),
  });
  return {
    ok: res.ok,
    messageId: Number(res.result?.message_id || 0) || undefined,
    description: res.description,
  };
}

export interface TelegramMessagePayload {
  message_id: number;
  chat?: { id: number; type?: string };
  from?: { id: number; is_bot?: boolean };
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string }>;
  video?: { file_id: string; file_name?: string };
  animation?: { file_id: string; file_name?: string };
  document?: { file_id: string; file_name?: string };
}

const REVIEW_INTENT_RE = /\b(review\s+(?:post|bana|banado|banao|likh|likho)|ka\s+review|ki\s+review)\b/i;

export async function handleBossReviewRequest(params: {
  token: string;
  adminId: string;
  chatId: string;
  rawQuery: string;
}): Promise<{ handled: boolean; postId?: string }> {
  const cleanedQuery = params.rawQuery
    .replace(/^\/review\s*/i, '')
    .replace(/\b(ka|ki|ke|movie|film|review|post|bana|banado|banao|likh|likho|karo|do|de|please|sirf)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanedQuery) {
    await tgApi(params.token, 'sendMessage', {
      chat_id: params.chatId,
      text: 'Usage: /review Abigail (ya likho "Abigail ka review post bana do")',
    });
    return { handled: true };
  }

  const state = loadWorkspace();
  const store = loadStudioStore();
  const movie = await lookupRichMovieInFlimfyBoxDb(cleanedQuery);
  const title = movie?.title || cleanedQuery;
  const review = await generateHumanMovieReview({
    title,
    year: movie?.year,
    genre: movie?.genre,
    language: movie?.language,
    overview: movie?.overview,
    imdbRating: movie?.rating,
    preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
  });

  const captionHtml = formatCleanMovieReviewHtml({
    id: movie?.id,
    title,
    year: movie?.year,
    genre: movie?.genre,
    reviewText: review.reviewText,
    myRating: review.myRating,
    verdict: review.verdict,
    imdbRating: movie?.rating,
  });

  const posterUrl =
    movie?.posterUrl || (await resolveVisualBackdropForTopic({ title }));

  const postId = crypto.randomBytes(5).toString('hex');
  const post: BossPmStudioPost = {
    postId,
    kind: movie ? 'db_movie' : 'text_post',
    isRaw: false,
    bossPrompt: params.rawQuery,
    headline: `${title}${movie?.year ? ` (${movie.year})` : ''} Review`,
    caption: captionHtml,
    parseMode: 'HTML',
    posterUrl,
    downloadLabel: movie ? '📤 Click Here To Download 📤' : undefined,
    downloadUrl: movie?.watchUrl,
    movie: movie || undefined,
  };
  store.posts[postId] = post;
  saveStudioStore(store);

  await sendBossStudioPost({
    token: params.token,
    chatId: params.chatId,
    post,
    captionOverride: captionHtml,
    replyMarkup: movie?.watchUrl
      ? buildDbMoviePreviewKeyboard(postId, movie.watchUrl)
      : buildStudioKeyboard(postId, '🔄 Rewrite', true),
  });
  return { handled: true, postId };
}

export async function handleBossPmTextMessage(params: {
  token: string;
  adminId: string;
  chatId: string;
  text: string;
}): Promise<{ handled: boolean; kind: string; detail?: Record<string, unknown> }> {
  const promptText = params.text.trim();
  if (!promptText) return { handled: false, kind: 'empty' };

  const store = loadStudioStore();
  const state = loadWorkspace();

  // /raw <text>
  if (/^\/raw(\s+|$)/i.test(promptText)) {
    const rawText = promptText.replace(/^\/raw\s*/i, '').trim();
    if (!rawText) {
      await tgApi(params.token, 'sendMessage', {
        chat_id: params.chatId,
        text: 'Usage: /raw <your exact post text>',
      });
      return { handled: true, kind: 'raw_help' };
    }
    const postId = crypto.randomBytes(5).toString('hex');
    const post: BossPmStudioPost = {
      postId,
      kind: 'raw_text',
      isRaw: true,
      bossPrompt: rawText,
      headline: rawText.slice(0, 60),
      caption: rawText,
    };
    store.posts[postId] = post;
    saveStudioStore(store);
    await sendBossStudioPost({
      token: params.token,
      chatId: params.chatId,
      post,
      captionOverride: `📝 RAW PREVIEW:\n\n${rawText}`,
      replyMarkup: buildStudioKeyboard(postId, '🔄 Rewrite', false),
    });
    return { handled: true, kind: 'raw_text', detail: { postId } };
  }

  // Ignore other slash commands handled elsewhere
  if (promptText.startsWith('/')) {
    return { handled: false, kind: 'command' };
  }

  // 1. Check if Admin sent/forwarded media within the last 3 minutes waiting for context text
  const pending = store.pendingMediaByAdmin[params.adminId];
  if (pending) {
    delete store.pendingMediaByAdmin[params.adminId];
    saveStudioStore(store);
    if (Date.now() - pending.receivedAtMs <= PENDING_MEDIA_TTL_MS && pending.mediaFileId) {
      const effectiveTopic =
        /^(auto|post|bana|banado|banao|caption|kar|ok|yes)$/i.test(promptText) && pending.visionTitle
          ? pending.visionTitle
          : promptText.slice(0, 80);
      const visionContext = pending.visionSummary
        ? ` Vision analysis of image: ${pending.visionSummary}.`
        : '';
      const draft = await generateCreativeDraft({
        topicTitle: effectiveTopic,
        sourceLabel: `Boss ${pending.mediaType}`,
        contextSummary: `Admin forwarded a ${pending.mediaType}${pending.mediaFilename ? ` (${pending.mediaFilename})` : ''} with instruction: ${promptText}.${visionContext} Never mention AI.`,
        hypeStage: 'standard',
        bossDirection: `Write a natural, punchy 1-2 line Hinglish Telegram caption for this ${pending.mediaType} based strictly on the admin context and visible poster details. Never mention AI.`,
        preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
        brandName: state.brandName,
        channelHandle: state.channelHandle,
      });

      const postId = crypto.randomBytes(5).toString('hex');
      const post: BossPmStudioPost = {
        postId,
        kind: 'media',
        isRaw: false,
        bossPrompt: promptText,
        headline: draft.headline,
        caption: draft.caption,
        mediaType: pending.mediaType,
        mediaFileId: pending.mediaFileId,
        mediaFilename: pending.mediaFilename,
      };
      store.posts[postId] = post;
      saveStudioStore(store);

      const sent = await sendBossStudioPost({
        token: params.token,
        chatId: params.chatId,
        post,
        captionOverride: post.caption,
        replyMarkup: buildStudioKeyboard(postId, '🔄 Rewrite Funnier', true),
      });
      return { handled: true, kind: 'media_followup', detail: { postId, sent } };
    }
  }

  // 2. Clean Minimal Movie Review Mode (/review or "... ka review bana")
  if (REVIEW_INTENT_RE.test(promptText)) {
    const rev = await handleBossReviewRequest({
      token: params.token,
      adminId: params.adminId,
      chatId: params.chatId,
      rawQuery: promptText,
    });
    return { handled: rev.handled, kind: 'movie_review', detail: { postId: rev.postId } };
  }

  // 3. Natural Hinglish DB Check + Movie Post
  if (DB_CHECK_INTENT_RE.test(promptText)) {
    const titleQuery = extractDbMovieTitle(promptText);
    const movie = await lookupRichMovieInFlimfyBoxDb(titleQuery);
    if (!movie) {
      await tgApi(params.token, 'sendMessage', {
        chat_id: params.chatId,
        text: `Boss, '${titleQuery}' abhi FlimfyBox DB mein nahi mili.`,
      });
      return { handled: true, kind: 'db_not_found', detail: { titleQuery } };
    }

    const metaContext = [
      `Title: ${movie.title}`,
      movie.year ? `Year: ${movie.year}` : '',
      movie.rating ? `Rating: ${movie.rating}` : '',
      movie.genre ? `Genre: ${movie.genre}` : '',
      movie.language ? `Language: ${movie.language}` : '',
      movie.overview ? `Plot: ${movie.overview}` : '',
    ]
      .filter(Boolean)
      .join(' | ');

    const draft = await generateCreativeDraft({
      topicTitle: movie.title,
      sourceLabel: 'FlimfyBox DB',
      contextSummary: metaContext,
      hypeStage: 'post_release',
      bossDirection:
        'Write ONE punchy human Hinglish 1-line movie hook (max 12-16 words, ZERO em-dashes, ZERO markdown, ZERO URLs, no quotes) to sit inside the Cinema Minimal quote block.',
      brandName: state.brandName,
      channelHandle: state.channelHandle,
    });

    const hook = cleanOneLineHinglishHook(draft.caption, movie.title);
    const fullCaption = formatCinemaMinimalHtml(movie, hook);
    const postId = crypto.randomBytes(5).toString('hex');
    const post: BossPmStudioPost = {
      postId,
      kind: 'db_movie',
      isRaw: false,
      bossPrompt: promptText,
      headline: movie.title,
      caption: fullCaption,
      parseMode: 'HTML',
      posterUrl: movie.posterUrl,
      downloadLabel: '📤 Click Here To Download 📤',
      downloadUrl: movie.watchUrl,
      movie,
    };
    store.posts[postId] = post;
    saveStudioStore(store);

    const sent = await sendBossStudioPost({
      token: params.token,
      chatId: params.chatId,
      post,
      captionOverride: fullCaption,
      replyMarkup: buildDbMoviePreviewKeyboard(postId, movie.watchUrl),
    });

    return {
      handled: true,
      kind: 'db_movie_found',
      detail: {
        postId,
        movie: {
          id: movie.id,
          title: movie.title,
          year: movie.year,
          rating: movie.rating,
          qualities: movie.qualities,
          posterUrl: movie.posterUrl,
          watchUrl: movie.watchUrl,
        },
        caption: fullCaption,
        sent,
      },
    };
  }

  // 2.5 Research / Question Intent -> Live TMDB + FlimfyBox DB + Google News Brief (no hallucination)
  if (RESEARCH_OR_QUESTION_RE.test(promptText)) {
    const [facts, dbMovie, newsHits] = await Promise.all([
      researchMovieFacts(promptText),
      lookupRichMovieInFlimfyBoxDb(promptText),
      fetchGoogleNewsBrief(promptText),
    ]);

    if (!facts && !dbMovie && newsHits.length === 0) {
      await tgApi(params.token, 'sendMessage', {
        chat_id: params.chatId,
        text: `🔍 <b>Research Result:</b>\n"${escapeHtmlBasic(promptText)}" ke liye TMDB, FlimfyBox DB ya Google News par koi verified match nahi mila.\n\n💡 Exact movie name + year likh kar try karein (e.g. <code>Abigail 2024 research karo</code>).`,
        parse_mode: 'HTML',
      });
      return { handled: true, kind: 'research_brief', detail: { found: false } };
    }

    const lines: string[] = ['🔍 <b>Verified Movie Research Brief</b>'];
    if (facts) {
      const yr = facts.year ? ` (${escapeHtmlBasic(facts.year)})` : '';
      lines.push(`\n🎬 <b>${escapeHtmlBasic(facts.title)}${yr}</b>`);
      if (facts.releaseDate) lines.push(`📅 <b>Release Date:</b> ${escapeHtmlBasic(facts.releaseDate)}`);
      if (facts.director) lines.push(`🎥 <b>Director:</b> ${escapeHtmlBasic(facts.director)}`);
      if (facts.cast && facts.cast.length > 0) {
        lines.push(`🎭 <b>Cast:</b> ${escapeHtmlBasic(facts.cast.join(', '))}`);
      }
      if (facts.genres) lines.push(`🏷️ <b>Genre:</b> ${escapeHtmlBasic(facts.genres)}`);
      if (facts.rating) lines.push(`⭐ <b>TMDB Rating:</b> ${escapeHtmlBasic(facts.rating)}`);
      if (facts.overview) {
        const shortPlot = facts.overview.length > 320 ? `${facts.overview.slice(0, 317)}...` : facts.overview;
        lines.push(`\n📖 <b>Plot:</b> ${escapeHtmlBasic(shortPlot)}`);
      }
      if (facts.tmdbUrl) {
        lines.push(`🔗 <a href="${escapeHtmlBasic(facts.tmdbUrl)}">TMDB Official Page</a>`);
      }
    }

    if (dbMovie) {
      const qual = dbMovie.qualities?.length ? dbMovie.qualities.join(', ') : 'HD';
      const dbLink = dbMovie.watchUrl ? ` — <a href="${escapeHtmlBasic(dbMovie.watchUrl)}">Open</a>` : '';
      lines.push(`\n📦 <b>FlimfyBox DB:</b> ✅ Available (${escapeHtmlBasic(qual)})${dbLink}`);
    } else {
      lines.push(`\n📦 <b>FlimfyBox DB:</b> ❌ Abhi DB mein nahi hai`);
    }

    if (newsHits.length > 0) {
      lines.push(`\n📰 <b>Google News:</b>`);
      for (const item of newsHits) {
        lines.push(`• <a href="${escapeHtmlBasic(item.link)}">${escapeHtmlBasic(item.title)}</a>`);
      }
    }

    const suggestedTitle = facts?.title
      ? `${facts.title}${facts.year ? ` ${facts.year}` : ''}`
      : dbMovie?.title || promptText.slice(0, 40);
    lines.push(`\n💡 Option 1 Review post banane ke liye likhein:\n<code>/review ${escapeHtmlBasic(suggestedTitle)}</code>`);

    await tgApi(params.token, 'sendMessage', {
      chat_id: params.chatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    return {
      handled: true,
      kind: 'research_brief',
      detail: { found: true, title: facts?.title || dbMovie?.title || null },
    };
  }

  // 3. General Free-form Boss PM Idea (fact-grounded with TMDB when matched)
  const researchedFacts = await researchMovieFacts(promptText);
  const enrichedContext = researchedFacts
    ? `${promptText}\n\n[VERIFIED TMDB FACTS — DO NOT INVENT DATES/DIRECTORS]\nTitle: ${researchedFacts.title} (${researchedFacts.year || 'TBA'})\nRelease Date: ${researchedFacts.releaseDate || 'TBA'}\nDirector: ${researchedFacts.director || 'Unknown'}\nCast: ${researchedFacts.cast?.join(', ') || 'Unknown'}\nRating: ${researchedFacts.rating || 'N/A'}\nOverview: ${researchedFacts.overview || ''}`
    : promptText;

  const draft = await generateCreativeDraft({
    topicTitle: researchedFacts ? `${researchedFacts.title}${researchedFacts.year ? ` (${researchedFacts.year})` : ''}` : promptText.slice(0, 80),
    sourceLabel: researchedFacts ? 'Boss PM Idea (TMDB Grounded)' : 'Boss PM Idea',
    contextSummary: enrichedContext,
    hypeStage: 'standard',
    bossDirection:
      'Write a natural 1-2 line Hinglish Telegram post based on this Boss idea using ONLY verified facts. Never invent directors, release dates, or cast. Never mention AI.',
    preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
    brandName: state.brandName,
    channelHandle: state.channelHandle,
  });

  const postId = crypto.randomBytes(5).toString('hex');
  const post: BossPmStudioPost = {
    postId,
    kind: 'text_post',
    isRaw: false,
    bossPrompt: promptText,
    headline: draft.headline,
    caption: `${draft.headline}\n\n${draft.caption}`,
    ...(researchedFacts?.backdropUrl ? { posterUrl: researchedFacts.backdropUrl } : {}),
  };
  store.posts[postId] = post;
  saveStudioStore(store);

  const sent = await sendBossStudioPost({
    token: params.token,
    chatId: params.chatId,
    post,
    captionOverride: post.caption,
    replyMarkup: buildStudioKeyboard(postId, '🔄 Rewrite Funnier', true),
  });
  return { handled: true, kind: 'text_post', detail: { postId, sent } };
}

export async function handleIncomingBossPmMessage(params: {
  token: string;
  adminId: string;
  msg: TelegramMessagePayload;
}): Promise<void> {
  const { token, adminId, msg } = params;
  if (!msg.chat || msg.chat.type !== 'private') return;
  if (String(msg.from?.id || '') !== adminId) return;
  const chatId = String(msg.chat.id);

  // Detect attached/forwarded media
  let mediaType: 'photo' | 'video' | 'animation' | 'document' | null = null;
  let mediaFileId = '';
  let mediaFilename = '';

  if (msg.photo && msg.photo.length > 0) {
    mediaType = 'photo';
    mediaFileId = msg.photo[msg.photo.length - 1].file_id;
  } else if (msg.video?.file_id) {
    mediaType = 'video';
    mediaFileId = msg.video.file_id;
    mediaFilename = msg.video.file_name || '';
  } else if (msg.animation?.file_id) {
    mediaType = 'animation';
    mediaFileId = msg.animation.file_id;
    mediaFilename = msg.animation.file_name || '';
  } else if (msg.document?.file_id) {
    mediaType = 'document';
    mediaFileId = msg.document.file_id;
    mediaFilename = msg.document.file_name || '';
  }

  if (mediaType && mediaFileId) {
    const rawCaption = (msg.caption || '').trim();
    const store = loadStudioStore();

    // /raw media
    if (/^\/raw(\s+|$)/i.test(rawCaption)) {
      const exactCaption = rawCaption.replace(/^\/raw\s*/i, '').trim();
      const postId = crypto.randomBytes(5).toString('hex');
      const post: BossPmStudioPost = {
        postId,
        kind: 'media',
        isRaw: true,
        bossPrompt: exactCaption,
        headline: exactCaption.slice(0, 60) || 'Raw Media',
        caption: exactCaption,
        mediaType,
        mediaFileId,
        mediaFilename,
      };
      store.posts[postId] = post;
      saveStudioStore(store);
      await sendBossStudioPost({
        token,
        chatId,
        post,
        captionOverride: exactCaption || '📝 RAW MEDIA PREVIEW',
        replyMarkup: buildStudioKeyboard(postId, '🔄 Rewrite', false),
      });
      return;
    }

    const isImageMedia =
      mediaType === 'photo' ||
      (mediaType === 'document' && /\.(png|jpe?g|webp)$/i.test(mediaFilename));

    let visionResult: Awaited<ReturnType<typeof analyzeImageWithFreeVision>> = null;
    if (isImageMedia) {
      const img = await fetchTelegramPhotoBase64(token, mediaFileId);
      if (img) {
        visionResult = await analyzeImageWithFreeVision({
          imageBase64: img.base64,
          mimeType: img.mimeType,
          promptHint: rawCaption || undefined,
        });
      }
    }

    const visionSummaryText = visionResult
      ? [
          visionResult.detectedTitle ? `Title: ${visionResult.detectedTitle}` : '',
          visionResult.extractedText ? `Visible text: ${visionResult.extractedText}` : '',
          visionResult.releaseOrEventHint ? `Event/Date: ${visionResult.releaseOrEventHint}` : '',
          visionResult.summary,
        ]
          .filter(Boolean)
          .join(' | ')
      : '';

    // No caption -> hold file_id + Vision insights for 3 minutes waiting for follow-up context text
    if (!rawCaption) {
      store.pendingMediaByAdmin[adminId] = {
        mediaType,
        mediaFileId,
        mediaFilename,
        visionSummary: visionSummaryText || undefined,
        visionTitle: visionResult?.detectedTitle || undefined,
        receivedAtMs: Date.now(),
      };
      saveStudioStore(store);

      const seenLine = visionResult
        ? `\n\n👀 Image dekh ke samjha (${visionResult.engineUsed}):\n• ${visionResult.detectedTitle || 'Poster/Screenshot'}\n• ${visionResult.extractedText || visionResult.summary}`
        : '';

      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `🎬 ${mediaType.toUpperCase()} save kar liya Boss!${seenLine}\n\n3 min ke andar context likh ke bhej do (ya sirf "auto" likh do agar dekh kar khud post banana hai).`,
      });
      return;
    }

    // Media WITH caption -> combine Boss instruction + Free Vision reading
    const state = loadWorkspace();
    const draft = await generateCreativeDraft({
      topicTitle: (visionResult?.detectedTitle || rawCaption).slice(0, 80),
      sourceLabel: `Boss ${mediaType}`,
      contextSummary: `Admin sent a ${mediaType}${mediaFilename ? ` (${mediaFilename})` : ''} with instruction: ${rawCaption}.${visionSummaryText ? ` Vision reading of image: ${visionSummaryText}.` : ''} Never mention AI.`,
      hypeStage: 'standard',
      bossDirection: `Write a natural, punchy 1-2 line Hinglish Telegram caption for this ${mediaType} combining Boss instruction and visible poster/screenshot text. Never mention AI.`,
      preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
      brandName: state.brandName,
      channelHandle: state.channelHandle,
    });
    const postId = crypto.randomBytes(5).toString('hex');
    const post: BossPmStudioPost = {
      postId,
      kind: 'media',
      isRaw: false,
      bossPrompt: rawCaption,
      headline: draft.headline,
      caption: draft.caption,
      mediaType,
      mediaFileId,
      mediaFilename,
    };
    store.posts[postId] = post;
    saveStudioStore(store);
    await sendBossStudioPost({
      token,
      chatId,
      post,
      captionOverride: post.caption,
      replyMarkup: buildStudioKeyboard(postId, '🔄 Rewrite Funnier', true),
    });
    return;
  }

  if (msg.text) {
    await handleBossPmTextMessage({ token, adminId, chatId, text: msg.text });
  }
}

export async function handleBossPmStudioCallback(params: {
  token: string;
  adminId: string;
  callbackQueryId: string;
  data: string;
  chatId?: number;
  messageId?: number;
}): Promise<boolean> {
  const parts = params.data.split(':');
  if (parts.length !== 3 || parts[0] !== 'boss_post') return false;
  const [, action, postId] = parts;

  const store = loadStudioStore();
  const post = store.posts[postId];

  const finishPreview = async (note: string) => {
    if (!params.chatId || !params.messageId) return;
    const r = await tgApi(params.token, 'editMessageCaption', {
      chat_id: params.chatId,
      message_id: params.messageId,
      caption: note,
    });
    if (!r.ok) {
      await tgApi(params.token, 'editMessageText', {
        chat_id: params.chatId,
        message_id: params.messageId,
        text: note,
      });
    }
  };

  if (!post) {
    await tgApi(params.token, 'answerCallbackQuery', {
      callback_query_id: params.callbackQueryId,
      text: 'Draft expired or already posted.',
    });
    return true;
  }

  if (action === 'cancel') {
    delete store.posts[postId];
    saveStudioStore(store);
    try {
      const state = loadWorkspace();
      state.editorialMemory = recordBossFeedback(state.editorialMemory, {
        outcome: 'skipped',
        topic: post.headline || post.bossPrompt.slice(0, 80),
        category: post.kind,
      });
      saveWorkspace(state);
    } catch {
      // Non-fatal
    }
    await tgApi(params.token, 'answerCallbackQuery', {
      callback_query_id: params.callbackQueryId,
      text: 'Cancelled.',
    });
    await finishPreview('❌ Cancelled. Agla idea bhejo jab ready ho, Boss!');
    return true;
  }

  if (action === 'both') {
    const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim() || '';
    const groupId = process.env.TELEGRAM_GROUP_ID?.trim() || '';
    if (!channelId && !groupId) {
      await tgApi(params.token, 'answerCallbackQuery', {
        callback_query_id: params.callbackQueryId,
        text: 'Set TELEGRAM_CHANNEL_ID & TELEGRAM_GROUP_ID in Secrets first.',
      });
      return true;
    }

    await tgApi(params.token, 'answerCallbackQuery', {
      callback_query_id: params.callbackQueryId,
      text: 'Posting to Channel + Group simultaneously...',
    });

    const [channelRes, groupRes] = await Promise.all([
      channelId
        ? sendBossStudioPost({ token: params.token, chatId: channelId, post })
        : Promise.resolve({
            ok: false,
            messageId: undefined as number | undefined,
            description: 'TELEGRAM_CHANNEL_ID not set in Secrets',
          }),
      groupId
        ? sendBossStudioPost({ token: params.token, chatId: groupId, post })
        : Promise.resolve({
            ok: false,
            messageId: undefined as number | undefined,
            description: 'TELEGRAM_GROUP_ID not set in Secrets',
          }),
    ]);

    const chLine = `📢 Channel (${channelId || 'unset'}): ${
      channelRes.ok
        ? `✅ Posted (#${channelRes.messageId || 'ok'})`
        : `❌ Failed: ${(channelRes.description || 'Telegram error').slice(0, 140)}`
    }`;
    const grLine = `💬 Group (${groupId || 'unset'}): ${
      groupRes.ok
        ? `✅ Posted (#${groupRes.messageId || 'ok'})`
        : `❌ Failed: ${(groupRes.description || 'Telegram error').slice(0, 140)}`
    }`;

    if (channelRes.ok || groupRes.ok) {
      delete store.posts[postId];
      saveStudioStore(store);
      try {
        const state = loadWorkspace();
        state.memory7d = recordMemory7d(state.memory7d, {
          kind: post.kind === 'db_movie' ? 'movie_rec' : 'news',
          topic: post.headline || post.bossPrompt.slice(0, 80),
          stage: 'standard',
          channelScope: 'channel',
        });
        state.editorialMemory = recordBossFeedback(state.editorialMemory, {
          outcome: 'approved',
          topic: post.headline || post.bossPrompt.slice(0, 80),
          category: post.kind,
        });
        saveWorkspace(state);
      } catch {
        // Non-fatal
      }
    }

    const header =
      channelRes.ok && groupRes.ok
        ? '✅ Publish Result (Channel + Group):'
        : channelRes.ok || groupRes.ok
          ? '⚠️ Partial Publish Result:'
          : '❌ Publish Failed:';
    await finishPreview(`${header}\n${chLine}\n${grLine}`);
    return true;
  }

  if (action === 'channel' || action === 'group') {
    const targetChatId =
      action === 'channel'
        ? process.env.TELEGRAM_CHANNEL_ID?.trim()
        : process.env.TELEGRAM_GROUP_ID?.trim();
    if (!targetChatId) {
      await tgApi(params.token, 'answerCallbackQuery', {
        callback_query_id: params.callbackQueryId,
        text: `Set TELEGRAM_${action.toUpperCase()}_ID in Secrets first.`,
      });
      return true;
    }

    await tgApi(params.token, 'answerCallbackQuery', {
      callback_query_id: params.callbackQueryId,
      text: `Posting to ${action === 'channel' ? 'Channel' : 'Group'}...`,
    });

    const sent = await sendBossStudioPost({
      token: params.token,
      chatId: targetChatId,
      post,
    });

    const targetLabel =
      action === 'channel' ? `📢 Channel (${targetChatId})` : `💬 Group (${targetChatId})`;

    if (!sent.ok) {
      await finishPreview(
        `${targetLabel}: ❌ Failed: ${(sent.description || 'Telegram error').slice(0, 180)}`
      );
      return true;
    }

    delete store.posts[postId];
    saveStudioStore(store);

    let bridgeNote = '';
    if (action === 'channel') {
      try {
        const state = loadWorkspace();
        state.memory7d = recordMemory7d(state.memory7d, {
          kind: post.kind === 'db_movie' ? 'movie_rec' : 'news',
          topic: post.headline || post.bossPrompt.slice(0, 80),
          stage: 'standard',
          channelScope: 'channel',
        });
        state.editorialMemory = recordBossFeedback(state.editorialMemory, {
          outcome: 'approved',
          topic: post.headline || post.bossPrompt.slice(0, 80),
          category: post.kind,
        });
        const br = await maybeSendGroupBridgeTeaser({
          state,
          headline: post.headline || post.bossPrompt.slice(0, 68),
          kicker: 'FLIMFYBOX DROP',
          hasPoll: false,
          isHype: true,
          channelMessageId: sent.messageId,
        });
        saveWorkspace(state);
        if (br.sent) bridgeNote = `\nGroup teaser sent (${br.buttonLabel}).`;
      } catch {
        // Non-fatal
      }
    }

    await finishPreview(`${targetLabel}: ✅ Posted (#${sent.messageId || 'ok'})${bridgeNote}`);
    return true;
  }

  if (action === 'rewrite') {
    await tgApi(params.token, 'answerCallbackQuery', {
      callback_query_id: params.callbackQueryId,
      text: 'Rewriting fresher Hinglish caption...',
    });

    const state = loadWorkspace();
    state.editorialMemory = recordBossFeedback(state.editorialMemory, {
      outcome: 'regenerated',
      topic: post.headline || post.bossPrompt.slice(0, 80),
      category: post.kind,
    });
    saveWorkspace(state);
    const fresh = await generateCreativeDraft({
      topicTitle: post.headline || post.bossPrompt.slice(0, 80),
      sourceLabel: post.kind === 'db_movie' ? 'FlimfyBox DB' : 'Boss Media',
      contextSummary: `Previous caption: "${post.caption}". Context: ${post.bossPrompt}`,
      hypeStage: 'standard',
      bossDirection:
        post.kind === 'db_movie'
          ? 'Write a DIFFERENT punchy human 1-line Hinglish movie hook (max 12-16 words, ZERO em-dashes, ZERO markdown, ZERO URLs). Never mention AI.'
          : 'Rewrite much punchier & funnier in 1-2 ultra-short simple Hinglish lines (max 20 words, max 1 emoji). Never mention AI.',
      preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
      brandName: state.brandName,
      channelHandle: state.channelHandle,
    });

    if (post.kind === 'db_movie' && post.movie) {
      const freshHook = cleanOneLineHinglishHook(fresh.caption, post.movie.title);
      post.caption = formatCinemaMinimalHtml(post.movie, freshHook);
      post.parseMode = 'HTML';
    } else {
      post.caption = fresh.caption;
    }
    store.posts[postId] = post;
    saveStudioStore(store);

    await sendBossStudioPost({
      token: params.token,
      chatId: String(params.chatId || params.adminId),
      post,
      captionOverride: post.caption,
      replyMarkup:
        post.kind === 'db_movie' && post.downloadUrl
          ? buildDbMoviePreviewKeyboard(postId, post.downloadUrl)
          : buildStudioKeyboard(
              postId,
              post.kind === 'db_movie' ? '🔄 Rewrite' : '🔄 Rewrite Funnier',
              true
            ),
    });
    return true;
  }

  return false;
}
