import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import type { DraftItem, WorkspaceState } from '../src/types.ts';
import {
  createDefaultEditorialMemory,
  createDefaultGroupBridge,
  getTodayIstDate,
  normalizeEditorialMemory,
  normalizeGroupBridge,
  pruneActiveEvents,
  pruneGroupChatter24h,
  pruneGroupConversationLog,
  pruneMemory7d,
} from './memoryBridge.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_PATH = path.join(DATA_DIR, 'workspace.json');
const POSTERS_DIR = path.join(DATA_DIR, 'posters');
const PG_STATE_KEY = 'flimfybox_media_team_workspace_v1';

const LEGACY_DEMO_IDS = new Set(['draft_doomsday_hype', 'draft_diwali_special']);
const VERIFIED_DEFAULT_CHANNELS = ['tseries', 'Marvel_Studios_News', 'hollywoodmoviesnews'];
const LEGACY_PLACEHOLDER_CHANNELS = new Set([
  'bollywoodhungama',
  'marvelstudiosnews',
  'netflix_india_updates',
]);

let statePool: Pool | null = null;
let pgStateReady = false;
let inMemoryState: WorkspaceState | null = null;
let pendingPgSync: Promise<void> = Promise.resolve();

function createInitialState(): WorkspaceState {
  return {
    brandName: 'FlimfyBox',
    channelHandle: '@FlimfyBoxx',
    // Strict default: 1-Tap Admin PM Approval (NEVER auto-publishes without Boss enabling Autopilot)
    mode: 'approval',
    scoutIntervalHours: 2,
    competitorHandles: [...VERIFIED_DEFAULT_CHANNELS],
    schedule: [
      {
        id: 'slot_morning',
        timeIst: '09:30',
        label: 'Morning Hype & Festival Drop',
        contentType: 'Live Festival Check / Verified News',
        enabled: true,
      },
      {
        id: 'slot_afternoon',
        timeIst: '14:30',
        label: 'Bollywood & OTT News Desk',
        contentType: 'Live RSS Breaking Card + Hinglish Take',
        enabled: true,
      },
      {
        id: 'slot_evening',
        timeIst: '19:30',
        label: 'Trailer Reaction & Poll',
        contentType: 'Live YouTube Drop Breakdown + Poll',
        enabled: true,
      },
      {
        id: 'slot_night',
        timeIst: '22:30',
        label: 'Midnight Watchlist Adda',
        contentType: 'Live TMDB / OTT Pick + Debate',
        enabled: true,
      },
    ],
    dostConfig: {
      enabled: true,
      spamFilterEnabled: true,
      replyProbability: 0.4,
      banterStyle: 'chill',
      spoilerGuard: true,
    },
    groupBridge: createDefaultGroupBridge('FlimfyBoxx'),
    autopilotGuard: { dateIst: getTodayIstDate(), postsTodayCount: 0, lastPostAt: null },
    memory7d: [],
    groupConversationLog: [],
    activeEvents: [],
    editorialMemory: createDefaultEditorialMemory(),
    bossStudioState: { posts: {}, pendingMediaByAdmin: {} },
    missingRequests: [],
    recentGroupChatter24h: [],
    brainLogs: [],
    lastBrainCycleAt: null,
    lastAutoSlotKeys: [],
    queue: [],
    lastSignals: [],
    lastScoutedAt: null,
    dailyBrief: null,
    spamBlockedCount: 0,
    aiCallsSavedCount: 0,
    metricsVersion: 2,
  };
}

function sanitizeLoadedQueue(queue: DraftItem[]): DraftItem[] {
  return (Array.isArray(queue) ? queue : []).filter((item) => {
    if (!item || typeof item.id !== 'string') return false;
    if (LEGACY_DEMO_IDS.has(item.id)) return false;
    if (!item.isVerifiedLive) return false;
    if (item.sourceCategory !== 'festival' && (!item.sourceUrl || !item.sourceUrl.startsWith('https://'))) {
      return false;
    }
    return true;
  });
}

function normalizeWorkspaceState(raw: Partial<WorkspaceState>): { state: WorkspaceState; changed: boolean } {
  const base = createInitialState();
  const parsed: WorkspaceState = {
    ...base,
    ...raw,
    dostConfig: { ...base.dostConfig, ...(raw.dostConfig || {}) },
    schedule: Array.isArray(raw.schedule) && raw.schedule.length > 0 ? raw.schedule : base.schedule,
  };

  const cleanedQueue = sanitizeLoadedQueue(parsed.queue);
  let changed = cleanedQueue.length !== (raw.queue?.length || 0);
  parsed.queue = cleanedQueue;

  if (parsed.mode !== 'approval' && parsed.mode !== 'autopilot') {
    parsed.mode = 'approval';
    changed = true;
  }

  if (
    Array.isArray(parsed.competitorHandles) &&
    parsed.competitorHandles.length > 0 &&
    parsed.competitorHandles.every((h) => LEGACY_PLACEHOLDER_CHANNELS.has(h))
  ) {
    parsed.competitorHandles = [...VERIFIED_DEFAULT_CHANNELS];
    changed = true;
  }

  if ((parsed.metricsVersion ?? 0) < 2) {
    parsed.spamBlockedCount = 0;
    parsed.aiCallsSavedCount = 0;
    parsed.metricsVersion = 2;
    if (parsed.lastMonitorReport?.operations) {
      parsed.lastMonitorReport.operations.spamBlockedCount = 0;
      parsed.lastMonitorReport.operations.aiCallsSavedCount = 0;
    }
    changed = true;
  }

  if (typeof parsed.spamBlockedCount !== 'number' || parsed.spamBlockedCount < 0) {
    parsed.spamBlockedCount = 0;
    changed = true;
  }
  if (typeof parsed.aiCallsSavedCount !== 'number' || parsed.aiCallsSavedCount < 0) {
    parsed.aiCallsSavedCount = 0;
    changed = true;
  }

  const fallbackHandle = parsed.lastMonitorReport?.channel?.username || parsed.channelHandle;
  const normalizedBridge = normalizeGroupBridge(parsed.groupBridge, fallbackHandle);
  if (JSON.stringify(parsed.groupBridge) !== JSON.stringify(normalizedBridge)) {
    parsed.groupBridge = normalizedBridge;
    changed = true;
  }

  const todayIst = getTodayIstDate();
  const prevGuard = parsed.autopilotGuard;
  const normalizedGuard =
    prevGuard && prevGuard.dateIst === todayIst
      ? {
          dateIst: todayIst,
          postsTodayCount: Math.max(0, Number(prevGuard.postsTodayCount) || 0),
          lastPostAt: prevGuard.lastPostAt || null,
        }
      : {
          dateIst: todayIst,
          postsTodayCount: 0,
          lastPostAt: prevGuard?.lastPostAt || null,
        };
  if (JSON.stringify(parsed.autopilotGuard) !== JSON.stringify(normalizedGuard)) {
    parsed.autopilotGuard = normalizedGuard;
    changed = true;
  }

  const prunedMemory = pruneMemory7d(parsed.memory7d);
  if (!Array.isArray(parsed.memory7d) || prunedMemory.length !== parsed.memory7d.length) {
    parsed.memory7d = prunedMemory;
    changed = true;
  }

  const prunedGroupLog = pruneGroupConversationLog(parsed.groupConversationLog);
  if (
    !Array.isArray(parsed.groupConversationLog) ||
    prunedGroupLog.length !== parsed.groupConversationLog.length
  ) {
    parsed.groupConversationLog = prunedGroupLog;
    changed = true;
  }

  const prunedEvents = pruneActiveEvents(parsed.activeEvents);
  if (!Array.isArray(parsed.activeEvents) || prunedEvents.length !== parsed.activeEvents.length) {
    parsed.activeEvents = prunedEvents;
    changed = true;
  }

  const normalizedEditorial = normalizeEditorialMemory(parsed.editorialMemory);
  if (JSON.stringify(parsed.editorialMemory) !== JSON.stringify(normalizedEditorial)) {
    parsed.editorialMemory = normalizedEditorial;
    changed = true;
  }

  if (!parsed.bossStudioState || typeof parsed.bossStudioState !== 'object') {
    parsed.bossStudioState = { posts: {}, pendingMediaByAdmin: {} };
    changed = true;
  } else {
    if (!parsed.bossStudioState.posts || typeof parsed.bossStudioState.posts !== 'object') {
      parsed.bossStudioState.posts = {};
      changed = true;
    }
    if (
      !parsed.bossStudioState.pendingMediaByAdmin ||
      typeof parsed.bossStudioState.pendingMediaByAdmin !== 'object'
    ) {
      parsed.bossStudioState.pendingMediaByAdmin = {};
      changed = true;
    }
  }

  if (!Array.isArray(parsed.missingRequests)) {
    parsed.missingRequests = [];
    changed = true;
  }

  const prunedChatter = pruneGroupChatter24h(parsed.recentGroupChatter24h);
  if (!Array.isArray(parsed.recentGroupChatter24h) || prunedChatter.length !== parsed.recentGroupChatter24h.length) {
    parsed.recentGroupChatter24h = prunedChatter;
    changed = true;
  }

  if (!Array.isArray(parsed.brainLogs)) {
    parsed.brainLogs = [];
    changed = true;
  } else if (parsed.brainLogs.length > 30) {
    parsed.brainLogs = parsed.brainLogs.slice(0, 30);
    changed = true;
  }

  if (parsed.lastBrainCycleAt === undefined) {
    parsed.lastBrainCycleAt = null;
  }

  if (!Array.isArray(parsed.lastAutoSlotKeys)) {
    parsed.lastAutoSlotKeys = [];
    changed = true;
  } else if (parsed.lastAutoSlotKeys.length > 40) {
    parsed.lastAutoSlotKeys = parsed.lastAutoSlotKeys.slice(-40);
    changed = true;
  }

  return { state: parsed, changed };
}

function getPgStatePool(): Pool | null {
  const dbUrl = (process.env.FLIMFYBOX_DATABASE_URL || '').trim().replace(/^['"]|['"]$/g, '');
  if (!dbUrl || !/^postgres(ql)?:\/\//i.test(dbUrl)) {
    return null;
  }
  if (!statePool) {
    const needsSsl = !/localhost|127\.0\.0\.1/i.test(dbUrl);
    statePool = new Pool({
      connectionString: dbUrl,
      max: 2,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 7000,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    });
  }
  return statePool;
}

function writeLocalJson(state: WorkspaceState): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
  } catch {
    // Non-fatal on ephemeral / read-only disks
  }
}

function readLocalJson(): Partial<WorkspaceState> | null {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const raw = fs.readFileSync(STATE_PATH, 'utf-8');
      return JSON.parse(raw) as Partial<WorkspaceState>;
    }
  } catch {
    // Ignore corrupt local file
  }
  return null;
}

function buildPgStatePayload(state: WorkspaceState): WorkspaceState {
  // Keep persisted JSON compact and Render restart-safe (never store huge ephemeral blobs)
  return {
    ...state,
    lastSignals: (state.lastSignals || []).slice(0, 35),
    queue: (state.queue || []).slice(0, 30),
    autopilotGuard: state.autopilotGuard,
    memory7d: pruneMemory7d(state.memory7d),
    groupConversationLog: pruneGroupConversationLog(state.groupConversationLog),
    activeEvents: pruneActiveEvents(state.activeEvents),
    editorialMemory: normalizeEditorialMemory(state.editorialMemory),
    bossStudioState: state.bossStudioState || { posts: {}, pendingMediaByAdmin: {} },
    missingRequests: (state.missingRequests || []).slice(0, 60),
    recentGroupChatter24h: pruneGroupChatter24h(state.recentGroupChatter24h),
    brainLogs: (state.brainLogs || []).slice(0, 30),
    lastBrainCycleAt: state.lastBrainCycleAt || null,
    lastAutoSlotKeys: (state.lastAutoSlotKeys || []).slice(-40),
  };
}

function schedulePgStatePersist(state: WorkspaceState): void {
  const pool = getPgStatePool();
  if (!pool || !pgStateReady) return;

  const snapshot = buildPgStatePayload(state);
  pendingPgSync = pendingPgSync
    .then(async () => {
      await pool.query(
        `INSERT INTO ai_media_team_state (state_key, payload, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (state_key)
         DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        [PG_STATE_KEY, JSON.stringify(snapshot)]
      );
    })
    .catch(() => {
      // Non-fatal: local JSON copy remains intact and next save retries
    });
}

/**
 * Bootstraps isolated PostgreSQL state persistence (`ai_media_team_state` ONLY).
 * Strictly NEVER touches `movies` or `adult_videos`.
 * Hydrates in-memory + local JSON from PostgreSQL so Render restarts keep mode,
 * 7-day no-repeat memory, Group Bridge caps, and Top Missing Movie Requests.
 */
export async function initStateStore(): Promise<{ pgReady: boolean; hydratedFromPg: boolean }> {
  const localRaw = readLocalJson();
  const localNormalized = normalizeWorkspaceState(localRaw || {}).state;
  inMemoryState = localNormalized;

  const pool = getPgStatePool();
  if (!pool) {
    writeLocalJson(localNormalized);
    return { pgReady: false, hydratedFromPg: false };
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_media_team_state (
        state_key TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    pgStateReady = true;

    const res = await pool.query(
      'SELECT payload FROM ai_media_team_state WHERE state_key = $1 LIMIT 1',
      [PG_STATE_KEY]
    );
    const row = res.rows[0] as { payload?: Partial<WorkspaceState> } | undefined;

    if (row?.payload && typeof row.payload === 'object') {
      const { state: hydrated } = normalizeWorkspaceState(row.payload);
      inMemoryState = hydrated;
      writeLocalJson(hydrated);
      return { pgReady: true, hydratedFromPg: true };
    }

    // First-time seed into isolated ai_media_team_state table
    await pool.query(
      `INSERT INTO ai_media_team_state (state_key, payload, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (state_key)
       DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [PG_STATE_KEY, JSON.stringify(buildPgStatePayload(localNormalized))]
    );
    writeLocalJson(localNormalized);
    return { pgReady: true, hydratedFromPg: false };
  } catch {
    pgStateReady = false;
    writeLocalJson(localNormalized);
    return { pgReady: false, hydratedFromPg: false };
  }
}

export function isPgStateActive(): boolean {
  return pgStateReady;
}

export function loadWorkspace(): WorkspaceState {
  if (inMemoryState) {
    // Re-normalize lightweight time-dependent fields (IST date rollover & 7-day pruning)
    const { state, changed } = normalizeWorkspaceState(inMemoryState);
    inMemoryState = state;
    if (changed) {
      saveWorkspace(state);
    }
    return structuredClone(state);
  }

  const localRaw = readLocalJson();
  const { state, changed } = normalizeWorkspaceState(localRaw || {});
  inMemoryState = state;
  if (changed || !localRaw) {
    writeLocalJson(state);
  }
  return structuredClone(state);
}

export function saveWorkspace(state: WorkspaceState): void {
  const { state: normalized } = normalizeWorkspaceState(state);
  inMemoryState = normalized;
  writeLocalJson(normalized);
  schedulePgStatePersist(normalized);
}

export async function flushPgState(): Promise<void> {
  await pendingPgSync;
}

/** Strips server-only fields (like password hash) before sending state to the Web Dashboard */
export function sanitizeStateForClient(state: WorkspaceState): WorkspaceState {
  const copy = structuredClone(state);
  delete copy.authPasswordHash;
  return copy;
}

const SAFE_DRAFT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

export function saveDraftPosterPng(draftId: string, pngBase64OrDataUrl: string): Buffer {
  if (!SAFE_DRAFT_ID_RE.test(draftId)) {
    throw new Error('Invalid draft identifier for poster storage.');
  }
  const rawBase64 = pngBase64OrDataUrl.replace(/^data:image\/png;base64,/, '').trim();
  const buffer = Buffer.from(rawBase64, 'base64');

  // Verify PNG magic signature (89 50 4E 47 0D 0A 1A 0A) and reasonable size (<= 8MB)
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 64 || buffer.length > 8 * 1024 * 1024 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Rendered poster image must be a valid PNG file.');
  }

  if (!fs.existsSync(POSTERS_DIR)) {
    fs.mkdirSync(POSTERS_DIR, { recursive: true });
  }
  const target = path.resolve(POSTERS_DIR, `${draftId}.png`);
  if (!target.startsWith(POSTERS_DIR + path.sep)) {
    throw new Error('Invalid poster file path.');
  }
  fs.writeFileSync(target, buffer);
  return buffer;
}

export function loadDraftPosterPng(draftId: string): Buffer | null {
  if (!SAFE_DRAFT_ID_RE.test(draftId)) return null;
  const target = path.resolve(POSTERS_DIR, `${draftId}.png`);
  if (!target.startsWith(POSTERS_DIR + path.sep)) return null;
  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target);
}
