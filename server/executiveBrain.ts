import crypto from 'node:crypto';
import {
  analyzeImageWithFreeVision,
  callFreeTierJsonLlm,
  humanizePollOptions,
  humanizePollQuestion,
} from './ai.ts';
import {
  buildChannelButtonsForDraft,
  cleanOneLineHinglishHook,
  FLIMFYBOX_CHANNEL_URL,
  formatChannelUpdateHtml,
  formatCinemaMinimalHtml,
} from './cinemaMinimal.ts';
import {
  fetchLatestStandardDbMovies,
  type RichDbMovie,
} from './dostGrounding.ts';
import {
  buildMemoryContextBrief,
  checkAutopilotHardGuard,
  enforceHeadlineAndCaptionTruth,
  getTodayIstDate,
  getTopMissingMovies,
  isAlreadyInQueueOrRecentBrain,
  isTopicInMemory7d,
  maybeSendGroupBridgeTeaser,
  pruneGroupChatter24h,
  rankSignalsByPreference,
  recordAutopilotChannelPost,
  recordMemory7d,
  upsertActiveEvent,
} from './memoryBridge.ts';
import {
  inspectImageBufferDimensions,
  resolveVisualBackdropForTopic,
  runLiveScout,
} from './scout.ts';
import { loadDraftPosterPng, loadWorkspace, saveWorkspace } from './store.ts';
import type {
  BrainActionType,
  BrainDecisionLog,
  DraftItem,
  ScoutSignal,
  WorkspaceState,
} from '../src/types.ts';

const VALID_ACTIONS = new Set<BrainActionType>([
  'POST_BREAKING_NEWS',
  'SPOTLIGHT_DB_MOVIE',
  'POST_FUNNY_POLL_OR_DEBATE',
  'CROSS_PROMO_GROUP_TO_CHANNEL',
  'DO_NOTHING_WAIT',
]);

let brainCycleRunning = false;
const visionUrlCache = new Map<string, string>();

async function enrichSignalsWithFreeVision(signals: ScoutSignal[]): Promise<void> {
  // Analyze up to 2 top fresh signals with backdropUrl (YouTube thumbnails / t.me/s/ posters) per cycle
  const candidates = signals
    .filter((s) => Boolean(s.backdropUrl) && (s.category === 'competitor' || s.category === 'trailer' || s.isHypeEvent))
    .slice(0, 2);

  await Promise.allSettled(
    candidates.map(async (sig) => {
      const url = sig.backdropUrl;
      if (!url) return;
      let note = visionUrlCache.get(url);
      if (note === undefined) {
        const res = await analyzeImageWithFreeVision({
          imageUrl: url,
          promptHint: sig.title,
        });
        if (!res) {
          visionUrlCache.set(url, '');
          return;
        }
        note = [
          res.detectedTitle ? `Poster Title: ${res.detectedTitle}` : '',
          res.extractedText ? `Text on image: ${res.extractedText}` : '',
          res.releaseOrEventHint ? `Date/Event: ${res.releaseOrEventHint}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
          .slice(0, 180);
        if (visionUrlCache.size > 40) visionUrlCache.clear();
        visionUrlCache.set(url, note);
      }
      if (note && !sig.summary.includes('[Vision:')) {
        sig.summary = `${sig.summary} [Vision: ${note}]`.slice(0, 340);
      }
    })
  );
}

export function isBrainCycleRunning(): boolean {
  return brainCycleRunning;
}

function getIstContextNow() {
  const now = new Date();
  const dateIst = getTodayIstDate();
  const dayOfWeek = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
  }).format(now);
  const timeLabel = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(now);
  const hour24 = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hour12: false,
    }).format(now)
  );
  const dayPart =
    hour24 >= 5 && hour24 < 12
      ? 'Morning'
      : hour24 >= 12 && hour24 < 17
        ? 'Afternoon'
        : hour24 >= 17 && hour24 < 22
          ? 'Evening / Prime Time'
          : 'Late Night';
  const isWeekend = dayOfWeek === 'Saturday' || dayOfWeek === 'Sunday' || dayOfWeek === 'Friday';
  return {
    dateIst,
    dayOfWeek,
    timeLabel,
    hour24,
    dayPart,
    isWeekend,
    istClockLabel: `${dayOfWeek.slice(0, 3)}, ${dateIst} · ${timeLabel} IST`,
  };
}

function cleanShortCaption(raw: string): string {
  let text = String(raw || '').trim();
  if (!text) return '';
  text = text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/#[A-Za-z0-9_]+/g, '')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/^(bhai\s+log[,!:\s]+|doston[,!:\s]+|dosto[,!:\s]+|hello\s+everyone[,!:\s]+|breaking[:!\s]+)/i, '')
    .trim();
  const lines = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);
  text = lines.join('\n');

  const emojiRe = /\p{Extended_Pictographic}/gu;
  let count = 0;
  text = text.replace(emojiRe, (m) => {
    count += 1;
    return count <= 2 ? m : '';
  });

  const words = text.split(/\s+/);
  if (words.length > 44) {
    text = words.slice(0, 42).join(' ').replace(/[,;:\s]+$/, '').trim();
  }
  return text;
}

function formatCleanRating(raw?: string): string {
  if (!raw) return '';
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0 && n <= 10) return `${n.toFixed(1)}/10`;
  return raw;
}

async function tgJson(
  token: string,
  method: string,
  body: Record<string, unknown>
): Promise<{ ok: boolean; result?: Record<string, unknown>; description?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as { ok: boolean; result?: Record<string, unknown>; description?: string };
    } catch {
      return { ok: false, description: text };
    }
  } catch (err) {
    return { ok: false, description: err instanceof Error ? err.message : 'Telegram error' };
  }
}

function isPublicHttpsPosterUrl(url: string | undefined): boolean {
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

async function fetchSafePosterBuffer(
  url: string | undefined,
  allowPortrait = false
): Promise<{ buffer: Buffer; mime: string; ext: string } | null> {
  if (!isPublicHttpsPosterUrl(url)) return null;
  try {
    const res = await fetch(url!, {
      headers: { 'User-Agent': 'FlimfyBoxBrain/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < 800 || arr.byteLength > 8 * 1024 * 1024) return null;
    const buffer = Buffer.from(arr);
    if (!allowPortrait) {
      const dims = inspectImageBufferDimensions(buffer);
      if (dims && (!dims.isLandscapeOrSquare || dims.width < 320)) {
        return null;
      }
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isPng = ct.includes('png');
    return {
      buffer,
      mime: isPng ? 'image/png' : 'image/jpeg',
      ext: isPng ? 'png' : 'jpg',
    };
  } catch {
    return null;
  }
}

async function tgSendPhotoOrText(params: {
  token: string;
  chatId: string;
  caption: string;
  draftId?: string;
  imageUrl?: string;
  allowPortrait?: boolean;
  parseMode?: 'HTML';
  replyMarkup?: Record<string, unknown>;
}): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  const savedPng = params.draftId ? loadDraftPosterPng(params.draftId) : null;
  if (savedPng) {
    const form = new FormData();
    form.append('chat_id', params.chatId);
    form.append('caption', params.caption.slice(0, 1024));
    if (params.parseMode) form.append('parse_mode', params.parseMode);
    if (params.replyMarkup) form.append('reply_markup', JSON.stringify(params.replyMarkup));
    form.append('photo', new Blob([new Uint8Array(savedPng)], { type: 'image/png' }), 'poster.png');
    try {
      const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(20000),
      });
      const parsed = (await res.json()) as { ok?: boolean; result?: { message_id?: number }; description?: string };
      if (res.ok && parsed.ok) return { ok: true, messageId: parsed.result?.message_id };
    } catch {
      // Fall through
    }
  }

  if (params.imageUrl) {
    const fetched = await fetchSafePosterBuffer(params.imageUrl, Boolean(params.allowPortrait));
    if (fetched) {
      const form = new FormData();
      form.append('chat_id', params.chatId);
      form.append('caption', params.caption.slice(0, 1024));
      if (params.parseMode) form.append('parse_mode', params.parseMode);
      if (params.replyMarkup) form.append('reply_markup', JSON.stringify(params.replyMarkup));
      form.append(
        'photo',
        new Blob([new Uint8Array(fetched.buffer)], { type: fetched.mime }),
        `flimfybox.${fetched.ext}`
      );
      try {
        const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(20000),
        });
        const parsed = (await res.json()) as { ok?: boolean; result?: { message_id?: number }; description?: string };
        if (res.ok && parsed.ok) return { ok: true, messageId: parsed.result?.message_id };
      } catch {
        // Fall through
      }
    }

    if (isPublicHttpsPosterUrl(params.imageUrl)) {
      const direct = await tgJson(params.token, 'sendPhoto', {
        chat_id: params.chatId,
        photo: params.imageUrl,
        caption: params.caption.slice(0, 1024),
        ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
        ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
      });
      if (direct.ok) {
        return { ok: true, messageId: Number(direct.result?.message_id || 0) || undefined };
      }
    }
  }

  const msgRes = await tgJson(params.token, 'sendMessage', {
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

async function tgSendPollSafe(params: {
  token: string;
  chatId: string;
  question: string;
  options: string[];
  replyToMessageId?: number;
}): Promise<{ delivered: boolean; messageId?: number }> {
  const cleanOptions = params.options.map((o) => String(o || '').trim().slice(0, 100)).filter(Boolean).slice(0, 10);
  const cleanQuestion = String(params.question || '').trim().slice(0, 300);
  if (!cleanQuestion || cleanOptions.length < 2) return { delivered: false };

  const attempt = async (withReply: boolean) =>
    tgJson(params.token, 'sendPoll', {
      chat_id: params.chatId,
      question: cleanQuestion,
      options: cleanOptions.map((text) => ({ text })),
      is_anonymous: true,
      ...(withReply && params.replyToMessageId
        ? { reply_parameters: { message_id: params.replyToMessageId, allow_sending_without_reply: true } }
        : {}),
    });

  const first = await attempt(Boolean(params.replyToMessageId));
  if (first.ok) return { delivered: true, messageId: Number(first.result?.message_id || 0) || undefined };
  if (params.replyToMessageId) {
    const second = await attempt(false);
    if (second.ok) return { delivered: true, messageId: Number(second.result?.message_id || 0) || undefined };
  }
  return { delivered: false };
}

const BRAIN_SYSTEM_PROMPT = `You are the Autonomous Executive Brain & Channel Owner of FlimfyBox, an Indian cinema Telegram channel + movie community.
Every 2 hours you OBSERVE all live context (IST time/day/festivals, 24h Group chat topics & requested movies, latest newly added standard-tier FlimfyBox DB movies, fresh live Scout news/trailers, 7-day no-repeat memory, and your own recent decisions today) and THINK like a smart real human Indian Telegram admin — NOT a spammy RSS bot!

Pick EXACTLY ONE tool from these 5 actions:
1. "POST_BREAKING_NEWS" — ONLY if there is a genuinely viral, fresh headline/trailer today in freshSignals AND you haven't just posted breaking news in the last cycle. Must supply "signalId" from freshSignals.
2. "SPOTLIGHT_DB_MOVIE" — Pick ONE real movie from latestDbMovies (prefer one matching Group chatter/vibe or newly added gem NOT in 7-day memory!). We will automatically attach its real poster + "📤 Click Here To Download 📤" button. Must supply "movieId" from latestDbMovies.
3. "POST_FUNNY_POLL_OR_DEBATE" — Relatable everyday Indian cinema banter + blunt 2-3 option plain-text poll (ideal for evenings, weekends, or when news is slow).
4. "CROSS_PROMO_GROUP_TO_CHANNEL" — ONLY if the Group has been active, bridge daily cap still has room, and we haven't promoted the channel in the group recently.
5. "DO_NOTHING_WAIT" — Smart human restraint! Choose this during dead late-night hours (00:30-07:30 IST), or if we already posted very recently, or if nothing feels exciting enough right now.

STRICT FACTUALITY & ZERO HALLUCINATION RULES:
- Stick STRICTLY to the facts in the chosen signal's title and summary.
- NEVER invent release dates (e.g. "12 Jan 2027"), actor/cast names, or box-office figures (e.g. "2000-crore") unless explicitly written in the signal text.
- If the signal says "to release today", "releasing today", "what to expect", or is tagged pre_hype, NEVER say "abhi aaya hai", "out now", or "Review" — write about the upcoming drop / what fans expect today.
- NEVER repeat a movie or poll topic that already appears in YOUR RECENT BRAIN DECISIONS or 7-DAY MEMORY. If recent decisions already mentioned "Avengers Doomsday", do NOT bring up Avengers Doomsday again — pick a completely fresh angle (e.g. Bollywood comedy, thriller climax, overrated vs underrated, OTT binge).

STRICT WRITING STYLE (REAL HUMAN INDIAN CHANNEL ADMIN — ZERO BOT SLOP):
- reasoningHinglish: 1-2 short natural plain-Hinglish sentences explaining HOW & WHY you decided (e.g. "Group mein aaj thriller ki baat chal rahi thi aur subah news post ho chuki hai, isliye DB se Maharaja spotlight choose kiya").
- caption:
  * If action is SPOTLIGHT_DB_MOVIE: write ONE punchy human 1-line Hinglish hook (10-16 words, ZERO em-dashes, ZERO markdown).
  * If action is POST_BREAKING_NEWS or POST_FUNNY_POLL_OR_DEBATE: write 2 natural, substantive Hinglish sentences (20-38 words) referencing REAL details from the signal/topic + a genuine Indian movie fan reaction. STRICTLY FORBIDDEN: lazy filler like "naya trailer aaya, dekhna mat bhoolna", "mat bhoolna", "stay tuned", "hype next level hai", "Bhai log", hashtags, markdown *, or em-dashes.
- headline: clean, natural 4-8 word title (NEVER write ALL CAPS "BREAKING" inside the headline).
- pollQuestion: 3-8 blunt everyday Hinglish words (ZERO emojis). Only include if posting news/poll.
- pollOptions: 2 or 3 ultra-short plain-text options (1-4 words each, ZERO emojis).

Return STRICT JSON ONLY with keys:
{
  "action": "POST_BREAKING_NEWS" | "SPOTLIGHT_DB_MOVIE" | "POST_FUNNY_POLL_OR_DEBATE" | "CROSS_PROMO_GROUP_TO_CHANNEL" | "DO_NOTHING_WAIT",
  "reasoningHinglish": "short plain Hinglish explanation of WHY",
  "signalId": "exact signal id if POST_BREAKING_NEWS else empty string",
  "movieId": "exact movie id if SPOTLIGHT_DB_MOVIE else empty string",
  "kicker": "1-2 word label like DB SPOTLIGHT or TRAILER DROP or FRIDAY DEBATE",
  "headline": "clean natural 4-8 word title",
  "subline": "short 4-7 word subline",
  "caption": "for SPOTLIGHT_DB_MOVIE: 1-line punchy Hinglish hook (max 16 words); for news/debate: 2 substantive natural Hinglish sentences (20-38 words, zero bot cliches)",
  "pollQuestion": "blunt 3-8 word poll question or empty string",
  "pollOptions": ["opt1", "opt2", "opt3"]
}`;

interface BrainDecisionPayload {
  action: BrainActionType;
  reasoningHinglish: string;
  signalId?: string;
  movieId?: string;
  kicker?: string;
  headline?: string;
  subline?: string;
  caption?: string;
  pollQuestion?: string;
  pollOptions?: string[];
}

export async function runExecutiveBrainCycle(params: {
  trigger: 'auto_2h' | 'manual_dashboard' | 'admin_pm_command';
  forceFreshScout?: boolean;
}): Promise<{
  ok: boolean;
  busy?: boolean;
  log?: BrainDecisionLog;
  draft?: DraftItem;
  state: WorkspaceState;
}> {
  if (brainCycleRunning) {
    return { ok: false, busy: true, state: loadWorkspace() };
  }
  brainCycleRunning = true;

  try {
    const state = loadWorkspace();
    const ist = getIstContextNow();

    // Hard deterministic Autopilot gate: quiet hours (00:30-07:30 IST), daily cap (4/day), 90-min cooldown
    if (params.trigger === 'auto_2h' && state.mode === 'autopilot') {
      const guard = checkAutopilotHardGuard(state);
      if (!guard.allowed) {
        const log: BrainDecisionLog = {
          id: `brain_${crypto.randomBytes(4).toString('hex')}`,
          decidedAt: new Date().toISOString(),
          istClockLabel: ist.istClockLabel,
          action: 'DO_NOTHING_WAIT',
          reasoningHinglish: guard.reason || 'Autopilot hard safety lock active.',
          executionOutcome: 'waited',
          outcomeDetail: guard.reason || 'Autopilot hard lock (0 AI calls).',
          engineUsed: 'Hard Safety Guard (0 AI tokens)',
          observedSummary: {
            groupMessages24h: (state.recentGroupChatter24h || []).length,
            latestDbMoviesCount: 0,
            freshSignalsCount: 0,
            memory7dCount: state.memory7d.length,
            festivalOrWeekend: ist.dayPart,
          },
          trigger: params.trigger,
        };
        state.lastBrainCycleAt = log.decidedAt;
        state.brainLogs = [log, ...(state.brainLogs || [])].slice(0, 30);
        saveWorkspace(state);
        return { ok: true, log, state };
      }
    }

    // ==================== 1. OBSERVE ====================
    // a) Live Scout signals (refresh if forced, empty, or > 25 mins old)
    const scoutAgeMs = state.lastScoutedAt
      ? Date.now() - new Date(state.lastScoutedAt).getTime()
      : Infinity;
    let allSignals = state.lastSignals || [];
    if (params.forceFreshScout || allSignals.length === 0 || scoutAgeMs > 25 * 60 * 1000) {
      const rawSignals = await runLiveScout(state.competitorHandles);
      allSignals = rawSignals.map((s) => ({
        ...s,
        recentlyCovered: isTopicInMemory7d(state.memory7d, {
          topic: s.title,
          sourceUrl: s.url,
          kind: s.category === 'trailer' ? 'trailer' : 'news',
          stage: s.hypeStage,
          channelScope: 'channel',
        }),
      }));
      state.lastSignals = allSignals;
      state.lastScoutedAt = new Date().toISOString();
    }

    const unrankedFreshSignals: ScoutSignal[] = allSignals
      .filter(
        (s) =>
          s.isVerifiedLive &&
          s.url.startsWith('https://') &&
          !s.recentlyCovered &&
          !isAlreadyInQueueOrRecentBrain(s.title, state) &&
          !isTopicInMemory7d(state.memory7d, {
            topic: s.title,
            sourceUrl: s.url,
            kind: s.category === 'trailer' ? 'trailer' : 'news',
            stage: s.hypeStage,
            channelScope: 'channel',
          })
      );

    // Rank fresh signals using Boss Learned Preference Weights (Layer 3)
    const rankedFresh = rankSignalsByPreference(unrankedFreshSignals, state.editorialMemory).slice(0, 12);
    const freshSignals: ScoutSignal[] = rankedFresh.map((r) => r.signal);
    const signalScoreMap = new Map<string, number>(
      rankedFresh.map((r) => [r.signal.id, r.preferenceScore])
    );

    // Enrich top competitor/trailer signals by actually reading their thumbnails/posters via Free Vision
    await enrichSignalsWithFreeVision(freshSignals);

    // Track active pre_hype / post_release / festival events in Layer 1 Working Memory
    for (const sig of freshSignals.filter((s) => s.hypeStage !== 'standard').slice(0, 5)) {
      state.activeEvents = upsertActiveEvent(state.activeEvents, {
        topic: sig.title,
        stage: sig.hypeStage,
        sourceUrl: sig.url,
        notes: sig.source,
      });
    }

    const festivalSignal = allSignals.find((s) => s.category === 'festival');
    const festivalOrWeekend = festivalSignal
      ? festivalSignal.title
      : ist.isWeekend
        ? `${ist.dayOfWeek} Weekend Vibe`
        : `${ist.dayOfWeek} Weekday`;

    // b) Latest standard-tier movies from FlimfyBox read-only DB (exclude already published AND already queued/recently drafted!)
    const rawDbMovies = await fetchLatestStandardDbMovies(20);
    const freshDbMovies = rawDbMovies.filter(
      (m) =>
        !isTopicInMemory7d(state.memory7d, { topic: m.title, kind: 'movie_rec' }) &&
        !isAlreadyInQueueOrRecentBrain(m.title, state)
    );
    const candidateDbMovies = freshDbMovies;

    // c) Recent 24h Group chatter & Top Missing Movie Requests
    const groupChatter = pruneGroupChatter24h(state.recentGroupChatter24h);
    state.recentGroupChatter24h = groupChatter;
    const topMissing = getTopMissingMovies(state.missingRequests, 6);

    // d) Persistent 3-Layer Memory Context (Working Events + 7d Episodic + Long-Term Editorial Taste)
    const recentMemory = state.memory7d.slice(0, 15);
    const recentDecisions = (state.brainLogs || []).slice(0, 8);
    const bridgeRemaining = Math.max(0, state.groupBridge.maxPerDay - state.groupBridge.sentTodayCount);
    const memoryBrief = buildMemoryContextBrief(state);

    // ==================== 2. THINK & DECIDE ====================
    const observationBrief = [
      `CURRENT IST CLOCK: ${ist.istClockLabel} (${ist.dayPart}) | Vibe: ${festivalOrWeekend}`,
      `CHANNEL: ${state.channelHandle} | MODE: ${state.mode === 'autopilot' ? 'Full Autopilot' : '1-Tap Boss Approval'}`,
      `GROUP -> CHANNEL BRIDGE BUDGET TODAY: ${state.groupBridge.enabled ? `${bridgeRemaining} left (${state.groupBridge.sentTodayCount}/${state.groupBridge.maxPerDay} used)` : 'PAUSED'}`,
      memoryBrief ? `\n${memoryBrief}` : '',
      '',
      `A) RECENT 24H GROUP CHATTER (${groupChatter.length} msgs):`,
      groupChatter.length > 0
        ? groupChatter.slice(0, 10).map((m) => `- ${m.authorName}: "${m.text}"`).join('\n')
        : '- (Group quiet recently)',
      '',
      `B) TOP MISSING MOVIE REQUESTS FROM GROUP:`,
      topMissing.length > 0
        ? topMissing.map((m) => `- ${m.title} (${m.count}x requested)`).join('\n')
        : '- (None logged yet)',
      '',
      `C) LATEST NEWLY ADDED FLIMFYBOX DB MOVIES (standard tier ONLY, ready with real poster + download button):`,
      candidateDbMovies.length > 0
        ? candidateDbMovies
            .slice(0, 10)
            .map(
              (m) =>
                `- [movieId=${m.id}] ${m.title}${m.year ? ` (${m.year})` : ''} | ${m.genre || 'Cinema'} | ${m.language || 'Hindi/Eng'} | Rating: ${formatCleanRating(m.rating) || 'N/A'}`
            )
            .join('\n')
        : '- (DB movies unavailable right now — do NOT pick SPOTLIGHT_DB_MOVIE)',
      '',
      `D) FRESH LIVE SCOUT SIGNALS (ranked by Boss Taste & Hype, not in 7-day memory):`,
      freshSignals.length > 0
        ? freshSignals
            .slice(0, 10)
            .map((s) => {
              const score = signalScoreMap.get(s.id) ?? 0;
              const scoreTag = score >= 1.5 ? ` | taste:+${score}` : score <= -1.5 ? ` | taste:${score} (low-priority)` : '';
              return `- [signalId=${s.id}] [${s.category}${s.isHypeEvent ? ' HYPE' : ''}${scoreTag}] ${s.title} (${s.source})${s.summary ? ` — ${s.summary.slice(0, 150)}` : ''}`;
            })
            .join('\n')
        : '- (No fresh breaking signals right now)',
      '',
      `E) 7-DAY NO-REPEAT MEMORY (already covered — DO NOT REPEAT):`,
      recentMemory.length > 0
        ? recentMemory.map((m) => `- [${m.kind}] ${m.topic}`).join('\n')
        : '- (Empty)',
      '',
      `F) YOUR RECENT BRAIN DECISIONS TODAY/LATELY:`,
      recentDecisions.length > 0
        ? recentDecisions
            .slice(0, 6)
            .map((d) => `- ${d.istClockLabel}: ${d.action}${d.chosenTitle ? ` (${d.chosenTitle})` : ''} -> "${d.reasoningHinglish}"`)
            .join('\n')
        : '- (First Executive Brain cycle!)',
      '',
      params.trigger === 'manual_dashboard' || params.trigger === 'admin_pm_command'
        ? 'NOTE: Boss manually clicked Run Brain Cycle right now. Still think genuinely like a sharp editor, prefer an exciting concrete action (SPOTLIGHT_DB_MOVIE, POST_BREAKING_NEWS, or POST_FUNNY_POLL_OR_DEBATE) unless genuinely nothing makes sense.'
        : 'NOTE: Automatic 2-hour autonomous check. If it is late night (00:30-07:30 IST) or you just posted <2h ago and nothing is viral, choose DO_NOTHING_WAIT like a real human.',
    ].join('\n');

    const { parsed, engineUsed } = await callFreeTierJsonLlm(BRAIN_SYSTEM_PROMPT, observationBrief);
    const rawDecision = parsed as Partial<BrainDecisionPayload>;

    let action: BrainActionType = VALID_ACTIONS.has(rawDecision.action as BrainActionType)
      ? (rawDecision.action as BrainActionType)
      : 'DO_NOTHING_WAIT';

    // Validate selected IDs strictly against real observed items (never hallucinate IDs!)
    let chosenSignal: ScoutSignal | undefined;
    let chosenMovie: RichDbMovie | undefined;

    if (action === 'POST_BREAKING_NEWS') {
      chosenSignal =
        freshSignals.find((s) => s.id === rawDecision.signalId) ||
        freshSignals.find((s) => s.isHypeEvent) ||
        freshSignals[0];
      if (!chosenSignal) {
        action = candidateDbMovies.length > 0 ? 'SPOTLIGHT_DB_MOVIE' : 'POST_FUNNY_POLL_OR_DEBATE';
      }
    }

    if (action === 'SPOTLIGHT_DB_MOVIE') {
      chosenMovie =
        candidateDbMovies.find((m) => String(m.id) === String(rawDecision.movieId || '')) ||
        candidateDbMovies[0];
      if (!chosenMovie) {
        action = freshSignals.length > 0 ? 'POST_BREAKING_NEWS' : 'POST_FUNNY_POLL_OR_DEBATE';
        if (action === 'POST_BREAKING_NEWS') chosenSignal = freshSignals[0];
      }
    }

    if (action === 'CROSS_PROMO_GROUP_TO_CHANNEL' && (!state.groupBridge.enabled || bridgeRemaining <= 0)) {
      action = 'DO_NOTHING_WAIT';
    }

    const reasoningHinglish =
      String(rawDecision.reasoningHinglish || '').trim().slice(0, 260) ||
      (action === 'DO_NOTHING_WAIT'
        ? 'Abhi koi bada viral update ya strong mood nahi tha, isliye faltu spam karne ke bajay wait kiya.'
        : action === 'SPOTLIGHT_DB_MOVIE' && chosenMovie
          ? `Group vibe aur fresh catalog dekh kar FlimfyBox DB se "${chosenMovie.title}" spotlight choose kiya.`
          : action === 'POST_BREAKING_NEWS' && chosenSignal
            ? `Aaj ka fresh viral update "${chosenSignal.title}" scout hua, isliye breaking post choose kiya.`
            : 'Audience engagement garam rakhne ke liye relatable cinema poll/debate choose kiya.');

    // ==================== 3. ACT ====================
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
    const adminId = process.env.TELEGRAM_ADMIN_ID?.trim() || '';
    const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim() || '';
    const groupId = process.env.TELEGRAM_GROUP_ID?.trim() || '';

    let executionOutcome: BrainDecisionLog['executionOutcome'] = 'waited';
    let outcomeDetail = 'Waiting for next 2-hour cycle.';
    let chosenTitle: string | undefined;
    let chosenMovieId: string | undefined;
    let createdDraft: DraftItem | undefined;

    if (action === 'DO_NOTHING_WAIT') {
      executionOutcome = 'waited';
      outcomeDetail = 'Chose restraint — skipped posting to keep channel quality high.';
      if (token && adminId && params.trigger === 'admin_pm_command') {
        await tgJson(token, 'sendMessage', {
          chat_id: adminId,
          text: `🧠 AI Brain Decision: DO_NOTHING_WAIT\n\nSoch: ${reasoningHinglish}`,
        });
      }
    } else if (action === 'CROSS_PROMO_GROUP_TO_CHANNEL') {
      const latestPub = state.queue.find((d) => d.status === 'published');
      const promoHeadline =
        String(rawDecision.headline || '').trim() ||
        latestPub?.headline ||
        freshSignals[0]?.title ||
        'Aaj ka cinema poll & update';
      chosenTitle = promoHeadline;

      const bridge = await maybeSendGroupBridgeTeaser({
        state,
        headline: promoHeadline,
        kicker: latestPub?.kicker,
        hasPoll: true,
        isHype: true,
        channelMessageId: latestPub?.telegramPhotoMessageId,
      });

      if (bridge.sent) {
        executionOutcome = 'bridged_to_group';
        outcomeDetail = `Sent Group teaser with "${bridge.buttonLabel || 'Join Channel'}" button.`;
        if (token && adminId) {
          await tgJson(token, 'sendMessage', {
            chat_id: adminId,
            text: `🧠 Brain Decision: CROSS_PROMO_GROUP_TO_CHANNEL\nSoch: ${reasoningHinglish}\n\n✅ Group mein teaser chala gaya (${bridge.buttonLabel}).`,
          });
        }
      } else {
        executionOutcome = 'waited';
        outcomeDetail = bridge.skippedReason || 'Bridge skipped due to cooldown/cap.';
      }
    } else {
      // Action produces a real content DraftItem:
      // SPOTLIGHT_DB_MOVIE | POST_BREAKING_NEWS | POST_FUNNY_POLL_OR_DEBATE
      let draft: DraftItem;
      let imageUrl: string | undefined;

      if (action === 'SPOTLIGHT_DB_MOVIE' && chosenMovie) {
        chosenTitle = chosenMovie.title;
        chosenMovieId = chosenMovie.id;
        imageUrl = chosenMovie.posterUrl;
        const hook = cleanOneLineHinglishHook(
          String(rawDecision.caption || ''),
          chosenMovie.title
        );
        const fullMovieCaption = formatCinemaMinimalHtml(chosenMovie, hook);

        draft = {
          id: `brain_${crypto.randomBytes(5).toString('hex')}`,
          status: 'pending',
          createdAt: new Date().toISOString(),
          sourceTitle: chosenMovie.title,
          sourceLabel: 'FlimfyBox DB Spotlight',
          sourceUrl: chosenMovie.watchUrl,
          sourceCategory: 'tmdb',
          isVerifiedLive: true,
          hypeStage: 'standard',
          kicker: String(rawDecision.kicker || 'DB SPOTLIGHT').toUpperCase().slice(0, 22),
          headline: `${chosenMovie.title}${chosenMovie.year ? ` (${chosenMovie.year})` : ''}`,
          subline: [chosenMovie.genre, chosenMovie.language].filter(Boolean).join(' · ') || 'Watch on FlimfyBox',
          caption: fullMovieCaption,
          captionParseMode: 'HTML',
          pollQuestion: '',
          pollOptions: [],
          posterTheme: 'premiere',
          backdropPreset: 'premiere',
          engineUsed,
          brainAction: action,
          brainReasoning: reasoningHinglish,
          downloadLabel: '📤 Click Here To Download 📤',
          downloadUrl: chosenMovie.watchUrl,
          posterUrl: chosenMovie.posterUrl,
        };
      } else if (action === 'POST_BREAKING_NEWS' && chosenSignal) {
        chosenTitle = chosenSignal.title;
        imageUrl = await resolveVisualBackdropForTopic({
          title: `${rawDecision.headline || ''} ${chosenSignal.title}`,
          sourceUrl: chosenSignal.url,
          existingUrl: chosenSignal.backdropUrl,
        });
        const rawShortCap =
          cleanShortCaption(String(rawDecision.caption || '')) ||
          `${chosenSignal.title} ka latest update aa gaya hai, poori detail neeche link par dekh sakte ho.`;
        const verifiedText = enforceHeadlineAndCaptionTruth({
          signalTitle: chosenSignal.title,
          signalSummary: chosenSignal.summary,
          hypeStage: chosenSignal.hypeStage,
          headline: String(rawDecision.headline || chosenSignal.title),
          caption: rawShortCap,
        });
        const pQ = humanizePollQuestion(String(rawDecision.pollQuestion || ''));
        const pOpts = humanizePollOptions(rawDecision.pollOptions);

        draft = {
          id: `brain_${crypto.randomBytes(5).toString('hex')}`,
          status: 'pending',
          createdAt: new Date().toISOString(),
          sourceTitle: chosenSignal.title,
          sourceLabel: chosenSignal.source,
          sourceUrl: chosenSignal.url,
          sourceCategory: chosenSignal.category,
          isVerifiedLive: true,
          hypeStage: chosenSignal.hypeStage,
          kicker: String(rawDecision.kicker || 'CINEMA UPDATE').toUpperCase().slice(0, 22),
          headline: verifiedText.headline,
          subline: String(rawDecision.subline || 'Fresh Cinema Desk').slice(0, 60),
          caption: verifiedText.caption,
          captionParseMode: 'HTML',
          pollQuestion: pOpts.length >= 2 ? pQ : '',
          pollOptions: pOpts.length >= 2 ? pOpts : [],
          posterTheme: chosenSignal.isHypeEvent ? 'hype' : 'ott',
          backdropPreset: chosenSignal.isHypeEvent ? 'blockbuster' : 'thriller',
          engineUsed,
          brainAction: action,
          brainReasoning: reasoningHinglish,
          posterUrl: imageUrl,
        };
      } else {
        // POST_FUNNY_POLL_OR_DEBATE
        const debateHeadline = String(rawDecision.headline || 'Aaj Raat Ka Cinema Debate').slice(0, 64);
        chosenTitle = debateHeadline;
        const shortCap =
          cleanShortCaption(String(rawDecision.caption || '')) ||
          'Sach batana bhai, kaunsi movie bina bore hue 10 baar dekh sakte ho? 🍿';
        const pQ =
          humanizePollQuestion(String(rawDecision.pollQuestion || '')) ||
          'Aaj raat kya dekhne ka mood hai?';
        const pOpts = humanizePollOptions(rawDecision.pollOptions);
        const safeOpts = pOpts.length >= 2 ? pOpts : ['Mind-bending thriller', 'Desi comedy', 'Mass action'];

        draft = {
          id: `brain_${crypto.randomBytes(5).toString('hex')}`,
          status: 'pending',
          createdAt: new Date().toISOString(),
          sourceTitle: debateHeadline,
          sourceLabel: 'Executive Brain · Community Debate',
          sourceUrl: `https://t.me/${state.groupBridge.publicChannelHandle || 'FlimfyBoxx'}`,
          sourceCategory: 'festival',
          isVerifiedLive: true,
          hypeStage: 'standard',
          kicker: String(rawDecision.kicker || 'CINEMA ADDA').toUpperCase().slice(0, 22),
          headline: debateHeadline,
          subline: String(rawDecision.subline || 'Vote & Drop Your Pick').slice(0, 60),
          caption: shortCap,
          pollQuestion: pQ,
          pollOptions: safeOpts,
          posterTheme: 'festival',
          backdropPreset: 'diwali',
          engineUsed,
          brainAction: 'POST_FUNNY_POLL_OR_DEBATE',
          brainReasoning: reasoningHinglish,
        };
      }

      createdDraft = draft;
      state.queue = [draft, ...state.queue].slice(0, 30);

      // Dispatch based on mode (Full Autopilot vs 1-Tap Admin PM Approval)
      if (state.mode === 'autopilot' && token && (channelId || groupId)) {
        const isDbSpotlight = action === 'SPOTLIGHT_DB_MOVIE';
        const channelCaption = isDbSpotlight ? draft.caption : formatChannelUpdateHtml(draft);
        const replyMarkup = buildChannelButtonsForDraft(draft);

        const dispatchOne = async (targetId: string, label: string) => {
          if (!targetId) {
            return { ok: false, messageId: undefined as number | undefined, pollOk: false, error: `${label} ID not set` };
          }
          const sent = await tgSendPhotoOrText({
            token,
            chatId: targetId,
            caption: channelCaption,
            draftId: isDbSpotlight ? undefined : draft.id,
            imageUrl,
            allowPortrait: isDbSpotlight,
            parseMode: 'HTML',
            replyMarkup,
          });
          if (!sent.ok) {
            return { ok: false, messageId: undefined as number | undefined, pollOk: false, error: sent.description || `${label} failed` };
          }
          let pollOk = false;
          if (draft.pollQuestion && draft.pollOptions.length >= 2) {
            const pRes = await tgSendPollSafe({
              token,
              chatId: targetId,
              question: draft.pollQuestion,
              options: draft.pollOptions,
              replyToMessageId: sent.messageId,
            });
            pollOk = pRes.delivered;
          }
          return { ok: true, messageId: sent.messageId, pollOk, error: undefined as string | undefined };
        };

        const [chRes, grpRes] = await Promise.all([
          dispatchOne(channelId, 'Channel'),
          groupId && groupId !== channelId
            ? dispatchOne(groupId, 'Group')
            : Promise.resolve({
                ok: false,
                messageId: undefined as number | undefined,
                pollOk: false,
                error: groupId ? 'Same as Channel ID' : 'TELEGRAM_GROUP_ID not set',
              }),
        ]);

        draft.telegramChannelDelivered = chRes.ok;
        draft.telegramChannelMessageId = chRes.messageId;
        draft.telegramChannelError = chRes.error;
        draft.telegramGroupDelivered = grpRes.ok;
        draft.telegramGroupMessageId = grpRes.messageId;
        draft.telegramGroupError = grpRes.error;

        const chLine = chRes.ok
          ? `📢 Channel (${channelId}): ✅ Posted${chRes.messageId ? ` (#${chRes.messageId})` : ''}${chRes.pollOk ? ' + Poll' : ''}`
          : `📢 Channel (${channelId || 'unset'}): ❌ ${chRes.error || 'Failed'}`;
        const grpLine = grpRes.ok
          ? `💬 Group (${groupId}): ✅ Posted${grpRes.messageId ? ` (#${grpRes.messageId})` : ''}${grpRes.pollOk ? ' + Poll' : ''}`
          : `💬 Group (${groupId || 'unset'}): ❌ ${grpRes.error || 'Failed'}`;

        if (chRes.ok || grpRes.ok) {
          draft.status = 'published';
          draft.publishedAt = new Date().toISOString();
          draft.telegramDelivered = true;
          draft.telegramPhotoMessageId = chRes.messageId ?? grpRes.messageId;
          state.autopilotGuard = recordAutopilotChannelPost(state);

          state.memory7d = recordMemory7d(state.memory7d, {
            kind:
              action === 'SPOTLIGHT_DB_MOVIE'
                ? 'movie_rec'
                : draft.sourceCategory === 'trailer'
                  ? 'trailer'
                  : 'news',
            topic: draft.sourceTitle || draft.headline,
            sourceUrl: draft.sourceUrl,
            stage: draft.hypeStage,
            channelScope: 'channel',
          });
          if (draft.hypeStage !== 'standard') {
            state.activeEvents = upsertActiveEvent(state.activeEvents, {
              topic: draft.sourceTitle || draft.headline,
              stage: draft.hypeStage,
              sourceUrl: draft.sourceUrl,
              notes: 'Published by Executive Brain',
            });
          }

          executionOutcome = 'published_channel';
          outcomeDetail = `${chLine} | ${grpLine}`;

          if (adminId) {
            await tgJson(token, 'sendMessage', {
              chat_id: adminId,
              text: `🧠 Brain Autopilot Published (${action})\n\nSoch: ${reasoningHinglish}\n\n${chLine}\n${grpLine}`,
            });
          }
        } else {
          executionOutcome = 'failed';
          outcomeDetail = `${chLine} | ${grpLine}`;
        }
      } else if (token && adminId) {
        // 1-Tap Admin PM Approval Preview WITH transparent Brain Thought!
        let pmRes: { ok: boolean; messageId?: number; description?: string };
        if (action === 'SPOTLIGHT_DB_MOVIE' && draft.downloadUrl) {
          pmRes = await tgSendPhotoOrText({
            token,
            chatId: adminId,
            caption: draft.caption,
            draftId: undefined,
            imageUrl,
            allowPortrait: true,
            parseMode: 'HTML',
            replyMarkup: {
              inline_keyboard: [
                [{ text: '📤 Click Here To Download 📤', url: draft.downloadUrl }],
                [{ text: 'Join Channel', url: FLIMFYBOX_CHANNEL_URL }],
                [{ text: '✅ Approve & Post (Channel + Group)', callback_data: `approve:${draft.id}` }],
                [
                  { text: '🔄 Regenerate', callback_data: `regen:${draft.id}` },
                  { text: '❌ Skip', callback_data: `skip:${draft.id}` },
                ],
              ],
            },
          });
          if (pmRes.ok) {
            await tgJson(token, 'sendMessage', {
              chat_id: adminId,
              text: `🧠 AI Brain Decision: SPOTLIGHT_DB_MOVIE\nSoch: ${reasoningHinglish}`,
              ...(pmRes.messageId
                ? { reply_parameters: { message_id: pmRes.messageId, allow_sending_without_reply: true } }
                : {}),
            });
          }
        } else {
          const previewHtml = formatChannelUpdateHtml(draft);
          const channelButtons = buildChannelButtonsForDraft(draft).inline_keyboard;

          pmRes = await tgSendPhotoOrText({
            token,
            chatId: adminId,
            caption: previewHtml,
            draftId: draft.id,
            imageUrl,
            parseMode: 'HTML',
            replyMarkup: {
              inline_keyboard: [
                ...channelButtons,
                [{ text: '✅ Approve & Post (Channel + Group)', callback_data: `approve:${draft.id}` }],
                [
                  { text: '🔄 Regenerate', callback_data: `regen:${draft.id}` },
                  { text: '❌ Skip', callback_data: `skip:${draft.id}` },
                ],
              ],
            },
          });
          if (pmRes.ok) {
            const thoughtLines = [
              `🧠 AI Brain Decision: ${action}`,
              `Soch: ${reasoningHinglish}`,
            ];
            if (draft.pollQuestion && draft.pollOptions.length >= 2) {
              thoughtLines.push(
                '',
                `📊 Poll: ${draft.pollQuestion}`,
                ...draft.pollOptions.map((o, i) => `${i + 1}. ${o}`)
              );
            }
            await tgJson(token, 'sendMessage', {
              chat_id: adminId,
              text: thoughtLines.join('\n'),
              ...(pmRes.messageId
                ? { reply_parameters: { message_id: pmRes.messageId, allow_sending_without_reply: true } }
                : {}),
            });
          }
        }

        draft.adminPmSent = pmRes.ok;
        executionOutcome = pmRes.ok ? 'sent_admin_pm' : 'failed';
        outcomeDetail = pmRes.ok
          ? `Sent "${draft.headline}" preview + Brain thought to Admin PM for 1-Tap Approval.`
          : pmRes.description || 'Failed to deliver preview to Admin PM.';
      } else {
        executionOutcome = 'sent_admin_pm';
        outcomeDetail = `Queued "${draft.headline}" in Boss Desk (configure Telegram to deliver PM preview).`;
      }

      state.queue[0] = draft;
    }

    // ==================== 4. REMEMBER ====================
    const decisionLog: BrainDecisionLog = {
      id: `blog_${crypto.randomBytes(4).toString('hex')}`,
      decidedAt: new Date().toISOString(),
      istClockLabel: ist.istClockLabel,
      action,
      reasoningHinglish,
      chosenTitle,
      chosenMovieId,
      executionOutcome,
      outcomeDetail,
      engineUsed,
      observedSummary: {
        groupMessages24h: groupChatter.length,
        latestDbMoviesCount: candidateDbMovies.length,
        freshSignalsCount: freshSignals.length,
        memory7dCount: state.memory7d.length,
        festivalOrWeekend,
      },
      trigger: params.trigger,
    };

    state.brainLogs = [decisionLog, ...(state.brainLogs || [])].slice(0, 30);
    state.lastBrainCycleAt = decisionLog.decidedAt;
    saveWorkspace(state);

    return {
      ok: true,
      log: decisionLog,
      draft: createdDraft,
      state,
    };
  } finally {
    brainCycleRunning = false;
  }
}
