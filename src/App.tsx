import { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Radar,
  Clapperboard,
  MessageSquare,
  CalendarClock,
  Terminal,
  Activity,
  RefreshCw,
  Menu,
  X,
  Lock,
  Brain,
} from 'lucide-react';
import type {
  DostChatMessage,
  DostConfig,
  DraftItem,
  IntegrationStatus,
  PosterTheme,
  PublishMode,
  ScoutSignal,
  WorkspaceState,
} from './types';
import type { BackdropPresetKey } from './assets/backdrops';
import { renderPosterToPngDataUrl } from './utils/posterRenderer';
import { BossDeskView } from './components/BossDeskView';
import { ScoutView } from './components/ScoutView';
import { CreativeStudioView } from './components/CreativeStudioView';
import { CommunityDostView } from './components/CommunityDostView';
import { ScheduleChannelsView } from './components/ScheduleChannelsView';
import { PythonBotView } from './components/PythonBotView';
import { MonitorView } from './components/MonitorView';
import { DashboardAuthGate } from './components/DashboardAuthGate';
import { apiFetch } from './utils/apiFetch';

type TabId = 'boss' | 'monitor' | 'scout' | 'studio' | 'dost' | 'schedule' | 'python';

const NAV_ITEMS: Array<{ id: TabId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'boss', label: 'Boss Desk', icon: LayoutDashboard },
  { id: 'monitor', label: 'Account Monitor', icon: Activity },
  { id: 'scout', label: 'Trend Scout', icon: Radar },
  { id: 'studio', label: 'Creative & Posters', icon: Clapperboard },
  { id: 'dost', label: 'Movie-Dost', icon: MessageSquare },
  { id: 'schedule', label: 'Schedule & Channels', icon: CalendarClock },
  { id: 'python', label: 'Python 24/7 Bot', icon: Terminal },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('boss');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationStatus>({
    geminiConfigured: false,
    groqConfigured: false,
    tmdbConfigured: false,
    telegramConfigured: false,
    telegramChannelLabel: '@FlimfyBoxOfficial',
  });
  const [authChecking, setAuthChecking] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [needsAuthSetup, setNeedsAuthSetup] = useState(false);
  const [loading, setLoading] = useState(true);
  const [scoutLoading, setScoutLoading] = useState(false);
  const [brainRunning, setBrainRunning] = useState(false);
  const [monitorRunning, setMonitorRunning] = useState(false);
  const [briefLoading, setBriefLoading] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [draftingSignalId, setDraftingSignalId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const notify = useCallback((text: string, kind: 'ok' | 'error' = 'ok') => {
    setToast({ text, kind });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4200);
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const res = await apiFetch('/api/state');
      if (res.status === 401) {
        const errData = (await res.json().catch(() => ({}))) as { needsSetup?: boolean };
        setAuthenticated(false);
        setNeedsAuthSetup(Boolean(errData.needsSetup));
        return;
      }
      if (!res.ok) throw new Error('Could not load workspace state.');
      const data = (await res.json()) as {
        state: WorkspaceState;
        integrations: IntegrationStatus;
      };
      setState(data.state);
      setIntegrations(data.integrations);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to connect to server.', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const checkSession = useCallback(async () => {
    setAuthChecking(true);
    try {
      const res = await apiFetch('/api/auth/session');
      const data = (await res.json()) as {
        authenticated?: boolean;
        needsSetup?: boolean;
      };
      const isAuthed = Boolean(data.authenticated);
      setAuthenticated(isAuthed);
      setNeedsAuthSetup(Boolean(data.needsSetup));
      if (isAuthed) {
        await fetchState();
      } else {
        setLoading(false);
      }
    } catch {
      setAuthenticated(false);
      setLoading(false);
    } finally {
      setAuthChecking(false);
    }
  }, [fetchState]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Non-fatal
    }
    setAuthenticated(false);
    setState(null);
  };

  const handleSaveSettings = async (
    patch: Partial<WorkspaceState> & { confirmAutopilot?: boolean }
  ) => {
    try {
      const res = await apiFetch('/api/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      const data = (await res.json()) as {
        state?: WorkspaceState;
        integrations?: IntegrationStatus;
        error?: string;
      };
      if (!res.ok || !data.state) throw new Error(data.error || 'Failed to save settings.');
      setState(data.state);
      if (data.integrations) setIntegrations(data.integrations);
      notify('Workspace settings updated.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update settings.', 'error');
    }
  };

  const handleModeChange = async (mode: PublishMode, confirmAutopilot?: boolean) => {
    await handleSaveSettings({ mode, confirmAutopilot });
  };

  const handleRunScout = async () => {
    setScoutLoading(true);
    try {
      const res = await apiFetch('/api/scout/run', { method: 'POST' });
      const data = (await res.json()) as {
        signals?: WorkspaceState['lastSignals'];
        lastScoutedAt?: string;
        error?: string;
      };
      if (!res.ok || !data.signals) throw new Error(data.error || 'Live Scout scan failed.');
      setState((prev) =>
        prev
          ? {
              ...prev,
              lastSignals: data.signals!,
              lastScoutedAt: data.lastScoutedAt || new Date().toISOString(),
            }
          : prev
      );
      notify(`Scouted ${data.signals.length} verified live items from RSS, YouTube, TMDB & IST calendar.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Scout failed.', 'error');
    } finally {
      setScoutLoading(false);
    }
  };

  const handleRunBrainCycle = async () => {
    setBrainRunning(true);
    try {
      const res = await apiFetch('/api/brain/run', {
        method: 'POST',
        body: JSON.stringify({ forceFreshScout: true }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        log?: { action: string; reasoningHinglish: string; outcomeDetail: string };
        state?: WorkspaceState;
        error?: string;
      };
      if (!res.ok || !data.state) throw new Error(data.error || 'Executive Brain cycle failed.');
      setState(data.state);
      if (data.log) {
        notify(`Brain decided ${data.log.action}: ${data.log.outcomeDetail}`);
      } else {
        notify('Executive Brain cycle completed.');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Brain cycle failed.', 'error');
    } finally {
      setBrainRunning(false);
    }
  };

  const attachPosterAndDispatch = async (
    draft: DraftItem,
    brandName: string,
    dispatchMode: 'auto' | 'admin_pm' | 'save_only' = 'auto',
    preRenderedPng?: string
  ) => {
    const posterPngBase64 =
      preRenderedPng ||
      (await renderPosterToPngDataUrl({
        brandName,
        kicker: draft.kicker,
        headline: draft.headline,
        subline: draft.subline,
        theme: draft.posterTheme,
        backdropPreset: draft.backdropPreset as BackdropPresetKey,
        aspect: '4:5',
      }));

    const res = await apiFetch(`/api/queue/${encodeURIComponent(draft.id)}/poster`, {
      method: 'POST',
      body: JSON.stringify({ posterPngBase64, dispatchMode }),
    });
    const data = (await res.json()) as {
      item?: DraftItem;
      state?: WorkspaceState;
      adminPmSent?: boolean;
      publishedByAutopilot?: boolean;
      error?: string;
    };
    if (!res.ok || !data.state) {
      throw new Error(data.error || 'Failed to upload rendered PNG poster.');
    }
    setState(data.state);
    return data;
  };

  const handleGenerateFromLiveSignal = async (payload: {
    signal: ScoutSignal;
    bossDirection?: string;
    addToQueue: boolean;
    customOverrides?: {
      kicker: string;
      headline: string;
      subline: string;
      caption: string;
      pollQuestion: string;
      pollOptions: string[];
      posterTheme: PosterTheme;
      backdropPreset: BackdropPresetKey;
    };
    posterPngBase64?: string;
  }): Promise<DraftItem | null> => {
    try {
      const res = await apiFetch('/api/creative/generate', {
        method: 'POST',
        body: JSON.stringify({
          signalId: payload.signal.id,
          bossDirection: payload.bossDirection,
          addToQueue: payload.addToQueue,
        }),
      });
      const data = (await res.json()) as {
        draft?: DraftItem;
        state?: WorkspaceState;
        error?: string;
      };
      if (!res.ok || !data.draft) throw new Error(data.error || 'Draft generation failed.');

      let draft = data.draft;
      if (data.state) setState(data.state);

      // Apply optional edited overrides before rendering & dispatching poster
      if (payload.addToQueue && payload.customOverrides) {
        const editRes = await apiFetch(`/api/queue/${encodeURIComponent(draft.id)}/action`, {
          method: 'POST',
          body: JSON.stringify({
            action: 'update',
            updates: payload.customOverrides,
          }),
        });
        const editData = (await editRes.json()) as { item?: DraftItem; state?: WorkspaceState };
        if (editRes.ok && editData.item) {
          draft = editData.item;
          if (editData.state) setState(editData.state);
        }
      }

      if (payload.addToQueue) {
        const dispatch = await attachPosterAndDispatch(
          draft,
          state?.brandName || 'FlimfyBox',
          'auto',
          payload.posterPngBase64
        );
        if (dispatch.publishedByAutopilot) {
          notify('Full Autopilot published verified post WITH poster PNG & follow-up poll.');
        } else if (dispatch.adminPmSent) {
          notify('Poster PNG + caption + verified source sent to Admin PM for 1-Tap Approval.');
        } else {
          notify('Draft & PNG poster queued in Boss Desk for 1-Tap Approval.');
        }
        return dispatch.item || draft;
      }

      notify(`Live Hinglish draft preview ready (${draft.engineUsed}).`);
      return draft;
    } catch (err) {
      notify(err instanceof Error ? err.message : 'AI generation failed.', 'error');
      return null;
    }
  };

  const handleCreateDraftFromSignal = async (signal: ScoutSignal) => {
    setDraftingSignalId(signal.id);
    try {
      const created = await handleGenerateFromLiveSignal({
        signal,
        addToQueue: true,
      });
      if (created) {
        setActiveTab('boss');
      }
    } finally {
      setDraftingSignalId(null);
    }
  };

  const handleQueueAction = async (
    id: string,
    action: 'approve' | 'send_admin_pm' | 'skip' | 'regenerate' | 'update' | 'restore',
    payload?: { updates?: Partial<DraftItem>; bossDirection?: string }
  ) => {
    setBusyActionId(id);
    try {
      const targetDraft = state?.queue.find((d) => d.id === id);
      let posterPngBase64: string | undefined;

      // Render 1080x1350 PNG only for non-DB-spotlight drafts (DB movie posts send their clean original posterUrl directly)
      const usesOriginalDbPoster = Boolean(
        targetDraft?.brainAction === 'SPOTLIGHT_DB_MOVIE' && targetDraft?.posterUrl
      );
      if (
        targetDraft &&
        !usesOriginalDbPoster &&
        (action === 'approve' || action === 'send_admin_pm' || action === 'update')
      ) {
        const merged = { ...targetDraft, ...(payload?.updates || {}) };
        posterPngBase64 = await renderPosterToPngDataUrl({
          brandName: state?.brandName || 'FlimfyBox',
          kicker: merged.kicker,
          headline: merged.headline,
          subline: merged.subline,
          theme: merged.posterTheme,
          backdropPreset: merged.backdropPreset as BackdropPresetKey,
          aspect: '4:5',
        });
      }

      const res = await apiFetch(`/api/queue/${encodeURIComponent(id)}/action`, {
        method: 'POST',
        body: JSON.stringify({ action, ...payload, posterPngBase64 }),
      });
      const data = (await res.json()) as {
        item?: DraftItem;
        state?: WorkspaceState;
        deliverySummary?: string;
        bridgeResult?: { sent?: boolean; buttonLabel?: string; skippedReason?: string };
        error?: string;
      };
      if (!res.ok || !data.state) throw new Error(data.error || 'Action failed.');
      setState(data.state);

      if (action === 'approve') {
        if (data.deliverySummary) {
          notify(
            data.deliverySummary,
            data.item?.telegramGroupError || data.item?.telegramChannelError ? 'error' : 'ok'
          );
        } else {
          notify(
            data.item?.telegramDelivered
              ? 'Published to Channel + Group.'
              : 'Approved (configure TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID & TELEGRAM_GROUP_ID in Secrets to deliver live).'
          );
        }
      } else if (action === 'send_admin_pm') {
        notify('Poster PNG + caption + verified source + inline buttons sent to Telegram Admin PM.');
      } else if (action === 'regenerate' && data.item) {
        // Re-render new poster PNG & send updated approval preview to Admin PM
        await attachPosterAndDispatch(data.item, state?.brandName || 'FlimfyBox', 'admin_pm');
        notify('Regenerated with a fresher Hinglish angle & updated poster PNG.');
      } else if (action === 'skip') {
        notify('Draft skipped.');
      } else if (action === 'update') {
        notify('Edits saved and poster PNG updated.');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Queue action failed.', 'error');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleGenerateBrief = async (sendToTelegram: boolean) => {
    setBriefLoading(true);
    try {
      const res = await apiFetch('/api/brief/generate', {
        method: 'POST',
        body: JSON.stringify({ sendToTelegram }),
      });
      const data = (await res.json()) as {
        brief?: WorkspaceState['dailyBrief'];
        telegramSent?: boolean;
        error?: string;
      };
      if (!res.ok || !data.brief) throw new Error(data.error || 'Brief generation failed.');
      setState((prev) => (prev ? { ...prev, dailyBrief: data.brief! } : prev));
      notify(
        data.telegramSent
          ? 'Daily Boss Brief sent to your Telegram Admin PM.'
          : 'Daily Boss Brief generated.'
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not generate brief.', 'error');
    } finally {
      setBriefLoading(false);
    }
  };

  const handleRunMonitorTest = async (sendToAdminPm: boolean) => {
    setMonitorRunning(true);
    try {
      const res = await apiFetch('/api/monitor/test-run', {
        method: 'POST',
        body: JSON.stringify({ sendToAdminPm }),
      });
      const data = (await res.json()) as {
        report?: WorkspaceState['lastMonitorReport'];
        state?: WorkspaceState;
        error?: string;
      };
      if (!res.ok || !data.report) throw new Error(data.error || 'Monitor test run failed.');
      if (data.state) {
        setState(data.state);
      } else {
        setState((prev) => (prev ? { ...prev, lastMonitorReport: data.report } : prev));
      }
      notify(
        sendToAdminPm && data.report.adminPm.pmTestSent
          ? `Full real report completed (${data.report.durationMs}ms) and sent to your Telegram Admin PM.`
          : `Full real report completed in ${data.report.durationMs}ms (${data.report.issues.length} action item(s)).`
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Monitor test failed.', 'error');
    } finally {
      setMonitorRunning(false);
    }
  };

  const handleUpdateDostConfig = async (next: DostConfig) => {
    await handleSaveSettings({ dostConfig: next });
  };

  const handleSendTestBridgeTeaser = async () => {
    try {
      const res = await apiFetch('/api/bridge/test', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as {
        result?: { sent?: boolean; skippedReason?: string; buttonLabel?: string };
        state?: WorkspaceState;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Could not send group bridge teaser.');
      if (data.state) setState(data.state);
      if (data.result?.sent) {
        notify(`Group teaser sent with button "${data.result.buttonLabel || '📢 Join Channel'}".`);
      } else {
        notify(data.result?.skippedReason || 'Teaser skipped.', 'error');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Group bridge test failed.', 'error');
    }
  };

  const handleClearMemory7d = async () => {
    try {
      const res = await apiFetch('/api/memory/clear', { method: 'POST' });
      const data = (await res.json()) as { state?: WorkspaceState; error?: string };
      if (!res.ok || !data.state) throw new Error(data.error || 'Could not clear memory.');
      setState(data.state);
      notify('7-Day No-Repeat Memory cleared.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not clear 7-day memory.', 'error');
    }
  };

  const handleSendGroupMessage = async (payload: {
    authorName: string;
    message: string;
    history: DostChatMessage[];
  }) => {
    try {
      const res = await apiFetch('/api/dost/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        action: 'spam_deleted' | 'skipped_to_save_quota' | 'replied';
        reply?: string;
        downloadButtons?: Array<{ id: string; title: string; label: string; url: string }>;
        reason: string;
        engineUsed?: string;
        spamBlockedCount?: number;
        aiCallsSavedCount?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Movie-Dost reply failed.');
      setState((prev) =>
        prev
          ? {
              ...prev,
              spamBlockedCount: data.spamBlockedCount ?? prev.spamBlockedCount,
              aiCallsSavedCount: data.aiCallsSavedCount ?? prev.aiCallsSavedCount,
            }
          : prev
      );
      return data;
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Movie-Dost error.', 'error');
      return null;
    }
  };

  const currentNav = NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];
  const pendingCount = state ? state.queue.filter((d) => d.status === 'pending').length : 0;

  if (authChecking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#FAFAFA] text-sm text-zinc-500">
        Checking FlimfyBox Control Desk session...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <DashboardAuthGate
        needsSetup={needsAuthSetup}
        onAuthenticated={() => {
          setAuthenticated(true);
          setNeedsAuthSetup(false);
          setLoading(true);
          void fetchState();
        }}
      />
    );
  }

  return (
    <div className="flex min-h-screen bg-[#FAFAFA] text-[#09090B]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-[252px] shrink-0 flex-col border-r border-zinc-200 bg-white lg:flex">
        <div className="flex h-16 items-center border-b border-zinc-200 px-6">
          <span className="font-display text-lg font-bold tracking-tight text-zinc-950 whitespace-nowrap">
            {state?.brandName || 'FlimfyBox'}
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary Workspace Navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-zinc-950 text-white'
                    : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-rose-400' : 'text-zinc-400'}`} />
                  {item.label}
                </span>
                {item.id === 'boss' && pendingCount > 0 && (
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      active ? 'text-zinc-300' : 'text-zinc-500'
                    }`}
                  >
                    {pendingCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-zinc-200 px-5 py-4 text-xs text-zinc-500">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate font-medium text-zinc-800">{state?.channelHandle || '@FlimfyBoxx'}</p>
              <p className="mt-0.5 truncate">
                {state?.mode === 'autopilot' ? 'Full Autopilot Mode' : '1-Tap Approval'} ·{' '}
                {integrations.pgStateConfigured ? 'PG Sync' : 'Local'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              title="Lock Dashboard"
              className="rounded-md border border-zinc-200 p-1.5 text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 cursor-pointer shrink-0"
            >
              <Lock className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-zinc-950/40"
            onClick={() => setMobileNavOpen(false)}
          />
          <div className="relative z-10 flex w-64 flex-col bg-white shadow-xl">
            <div className="flex h-14 items-center justify-between border-b border-zinc-200 px-5">
              <span className="font-display text-base font-bold text-zinc-950">
                {state?.brandName || 'FlimfyBox'}
              </span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                aria-label="Close navigation menu"
                className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 p-3">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium whitespace-nowrap ${
                      active ? 'bg-zinc-950 text-white' : 'text-zinc-700 hover:bg-zinc-100'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-6 border-b border-zinc-200 bg-white/95 px-5 backdrop-blur-xs lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-lg border border-zinc-200 p-2 text-zinc-700 lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="font-medium text-zinc-400 whitespace-nowrap">
                {state?.brandName || 'FlimfyBox'}
              </span>
              <span className="text-zinc-300" aria-hidden="true">/</span>
              <h1 className="font-display text-sm font-semibold text-zinc-950 truncate">
                {currentNav.label}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={brainRunning}
              onClick={() => {
                setActiveTab('boss');
                void handleRunBrainCycle();
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Brain className={`h-3.5 w-3.5 text-rose-400 ${brainRunning ? 'animate-pulse' : ''}`} />
              {brainRunning ? 'Brain Thinking...' : 'Run Brain Cycle'}
            </button>
            <button
              type="button"
              disabled={scoutLoading}
              onClick={() => {
                setActiveTab('scout');
                handleRunScout();
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scoutLoading ? 'animate-spin' : ''}`} />
              {scoutLoading ? 'Scanning...' : 'Run Live Scout'}
            </button>
          </div>
        </header>

        {toast && (
          <div className="px-5 pt-4 lg:px-8">
            <div
              role="status"
              className={`rounded-lg border px-4 py-2.5 text-xs font-medium ${
                toast.kind === 'error'
                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                  : 'border-zinc-200 bg-white text-zinc-800'
              }`}
            >
              {toast.text}
            </div>
          </div>
        )}

        <main className="mx-auto w-full max-w-[1260px] flex-1 px-5 py-7 lg:px-8">
          {loading || !state ? (
            <div className="rounded-xl border border-zinc-200 bg-white p-8 text-sm text-zinc-500">
              Loading FlimfyBox Media Team workspace...
            </div>
          ) : (
            <>
              {activeTab === 'boss' && (
                <BossDeskView
                  state={state}
                  integrations={integrations}
                  onModeChange={handleModeChange}
                  onQueueAction={handleQueueAction}
                  onGenerateBrief={handleGenerateBrief}
                  onRunBrainCycle={handleRunBrainCycle}
                  onGoToStudio={() => setActiveTab('studio')}
                  onGoToScout={() => setActiveTab('scout')}
                  busyActionId={busyActionId}
                  briefLoading={briefLoading}
                  brainRunning={brainRunning}
                />
              )}

              {activeTab === 'monitor' && (
                <MonitorView
                  report={state.lastMonitorReport}
                  integrations={integrations}
                  running={monitorRunning}
                  onRunTest={handleRunMonitorTest}
                />
              )}

              {activeTab === 'scout' && (
                <ScoutView
                  signals={state.lastSignals}
                  lastScoutedAt={state.lastScoutedAt}
                  competitorHandles={state.competitorHandles}
                  scoutLoading={scoutLoading}
                  draftingSignalId={draftingSignalId}
                  onRunScout={handleRunScout}
                  onCreateDraftFromSignal={handleCreateDraftFromSignal}
                />
              )}

              {activeTab === 'studio' && (
                <CreativeStudioView
                  brandName={state.brandName}
                  channelHandle={state.channelHandle}
                  signals={state.lastSignals}
                  scoutLoading={scoutLoading}
                  onRunScout={handleRunScout}
                  onGenerateFromLiveSignal={handleGenerateFromLiveSignal}
                />
              )}

              {activeTab === 'dost' && (
                <CommunityDostView
                  config={state.dostConfig}
                  spamBlockedCount={state.spamBlockedCount}
                  aiCallsSavedCount={state.aiCallsSavedCount}
                  onUpdateConfig={handleUpdateDostConfig}
                  onSendGroupMessage={handleSendGroupMessage}
                />
              )}

              {activeTab === 'schedule' && (
                <ScheduleChannelsView
                  state={state}
                  integrations={integrations}
                  onSaveSettings={handleSaveSettings}
                  onSendTestBridgeTeaser={handleSendTestBridgeTeaser}
                  onClearMemory7d={handleClearMemory7d}
                />
              )}

              {activeTab === 'python' && <PythonBotView />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
