import crypto from 'node:crypto';
import type {
  GroupBridgeConfig,
  GroupChatterEntry,
  MemoryEntry,
  MissingMovieRequest,
  WorkspaceState,
} from '../src/types.ts';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const BRIDGE_COOLDOWN_MS = 3 * 60 * 60 * 1000; // Min 3h gap between two group teasers so it never feels spammy
const SAFE_HANDLE_RE = /^[A-Za-z0-9_]{4,32}$/;

const MEMORY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'after', 'before',
  'about', 'what', 'when', 'where', 'have', 'will', 'your', 'more', 'most', 'very', 'just',
  'official', 'video', 'watch', 'new', 'latest', 'news', 'update', 'updates', 'movie', 'film',
  'movies', 'films', 'hindi', 'india', 'indian', 'bollywood', 'hollywood', 'netflix', 'prime',
  'hotstar', 'disney', 'youtube', 'trailer', 'teaser', 'review', 'box', 'office', 'day',
]);

export function getTodayIstDate(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function extractMemoryTokens(topic: string): string[] {
  const cleaned = String(topic || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !MEMORY_STOPWORDS.has(t));
  return [...new Set(tokens)].slice(0, 10);
}

export function pruneMemory7d(entries: MemoryEntry[] | undefined): MemoryEntry[] {
  if (!Array.isArray(entries)) return [];
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  return entries
    .filter((entry) => {
      if (!entry || !entry.topic || !entry.recordedAt) return false;
      const ts = new Date(entry.recordedAt).getTime();
      return !Number.isNaN(ts) && ts >= cutoff;
    })
    .slice(0, 250);
}

export function isTopicInMemory7d(
  entries: MemoryEntry[] | undefined,
  candidate: { topic: string; sourceUrl?: string; kind?: MemoryEntry['kind'] }
): boolean {
  const active = pruneMemory7d(entries);
  const normUrl = candidate.sourceUrl?.trim().toLowerCase();
  const candTokens = extractMemoryTokens(candidate.topic);
  const normTopic = candidate.topic.trim().toLowerCase();

  for (const entry of active) {
    if (normUrl && entry.sourceUrl && entry.sourceUrl.trim().toLowerCase() === normUrl) {
      return true;
    }
    if (entry.topic.trim().toLowerCase() === normTopic) {
      return true;
    }
    if (candTokens.length >= 2 && entry.tokens.length >= 2) {
      const entrySet = new Set(entry.tokens);
      const overlap = candTokens.filter((t) => entrySet.has(t)).length;
      const minLen = Math.min(candTokens.length, entry.tokens.length);
      if (overlap >= 2 && overlap / minLen >= 0.6) {
        return true;
      }
    }
  }
  return false;
}

export function recordMemory7d(
  entries: MemoryEntry[] | undefined,
  item: { kind: MemoryEntry['kind']; topic: string; sourceUrl?: string }
): MemoryEntry[] {
  const cleanTopic = String(item.topic || '').trim().slice(0, 140);
  const active = pruneMemory7d(entries);
  if (!cleanTopic) return active;

  // Avoid duplicate entries for the exact same topic within the 7-day window
  if (isTopicInMemory7d(active, { topic: cleanTopic, sourceUrl: item.sourceUrl, kind: item.kind })) {
    return active;
  }

  const nextEntry: MemoryEntry = {
    id: `mem_${crypto.randomBytes(4).toString('hex')}`,
    kind: item.kind,
    topic: cleanTopic,
    tokens: extractMemoryTokens(cleanTopic),
    sourceUrl: item.sourceUrl?.trim() || undefined,
    recordedAt: new Date().toISOString(),
  };
  return [nextEntry, ...active].slice(0, 250);
}

export function getRecentMovieRecs7d(entries: MemoryEntry[] | undefined): string[] {
  return pruneMemory7d(entries)
    .filter((e) => e.kind === 'movie_rec')
    .map((e) => e.topic)
    .slice(0, 25);
}

export function normalizeMissingTitleKey(rawTitle: string): string {
  return String(rawTitle || '')
    .toLowerCase()
    .replace(/["'“”‘’()[\]{}:,!?.-]/g, ' ')
    .replace(/\b(movie|film|web\s*series|series|hindi|dubbed|full|hd|4k|download|bhai|yaar|plz|please)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function recordMissingMovieRequest(
  existing: MissingMovieRequest[] | undefined,
  rawTitle: string,
  requestedBy?: string
): MissingMovieRequest[] {
  const cleanTitle = String(rawTitle || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  const key = normalizeMissingTitleKey(cleanTitle);
  if (!cleanTitle || key.length < 2) {
    return Array.isArray(existing) ? existing : [];
  }

  const list = Array.isArray(existing) ? existing.map((item) => ({ ...item })) : [];
  const nowIso = new Date().toISOString();
  const foundIdx = list.findIndex((item) => item.normalizedKey === key);
  if (foundIdx >= 0) {
    list[foundIdx].count += 1;
    list[foundIdx].lastRequestedAt = nowIso;
    if (requestedBy) list[foundIdx].lastRequestedBy = requestedBy.slice(0, 32);
    if (cleanTitle.length > list[foundIdx].title.length && cleanTitle.length <= 64) {
      list[foundIdx].title = cleanTitle;
    }
  } else {
    list.push({
      id: `miss_${crypto.randomBytes(4).toString('hex')}`,
      title: cleanTitle,
      normalizedKey: key,
      count: 1,
      lastRequestedAt: nowIso,
      lastRequestedBy: requestedBy?.slice(0, 32),
    });
  }

  return list
    .sort((a, b) => b.count - a.count || b.lastRequestedAt.localeCompare(a.lastRequestedAt))
    .slice(0, 60);
}

export function getTopMissingMovies(
  existing: MissingMovieRequest[] | undefined,
  limit = 15
): MissingMovieRequest[] {
  if (!Array.isArray(existing)) return [];
  return [...existing]
    .filter((item) => item && item.title && item.count > 0)
    .sort((a, b) => b.count - a.count || b.lastRequestedAt.localeCompare(a.lastRequestedAt))
    .slice(0, limit);
}

export function pruneGroupChatter24h(entries: GroupChatterEntry[] | undefined): GroupChatterEntry[] {
  if (!Array.isArray(entries)) return [];
  const cutoff = Date.now() - ONE_DAY_MS;
  return entries
    .filter((e) => {
      if (!e || !e.text || !e.recordedAt) return false;
      const ts = new Date(e.recordedAt).getTime();
      return !Number.isNaN(ts) && ts >= cutoff;
    })
    .slice(0, 40);
}

export function recordGroupChatter24h(
  existing: GroupChatterEntry[] | undefined,
  text: string,
  authorName: string
): GroupChatterEntry[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const pruned = pruneGroupChatter24h(existing);
  if (clean.length < 3) return pruned;
  const entry: GroupChatterEntry = {
    text: clean,
    authorName: String(authorName || 'Member').slice(0, 32),
    recordedAt: new Date().toISOString(),
  };
  return [entry, ...pruned].slice(0, 40);
}

export function createDefaultGroupBridge(channelHandle?: string): GroupBridgeConfig {
  const cleaned = String(channelHandle || '').replace(/^@/, '').trim();
  const safeHandle = SAFE_HANDLE_RE.test(cleaned) ? cleaned : 'FlimfyBoxx';
  return {
    enabled: true,
    maxPerDay: 2,
    publicChannelHandle: safeHandle,
    sentTodayDateIst: getTodayIstDate(),
    sentTodayCount: 0,
    lastBridgedAt: null,
  };
}

export function normalizeGroupBridge(bridge: GroupBridgeConfig | undefined, fallbackHandle?: string): GroupBridgeConfig {
  const base = createDefaultGroupBridge(fallbackHandle);
  const todayIst = getTodayIstDate();
  if (!bridge || typeof bridge !== 'object') {
    return base;
  }
  const rawHandle = String(bridge.publicChannelHandle || fallbackHandle || '')
    .replace(/^https?:\/\/(www\.)?(t\.me|telegram\.me)\/(s\/)?/i, '')
    .replace(/^@/, '')
    .split(/[/?#]/)[0]
    .trim();
  const sameDay = bridge.sentTodayDateIst === todayIst;

  return {
    enabled: typeof bridge.enabled === 'boolean' ? bridge.enabled : true,
    maxPerDay: Math.min(2, Math.max(1, Math.round(Number(bridge.maxPerDay) || 2))),
    publicChannelHandle: SAFE_HANDLE_RE.test(rawHandle) ? rawHandle : base.publicChannelHandle,
    sentTodayDateIst: todayIst,
    sentTodayCount: sameDay ? Math.max(0, Number(bridge.sentTodayCount) || 0) : 0,
    lastBridgedAt: bridge.lastBridgedAt || null,
    lastTeaserText: bridge.lastTeaserText,
  };
}

async function resolveLivePublicChannelUsername(state: WorkspaceState): Promise<string> {
  // 1. Prefer live username from Telegram getChat (always authoritative when bot token & channel ID are set)
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim();
  if (token && channelId) {
    try {
      const url = new URL(`https://api.telegram.org/bot${token}/getChat`);
      url.searchParams.set('chat_id', channelId);
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = (await res.json()) as {
          ok?: boolean;
          result?: { username?: string; active_usernames?: string[] };
        };
        const resolved = data.result?.username || data.result?.active_usernames?.[0] || '';
        if (SAFE_HANDLE_RE.test(resolved)) {
          return resolved;
        }
      }
    } catch {
      // Fall through to saved handle
    }
  }

  // 2. Fallback to monitor report username -> configured bridge handle -> channelHandle
  const candidates = [
    state.lastMonitorReport?.channel.username,
    state.groupBridge?.publicChannelHandle,
    state.channelHandle?.replace(/^@/, ''),
  ];
  for (const c of candidates) {
    const clean = String(c || '').replace(/^@/, '').trim();
    if (SAFE_HANDLE_RE.test(clean)) return clean;
  }
  return 'FlimfyBoxx';
}

export function buildCasualGroupTeaser(params: {
  headline: string;
  hasPoll: boolean;
  kicker?: string;
}): string {
  const shortHeadline = String(params.headline || 'naya cinema update')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/[*_`]/g, '')
    .trim()
    .slice(0, 68);

  if (params.hasPoll) {
    return `bhai channel pe abhi "${shortHeadline}" pe mast poll daala hai, jaake vote maaro 🔥`;
  }
  if (/diwali|holi|eid|festiv|weekend/i.test(`${params.kicker || ''} ${shortHeadline}`)) {
    return `bhai channel pe aaj ka special "${shortHeadline}" drop ho gaya hai, check kar lo 🎬`;
  }
  return `bhai channel pe abhi "${shortHeadline}" ka zabardast update daala hai, miss mat karna 🔥`;
}

export async function maybeSendGroupBridgeTeaser(params: {
  state: WorkspaceState;
  headline: string;
  kicker?: string;
  hasPoll: boolean;
  isHype: boolean;
  channelMessageId?: number;
  forceTest?: boolean;
}): Promise<{
  sent: boolean;
  skippedReason?: string;
  teaserText?: string;
  buttonLabel?: string;
  buttonUrl?: string;
}> {
  const bridge = normalizeGroupBridge(
    params.state.groupBridge,
    params.state.lastMonitorReport?.channel.username || params.state.channelHandle
  );
  params.state.groupBridge = bridge;

  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const groupId = process.env.TELEGRAM_GROUP_ID?.trim();
  if (!token || !groupId) {
    return { sent: false, skippedReason: 'TELEGRAM_BOT_TOKEN or TELEGRAM_GROUP_ID not configured.' };
  }

  if (!params.forceTest) {
    if (!bridge.enabled) {
      return { sent: false, skippedReason: 'Group -> Channel Auto Bridge is paused.' };
    }
    if (!params.hasPoll && !params.isHype) {
      return { sent: false, skippedReason: 'Post is not a hype drop or poll (skipping group teaser to avoid spam).' };
    }
    if (bridge.sentTodayCount >= bridge.maxPerDay) {
      return {
        sent: false,
        skippedReason: `Daily anti-spam cap reached (${bridge.sentTodayCount}/${bridge.maxPerDay} sent today IST).`,
      };
    }
    if (bridge.lastBridgedAt) {
      const elapsed = Date.now() - new Date(bridge.lastBridgedAt).getTime();
      if (!Number.isNaN(elapsed) && elapsed < BRIDGE_COOLDOWN_MS) {
        return {
          sent: false,
          skippedReason: 'Waiting for 3-hour cooldown between group teasers so it never feels spammy.',
        };
      }
    }
  }

  const publicHandle = await resolveLivePublicChannelUsername(params.state);
  bridge.publicChannelHandle = publicHandle;

  const teaserText = buildCasualGroupTeaser({
    headline: params.headline,
    hasPoll: params.hasPoll,
    kicker: params.kicker,
  });
  const buttonLabel = `📢 Join @${publicHandle}`;
  const buttonUrl =
    params.channelMessageId && params.channelMessageId > 0
      ? `https://t.me/${publicHandle}/${params.channelMessageId}`
      : `https://t.me/${publicHandle}`;

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: groupId,
      text: teaserText,
      reply_markup: {
        inline_keyboard: [[{ text: buttonLabel, url: buttonUrl }]],
      },
    }),
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { sent: false, skippedReason: `Telegram group teaser failed: ${errText}` };
  }

  bridge.sentTodayCount += 1;
  bridge.lastBridgedAt = new Date().toISOString();
  bridge.lastTeaserText = teaserText;
  params.state.groupBridge = bridge;

  return {
    sent: true,
    teaserText,
    buttonLabel,
    buttonUrl,
  };
}
