export type PublishMode = 'approval' | 'autopilot';

export type PosterTheme = 'hype' | 'festival' | 'premiere' | 'ott';

export type SignalCategory =
  | 'bollywood'
  | 'hollywood'
  | 'ott'
  | 'anime'
  | 'trailer'
  | 'tmdb'
  | 'competitor'
  | 'festival'
  | 'trends'
  | 'meme'
  | 'world_news';

export type HypeStage = 'pre_hype' | 'post_release' | 'festival' | 'standard';

export interface ScoutSignal {
  id: string;
  source: string;
  category: SignalCategory;
  title: string;
  summary: string;
  url: string;
  publishedAt: string;
  isHypeEvent: boolean;
  hypeStage: HypeStage;
  isVerifiedLive: boolean;
  backdropUrl?: string;
  recentlyCovered?: boolean;
}

export interface DraftItem {
  id: string;
  status: 'pending' | 'published' | 'skipped';
  createdAt: string;
  publishedAt?: string;
  sourceTitle: string;
  sourceLabel: string;
  sourceUrl: string;
  sourceCategory: SignalCategory;
  isVerifiedLive: boolean;
  hypeStage: HypeStage;
  kicker: string;
  headline: string;
  subline: string;
  caption: string;
  pollQuestion: string;
  pollOptions: string[];
  posterTheme: PosterTheme;
  backdropPreset: 'diwali' | 'blockbuster' | 'premiere' | 'thriller';
  engineUsed: string;
  posterSaved?: boolean;
  adminPmSent?: boolean;
  telegramDelivered?: boolean;
  telegramPhotoMessageId?: number;
  telegramChannelDelivered?: boolean;
  telegramChannelMessageId?: number;
  telegramChannelError?: string;
  telegramGroupDelivered?: boolean;
  telegramGroupMessageId?: number;
  telegramGroupError?: string;
  brainAction?: BrainActionType;
  brainReasoning?: string;
  downloadLabel?: string;
  downloadUrl?: string;
  posterUrl?: string;
  captionParseMode?: 'HTML';
}

export type BrainActionType =
  | 'POST_BREAKING_NEWS'
  | 'SPOTLIGHT_DB_MOVIE'
  | 'POST_FUNNY_POLL_OR_DEBATE'
  | 'CROSS_PROMO_GROUP_TO_CHANNEL'
  | 'DO_NOTHING_WAIT';

export interface BrainDecisionLog {
  id: string;
  decidedAt: string;
  istClockLabel: string;
  action: BrainActionType;
  reasoningHinglish: string;
  chosenTitle?: string;
  chosenMovieId?: string;
  executionOutcome: 'published_channel' | 'sent_admin_pm' | 'bridged_to_group' | 'waited' | 'failed';
  outcomeDetail: string;
  engineUsed: string;
  observedSummary: {
    groupMessages24h: number;
    latestDbMoviesCount: number;
    freshSignalsCount: number;
    memory7dCount: number;
    festivalOrWeekend: string;
  };
  trigger: 'auto_2h' | 'manual_dashboard' | 'admin_pm_command';
}

export interface GroupChatterEntry {
  text: string;
  authorName: string;
  recordedAt: string;
}

export interface ScheduleSlot {
  id: string;
  timeIst: string;
  label: string;
  contentType: string;
  enabled: boolean;
}

export interface DostConfig {
  enabled: boolean;
  spamFilterEnabled: boolean;
  replyProbability: number; // 0.1 to 1.0
  banterStyle: 'chill' | 'mass' | 'sarcastic';
  spoilerGuard: boolean;
}

export interface DailyBrief {
  generatedAt: string;
  content: string;
  engineUsed: string;
  signalCount: number;
}

export interface IntegrationStatus {
  geminiConfigured: boolean;
  groqConfigured: boolean;
  tmdbConfigured: boolean;
  telegramConfigured: boolean;
  telegramChannelLabel: string;
  telegramGroupConfigured?: boolean;
  telegramGroupLabel?: string;
  telegramBotId?: string;
  telegramBotUsername?: string;
  pgStateConfigured?: boolean;
  dashboardPasswordConfigured?: boolean;
}

export interface MissingMovieRequest {
  id: string;
  title: string;
  normalizedKey: string;
  count: number;
  lastRequestedAt: string;
  lastRequestedBy?: string;
}

export interface GroupBridgeConfig {
  enabled: boolean;
  maxPerDay: number;
  publicChannelHandle: string;
  sentTodayDateIst: string;
  sentTodayCount: number;
  lastBridgedAt: string | null;
  lastTeaserText?: string;
}

export interface MemoryEntry {
  id: string;
  kind: 'news' | 'trailer' | 'movie_rec' | 'channel_post';
  topic: string;
  tokens: string[];
  sourceUrl?: string;
  stage?: HypeStage;
  channelScope?: 'channel' | 'group';
  dateIst?: string;
  recordedAt: string;
}

export interface GroupConversationTurn {
  id: string;
  sender: 'member' | 'dost';
  authorName: string;
  text: string;
  recordedAt: string;
}

export interface ActiveEventEntry {
  id: string;
  topic: string;
  tokens: string[];
  stage: HypeStage;
  sourceUrl?: string;
  notes?: string;
  updatedAt: string;
  expiresAt: string;
}

export interface EditorialMemberProfile {
  name: string;
  interests: string[];
  interactionCount: number;
  lastSeenAt: string;
}

export type PreferredEditorialTone = 'balanced' | 'punchy_short' | 'witty_funny';

export interface EditorialMemory {
  approvedTopics: string[];
  skippedTopics: string[];
  rewrittenTopics: string[];
  learnedRules: string[];
  regularMembers: EditorialMemberProfile[];
  categoryWeights?: Record<string, number>;
  actionWeights?: Record<string, number>;
  topicWeights?: Record<string, number>;
  preferredTone?: PreferredEditorialTone;
  feedbackStats: {
    approvedCount: number;
    skippedCount: number;
    regenCount: number;
    lastUpdatedAt: string | null;
  };
}

export interface PersistedBossStudioState {
  posts: Record<string, Record<string, unknown>>;
  pendingMediaByAdmin: Record<
    string,
    {
      mediaType: 'photo' | 'video' | 'animation' | 'document';
      mediaFileId: string;
      mediaFilename?: string;
      visionSummary?: string;
      visionTitle?: string;
      receivedAtMs: number;
    }
  >;
}

export interface MatrixSimulationScenarioResult {
  id: string;
  dimension: string;
  title: string;
  passed: boolean;
  expected: string;
  actual: string;
  details: string;
}

export interface MatrixSimulationReport {
  generatedAt: string;
  totalScenarios: number;
  passedCount: number;
  failedCount: number;
  passRatePct: number;
  dimensionsCovered: string[];
  scenarios: MatrixSimulationScenarioResult[];
  possibilitiesSummary: string[];
}

export interface AutopilotGuardState {
  dateIst: string;
  postsTodayCount: number;
  lastPostAt: string | null;
}

export interface WorkspaceState {
  brandName: string;
  channelHandle: string;
  mode: PublishMode;
  scoutIntervalHours: number;
  competitorHandles: string[];
  schedule: ScheduleSlot[];
  dostConfig: DostConfig;
  groupBridge: GroupBridgeConfig;
  autopilotGuard?: AutopilotGuardState;
  memory7d: MemoryEntry[];
  groupConversationLog?: GroupConversationTurn[];
  activeEvents?: ActiveEventEntry[];
  editorialMemory?: EditorialMemory;
  bossStudioState?: PersistedBossStudioState;
  missingRequests?: MissingMovieRequest[];
  recentGroupChatter24h?: GroupChatterEntry[];
  brainLogs?: BrainDecisionLog[];
  lastBrainCycleAt?: string | null;
  lastAutoSlotKeys?: string[];
  /** Server-only scrypt fallback hash if DASHBOARD_PASSWORD env is unset; stripped before sending to client */
  authPasswordHash?: string;
  queue: DraftItem[];
  lastSignals: ScoutSignal[];
  lastScoutedAt: string | null;
  dailyBrief: DailyBrief | null;
  lastMonitorReport?: FullMonitorReport | null;
  spamBlockedCount: number;
  aiCallsSavedCount: number;
  metricsVersion?: number;
}

export interface DostDownloadButton {
  id: string;
  title: string;
  label: string;
  url: string;
}

export interface DostChatMessage {
  id: string;
  sender: 'member' | 'dost' | 'system';
  authorName: string;
  text: string;
  timestamp: string;
  meta?: string;
  downloadButtons?: DostDownloadButton[];
}

export interface PythonBotFile {
  name: string;
  role: string;
  lines: number;
  content: string;
}

export interface MonitorRecentPost {
  url: string;
  text: string;
  views: string;
  viewsNumber: number;
  publishedAt: string;
}

export interface MonitorFeedCheck {
  name: string;
  kind: 'rss' | 'youtube' | 'tmdb' | 'telegram_channel' | 'ai';
  ok: boolean;
  latencyMs: number;
  itemCount: number;
  detail: string;
}

export interface FullMonitorReport {
  generatedAt: string;
  durationMs: number;
  botAccount: {
    configured: boolean;
    ok: boolean;
    id?: number;
    firstName?: string;
    username?: string;
    canJoinGroups?: boolean;
    canReadAllGroupMessages?: boolean;
    supportsInlineQueries?: boolean;
    error?: string;
  };
  channel: {
    configured: boolean;
    target: string;
    ok: boolean;
    id?: number;
    title?: string;
    username?: string;
    description?: string;
    memberCount?: number;
    botStatus?: string;
    canPostMessages?: boolean;
    canEditMessages?: boolean;
    canDeleteMessages?: boolean;
    hasProtectedContent?: boolean;
    publicPreviewHandle?: string;
    publicPreviewUrl?: string;
    publicPreviewNote?: string;
    recentPostsCount: number;
    avgViews: number;
    topViews: number;
    recentPosts: MonitorRecentPost[];
    error?: string;
  };
  group: {
    configured: boolean;
    target: string;
    ok: boolean;
    id?: number;
    title?: string;
    username?: string;
    chatType?: string;
    description?: string;
    memberCount?: number;
    adminCount?: number;
    botStatus?: string;
    canDeleteMessages?: boolean;
    canRestrictMembers?: boolean;
    canPinMessages?: boolean;
    privacyDisabledForBot?: boolean;
    error?: string;
  };
  adminPm: {
    configured: boolean;
    target: string;
    ok: boolean;
    id?: number;
    name?: string;
    username?: string;
    pmTestSent?: boolean;
    error?: string;
  };
  operations: {
    mode: PublishMode;
    pendingDrafts: number;
    publishedDrafts: number;
    skippedDrafts: number;
    activeScheduleSlots: number;
    totalScheduleSlots: number;
    watchedChannelsCount: number;
    spamBlockedCount: number;
    aiCallsSavedCount: number;
    scoutIntervalHours: number;
  };
  feedChecks: MonitorFeedCheck[];
  issues: Array<{ severity: 'critical' | 'warning'; area: string; message: string }>;
  executiveSummary: string;
  summaryEngine?: string;
}
