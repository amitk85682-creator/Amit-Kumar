import crypto from 'node:crypto';
import type {
  ActiveEventEntry,
  EditorialMemory,
  GroupBridgeConfig,
  GroupChatterEntry,
  GroupConversationTurn,
  HypeStage,
  MemoryEntry,
  MissingMovieRequest,
  PreferredEditorialTone,
  ScoutSignal,
  WorkspaceState,
} from '../src/types.ts';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const TWO_DAYS_MS = 48 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const BRIDGE_COOLDOWN_MS = 3 * 60 * 60 * 1000; // Min 3h gap between two group teasers so it never feels spammy
const AUTOPILOT_MAX_POSTS_PER_DAY = 4;
const AUTOPILOT_MIN_COOLDOWN_MS = 90 * 60 * 1000;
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
  candidate: {
    topic: string;
    sourceUrl?: string;
    kind?: MemoryEntry['kind'];
    stage?: HypeStage;
    channelScope?: 'channel' | 'group';
    dateIst?: string;
  }
): boolean {
  const active = pruneMemory7d(entries);
  const normUrl = candidate.sourceUrl?.trim().toLowerCase();
  const candTokens = extractMemoryTokens(candidate.topic);
  const normTopic = candidate.topic.trim().toLowerCase();
  const candScope =
    candidate.channelScope || (candidate.kind === 'movie_rec' ? 'group' : 'channel');
  const todayIst = candidate.dateIst || getTodayIstDate();

  for (const entry of active) {
    // Exact URL dedupe always applies so the exact same video/article never repeats
    if (normUrl && entry.sourceUrl && entry.sourceUrl.trim().toLowerCase() === normUrl) {
      return true;
    }

    const entryScope = entry.channelScope || (entry.kind === 'movie_rec' ? 'group' : 'channel');

    // Scope isolation: group Movie-Dost recs must NEVER block channel breaking news/trailers
    if (candScope === 'channel' && entryScope === 'group' && candidate.kind !== 'movie_rec') {
      continue;
    }
    if (candidate.kind === 'movie_rec' && entry.kind !== 'movie_rec' && entry.kind !== 'channel_post') {
      continue;
    }

    // Event stage progression: pre_hype earlier MUST allow post_release when the trailer/drop actually arrives
    if (candidate.stage === 'post_release' && entry.stage === 'pre_hype') {
      continue;
    }

    // Festival posts are scoped to their specific IST day so they never double-post same day
    if (candidate.stage === 'festival' && entry.stage === 'festival') {
      if (entry.dateIst && entry.dateIst !== todayIst) {
        continue;
      }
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
  item: {
    kind: MemoryEntry['kind'];
    topic: string;
    sourceUrl?: string;
    stage?: HypeStage;
    channelScope?: 'channel' | 'group';
    dateIst?: string;
  }
): MemoryEntry[] {
  const cleanTopic = String(item.topic || '').trim().slice(0, 140);
  const active = pruneMemory7d(entries);
  if (!cleanTopic) return active;

  const channelScope = item.channelScope || (item.kind === 'movie_rec' ? 'group' : 'channel');
  const stage: HypeStage = item.stage || 'standard';
  const dateIst = item.dateIst || getTodayIstDate();

  // Avoid duplicate entries for the exact same topic/stage within the 7-day window
  if (
    isTopicInMemory7d(active, {
      topic: cleanTopic,
      sourceUrl: item.sourceUrl,
      kind: item.kind,
      stage,
      channelScope,
      dateIst,
    })
  ) {
    return active;
  }

  const nextEntry: MemoryEntry = {
    id: `mem_${crypto.randomBytes(4).toString('hex')}`,
    kind: item.kind,
    topic: cleanTopic,
    tokens: extractMemoryTokens(cleanTopic),
    sourceUrl: item.sourceUrl?.trim() || undefined,
    stage,
    channelScope,
    dateIst,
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

export function pruneGroupConversationLog(
  entries: GroupConversationTurn[] | undefined
): GroupConversationTurn[] {
  if (!Array.isArray(entries)) return [];
  const cutoff = Date.now() - TWO_DAYS_MS;
  return entries
    .filter((e) => {
      if (!e || !e.text || !e.recordedAt) return false;
      const ts = new Date(e.recordedAt).getTime();
      return !Number.isNaN(ts) && ts >= cutoff;
    })
    .slice(-30);
}

export function recordGroupConversationTurn(
  existing: GroupConversationTurn[] | undefined,
  turn: { sender: 'member' | 'dost'; authorName: string; text: string }
): GroupConversationTurn[] {
  const pruned = pruneGroupConversationLog(existing);
  const cleanText = String(turn.text || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  if (!cleanText) return pruned;

  const entry: GroupConversationTurn = {
    id: `turn_${crypto.randomBytes(4).toString('hex')}`,
    sender: turn.sender,
    authorName: String(turn.authorName || (turn.sender === 'dost' ? 'Movie-Dost' : 'Member')).slice(0, 36),
    text: cleanText,
    recordedAt: new Date().toISOString(),
  };
  return [...pruned, entry].slice(-30);
}

export function pruneActiveEvents(entries: ActiveEventEntry[] | undefined): ActiveEventEntry[] {
  if (!Array.isArray(entries)) return [];
  const now = Date.now();
  return entries
    .filter((e) => {
      if (!e || !e.topic || !e.expiresAt) return false;
      const exp = new Date(e.expiresAt).getTime();
      return !Number.isNaN(exp) && exp > now;
    })
    .slice(0, 20);
}

export function upsertActiveEvent(
  existing: ActiveEventEntry[] | undefined,
  event: {
    topic: string;
    stage: HypeStage;
    sourceUrl?: string;
    notes?: string;
    ttlHours?: number;
  }
): ActiveEventEntry[] {
  const cleanTopic = String(event.topic || '').trim().slice(0, 140);
  const active = pruneActiveEvents(existing);
  if (!cleanTopic) return active;

  const tokens = extractMemoryTokens(cleanTopic);
  const nowIso = new Date().toISOString();
  const ttlHours = event.ttlHours ?? (event.stage === 'festival' ? 24 : 72);
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();

  const matchIdx = active.findIndex((entry) => {
    if (entry.topic.trim().toLowerCase() === cleanTopic.toLowerCase()) return true;
    if (tokens.length >= 2 && entry.tokens.length >= 2) {
      const entrySet = new Set(entry.tokens);
      const overlap = tokens.filter((t) => entrySet.has(t)).length;
      const minLen = Math.min(tokens.length, entry.tokens.length);
      return overlap >= 2 && overlap / minLen >= 0.6;
    }
    return false;
  });

  if (matchIdx >= 0) {
    const updated = [...active];
    const prev = updated[matchIdx];
    updated[matchIdx] = {
      ...prev,
      topic: event.stage === 'post_release' ? cleanTopic : prev.topic,
      tokens: tokens.length >= 2 ? tokens : prev.tokens,
      stage: event.stage,
      sourceUrl: event.sourceUrl?.trim() || prev.sourceUrl,
      notes: event.notes?.trim().slice(0, 180) || prev.notes,
      updatedAt: nowIso,
      expiresAt,
    };
    return updated;
  }

  const next: ActiveEventEntry = {
    id: `evt_${crypto.randomBytes(4).toString('hex')}`,
    topic: cleanTopic,
    tokens,
    stage: event.stage,
    sourceUrl: event.sourceUrl?.trim() || undefined,
    notes: event.notes?.trim().slice(0, 180) || undefined,
    updatedAt: nowIso,
    expiresAt,
  };
  return [next, ...active].slice(0, 20);
}

export function createDefaultEditorialMemory(): EditorialMemory {
  return {
    approvedTopics: [],
    skippedTopics: [],
    rewrittenTopics: [],
    learnedRules: [],
    regularMembers: [],
    categoryWeights: {},
    actionWeights: {},
    topicWeights: {},
    preferredTone: 'balanced',
    feedbackStats: {
      approvedCount: 0,
      skippedCount: 0,
      regenCount: 0,
      lastUpdatedAt: null,
    },
  };
}

function clampAffinity(val: number): number {
  return Math.round(Math.max(-10, Math.min(10, val)) * 100) / 100;
}

function normalizeWeightMap(raw: unknown, maxKeys = 40): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [String(k).trim().toLowerCase(), clampAffinity(Number(v) || 0)] as const)
    .filter(([k, v]) => Boolean(k) && Number.isFinite(v) && Math.abs(v) >= 0.05)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, maxKeys);
  return Object.fromEntries(entries);
}

export function normalizeEditorialMemory(raw: EditorialMemory | undefined): EditorialMemory {
  const base = createDefaultEditorialMemory();
  if (!raw || typeof raw !== 'object') return base;
  const tone: PreferredEditorialTone =
    raw.preferredTone === 'punchy_short' || raw.preferredTone === 'witty_funny'
      ? raw.preferredTone
      : 'balanced';
  return {
    approvedTopics: Array.isArray(raw.approvedTopics) ? raw.approvedTopics.slice(0, 20) : [],
    skippedTopics: Array.isArray(raw.skippedTopics) ? raw.skippedTopics.slice(0, 20) : [],
    rewrittenTopics: Array.isArray(raw.rewrittenTopics) ? raw.rewrittenTopics.slice(0, 20) : [],
    learnedRules: Array.isArray(raw.learnedRules) ? raw.learnedRules.slice(0, 8) : [],
    regularMembers: Array.isArray(raw.regularMembers) ? raw.regularMembers.slice(0, 20) : [],
    categoryWeights: normalizeWeightMap(raw.categoryWeights, 20),
    actionWeights: normalizeWeightMap(raw.actionWeights, 10),
    topicWeights: normalizeWeightMap(raw.topicWeights, 40),
    preferredTone: tone,
    feedbackStats: {
      approvedCount: Math.max(0, Number(raw.feedbackStats?.approvedCount) || 0),
      skippedCount: Math.max(0, Number(raw.feedbackStats?.skippedCount) || 0),
      regenCount: Math.max(0, Number(raw.feedbackStats?.regenCount) || 0),
      lastUpdatedAt: raw.feedbackStats?.lastUpdatedAt || null,
    },
  };
}

function inferPreferredTone(mem: EditorialMemory): PreferredEditorialTone {
  const regen = mem.feedbackStats.regenCount;
  const totalDecisions = mem.feedbackStats.approvedCount + mem.feedbackStats.skippedCount;
  const pollWeight = mem.actionWeights?.['post_funny_poll_or_debate'] || 0;

  if (regen >= 2 && (totalDecisions === 0 || regen / Math.max(1, totalDecisions) >= 0.3)) {
    return 'witty_funny';
  }
  if (pollWeight >= 3.5) {
    return 'witty_funny';
  }
  if (regen >= 1) {
    return 'punchy_short';
  }
  return 'balanced';
}

function distillLearnedRules(mem: EditorialMemory): string[] {
  const rules: string[] = [];

  const catEntries = Object.entries(mem.categoryWeights || {});
  const favoredCats = catEntries
    .filter(([, w]) => w >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, w]) => `${k} (+${w.toFixed(1)})`);
  if (favoredCats.length > 0) {
    rules.push(`Boss preferred categories: ${favoredCats.join(', ')}`);
  }

  const avoidedCats = catEntries
    .filter(([, w]) => w <= -2)
    .sort((a, b) => a[1] - b[1])
    .slice(0, 3)
    .map(([k, w]) => `${k} (${w.toFixed(1)})`);
  if (avoidedCats.length > 0) {
    rules.push(`Deprioritize low-interest categories: ${avoidedCats.join(', ')}`);
  }

  const topicEntries = Object.entries(mem.topicWeights || {});
  const favoredTopics = topicEntries
    .filter(([, w]) => w >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([k]) => k);
  if (favoredTopics.length > 0) {
    rules.push(`Boss approves angles featuring: ${favoredTopics.join(', ')}`);
  }

  const avoidedTopics = topicEntries
    .filter(([, w]) => w <= -2)
    .sort((a, b) => a[1] - b[1])
    .slice(0, 4)
    .map(([k]) => k);
  if (avoidedTopics.length > 0) {
    rules.push(`Avoid dry/repeated angles around: ${avoidedTopics.join(', ')}`);
  }

  const actionEntries = Object.entries(mem.actionWeights || {});
  const topAction = actionEntries.filter(([, w]) => w >= 2.5).sort((a, b) => b[1] - a[1])[0];
  if (topAction) {
    rules.push(`Preferred Brain action style: ${topAction[0].toUpperCase()} (+${topAction[1].toFixed(1)})`);
  }

  if (mem.preferredTone === 'witty_funny') {
    rules.push('Tone preference: Keep captions witty, punchy & human-funny on first draft.');
  } else if (mem.preferredTone === 'punchy_short') {
    rules.push('Tone preference: Keep captions extra crisp and concise.');
  }

  if (mem.regularMembers.length >= 2) {
    const topInterests = new Map<string, number>();
    for (const member of mem.regularMembers) {
      for (const interest of member.interests) {
        topInterests.set(interest, (topInterests.get(interest) || 0) + 1);
      }
    }
    const sorted = [...topInterests.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k]) => k);
    if (sorted.length > 0) {
      rules.push(`Active group audience likes: ${sorted.join(', ')}`);
    }
  }

  return rules.slice(0, 8);
}

function applyWeightDecayAndDelta(
  weights: Record<string, number>,
  key: string | undefined,
  delta: number,
  maxKeys: number
): Record<string, number> {
  const decayed: Record<string, number> = {};
  for (const [k, v] of Object.entries(weights)) {
    const nextVal = clampAffinity(v * 0.92);
    if (Math.abs(nextVal) >= 0.05) {
      decayed[k] = nextVal;
    }
  }
  const cleanKey = String(key || '').trim().toLowerCase();
  if (cleanKey) {
    decayed[cleanKey] = clampAffinity((decayed[cleanKey] || 0) + delta);
  }
  return normalizeWeightMap(decayed, maxKeys);
}

export function recordBossFeedback(
  existing: EditorialMemory | undefined,
  feedback: {
    outcome: 'approved' | 'skipped' | 'regenerated';
    topic: string;
    category?: string;
    brainAction?: string;
  }
): EditorialMemory {
  const mem = normalizeEditorialMemory(existing);
  const cleanTopic = String(feedback.topic || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  if (!cleanTopic) return mem;

  const label = [feedback.brainAction || feedback.category || '', cleanTopic]
    .filter(Boolean)
    .join(': ')
    .slice(0, 110);

  const catDelta =
    feedback.outcome === 'approved' ? 2.0 : feedback.outcome === 'skipped' ? -2.0 : -0.4;
  const topicDelta =
    feedback.outcome === 'approved' ? 1.5 : feedback.outcome === 'skipped' ? -1.5 : 0;

  mem.categoryWeights = applyWeightDecayAndDelta(
    mem.categoryWeights || {},
    feedback.category,
    catDelta,
    20
  );
  mem.actionWeights = applyWeightDecayAndDelta(
    mem.actionWeights || {},
    feedback.brainAction,
    catDelta,
    10
  );

  // Decay topic weights once, then boost/penalize tokens of this topic
  let nextTopics = applyWeightDecayAndDelta(mem.topicWeights || {}, undefined, 0, 40);
  if (topicDelta !== 0) {
    for (const tok of extractMemoryTokens(cleanTopic).slice(0, 5)) {
      nextTopics[tok] = clampAffinity((nextTopics[tok] || 0) + topicDelta);
    }
    nextTopics = normalizeWeightMap(nextTopics, 40);
  }
  mem.topicWeights = nextTopics;

  if (feedback.outcome === 'approved') {
    mem.feedbackStats.approvedCount += 1;
    mem.approvedTopics = [label, ...mem.approvedTopics.filter((t) => t !== label)].slice(0, 20);
  } else if (feedback.outcome === 'skipped') {
    mem.feedbackStats.skippedCount += 1;
    mem.skippedTopics = [label, ...mem.skippedTopics.filter((t) => t !== label)].slice(0, 20);
  } else {
    mem.feedbackStats.regenCount += 1;
    mem.rewrittenTopics = [label, ...mem.rewrittenTopics.filter((t) => t !== label)].slice(0, 20);
  }

  mem.preferredTone = inferPreferredTone(mem);
  mem.feedbackStats.lastUpdatedAt = new Date().toISOString();
  mem.learnedRules = distillLearnedRules(mem);
  return mem;
}

export function scoreSignalByPreference(
  signal: ScoutSignal,
  editorial: EditorialMemory | undefined
): number {
  const mem = normalizeEditorialMemory(editorial);
  const catWeight = mem.categoryWeights?.[signal.category.toLowerCase()] || 0;
  const topicTokens = extractMemoryTokens(`${signal.title} ${signal.summary || ''}`);

  let topicScore = 0;
  let matched = 0;
  for (const tok of topicTokens) {
    const w = mem.topicWeights?.[tok];
    if (typeof w === 'number') {
      topicScore += w;
      matched += 1;
    }
  }
  const normalizedTopicScore = matched > 0 ? Math.max(-6, Math.min(6, topicScore / Math.sqrt(matched))) : 0;
  const stageBonus =
    signal.hypeStage === 'festival'
      ? 2.0
      : signal.hypeStage === 'post_release'
        ? 1.5
        : signal.isHypeEvent
          ? 0.8
          : 0;

  return Math.round((catWeight + normalizedTopicScore + stageBonus) * 100) / 100;
}

export function rankSignalsByPreference(
  signals: ScoutSignal[],
  editorial: EditorialMemory | undefined
): Array<{ signal: ScoutSignal; preferenceScore: number }> {
  return signals
    .map((signal, index) => ({
      signal,
      preferenceScore: scoreSignalByPreference(signal, editorial),
      index,
    }))
    .sort((a, b) => b.preferenceScore - a.preferenceScore || a.index - b.index)
    .map(({ signal, preferenceScore }) => ({ signal, preferenceScore }));
}

export function buildPreferenceGuidanceForDraft(editorial: EditorialMemory | undefined): string {
  const mem = normalizeEditorialMemory(editorial);
  const parts: string[] = [];

  if (mem.preferredTone === 'witty_funny') {
    parts.push('Learned Boss Tone: Extra witty, playful & punchy Hinglish (avoid dry textbook reporting).');
  } else if (mem.preferredTone === 'punchy_short') {
    parts.push('Learned Boss Tone: Ultra-crisp, tight Hinglish sentences.');
  }

  if (mem.learnedRules.length > 0) {
    parts.push(...mem.learnedRules.slice(0, 3));
  }

  return parts.join(' | ').slice(0, 320);
}

const MEMBER_INTEREST_KEYWORDS = [
  'thriller', 'horror', 'comedy', 'action', 'sci-fi', 'scifi', 'anime', 'marvel', 'avengers',
  'bollywood', 'hollywood', 'south', 'kdrama', 'korean', 'mystery', 'crime', 'romance',
];

export function recordGroupMemberInteraction(
  existing: EditorialMemory | undefined,
  params: { authorName: string; message: string }
): EditorialMemory {
  const mem = normalizeEditorialMemory(existing);
  const name = String(params.authorName || '').trim().slice(0, 32);
  if (!name || name.toLowerCase() === 'member' || name.toLowerCase().includes('movie-dost')) {
    return mem;
  }

  const lower = String(params.message || '').toLowerCase();
  const detected = MEMBER_INTEREST_KEYWORDS.filter((kw) => lower.includes(kw));
  const nowIso = new Date().toISOString();

  const idx = mem.regularMembers.findIndex((m) => m.name.toLowerCase() === name.toLowerCase());
  if (idx >= 0) {
    const prev = mem.regularMembers[idx];
    const mergedInterests = Array.from(new Set([...detected, ...prev.interests])).slice(0, 6);
    const updated = {
      ...prev,
      interests: mergedInterests,
      interactionCount: prev.interactionCount + 1,
      lastSeenAt: nowIso,
    };
    const rest = mem.regularMembers.filter((_, i) => i !== idx);
    mem.regularMembers = [updated, ...rest].slice(0, 20);
  } else {
    mem.regularMembers = [
      {
        name,
        interests: detected.slice(0, 6),
        interactionCount: 1,
        lastSeenAt: nowIso,
      },
      ...mem.regularMembers,
    ].slice(0, 20);
  }

  mem.learnedRules = distillLearnedRules(mem);
  return mem;
}

export function buildMemoryContextBrief(state: WorkspaceState): string {
  const activeEvents = pruneActiveEvents(state.activeEvents);
  const editorial = normalizeEditorialMemory(state.editorialMemory);
  const turns = pruneGroupConversationLog(state.groupConversationLog);

  const lines: string[] = [];

  if (activeEvents.length > 0) {
    lines.push('ACTIVE STORYLINES / EVENTS (Layer 1 Working Memory):');
    for (const evt of activeEvents.slice(0, 5)) {
      lines.push(`- [${evt.stage}] ${evt.topic}${evt.notes ? ` (${evt.notes})` : ''}`);
    }
  }

  if (editorial.learnedRules.length > 0 || editorial.approvedTopics.length > 0 || editorial.skippedTopics.length > 0) {
    lines.push('LEARNED BOSS TASTE & PREFERENCES (Layer 3 Long-Term Memory):');
    for (const rule of editorial.learnedRules.slice(0, 5)) {
      lines.push(`- Rule: ${rule}`);
    }
    if (editorial.skippedTopics.length > 0) {
      lines.push(`- Recently skipped by Boss: ${editorial.skippedTopics.slice(0, 3).join(' | ')}`);
    }
    if (editorial.approvedTopics.length > 0) {
      lines.push(`- Recently approved by Boss: ${editorial.approvedTopics.slice(0, 3).join(' | ')}`);
    }
  }

  if (editorial.regularMembers.length > 0) {
    const regulars = editorial.regularMembers
      .slice(0, 5)
      .map((m) => `${m.name}${m.interests.length > 0 ? ` (${m.interests.slice(0, 3).join('/')})` : ''}`);
    lines.push(`GROUP REGULARS: ${regulars.join(', ')}`);
  }

  if (turns.length > 0) {
    lines.push(`RECENT GROUP CONVERSATION TURNS (${turns.length} persisted across restarts):`);
    for (const t of turns.slice(-6)) {
      lines.push(`- ${t.authorName}: "${t.text.slice(0, 120)}"`);
    }
  }

  return lines.join('\n');
}

export function enforceHeadlineAndCaptionTruth(params: {
  signalTitle: string;
  signalSummary?: string;
  hypeStage: string;
  headline: string;
  caption: string;
}): { headline: string; caption: string } {
  const sourceBlob = `${params.signalTitle} ${params.signalSummary || ''}`.toLowerCase();
  const isPreReleaseSource =
    params.hypeStage === 'pre_hype' ||
    /\b(to release today|releasing today|what to expect|ahead of|set to drop|upcoming|coming today|aane wala|slated)\b/i.test(
      sourceBlob
    );

  const cleanSourceHeadline = params.signalTitle.replace(/\s[-|–—]\s[^-|–—]{2,60}$/, '').trim();
  let headline = String(params.headline || cleanSourceHeadline).trim();
  let caption = String(params.caption || '').trim();

  // 1. Entity grounding: generated headline+caption must reference core topic tokens from source
  const sourceTokens = extractMemoryTokens(cleanSourceHeadline);
  const generatedTokens = new Set(extractMemoryTokens(`${headline} ${caption}`));
  if (sourceTokens.length >= 2 && !sourceTokens.some((t) => generatedTokens.has(t))) {
    headline = cleanSourceHeadline.slice(0, 72);
    caption = `${cleanSourceHeadline}. Latest verified update neeche link par padh sakte ho.`;
  }

  // 2. Stage integrity: pre-release sources cannot be rewritten as "out now / review"
  if (isPreReleaseSource) {
    if (/\b(review|out now|just dropped)\b/i.test(headline)) {
      headline = cleanSourceHeadline.slice(0, 72);
    }
    if (/\b(abhi aaya hai|aa gaya hai|out now|just dropped|review dekh ke|watch now)\b/i.test(caption)) {
      caption = `${cleanSourceHeadline} — aaj official drop aane wala hai, fans kaafi excited hain. Poora update neeche link par padh sakte ho.`;
    }
  }

  // 3. Numeric grounding: block invented box-office / percentage figures not present in source
  const inventedNumMatches = caption.match(/\b\d[\d,.-]*\s*(?:crore|cr|million|billion|lakh|%)\b/gi) || [];
  for (const m of inventedNumMatches) {
    const num = m.match(/\d[\d,.-]*/)?.[0] || '';
    if (num && !sourceBlob.includes(num.toLowerCase())) {
      caption = `${cleanSourceHeadline}. Latest verified entertainment update neeche link par check kar sakte ho.`;
      break;
    }
  }

  // 4. Date & Year grounding: block invented release dates (e.g. "12 Jan 2027") not present in source
  const inventedDateMatches =
    caption.match(
      /\b(?:\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+20\d{2})?|202[5-9])\b/gi
    ) || [];
  for (const d of inventedDateMatches) {
    if (!sourceBlob.includes(d.toLowerCase().trim())) {
      caption = `${cleanSourceHeadline}. Poori details aur official update neeche link par check kar sakte ho.`;
      break;
    }
  }

  return { headline: headline.slice(0, 72), caption };
}

export function isAlreadyInQueueOrRecentBrain(topic: string, state: WorkspaceState): boolean {
  const normTopic = String(topic || '').trim().toLowerCase();
  if (!normTopic) return false;
  const candTokens = extractMemoryTokens(normTopic);
  const cutoffMs = Date.now() - 72 * 60 * 60 * 1000;

  const matchesTitle = (other: string | undefined) => {
    const o = String(other || '').trim().toLowerCase();
    if (!o) return false;
    if (o === normTopic || o.includes(normTopic) || normTopic.includes(o)) return true;
    const oTokens = extractMemoryTokens(o);
    if (candTokens.length >= 2 && oTokens.length >= 2) {
      const oSet = new Set(oTokens);
      const overlap = candTokens.filter((t) => oSet.has(t)).length;
      const minLen = Math.min(candTokens.length, oTokens.length);
      return overlap >= 2 && overlap / minLen >= 0.6;
    }
    return false;
  };

  for (const q of state.queue || []) {
    const ts = new Date(q.createdAt).getTime();
    if (!Number.isNaN(ts) && ts < cutoffMs) continue;
    if (matchesTitle(q.sourceTitle) || matchesTitle(q.headline)) return true;
  }

  for (const b of (state.brainLogs || []).slice(0, 10)) {
    if (matchesTitle(b.chosenTitle)) return true;
  }

  return false;
}

export function enforceMovieDostSafety(params: {
  reply: string;
  specificTitleMissingInCatalog: boolean;
}): string {
  let clean = String(params.reply || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b(t\.me|telegram\.me)\/\S+/gi, '')
    .replace(/\b(as an ai|as a language model|i am an ai)\b[^.!\n]*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    params.specificTitleMissingInCatalog &&
    /\b(available hai|download kar|neeche button|flimfybox pe hai|link neeche)\b/i.test(clean)
  ) {
    return 'bhai ye abhi FlimfyBox pe nahi hai, main boss ko note kara deta hoon';
  }
  return clean || 'bhai abhi ispe koi pakka update nahi mila, thodi der mein dekhte hain';
}

export function checkAutopilotHardGuard(
  state: WorkspaceState,
  nowOverride?: Date
): { allowed: boolean; reason?: string; dateIst: string } {
  const now = nowOverride || new Date();
  const dateIst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hh = Number(parts.find((p) => p.type === 'hour')?.value || '0');
  const mm = Number(parts.find((p) => p.type === 'minute')?.value || '0');
  const minutesOfDay = hh * 60 + mm;

  // Hard Quiet Hours: 00:30 - 07:30 IST
  if (minutesOfDay >= 30 && minutesOfDay < 450) {
    return {
      allowed: false,
      dateIst,
      reason: 'Hard quiet-hours lock active (00:30-07:30 IST).',
    };
  }

  const guard = state.autopilotGuard;
  const postsToday = guard && guard.dateIst === dateIst ? guard.postsTodayCount : 0;
  if (postsToday >= AUTOPILOT_MAX_POSTS_PER_DAY) {
    return {
      allowed: false,
      dateIst,
      reason: `Autopilot daily cap reached (${postsToday}/${AUTOPILOT_MAX_POSTS_PER_DAY} IST).`,
    };
  }

  if (guard?.lastPostAt) {
    const elapsed = now.getTime() - new Date(guard.lastPostAt).getTime();
    if (!Number.isNaN(elapsed) && elapsed >= 0 && elapsed < AUTOPILOT_MIN_COOLDOWN_MS) {
      const minsLeft = Math.ceil((AUTOPILOT_MIN_COOLDOWN_MS - elapsed) / 60000);
      return {
        allowed: false,
        dateIst,
        reason: `Autopilot 90-min anti-spam cooldown active (${minsLeft}m remaining).`,
      };
    }
  }

  return { allowed: true, dateIst };
}

export function recordAutopilotChannelPost(
  state: WorkspaceState,
  nowOverride?: Date
): NonNullable<WorkspaceState['autopilotGuard']> {
  const now = nowOverride || new Date();
  const dateIst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const prev = state.autopilotGuard;
  const prevCount = prev && prev.dateIst === dateIst ? prev.postsTodayCount : 0;
  return {
    dateIst,
    postsTodayCount: prevCount + 1,
    lastPostAt: now.toISOString(),
  };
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
