import { useState } from 'react';
import { Plus, X, Check, RefreshCw, ExternalLink, Send, Trash2, Layers } from 'lucide-react';
import type { IntegrationStatus, MatrixSimulationReport, ScheduleSlot, WorkspaceState } from '../types';
import { apiFetch } from '../utils/apiFetch';

interface ScheduleChannelsViewProps {
  state: WorkspaceState;
  integrations: IntegrationStatus;
  onSaveSettings: (patch: Partial<WorkspaceState>) => Promise<void>;
  onSendTestBridgeTeaser: () => Promise<void>;
  onClearMemory7d: () => Promise<void>;
}

interface VerifiedChannelInfo {
  handle: string;
  title: string;
  postCount: number;
  latestSnippet: string;
  previewUrl: string;
}

const LIVE_VERIFIED_DIRECTORY = [
  { handle: 'movienews', label: 'Movie News', focus: 'Global & Cinema News' },
  { handle: 'FilmyNews', label: 'Filimy News', focus: 'Indian & South Movies' },
  { handle: 'animenewsindia', label: 'Anime News India', focus: 'Indian Anime Updates' },
  { handle: 'Anime_News', label: 'Anime & News', focus: 'Anime Releases & Drops' },
  { handle: 'HindustanTimes', label: 'Hindustan Times', focus: 'Bollywood & Viral Desk' },
  { handle: 'variety', label: 'Variety', focus: 'Hollywood & OTT Trade' },
  { handle: 'tseries', label: 'T-Series', focus: 'Bollywood Trailers & Music' },
] as const;

export function ScheduleChannelsView({
  state,
  integrations,
  onSaveSettings,
  onSendTestBridgeTeaser,
  onClearMemory7d,
}: ScheduleChannelsViewProps) {
  const [brandName, setBrandName] = useState(state.brandName);
  const [channelHandle, setChannelHandle] = useState(state.channelHandle);
  const [intervalHours, setIntervalHours] = useState(state.scoutIntervalHours);
  const [newHandle, setNewHandle] = useState('');
  const [handleError, setHandleError] = useState('');
  const [verifyingInput, setVerifyingInput] = useState(false);
  const [verifyingHandle, setVerifyingHandle] = useState<string | null>(null);
  const [verifiedMap, setVerifiedMap] = useState<Record<string, VerifiedChannelInfo>>({});
  const [savedNotice, setSavedNotice] = useState(false);
  const [bridgeHandleInput, setBridgeHandleInput] = useState(
    state.groupBridge?.publicChannelHandle || state.channelHandle.replace(/^@/, '')
  );
  const [testingBridge, setTestingBridge] = useState(false);
  const [clearingMemory, setClearingMemory] = useState(false);
  const [simulatingMatrix, setSimulatingMatrix] = useState(false);
  const [matrixReport, setMatrixReport] = useState<MatrixSimulationReport | null>(null);

  const handleSaveIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSaveSettings({
      brandName,
      channelHandle,
      scoutIntervalHours: intervalHours,
    });
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 1800);
  };

  const verifyChannel = async (rawInput: string): Promise<VerifiedChannelInfo | null> => {
    const res = await apiFetch('/api/channels/verify', {
      method: 'POST',
      body: JSON.stringify({ input: rawInput }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      handle?: string;
      title?: string;
      postCount?: number;
      latestSnippet?: string;
      previewUrl?: string;
      error?: string;
    };
    if (!res.ok || !data.ok || !data.handle) {
      setHandleError(data.error || 'Could not verify public Telegram channel.');
      return null;
    }
    const info: VerifiedChannelInfo = {
      handle: data.handle,
      title: data.title || `@${data.handle}`,
      postCount: data.postCount || 0,
      latestSnippet: data.latestSnippet || '',
      previewUrl: data.previewUrl || `https://t.me/s/${data.handle}`,
    };
    setVerifiedMap((prev) => ({ ...prev, [info.handle]: info }));
    return info;
  };

  const handleAddCompetitor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newHandle.trim()) return;
    setHandleError('');
    setVerifyingInput(true);
    try {
      const verified = await verifyChannel(newHandle.trim());
      if (!verified) return;
      if (state.competitorHandles.includes(verified.handle)) {
        setHandleError(`@${verified.handle} is already in your watchlist.`);
        return;
      }
      setNewHandle('');
      await onSaveSettings({
        competitorHandles: [...state.competitorHandles, verified.handle],
      });
    } finally {
      setVerifyingInput(false);
    }
  };

  const handleTestExisting = async (handle: string) => {
    setHandleError('');
    setVerifyingHandle(handle);
    try {
      await verifyChannel(handle);
    } finally {
      setVerifyingHandle(null);
    }
  };

  const handleQuickAddDirectory = async (handle: string) => {
    if (state.competitorHandles.some((h) => h.toLowerCase() === handle.toLowerCase())) return;
    setHandleError('');
    setVerifyingHandle(handle);
    try {
      const verified = await verifyChannel(handle);
      if (!verified) return;
      await onSaveSettings({
        competitorHandles: [...state.competitorHandles, verified.handle],
      });
    } finally {
      setVerifyingHandle(null);
    }
  };

  const handleRemoveCompetitor = async (handle: string) => {
    await onSaveSettings({
      competitorHandles: state.competitorHandles.filter((h) => h !== handle),
    });
  };

  const toggleSlot = async (slot: ScheduleSlot) => {
    const updated = state.schedule.map((s) =>
      s.id === slot.id ? { ...s, enabled: !s.enabled } : s
    );
    await onSaveSettings({ schedule: updated });
  };

  const updateSlotTime = async (slotId: string, timeIst: string) => {
    const updated = state.schedule.map((s) => (s.id === slotId ? { ...s, timeIst } : s));
    await onSaveSettings({ schedule: updated });
  };

  const bridge = state.groupBridge || {
    enabled: true,
    maxPerDay: 2,
    publicChannelHandle: state.channelHandle.replace(/^@/, '') || 'FlimfyBoxx',
    sentTodayDateIst: '',
    sentTodayCount: 0,
    lastBridgedAt: null,
  };
  const memoryEntries = state.memory7d || [];

  const handleUpdateBridge = async (patch: Partial<WorkspaceState['groupBridge']>) => {
    await onSaveSettings({
      groupBridge: {
        ...bridge,
        ...patch,
      },
    });
  };

  const handleTestBridgeClick = async () => {
    setTestingBridge(true);
    try {
      await onSendTestBridgeTeaser();
    } finally {
      setTestingBridge(false);
    }
  };

  const handleClearMemoryClick = async () => {
    setClearingMemory(true);
    try {
      await onClearMemory7d();
    } finally {
      setClearingMemory(false);
    }
  };

  const handleRunMatrixSimulation = async () => {
    setSimulatingMatrix(true);
    try {
      const res = await apiFetch('/api/memory/simulate-matrix', { method: 'POST' });
      if (res.ok) {
        const data = (await res.json()) as MatrixSimulationReport;
        setMatrixReport(data);
      }
    } finally {
      setSimulatingMatrix(false);
    }
  };

  const activeEvents = state.activeEvents || [];
  const persistedTurns = state.groupConversationLog || [];
  const editorial = state.editorialMemory;

  return (
    <div className="space-y-8">
      <section className="border-b border-zinc-200 pb-5">
        <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
          Schedule, Competitor Watchlist &amp; Bot Readiness
        </h2>
        <p className="mt-1 text-sm text-zinc-600">
          Configure daily IST posting windows, live-verified public <span className="font-mono text-xs">t.me/s/</span> channel monitoring, and server integration status.
        </p>
      </section>

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
        {/* Left: Brand Identity + Daily IST Schedule */}
        <div className="space-y-6 xl:col-span-7">
          <form
            onSubmit={handleSaveIdentity}
            className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4"
          >
            <h3 className="text-base font-semibold text-zinc-950">Channel Identity &amp; Scout Cadence</h3>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <label className="block text-xs font-medium text-zinc-700">
                Brand Name
                <input
                  type="text"
                  value={brandName}
                  onChange={(e) => setBrandName(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                />
              </label>

              <label className="block text-xs font-medium text-zinc-700">
                Your Telegram Channel
                <input
                  type="text"
                  value={channelHandle}
                  onChange={(e) => setChannelHandle(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm font-mono text-zinc-950 focus:border-rose-500 focus:outline-none"
                />
              </label>

              <label className="block text-xs font-medium text-zinc-700">
                Scout Interval (Hours)
                <select
                  value={intervalHours}
                  onChange={(e) => setIntervalHours(Number(e.target.value))}
                  className="mt-1.5 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-mono text-zinc-950 focus:border-rose-500 focus:outline-none"
                >
                  <option value={1}>Every 1 hour</option>
                  <option value={2}>Every 2 hours</option>
                  <option value={3}>Every 3 hours</option>
                  <option value={4}>Every 4 hours</option>
                </select>
              </label>
            </div>

            <div className="flex items-center gap-3 pt-1">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-4 py-2 text-xs font-medium text-white hover:bg-zinc-800 whitespace-nowrap cursor-pointer"
              >
                Save Channel Settings
              </button>
              {savedNotice && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                  <Check className="h-3.5 w-3.5" />
                  Saved
                </span>
              )}
            </div>
          </form>

          {/* Daily Content Schedule Table */}
          <div className="rounded-xl border border-zinc-200 bg-white">
            <div className="border-b border-zinc-200 px-6 py-4">
              <h3 className="text-base font-semibold text-zinc-950">Daily IST Content Slots</h3>
              <p className="mt-0.5 text-xs text-zinc-500">
                Proactive posting rhythm used by the 24/7 media team.
              </p>
            </div>

            <div className="divide-y divide-zinc-200">
              {state.schedule.map((slot) => (
                <div
                  key={slot.id}
                  className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex items-center gap-4">
                    <input
                      type="time"
                      value={slot.timeIst}
                      onChange={(e) => updateSlotTime(slot.id, e.target.value)}
                      className="rounded-md border border-zinc-200 px-2.5 py-1 font-mono text-xs font-medium text-zinc-900 tabular-nums focus:border-rose-500 focus:outline-none"
                    />
                    <div>
                      <p className="text-sm font-medium text-zinc-950">{slot.label}</p>
                      <p className="text-xs text-zinc-500">{slot.contentType}</p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => toggleSlot(slot)}
                    className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      slot.enabled
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-zinc-200 bg-zinc-50 text-zinc-500'
                    }`}
                  >
                    {slot.enabled ? 'Active' : 'Paused'}
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Group -> Channel Auto Bridge (Growth Engine) */}
          <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h3 className="text-base font-semibold text-zinc-950">
                  Group → Channel Auto Bridge
                </h3>
                <p className="mt-0.5 text-xs text-zinc-500">
                  Whenever a big hype post or poll publishes to your channel, drops a casual 1-line Hinglish teaser + <span className="font-mono">📢 Join @{bridge.publicChannelHandle}</span> button in the Group (strict 1–2/day IST cap &amp; 3h cooldown — zero spam).
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleUpdateBridge({ enabled: !bridge.enabled })}
                className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  bridge.enabled
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-zinc-200 bg-zinc-50 text-zinc-500'
                }`}
              >
                {bridge.enabled ? 'Active' : 'Paused'}
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 px-3.5 py-2.5">
                <p className="text-[11px] font-medium text-zinc-500">Sent Today (IST)</p>
                <p className="mt-1 font-mono text-base font-semibold text-zinc-950 tabular-nums">
                  {bridge.sentTodayCount} / {bridge.maxPerDay}
                </p>
              </div>

              <label className="block text-xs font-medium text-zinc-700">
                Daily Anti-Spam Cap
                <select
                  value={bridge.maxPerDay}
                  onChange={(e) => handleUpdateBridge({ maxPerDay: Number(e.target.value) })}
                  className="mt-1.5 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-mono text-zinc-950 focus:border-rose-500 focus:outline-none"
                >
                  <option value={1}>Max 1 teaser / day</option>
                  <option value={2}>Max 2 teasers / day</option>
                </select>
              </label>

              <label className="block text-xs font-medium text-zinc-700">
                Join Button Handle
                <div className="mt-1.5 flex gap-1.5">
                  <input
                    type="text"
                    value={bridgeHandleInput}
                    onChange={(e) => setBridgeHandleInput(e.target.value)}
                    placeholder="FlimfyBoxx"
                    className="min-w-0 flex-1 rounded-lg border border-zinc-200 px-2.5 py-2 font-mono text-xs text-zinc-950 focus:border-rose-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => handleUpdateBridge({ publicChannelHandle: bridgeHandleInput })}
                    className="rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Set
                  </button>
                </div>
              </label>
            </div>

            {bridge.lastTeaserText && (
              <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs text-zinc-700">
                <span className="font-medium text-zinc-900">Last Group Teaser: </span>
                {bridge.lastTeaserText}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <span className="text-[11px] text-zinc-500">
                Auto-resolves live channel username from Telegram <span className="font-mono">getChat</span>.
              </span>
              <button
                type="button"
                disabled={testingBridge}
                onClick={handleTestBridgeClick}
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                {testingBridge ? 'Sending Teaser...' : 'Send Test Teaser to Group'}
              </button>
            </div>
          </div>

          {/* 3-Layer Persistent Memory + Matrix Check */}
          <div className="rounded-xl border border-zinc-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 px-6 py-4">
              <div>
                <h3 className="text-base font-semibold text-zinc-950">
                  3-Layer Persistent Memory
                </h3>
                <p className="mt-0.5 text-xs text-zinc-500">
                  Layer 1 Working Events · Layer 2 Stage-Aware 7d Memory · Layer 3 Boss &amp; Group Taste Learning.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={simulatingMatrix}
                  onClick={handleRunMatrixSimulation}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-950 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Layers className="h-3.5 w-3.5" />
                  {simulatingMatrix ? 'Simulating...' : 'Run Matrix Check'}
                </button>
                {memoryEntries.length > 0 && (
                  <button
                    type="button"
                    disabled={clearingMemory}
                    onClick={handleClearMemoryClick}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {clearingMemory ? 'Clearing...' : 'Clear Memory'}
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-3 divide-x divide-zinc-200 border-b border-zinc-200 bg-zinc-50/70 text-xs">
              <div className="px-4 py-3">
                <p className="font-mono text-[10px] uppercase text-zinc-500">L1 · Working</p>
                <p className="mt-0.5 font-semibold text-zinc-950 tabular-nums">
                  {activeEvents.length} events · {persistedTurns.length} chat turns
                </p>
              </div>
              <div className="px-4 py-3">
                <p className="font-mono text-[10px] uppercase text-zinc-500">L2 · 7d Episodic</p>
                <p className="mt-0.5 font-semibold text-zinc-950 tabular-nums">
                  {memoryEntries.length} active items
                </p>
              </div>
              <div className="px-4 py-3">
                <p className="font-mono text-[10px] uppercase text-zinc-500">L3 · Learned</p>
                <p className="mt-0.5 font-semibold text-zinc-950 tabular-nums">
                  {editorial?.learnedRules.length || 0} rules · tone: {editorial?.preferredTone || 'balanced'}
                </p>
              </div>
            </div>

            {editorial && (editorial.learnedRules.length > 0 || Object.keys(editorial.categoryWeights || {}).length > 0) && (
              <div className="border-b border-zinc-200 px-6 py-3 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono text-[10px] uppercase text-zinc-500">
                    Boss Feedback Learning ({editorial.feedbackStats.approvedCount} ok · {editorial.feedbackStats.skippedCount} skip · {editorial.feedbackStats.regenCount} rewrite)
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(editorial.categoryWeights || {})
                      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
                      .slice(0, 4)
                      .map(([cat, weight]) => (
                        <span
                          key={cat}
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                            weight >= 0
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-rose-50 text-rose-700'
                          }`}
                        >
                          {cat}: {weight >= 0 ? '+' : ''}{weight.toFixed(1)}
                        </span>
                      ))}
                  </div>
                </div>
                {editorial.learnedRules.length > 0 && (
                  <ul className="space-y-1 text-zinc-700">
                    {editorial.learnedRules.slice(0, 4).map((rule, idx) => (
                      <li key={idx}>• {rule}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {matrixReport && (
              <div className="border-b border-zinc-200 bg-emerald-50/50 px-6 py-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-zinc-950">
                    Matrix Simulation: {matrixReport.passedCount}/{matrixReport.totalScenarios} passed ({matrixReport.passRatePct}%)
                  </span>
                  <span className="font-mono text-[10px] text-zinc-500">
                    {matrixReport.dimensionsCovered.length} dimensions
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {matrixReport.scenarios.map((sc) => (
                    <div key={sc.id} className="truncate font-mono text-[11px] text-zinc-700">
                      <span className={sc.passed ? 'text-emerald-700 font-semibold' : 'text-rose-600 font-semibold'}>
                        {sc.passed ? 'PASS' : 'FAIL'}
                      </span>{' '}
                      {sc.id}: {sc.title}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {memoryEntries.length === 0 ? (
              <div className="px-6 py-6 text-xs text-zinc-500">
                No topics recorded yet. Published channel drops and Movie-Dost movie recommendations will appear here automatically and auto-expire after 7 days.
              </div>
            ) : (
              <div className="divide-y divide-zinc-100">
                {memoryEntries.slice(0, 10).map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-center justify-between gap-4 px-6 py-3 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-mono text-[11px] font-medium uppercase text-zinc-500">
                        {entry.kind === 'movie_rec'
                          ? 'Movie Rec'
                          : entry.kind === 'trailer'
                            ? 'Trailer'
                            : 'Channel Post'}
                        {entry.stage && entry.stage !== 'standard' ? ` · ${entry.stage}` : ''}
                      </span>
                      <p className="mt-0.5 truncate font-medium text-zinc-900">{entry.topic}</p>
                    </div>
                    <span className="font-mono text-[11px] text-zinc-500 tabular-nums whitespace-nowrap shrink-0">
                      {new Date(entry.recordedAt).toLocaleDateString('en-IN', {
                        timeZone: 'Asia/Kolkata',
                        day: '2-digit',
                        month: 'short',
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: Competitor Watchlist with Live Verifier & Server Integration Matrix */}
        <div className="space-y-6 xl:col-span-5">
          <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
            <div>
              <h3 className="text-base font-semibold text-zinc-950">
                Public Telegram Channel Watchlist
              </h3>
              <p className="mt-1 text-xs text-zinc-500">
                Paste any public channel link (<span className="font-mono">https://t.me/channel</span>) or <span className="font-mono">@username</span>. Scout reads recent posts via <span className="font-mono">t.me/s/</span> every {state.scoutIntervalHours}h and rewrites the buzz originally in FlimfyBox Hinglish style (never copy-pasting).
              </p>
            </div>

            <form onSubmit={handleAddCompetitor} className="flex gap-2">
              <input
                type="text"
                value={newHandle}
                onChange={(e) => setNewHandle(e.target.value)}
                placeholder="Paste https://t.me/channel or @username"
                className="flex-1 rounded-lg border border-zinc-200 px-3 py-2 font-mono text-xs text-zinc-950 placeholder:text-zinc-400 focus:border-rose-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={verifyingInput}
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {verifyingInput ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                {verifyingInput ? 'Verifying...' : 'Verify & Add'}
              </button>
            </form>

            {handleError && <p className="text-xs text-rose-600 leading-relaxed">{handleError}</p>}

            <div className="divide-y divide-zinc-100 border-t border-zinc-100">
              {state.competitorHandles.map((handle) => {
                const verified = verifiedMap[handle];
                const checking = verifyingHandle === handle;
                return (
                  <div key={handle} className="py-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <div className="min-w-0">
                        <span className="font-mono text-xs font-semibold text-zinc-900">
                          @{handle}
                        </span>
                        <a
                          href={`https://t.me/s/${handle}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ml-2 inline-flex items-center gap-0.5 font-mono text-[11px] text-zinc-500 hover:text-rose-600"
                        >
                          t.me/s/{handle}
                          <ExternalLink className="h-2.5 w-2.5" />
                        </a>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={checking}
                          onClick={() => handleTestExisting(handle)}
                          className="rounded-md border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 whitespace-nowrap cursor-pointer"
                        >
                          {checking ? 'Checking...' : 'Test Live'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveCompetitor(handle)}
                          aria-label={`Remove ${handle}`}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {verified && (
                      <div className="text-xs text-zinc-600">
                        <span className="font-medium text-emerald-700">
                          Live · {verified.title} ({verified.postCount} posts readable)
                        </span>
                        {verified.latestSnippet && (
                          <p className="mt-0.5 line-clamp-2 text-[11px] text-zinc-500">
                            Latest: &ldquo;{verified.latestSnippet}&rdquo;
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* 1-Click Verified Live Public Entertainment Channels */}
            <div className="border-t border-zinc-200 pt-4 space-y-2.5">
              <div>
                <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-700">
                  Live-Verified Target Channels (1-Click Add)
                </h4>
                <p className="mt-0.5 text-[11px] text-zinc-500">
                  Tested active public <span className="font-mono">t.me/s/</span> channels — click Add to start monitoring immediately.
                </p>
              </div>
              <div className="divide-y divide-zinc-100 rounded-lg border border-zinc-200">
                {LIVE_VERIFIED_DIRECTORY.map((item) => {
                  const alreadyAdded = state.competitorHandles.some(
                    (h) => h.toLowerCase() === item.handle.toLowerCase()
                  );
                  const busy = verifyingHandle === item.handle;
                  return (
                    <div
                      key={item.handle}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-zinc-900 truncate">{item.label}</span>
                          <span className="font-mono text-[11px] text-zinc-500">@{item.handle}</span>
                        </div>
                        <p className="text-[11px] text-zinc-500 truncate">{item.focus}</p>
                      </div>
                      <button
                        type="button"
                        disabled={alreadyAdded || busy}
                        onClick={() => handleQuickAddDirectory(item.handle)}
                        className={`rounded-md border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                          alreadyAdded
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700 cursor-default'
                            : 'border-zinc-200 bg-white text-zinc-900 hover:bg-zinc-50 cursor-pointer'
                        }`}
                      >
                        {alreadyAdded ? 'Watching' : busy ? 'Adding...' : '+ Add'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-6">
            <h3 className="text-base font-semibold text-zinc-950">Zero-Cost Server Stack Status</h3>
            <p className="mt-1 text-xs text-zinc-500">
              Secrets are managed safely via server environment variables (<span className="font-mono">.env</span> / Secrets panel).
            </p>

            <dl className="mt-4 divide-y divide-zinc-100 text-xs">
              <div className="flex items-center justify-between py-3">
                <dt className="font-medium text-zinc-800">Gemini Free Tier (Fallback / Built-in)</dt>
                <dd className={integrations.geminiConfigured ? 'font-medium text-emerald-700' : 'text-amber-700'}>
                  {integrations.geminiConfigured ? 'Connected' : 'Configure in Secrets'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-3">
                <dt className="font-medium text-zinc-800">Groq Free Tier (Primary LLM)</dt>
                <dd className={integrations.groqConfigured ? 'font-medium text-emerald-700' : 'text-zinc-500'}>
                  {integrations.groqConfigured ? 'Connected' : 'Optional · Using Gemini'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-3">
                <dt className="font-medium text-zinc-800">TMDB Free API (HD Backdrops)</dt>
                <dd className={integrations.tmdbConfigured ? 'font-medium text-emerald-700' : 'text-zinc-500'}>
                  {integrations.tmdbConfigured ? 'Connected' : 'Optional · Built-in Plates'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-3">
                <dt className="font-medium text-zinc-800">Telegram Bot Account</dt>
                <dd className={integrations.telegramConfigured ? 'font-medium text-emerald-700 font-mono' : 'text-zinc-500'}>
                  {integrations.telegramConfigured
                    ? integrations.telegramBotUsername
                      ? `@${integrations.telegramBotUsername}${integrations.telegramBotId ? ` · ${integrations.telegramBotId}` : ''}`
                      : integrations.telegramBotId
                        ? `Live · Bot ID ${integrations.telegramBotId}`
                        : 'Live'
                    : 'Configure TELEGRAM_BOT_TOKEN'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-3">
                <dt className="font-medium text-zinc-800">Telegram Channel Target</dt>
                <dd className={integrations.telegramConfigured ? 'font-medium text-emerald-700 font-mono' : 'text-zinc-500'}>
                  {integrations.telegramConfigured
                    ? `Live · ${integrations.telegramChannelLabel}`
                    : 'Configure TELEGRAM_CHANNEL_ID'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-3">
                <dt className="font-medium text-zinc-800">Telegram Group Target</dt>
                <dd
                  className={
                    integrations.telegramGroupConfigured
                      ? 'font-medium text-emerald-700 font-mono'
                      : 'font-medium text-amber-700'
                  }
                >
                  {integrations.telegramGroupConfigured
                    ? `Live · ${integrations.telegramGroupLabel}`
                    : 'Set TELEGRAM_GROUP_ID in Secrets'}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </div>
    </div>
  );
}
