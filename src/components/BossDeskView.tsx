import { useState } from 'react';
import {
  Check,
  RefreshCw,
  SkipForward,
  Edit3,
  Send,
  FileText,
  RotateCcw,
  ExternalLink,
  AlertTriangle,
  Brain,
} from 'lucide-react';
import type { BrainActionType, DraftItem, IntegrationStatus, PublishMode, WorkspaceState } from '../types';
import { PosterCanvas } from './PosterCanvas';
import type { BackdropPresetKey } from '../assets/backdrops';

const BRAIN_ACTION_META: Record<BrainActionType, { label: string; tone: string }> = {
  POST_BREAKING_NEWS: { label: 'Breaking News', tone: 'text-rose-700' },
  SPOTLIGHT_DB_MOVIE: { label: 'DB Movie Spotlight', tone: 'text-emerald-700' },
  POST_FUNNY_POLL_OR_DEBATE: { label: 'Cinema Poll / Debate', tone: 'text-amber-700' },
  CROSS_PROMO_GROUP_TO_CHANNEL: { label: 'Group -> Channel Promo', tone: 'text-indigo-700' },
  DO_NOTHING_WAIT: { label: 'Waited (No Spam)', tone: 'text-zinc-500' },
};

function formatPreviewCaptionText(caption: string, parseMode?: 'HTML'): string {
  if (parseMode !== 'HTML') return caption;
  return caption
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

interface BossDeskViewProps {
  state: WorkspaceState;
  integrations: IntegrationStatus;
  onModeChange: (mode: PublishMode, confirmAutopilot?: boolean) => Promise<void>;
  onQueueAction: (
    id: string,
    action: 'approve' | 'send_admin_pm' | 'skip' | 'regenerate' | 'update' | 'restore',
    payload?: { updates?: Partial<DraftItem>; bossDirection?: string }
  ) => Promise<void>;
  onGenerateBrief: (sendToTelegram: boolean) => Promise<void>;
  onRunBrainCycle: () => Promise<void>;
  onGoToStudio: () => void;
  onGoToScout: () => void;
  busyActionId: string | null;
  briefLoading: boolean;
  brainRunning: boolean;
}

export function BossDeskView({
  state,
  integrations,
  onModeChange,
  onQueueAction,
  onGenerateBrief,
  onRunBrainCycle,
  onGoToStudio,
  onGoToScout,
  busyActionId,
  briefLoading,
  brainRunning,
}: BossDeskViewProps) {
  const [filter, setFilter] = useState<'pending' | 'published' | 'skipped'>('pending');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmingAutopilot, setConfirmingAutopilot] = useState(false);
  const [editForm, setEditForm] = useState<{
    kicker: string;
    headline: string;
    caption: string;
    pollQuestion: string;
  }>({ kicker: '', headline: '', caption: '', pollQuestion: '' });

  const pendingItems = state.queue.filter((d) => d.status === 'pending');
  const publishedItems = state.queue.filter((d) => d.status === 'published');
  const skippedItems = state.queue.filter((d) => d.status === 'skipped');
  const visibleItems =
    filter === 'pending' ? pendingItems : filter === 'published' ? publishedItems : skippedItems;

  const beginEdit = (draft: DraftItem) => {
    setEditingId(draft.id);
    setEditForm({
      kicker: draft.kicker,
      headline: draft.headline,
      caption: draft.caption,
      pollQuestion: draft.pollQuestion,
    });
  };

  const saveEdit = async (draftId: string) => {
    await onQueueAction(draftId, 'update', { updates: editForm });
    setEditingId(null);
  };

  return (
    <div className="space-y-8">
      {/* KPI Metric Strip */}
      <section className="grid grid-cols-2 divide-y divide-zinc-200 border border-zinc-200 bg-white rounded-xl sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        <div className="p-5">
          <p className="text-xs font-medium text-zinc-500">Pending 1-Tap Approval</p>
          <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
            {pendingItems.length}
          </p>
          <p className="mt-1 text-xs text-zinc-500">Poster PNG + verified source</p>
        </div>
        <div className="p-5">
          <p className="text-xs font-medium text-zinc-500">Published with Poster</p>
          <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
            {publishedItems.length}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            {integrations.telegramConfigured
              ? integrations.telegramGroupConfigured
                ? `Channel + Group (${integrations.telegramGroupLabel})`
                : `Channel only · Set TELEGRAM_GROUP_ID`
              : 'Telegram Bot API ready'}
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs font-medium text-zinc-500">Live Scouted Signals</p>
          <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
            {state.lastSignals.length}
          </p>
          <p className="mt-1 text-xs text-zinc-500">Verified RSS, YT, TMDB &amp; IST</p>
        </div>
        <div className="p-5">
          <p className="text-xs font-medium text-zinc-500">Spam Blocked Locally</p>
          <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
            {state.spamBlockedCount}
          </p>
          <p className="mt-1 text-xs text-zinc-500">0 AI tokens spent on spam</p>
        </div>
      </section>

      {/* Boss Control Bar */}
      <section className="space-y-4 border-b border-zinc-200 pb-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
              Chief Editor 1-Tap Approval Desk
            </h2>
            <p className="mt-1 text-sm text-zinc-600">
              Every verified live post goes to Admin PM first with poster PNG, Hinglish caption, poll preview, and source link. Nothing hits the channel without your Approve tap.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Publishing Mode Switch */}
            <div className="inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-1">
              <button
                type="button"
                onClick={() => {
                  setConfirmingAutopilot(false);
                  onModeChange('approval');
                }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  state.mode === 'approval'
                    ? 'bg-white text-zinc-950 shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-950'
                }`}
              >
                1-Tap Admin PM Approval
              </button>
              <button
                type="button"
                onClick={() => {
                  if (state.mode !== 'autopilot') {
                    setConfirmingAutopilot(true);
                  }
                }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  state.mode === 'autopilot'
                    ? 'bg-rose-600 text-white shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-950'
                }`}
              >
                Full Autopilot
              </button>
            </div>

            {/* Queue Status Filter Tabs */}
            <div className="inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-1">
              {(
                [
                  { id: 'pending', label: `Pending (${pendingItems.length})` },
                  { id: 'published', label: `Published (${publishedItems.length})` },
                  { id: 'skipped', label: `Skipped (${skippedItems.length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                    filter === tab.id
                      ? 'bg-white text-zinc-950 shadow-xs'
                      : 'text-zinc-600 hover:text-zinc-950'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Explicit inline confirmation before enabling Full Autopilot */}
        {confirmingAutopilot && state.mode !== 'autopilot' && (
          <div className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 text-xs text-amber-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-700 shrink-0" />
              <p>
                <strong>Enable Full Autopilot?</strong> New verified live drafts will publish directly to{' '}
                <span className="font-mono">{integrations.telegramChannelLabel}</span> via{' '}
                <span className="font-mono">sendPhoto</span> without waiting for Admin PM approval.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={async () => {
                  await onModeChange('autopilot', true);
                  setConfirmingAutopilot(false);
                }}
                className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 whitespace-nowrap cursor-pointer"
              >
                Confirm Full Autopilot
              </button>
              <button
                type="button"
                onClick={() => setConfirmingAutopilot(false)}
                className="rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-950 hover:bg-amber-100 whitespace-nowrap cursor-pointer"
              >
                Keep 1-Tap Approval
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Autonomous Executive Brain Decision Timeline */}
      <section className="rounded-xl border border-zinc-200 bg-white p-6">
        <div className="flex flex-col gap-4 border-b border-zinc-100 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-950 text-white">
              <Brain className="h-4 w-4 text-rose-400" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-zinc-950">AI Brain Decisions</h3>
              <p className="mt-0.5 text-xs text-zinc-500">
                Observes IST time, 24h Group chatter, latest FlimfyBox DB movies, live Scout trends &amp; 7-day memory every 2h before deciding.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {state.lastBrainCycleAt && (
              <span className="font-mono text-xs text-zinc-400 tabular-nums">
                Last cycle:{' '}
                {new Date(state.lastBrainCycleAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            )}
            <button
              type="button"
              disabled={brainRunning}
              onClick={() => void onRunBrainCycle()}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Brain className={`h-3.5 w-3.5 text-rose-400 ${brainRunning ? 'animate-pulse' : ''}`} />
              {brainRunning ? 'Observing & Thinking...' : 'Run Brain Cycle'}
            </button>
          </div>
        </div>

        {(state.brainLogs || []).length === 0 ? (
          <div className="pt-4 text-sm text-zinc-500">
            No Executive Brain cycles logged yet. Click <strong>Run Brain Cycle</strong> to watch it observe live context and explain its Hinglish decision.
          </div>
        ) : (
          <ol className="mt-4 divide-y divide-zinc-100">
            {(state.brainLogs || []).slice(0, 6).map((log) => {
              const meta = BRAIN_ACTION_META[log.action] || {
                label: log.action,
                tone: 'text-zinc-700',
              };
              return (
                <li key={log.id} className="py-3.5 first:pt-1 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`font-semibold ${meta.tone}`}>{meta.label}</span>
                      {log.chosenTitle && (
                        <>
                          <span className="text-zinc-300" aria-hidden="true">·</span>
                          <span className="font-medium text-zinc-900">{log.chosenTitle}</span>
                        </>
                      )}
                      <span className="text-zinc-300" aria-hidden="true">·</span>
                      <span className="text-zinc-500">
                        {log.trigger === 'auto_2h'
                          ? 'Auto 2h'
                          : log.trigger === 'admin_pm_command'
                            ? 'Admin PM /brain'
                            : 'Manual'}
                      </span>
                    </div>
                    <span className="font-mono text-zinc-400 tabular-nums">{log.istClockLabel}</span>
                  </div>

                  <p className="mt-1.5 text-sm leading-relaxed text-zinc-800">
                    “{log.reasoningHinglish}”
                  </p>

                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                    <span>{log.outcomeDetail}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      Observed: {log.observedSummary.groupMessages24h} group msgs, {log.observedSummary.latestDbMoviesCount} DB movies, {log.observedSummary.freshSignalsCount} live signals
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{log.engineUsed}</span>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {/* Main 2-Column Workspace */}
      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
        <div className="space-y-6 xl:col-span-8">
          {visibleItems.length === 0 ? (
            <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
              <p className="text-base font-semibold text-zinc-900">
                {filter === 'pending'
                  ? 'No pending drafts — zero fake items seeded.'
                  : filter === 'published'
                    ? 'No posts published yet.'
                    : 'No skipped drafts.'}
              </p>
              <p className="mx-auto mt-1.5 max-w-md text-sm text-zinc-500">
                Run Live Trend Scout to pull real Google News RSS, YouTube trailer channels, TMDB movies, or today’s IST festival check, then draft a post for 1-Tap Admin PM approval.
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={onGoToScout}
                  className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-700 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Open Live Trend Scout
                </button>
                <button
                  type="button"
                  onClick={onGoToStudio}
                  className="inline-flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-900 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Open Creative Studio
                </button>
              </div>
            </div>
          ) : (
            visibleItems.map((draft) => {
              const isBusy = busyActionId === draft.id;
              const isEditing = editingId === draft.id;

              return (
                <article
                  key={draft.id}
                  className="rounded-xl border border-zinc-200 bg-white p-6"
                >
                  {/* Unboxed editorial metadata line */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 pb-4">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                      <span
                        className={`font-medium ${
                          draft.status === 'published'
                            ? 'text-emerald-700'
                            : draft.status === 'skipped'
                              ? 'text-zinc-500'
                              : 'text-amber-700'
                        }`}
                      >
                        {draft.status === 'published'
                          ? draft.telegramChannelDelivered !== undefined || draft.telegramGroupDelivered !== undefined
                            ? `Channel: ${draft.telegramChannelDelivered ? `OK${draft.telegramChannelMessageId ? ` #${draft.telegramChannelMessageId}` : ''}` : `Failed`} · Group: ${draft.telegramGroupDelivered ? `OK${draft.telegramGroupMessageId ? ` #${draft.telegramGroupMessageId}` : ''}` : draft.telegramGroupError ? `Failed` : 'Not sent'}`
                            : draft.telegramDelivered
                              ? 'Published via sendPhoto'
                              : 'Approved (Telegram not configured)'
                          : draft.status === 'skipped'
                            ? 'Skipped'
                            : draft.adminPmSent
                              ? 'Sent to Admin PM · Awaiting Approve'
                              : 'Pending 1-Tap Approval'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{draft.sourceLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>{draft.engineUsed}</span>
                    </div>
                    <span className="font-mono text-xs text-zinc-400 tabular-nums">
                      {new Date(draft.publishedAt || draft.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  {/* Poster + Caption Split */}
                  <div className="mt-5 grid grid-cols-1 gap-6 md:grid-cols-12">
                    <div className="md:col-span-5">
                      {draft.brainAction === 'SPOTLIGHT_DB_MOVIE' && draft.posterUrl ? (
                        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-zinc-950">
                          <img
                            src={draft.posterUrl}
                            alt={draft.headline}
                            className="w-full h-auto object-cover"
                            loading="lazy"
                          />
                        </div>
                      ) : (
                        <PosterCanvas
                          brandName={state.brandName}
                          kicker={isEditing ? editForm.kicker : draft.kicker}
                          headline={isEditing ? editForm.headline : draft.headline}
                          subline={draft.subline}
                          theme={draft.posterTheme}
                          backdropPreset={draft.backdropPreset as BackdropPresetKey}
                          showDownloadButton
                        />
                      )}
                    </div>

                    <div className="flex flex-col justify-between space-y-5 md:col-span-7">
                      {isEditing ? (
                        <div className="space-y-3">
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <label className="block text-xs font-medium text-zinc-700">
                              Kicker
                              <input
                                type="text"
                                value={editForm.kicker}
                                onChange={(e) =>
                                  setEditForm((prev) => ({ ...prev, kicker: e.target.value }))
                                }
                                className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-900 focus:border-rose-500 focus:outline-none"
                              />
                            </label>
                            <label className="block text-xs font-medium text-zinc-700">
                              Poster Headline
                              <input
                                type="text"
                                value={editForm.headline}
                                onChange={(e) =>
                                  setEditForm((prev) => ({ ...prev, headline: e.target.value }))
                                }
                                className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-900 focus:border-rose-500 focus:outline-none"
                              />
                            </label>
                          </div>
                          <label className="block text-xs font-medium text-zinc-700">
                            Telegram Hinglish Caption
                            <textarea
                              rows={6}
                              value={editForm.caption}
                              onChange={(e) =>
                                setEditForm((prev) => ({ ...prev, caption: e.target.value }))
                              }
                              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-900 focus:border-rose-500 focus:outline-none"
                            />
                          </label>
                          <label className="block text-xs font-medium text-zinc-700">
                            Follow-up Poll Question
                            <input
                              type="text"
                              value={editForm.pollQuestion}
                              onChange={(e) =>
                                setEditForm((prev) => ({ ...prev, pollQuestion: e.target.value }))
                              }
                              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-900 focus:border-rose-500 focus:outline-none"
                            />
                          </label>
                          <div className="flex items-center gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => saveEdit(draft.id)}
                              disabled={isBusy}
                              className="rounded-lg bg-zinc-950 px-4 py-2 text-xs font-medium text-white hover:bg-zinc-800 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              Save &amp; Re-render Poster
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="rounded-lg border border-zinc-200 px-4 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-4">
                          <div>
                            <p className="text-xs font-medium text-rose-600">{draft.kicker}</p>
                            <h3 className="mt-1 text-lg font-semibold leading-snug text-zinc-950">
                              {draft.headline}
                            </h3>
                          </div>

                          {draft.brainReasoning && (
                            <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs text-zinc-700">
                              <span className="font-semibold text-zinc-950">Brain Thought: </span>
                              {draft.brainReasoning}
                            </div>
                          )}

                          <p className="whitespace-pre-line text-sm leading-relaxed text-zinc-700">
                            {formatPreviewCaptionText(draft.caption, draft.captionParseMode)}
                          </p>

                          {(draft.telegramChannelError || draft.telegramGroupError) && (
                            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-900 space-y-1">
                              {draft.telegramChannelError && (
                                <p>
                                  <strong>Channel Error:</strong> {draft.telegramChannelError}
                                </p>
                              )}
                              {draft.telegramGroupError && (
                                <p>
                                  <strong>Group Error:</strong> {draft.telegramGroupError}
                                </p>
                              )}
                            </div>
                          )}

                          {draft.downloadUrl && draft.downloadLabel && (
                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <a
                                href={draft.downloadUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium text-zinc-900 hover:bg-zinc-100"
                              >
                                {draft.downloadLabel}
                                <ExternalLink className="h-3 w-3 text-zinc-400" />
                              </a>
                              {draft.brainAction === 'SPOTLIGHT_DB_MOVIE' && (
                                <a
                                  href="https://t.me/FlimfyBoxx"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                                >
                                  Join Channel
                                  <ExternalLink className="h-3 w-3 text-zinc-400" />
                                </a>
                              )}
                            </div>
                          )}

                          {/* Verified Live Source Link */}
                          {draft.sourceUrl && draft.sourceUrl.startsWith('https://') && (
                            <div className="flex items-center justify-between gap-2 border-t border-zinc-100 pt-3 text-xs">
                              <span className="text-zinc-500 truncate">
                                Verified Source:{' '}
                                <span className="font-mono text-zinc-700">{draft.sourceUrl}</span>
                              </span>
                              <a
                                href={draft.sourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 font-medium text-rose-600 hover:underline whitespace-nowrap shrink-0"
                              >
                                Verify
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            </div>
                          )}

                          {draft.pollQuestion && draft.pollOptions.length >= 2 && (
                            <div className="border-t border-zinc-100 pt-4">
                              <p className="text-xs font-medium text-zinc-500">
                                Follow-up Telegram Poll (Replies to Poster on Approve)
                              </p>
                              <p className="mt-1 text-sm font-medium text-zinc-900">
                                {draft.pollQuestion}
                              </p>
                              <ul className="mt-2 space-y-1.5">
                                {draft.pollOptions.map((opt, idx) => (
                                  <li
                                    key={idx}
                                    className="flex items-center gap-2.5 text-xs text-zinc-600"
                                  >
                                    <span className="font-mono text-zinc-400 tabular-nums">
                                      0{idx + 1}
                                    </span>
                                    <span>{opt}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}

                      {/* 1-Tap Boss Control Bar */}
                      {!isEditing && (
                        <div className="flex flex-wrap items-center gap-2.5 border-t border-zinc-100 pt-4">
                          {draft.status === 'pending' ? (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => onQueueAction(draft.id, 'approve')}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <Check className="h-3.5 w-3.5" />
                                {isBusy ? 'Posting Channel + Group...' : 'Approve & Post (Channel + Group)'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => onQueueAction(draft.id, 'send_admin_pm')}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <Send className="h-3.5 w-3.5" />
                                {draft.adminPmSent ? 'Resend Admin PM' : 'Send to Admin PM'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => onQueueAction(draft.id, 'regenerate')}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                                Regenerate
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => beginEdit(draft)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                                Edit
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => onQueueAction(draft.id, 'skip')}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <SkipForward className="h-3.5 w-3.5" />
                                Skip
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => onQueueAction(draft.id, 'restore')}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Move Back to Pending
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Right Column: Daily Boss Brief & Safety Rules */}
        <aside className="space-y-6 xl:col-span-4">
          <div className="rounded-xl border border-zinc-200 bg-white p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-zinc-950">Daily Boss Brief</h3>
                <p className="mt-1 text-xs text-zinc-500">
                  20-second morning summary sent to Admin PM at 09:00 IST.
                </p>
              </div>
              <FileText className="h-4 w-4 text-zinc-400 shrink-0 mt-0.5" />
            </div>

            {state.dailyBrief ? (
              <div className="mt-4 space-y-3 border-t border-zinc-100 pt-4">
                <div className="flex items-center gap-2 text-xs text-zinc-500">
                  <span>{state.dailyBrief.engineUsed}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {new Date(state.dailyBrief.generatedAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
                <div className="whitespace-pre-line text-sm leading-relaxed text-zinc-700">
                  {state.dailyBrief.content}
                </div>
              </div>
            ) : (
              <div className="mt-4 border-t border-zinc-100 pt-4 text-sm text-zinc-500">
                No brief generated yet today. Run Live Scout first so your brief summarizes today’s real news and trailers.
              </div>
            )}

            <div className="mt-5 flex flex-col gap-2.5">
              <button
                type="button"
                disabled={briefLoading}
                onClick={() => onGenerateBrief(false)}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-zinc-950 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${briefLoading ? 'animate-spin' : ''}`} />
                {briefLoading ? 'Writing Boss Brief...' : 'Generate Daily Boss Brief'}
              </button>

              {integrations.telegramConfigured && (
                <button
                  type="button"
                  disabled={briefLoading}
                  onClick={() => onGenerateBrief(true)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-200 bg-white px-4 py-2 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  Generate &amp; Send to Telegram PM
                </button>
              )}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-6">
            <h3 className="text-base font-semibold text-zinc-950">Publishing Safety Guarantees</h3>
            <dl className="mt-4 divide-y divide-zinc-100 text-sm">
              <div className="py-3 first:pt-0">
                <dt className="font-medium text-zinc-900">01. Strict Admin PM Approval First</dt>
                <dd className="mt-0.5 text-xs text-zinc-500">
                  Default mode sends every post to <span className="font-mono">TELEGRAM_ADMIN_ID</span> with Approve, Regenerate, and Skip inline buttons.
                </dd>
              </div>
              <div className="py-3">
                <dt className="font-medium text-zinc-900">02. Live Verified Sources Only</dt>
                <dd className="mt-0.5 text-xs text-zinc-500">
                  Zero fake or hardcoded news. Every post carries its verified HTTPS RSS, YouTube, TMDB, or IST calendar link.
                </dd>
              </div>
              <div className="py-3 last:pb-0">
                <dt className="font-medium text-zinc-900">03. Always sendPhoto + Follow-up Poll</dt>
                <dd className="mt-0.5 text-xs text-zinc-500">
                  Uploads the rendered 1080×1350 PNG poster via Telegram <span className="font-mono">sendPhoto</span> and sends the poll immediately as a reply.
                </dd>
              </div>
            </dl>
          </div>
        </aside>
      </div>
    </div>
  );
}
