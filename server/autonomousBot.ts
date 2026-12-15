import crypto from 'node:crypto';
import {
  analyzeImageWithFreeVision,
  checkSpamMessage,
  generateCreativeDraft,
  generateMovieDostReply,
} from './ai.ts';
import {
  fetchTelegramPhotoBase64,
  handleBossPmStudioCallback,
  handleBossReviewRequest,
  handleIncomingBossPmMessage,
  type TelegramMessagePayload,
} from './bossPmStudio.ts';
import {
  buildChannelButtonsForDraft,
  cleanOneLineHinglishHook,
  FLIMFYBOX_CHANNEL_URL,
  formatChannelUpdateHtml,
  formatCinemaMinimalHtml,
} from './cinemaMinimal.ts';
import { lookupRichMovieInFlimfyBoxDb } from './dostGrounding.ts';
import {
  buildPreferenceGuidanceForDraft,
  checkAutopilotHardGuard,
  getRecentMovieRecs7d,
  getTodayIstDate,
  getTopMissingMovies,
  isTopicInMemory7d,
  normalizeEditorialMemory,
  rankSignalsByPreference,
  recordAutopilotChannelPost,
  recordBossFeedback,
  recordGroupChatter24h,
  recordGroupConversationTurn,
  recordGroupMemberInteraction,
  recordMemory7d,
  recordMissingMovieRequest,
  upsertActiveEvent,
} from './memoryBridge.ts';
import { runExecutiveBrainCycle } from './executiveBrain.ts';
import { runFullRealMonitorReport } from './monitor.ts';
import { resolveVisualBackdropForTopic, runLiveScout } from './scout.ts';
import {
  isPgStateActive,
  loadDraftPosterPng,
  loadWorkspace,
  saveWorkspace,
} from './store.ts';
import type { DraftItem, ScoutSignal, WorkspaceState } from '../src/types.ts';

interface TelegramGroupOrPmMessage extends TelegramMessagePayload {
  text?: string;
  caption?: string;
  from?: {
    id: number;
    is_bot?: boolean;
    first_name?: string;
    username?: string;
  };
  chat?: {
    id: number;
    type?: string;
    title?: string;
  };
  reply_to_message?: {
    message_id?: number;
    from?: { id?: number; is_bot?: boolean; username?: string };
  };
}

interface AutonomousRuntimeStatus {
  botPolling: boolean;
  schedulerActive: boolean;
  conflictBackoff: boolean;
  botUsername: string | null;
  lastPollOkAt: string | null;
  lastAutoScoutAt: string | null;
}

const runtimeStatus: AutonomousRuntimeStatus = {
  botPolling: false,
  schedulerActive: false,
  conflictBackoff: false,
  botUsername: null,
  lastPollOkAt: null,
  lastAutoScoutAt: null,
};

let botSelfId: number | null = null;
let pollerStarted = false;
let schedulerStarted = false;
let autonomousBusy = false;

const draftBackdropCache = new Map<string, string>();

export function getAutonomousBotStatus(): AutonomousRuntimeStatus {
  return { ...runtimeStatus };
}

function getCurrentIstClock(): { dateIst: string; timeHm: string; minutesOfDay: number } {
  const now = new Date();
  const dateIst = getTodayIstDate();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hh = Number(parts.find((p) => p.type === 'hour')?.value || '0');
  const mm = Number(parts.find((p) => p.type === 'minute')?.value || '0');
  const timeHm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  return { dateIst, timeHm, minutesOfDay: hh * 60 + mm };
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
    return { ok: false, description: err instanceof Error ? err.message : 'Telegram request error' };
  }
}

async function tgSendPhotoBuffer(params: {
  token: string;
  chatId: string;
  buffer: Buffer;
  filename: string;
  caption: string;
  parseMode?: 'HTML';
  replyMarkup?: Record<string, unknown>;
}): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  try {
    const form = new FormData();
    form.append('chat_id', params.chatId);
    form.append('caption', params.caption.slice(0, 1024));
    if (params.parseMode) {
      form.append('parse_mode', params.parseMode);
    }
    if (params.replyMarkup) {
      form.append('reply_markup', JSON.stringify(params.replyMarkup));
    }
    const blob = new Blob([new Uint8Array(params.buffer)], { type: 'image/png' });
    form.append('photo', blob, params.filename);

    const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    const parsed = JSON.parse(text) as { ok?: boolean; result?: { message_id?: number }; description?: string };
    return {
      ok: Boolean(res.ok && parsed.ok),
      messageId: parsed.result?.message_id,
      description: parsed.description,
    };
  } catch (err) {
    return { ok: false, description: err instanceof Error ? err.message : 'sendPhoto failed' };
  }
}

function isPublicHttpsImageUrl(url: string | undefined): boolean {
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

async function fetchSafeImageBuffer(url: string | undefined): Promise<{ buffer: Buffer; ext: string } | null> {
  if (!isPublicHttpsImageUrl(url)) return null;
  try {
    const res = await fetch(url!, {
      headers: { 'User-Agent': 'FlimfyBoxBot/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < 800 || arr.byteLength > 8 * 1024 * 1024) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const ext = ct.includes('png') ? 'png' : 'jpg';
    return { buffer: Buffer.from(arr), ext };
  } catch {
    return null;
  }
}

async function tgSendPollSafe(params: {
  token: string;
  chatId: string;
  question: string;
  options: string[];
  replyToMessageId?: number;
}): Promise<{ delivered: boolean; messageId?: number; error?: string }> {
  const cleanOptions = params.options
    .map((o) => String(o || '').trim().slice(0, 100))
    .filter((o) => o.length >= 1)
    .slice(0, 10);
  const cleanQuestion = String(params.question || '').trim().slice(0, 300);
  if (!cleanQuestion || cleanOptions.length < 2) {
    return { delivered: false, error: 'Poll skipped (invalid options).' };
  }

  const attempt = async (withReply: boolean) => {
    const payload: Record<string, unknown> = {
      chat_id: params.chatId,
      question: cleanQuestion,
      options: cleanOptions.map((text) => ({ text })),
      is_anonymous: true,
    };
    if (withReply && params.replyToMessageId) {
      payload.reply_parameters = {
        message_id: params.replyToMessageId,
        allow_sending_without_reply: true,
      };
    }
    return tgJson(params.token, 'sendPoll', payload);
  };

  const first = await attempt(Boolean(params.replyToMessageId));
  if (first.ok) {
    return { delivered: true, messageId: Number(first.result?.message_id || 0) || undefined };
  }
  if (params.replyToMessageId) {
    const second = await attempt(false);
    if (second.ok) {
      return { delivered: true, messageId: Number(second.result?.message_id || 0) || undefined };
    }
    return { delivered: false, error: second.description || first.description };
  }
  return { delivered: false, error: first.description };
}

function buildAutonomousChannelCaption(draft: DraftItem): string {
  return formatChannelUpdateHtml(draft);
}

function buildAutonomousAdminPmCaption(draft: DraftItem): string {
  const brainNote = draft.brainReasoning ? `🧠 Brain Thought:\n${draft.brainReasoning}\n\n` : '';
  const pollLines =
    draft.pollQuestion && draft.pollOptions.length >= 2
      ? `\n\nPoll: ${draft.pollQuestion}\n${draft.pollOptions.map((o, i) => `${i + 1}. ${o}`).join('\n')}`
      : '';
  const sourceBlock = `\n\nSource (${draft.sourceLabel}):\n${draft.sourceUrl}`;
  const header = `${brainNote}[${draft.kicker}] ${draft.headline}\n\n`;
  const maxBody = Math.max(120, 1020 - header.length - pollLines.length - sourceBlock.length);
  const body = draft.caption.length > maxBody ? `${draft.caption.slice(0, maxBody - 1)}…` : draft.caption;
  return `${header}${body}${pollLines}${sourceBlock}`.slice(0, 1024);
}

async function sendDraftVisualOrText(params: {
  token: string;
  chatId: string;
  draft: DraftItem;
  caption: string;
  backdropUrl?: string;
  parseMode?: 'HTML';
  replyMarkup?: Record<string, unknown>;
}): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  const isDbSpotlight = params.draft.brainAction === 'SPOTLIGHT_DB_MOVIE';
  const parseMode = params.parseMode ?? params.draft.captionParseMode;

  // 1. For non-DB drafts (or if DB movie lacks posterUrl), prefer saved rendered PNG poster if present
  const savedPng = !isDbSpotlight ? loadDraftPosterPng(params.draft.id) : null;
  if (savedPng) {
    const sent = await tgSendPhotoBuffer({
      token: params.token,
      chatId: params.chatId,
      buffer: savedPng,
      filename: `flimfybox-${params.draft.id}.png`,
      caption: params.caption,
      parseMode,
      replyMarkup: params.replyMarkup,
    });
    if (sent.ok) return sent;
  }

  // 2. Use clean original DB poster_url / TMDB / YouTube backdrop photo directly (NO square canvas padding!)
  const imgUrl = params.backdropUrl || params.draft.posterUrl || draftBackdropCache.get(params.draft.id);
  if (imgUrl) {
    const fetched = await fetchSafeImageBuffer(imgUrl);
    if (fetched) {
      const form = new FormData();
      form.append('chat_id', params.chatId);
      form.append('caption', params.caption.slice(0, 1024));
      if (parseMode) {
        form.append('parse_mode', parseMode);
      }
      if (params.replyMarkup) {
        form.append('reply_markup', JSON.stringify(params.replyMarkup));
      }
      const mime = fetched.ext === 'png' ? 'image/png' : 'image/jpeg';
      form.append('photo', new Blob([new Uint8Array(fetched.buffer)], { type: mime }), `poster.${fetched.ext}`);
      try {
        const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(20000),
        });
        const parsed = (await res.json()) as { ok?: boolean; result?: { message_id?: number }; description?: string };
        if (res.ok && parsed.ok) {
          return { ok: true, messageId: parsed.result?.message_id };
        }
      } catch {
        // Fall through to direct URL or sendMessage
      }
    }

    if (isPublicHttpsImageUrl(imgUrl)) {
      const direct = await tgJson(params.token, 'sendPhoto', {
        chat_id: params.chatId,
        photo: imgUrl,
        caption: params.caption.slice(0, 1024),
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
      });
      if (direct.ok) {
        return { ok: true, messageId: Number(direct.result?.message_id || 0) || undefined };
      }
    }
  }

  // 3. Clean text fallback if no image is available in headless autonomous mode
  const textRes = await tgJson(params.token, 'sendMessage', {
    chat_id: params.chatId,
    text: params.caption.slice(0, 4096),
    disable_web_page_preview: false,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
  });
  return {
    ok: textRes.ok,
    messageId: Number(textRes.result?.message_id || 0) || undefined,
    description: textRes.description,
  };
}

async function publishDraftAutonomousToChannel(params: {
  token: string;
  state: WorkspaceState;
  draft: DraftItem;
  backdropUrl?: string;
}): Promise<{
  delivered: boolean;
  messageId?: number;
  pollDelivered: boolean;
  bridgeSent: boolean;
  channelOk: boolean;
  channelMessageId?: number;
  channelError?: string;
  groupOk: boolean;
  groupMessageId?: number;
  groupError?: string;
  dualReport: string;
  error?: string;
}> {
  const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim() || '';
  const groupId = process.env.TELEGRAM_GROUP_ID?.trim() || '';
  if (!channelId && !groupId) {
    return {
      delivered: false,
      pollDelivered: false,
      bridgeSent: false,
      channelOk: false,
      groupOk: false,
      dualReport: '📢 Channel: ❌ Not configured\n💬 Group: ❌ Not configured',
      error: 'TELEGRAM_CHANNEL_ID and TELEGRAM_GROUP_ID not configured.',
    };
  }

  const replyMarkup = buildChannelButtonsForDraft(params.draft);
  const caption = buildAutonomousChannelCaption(params.draft);
  const parseMode = 'HTML' as const;

  let resolvedBackdrop =
    params.backdropUrl || params.draft.posterUrl || draftBackdropCache.get(params.draft.id);
  if (!resolvedBackdrop && params.draft.brainAction !== 'POST_FUNNY_POLL_OR_DEBATE') {
    resolvedBackdrop = await resolveVisualBackdropForTopic({
      title: `${params.draft.headline} ${params.draft.sourceTitle}`,
      sourceUrl: params.draft.sourceUrl,
    });
    if (resolvedBackdrop) {
      params.draft.posterUrl = resolvedBackdrop;
      draftBackdropCache.set(params.draft.id, resolvedBackdrop);
    }
  }

  const sendToTarget = async (chatId: string, label: string) => {
    if (!chatId) {
      return { ok: false, messageId: undefined as number | undefined, pollDelivered: false, error: `${label} ID not set` };
    }
    const sent = await sendDraftVisualOrText({
      token: params.token,
      chatId,
      draft: params.draft,
      caption,
      backdropUrl: resolvedBackdrop,
      parseMode,
      replyMarkup,
    });
    if (!sent.ok) {
      return { ok: false, messageId: undefined as number | undefined, pollDelivered: false, error: sent.description || `${label} publish failed` };
    }
    let pollDelivered = false;
    if (params.draft.pollQuestion && params.draft.pollOptions.length >= 2) {
      const poll = await tgSendPollSafe({
        token: params.token,
        chatId,
        question: params.draft.pollQuestion,
        options: params.draft.pollOptions,
        replyToMessageId: sent.messageId,
      });
      pollDelivered = poll.delivered;
    }
    return { ok: true, messageId: sent.messageId, pollDelivered, error: undefined as string | undefined };
  };

  // Simultaneously post to BOTH Channel AND Group and capture BOTH responses
  const [chRes, grpRes] = await Promise.all([
    sendToTarget(channelId, 'Channel'),
    groupId && groupId !== channelId
      ? sendToTarget(groupId, 'Group')
      : Promise.resolve({
          ok: false,
          messageId: undefined as number | undefined,
          pollDelivered: false,
          error: groupId ? 'Same as Channel ID' : 'TELEGRAM_GROUP_ID not set',
        }),
  ]);

  const chLine = chRes.ok
    ? `📢 Channel (${channelId}): ✅ Posted${chRes.messageId ? ` (#${chRes.messageId})` : ''}${chRes.pollDelivered ? ' + Poll' : ''}`
    : `📢 Channel (${channelId || 'unset'}): ❌ ${chRes.error || 'Failed'}`;
  const grpLine = grpRes.ok
    ? `💬 Group (${groupId}): ✅ Posted${grpRes.messageId ? ` (#${grpRes.messageId})` : ''}${grpRes.pollDelivered ? ' + Poll' : ''}`
    : `💬 Group (${groupId || 'unset'}): ❌ ${grpRes.error || 'Failed'}`;
  const dualReport = `${chLine}\n${grpLine}`;

  const anyDelivered = chRes.ok || grpRes.ok;
  params.draft.telegramChannelDelivered = chRes.ok;
  params.draft.telegramChannelMessageId = chRes.messageId;
  params.draft.telegramChannelError = chRes.error;
  params.draft.telegramGroupDelivered = grpRes.ok;
  params.draft.telegramGroupMessageId = grpRes.messageId;
  params.draft.telegramGroupError = grpRes.error;

  if (!anyDelivered) {
    return {
      delivered: false,
      pollDelivered: false,
      bridgeSent: false,
      channelOk: false,
      channelError: chRes.error,
      groupOk: false,
      groupError: grpRes.error,
      dualReport,
      error: dualReport,
    };
  }

  params.draft.status = 'published';
  params.draft.publishedAt = new Date().toISOString();
  params.draft.telegramDelivered = true;
  params.draft.telegramPhotoMessageId = chRes.messageId ?? grpRes.messageId;

  params.state.memory7d = recordMemory7d(params.state.memory7d, {
    kind:
      params.draft.brainAction === 'SPOTLIGHT_DB_MOVIE'
        ? 'movie_rec'
        : params.draft.sourceCategory === 'trailer'
          ? 'trailer'
          : 'news',
    topic: params.draft.sourceTitle || params.draft.headline,
    sourceUrl: params.draft.sourceUrl,
    stage: params.draft.hypeStage,
    channelScope: 'channel',
  });
  if (params.draft.hypeStage !== 'standard') {
    params.state.activeEvents = upsertActiveEvent(params.state.activeEvents, {
      topic: params.draft.sourceTitle || params.draft.headline,
      stage: params.draft.hypeStage,
      sourceUrl: params.draft.sourceUrl,
      notes: 'Published to Channel/Group',
    });
  }

  return {
    delivered: true,
    messageId: chRes.messageId ?? grpRes.messageId,
    pollDelivered: chRes.pollDelivered || grpRes.pollDelivered,
    bridgeSent: false,
    channelOk: chRes.ok,
    channelMessageId: chRes.messageId,
    channelError: chRes.error,
    groupOk: grpRes.ok,
    groupMessageId: grpRes.messageId,
    groupError: grpRes.error,
    dualReport,
  };
}

/**
 * Runs a full live Scout -> pick best non-repeated signal -> draft -> dispatch
 * (sends 1-Tap Admin PM preview in Approval mode, or publishes live in Autopilot mode).
 */
export async function runAutonomousScoutAndDispatch(params: {
  token: string;
  adminId: string;
  triggerLabel: string;
  notifyAdminOnSkip?: boolean;
}): Promise<{
  ok: boolean;
  action: 'published_autopilot' | 'sent_approval_pm' | 'no_fresh_signal' | 'busy';
  summary: string;
}> {
  if (autonomousBusy) {
    return { ok: false, action: 'busy', summary: 'Scout cycle already running.' };
  }
  autonomousBusy = true;

  try {
    const state = loadWorkspace();
    const rawSignals = await runLiveScout(state.competitorHandles);
    const signals = rawSignals.map((s) => ({
      ...s,
      recentlyCovered: isTopicInMemory7d(state.memory7d, {
        topic: s.title,
        sourceUrl: s.url,
        kind: s.category === 'trailer' ? 'trailer' : 'news',
        stage: s.hypeStage,
        channelScope: 'channel',
      }),
    }));
    state.lastSignals = signals;
    state.lastScoutedAt = new Date().toISOString();
    runtimeStatus.lastAutoScoutAt = state.lastScoutedAt;

    const freshSignals = signals.filter(
      (s) =>
        s.isVerifiedLive &&
        s.url.startsWith('https://') &&
        !s.recentlyCovered &&
        !isTopicInMemory7d(state.memory7d, {
          topic: s.title,
          sourceUrl: s.url,
          kind: s.category === 'trailer' ? 'trailer' : 'news',
          stage: s.hypeStage,
          channelScope: 'channel',
        })
    );

    // Rank fresh signals by Boss Preference Memory, keeping hype/backdrop priority
    const ranked = rankSignalsByPreference(freshSignals, state.editorialMemory).map((r) => r.signal);
    const picked: ScoutSignal | undefined =
      ranked.find((s) => s.isHypeEvent && s.backdropUrl) ||
      ranked.find((s) => s.isHypeEvent) ||
      ranked[0];

    if (!picked) {
      saveWorkspace(state);
      if (params.notifyAdminOnSkip) {
        await tgJson(params.token, 'sendMessage', {
          chat_id: params.adminId,
          text: `Boss, live scout complete (${signals.length} items checked), par sab pichle 7 din ki no-repeat memory mein already covered hain.`,
        });
      }
      return { ok: true, action: 'no_fresh_signal', summary: 'All scouted signals already covered in 7-day memory.' };
    }

    const generated = await generateCreativeDraft({
      topicTitle: picked.title,
      sourceLabel: picked.source,
      contextSummary: `${picked.summary} (Verified Source: ${picked.url})`,
      hypeStage: picked.hypeStage,
      preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
      brandName: state.brandName,
      channelHandle: state.channelHandle,
    });

    const resolvedBackdrop = await resolveVisualBackdropForTopic({
      title: `${generated.headline} ${picked.title}`,
      sourceUrl: picked.url,
      existingUrl: picked.backdropUrl,
    });

    const draft: DraftItem = {
      id: `draft_${crypto.randomBytes(5).toString('hex')}`,
      status: 'pending',
      createdAt: new Date().toISOString(),
      sourceTitle: picked.title,
      sourceLabel: picked.source,
      sourceUrl: picked.url,
      sourceCategory: picked.category,
      isVerifiedLive: true,
      hypeStage: picked.hypeStage,
      kicker: generated.kicker,
      headline: generated.headline,
      subline: generated.subline,
      caption: generated.caption,
      captionParseMode: 'HTML',
      pollQuestion: generated.pollQuestion,
      pollOptions: generated.pollOptions,
      posterTheme: generated.posterTheme,
      backdropPreset: generated.backdropPreset,
      engineUsed: generated.engineUsed,
      posterUrl: resolvedBackdrop,
    };

    if (resolvedBackdrop) {
      draftBackdropCache.set(draft.id, resolvedBackdrop);
    }

    state.queue = [draft, ...state.queue].slice(0, 30);

    if (state.mode === 'autopilot') {
      const guard = checkAutopilotHardGuard(state);
      if (!guard.allowed) {
        await tgJson(params.token, 'sendMessage', {
          chat_id: params.adminId,
          text: `🛡️ Autopilot Hard Lock: ${guard.reason}\nDraft saved in Approval queue instead.`,
        });
        saveWorkspace(state);
        return { ok: true, action: 'sent_approval_pm', summary: guard.reason || 'Autopilot hard lock active.' };
      }
      const pub = await publishDraftAutonomousToChannel({
        token: params.token,
        state,
        draft,
        backdropUrl: resolvedBackdrop,
      });
      if (pub.delivered) {
        state.autopilotGuard = recordAutopilotChannelPost(state);
      }
      state.queue[0] = draft;
      saveWorkspace(state);

      if (pub.delivered) {
        const summary = `🤖 Autopilot Published (${params.triggerLabel})\n\n${draft.headline}\nEngine: ${draft.engineUsed}\n\n${pub.dualReport}`;
        await tgJson(params.token, 'sendMessage', {
          chat_id: params.adminId,
          text: summary,
        });
        return { ok: true, action: 'published_autopilot', summary };
      }
    }

    // Approval mode (or fallback if Autopilot channel post failed) -> 1-Tap Admin PM Preview
    const channelButtons = buildChannelButtonsForDraft(draft).inline_keyboard;
    const replyMarkup = {
      inline_keyboard: [
        ...channelButtons,
        [{ text: '✅ Approve & Post (Channel + Group)', callback_data: `approve:${draft.id}` }],
        [
          { text: '🔄 Regenerate', callback_data: `regen:${draft.id}` },
          { text: '❌ Skip', callback_data: `skip:${draft.id}` },
        ],
      ],
    };

    const pmRes = await sendDraftVisualOrText({
      token: params.token,
      chatId: params.adminId,
      draft,
      caption: formatChannelUpdateHtml(draft),
      backdropUrl: resolvedBackdrop,
      parseMode: 'HTML',
      replyMarkup,
    });
    draft.adminPmSent = pmRes.ok;
    state.queue[0] = draft;
    saveWorkspace(state);

    return {
      ok: pmRes.ok,
      action: 'sent_approval_pm',
      summary: `Sent "${draft.headline}" to Admin PM for 1-Tap approval (${draft.engineUsed}).`,
    };
  } finally {
    autonomousBusy = false;
  }
}

export async function handleAdminPmCommand(params: {
  token: string;
  adminId: string;
  text: string;
}): Promise<{ handled: boolean; command?: string; replyText?: string }> {
  const clean = params.text.trim();
  if (!clean.startsWith('/')) return { handled: false };

  const [rawCmd, ...argParts] = clean.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];
  const arg = argParts.join(' ').trim().toLowerCase();

  if (cmd === '/start' || cmd === '/help') {
    const state = loadWorkspace();
    const replyText = [
      `🎬 ${state.brandName} 24/7 AI Media Team (Render Unified Mode)`,
      `Current Mode: ${state.mode === 'autopilot' ? '🤖 Full Autopilot' : '🛡️ 1-Tap Approval'}`,
      `DB State Sync: ${isPgStateActive() ? '✅ PostgreSQL (Restart-Safe)' : '💾 Local JSON'}`,
      '',
      'Boss Commands:',
      '/brain — Run Executive Brain (Observe -> Think -> Decide -> Act)',
      '/autopilot on — Turn ON autonomous channel posting',
      '/autopilot off — Switch back to 1-Tap PM approval',
      '/scout — Run live Trend Scout & create post now',
      '/report — Live Bot, Channel, Group & Memory health report',
      '/missing — Top missing movie requests from Group',
      '',
      'Natural PM Studio:',
      '• "<Movie Name> db me check karo..." -> DB check + poster + Download button',
      '• Forward any video/photo/GIF (+ context within 3 mins) -> Ready post preview',
    ].join('\n');
    await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
    return { handled: true, command: cmd, replyText };
  }

  if (cmd === '/brain') {
    await tgJson(params.token, 'sendMessage', {
      chat_id: params.adminId,
      text: '🧠 Executive Brain cycle shuru... IST mood, 24h group chatter, latest FlimfyBox DB movies aur live news observe kar raha hoon...',
    });
    const res = await runExecutiveBrainCycle({
      trigger: 'admin_pm_command',
      forceFreshScout: true,
    });
    return {
      handled: true,
      command: '/brain',
      replyText: res.log
        ? `${res.log.action}: ${res.log.reasoningHinglish}`
        : 'Brain cycle already running.',
    };
  }

  if (cmd === '/autopilot') {
    const state = loadWorkspace();
    if (arg === 'on' || arg === '1' || arg === 'enable') {
      state.mode = 'autopilot';
      saveWorkspace(state);
      const replyText =
        '🤖 Full Autopilot ON kar diya hai Boss!\nAb har 2 ghante mein Executive Brain khud observe-think-decide karke Channel pe best action (DB spotlight, viral news, poll ya wait) lega (saved in PostgreSQL).';
      await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
      return { handled: true, command: '/autopilot on', replyText };
    }
    if (arg === 'off' || arg === '0' || arg === 'disable') {
      state.mode = 'approval';
      saveWorkspace(state);
      const replyText =
        '🛡️ Full Autopilot OFF — 1-Tap Boss Approval mode active hai.\nHar post pehle aapke PM mein Brain reasoning + preview + Approve button ke saath aayegi.';
      await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
      return { handled: true, command: '/autopilot off', replyText };
    }
    const replyText = `Current Mode: ${state.mode === 'autopilot' ? '🤖 Full Autopilot (ON)' : '🛡️ 1-Tap Approval (OFF)'}\nUse: /autopilot on  ya  /autopilot off`;
    await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
    return { handled: true, command: '/autopilot', replyText };
  }

  if (cmd === '/scout') {
    await tgJson(params.token, 'sendMessage', {
      chat_id: params.adminId,
      text: '📡 Live Scout chala raha hoon (RSS, YouTube, TMDB, Public Channels + 7-day no-repeat filter)...',
    });
    const res = await runAutonomousScoutAndDispatch({
      token: params.token,
      adminId: params.adminId,
      triggerLabel: '/scout command',
      notifyAdminOnSkip: true,
    });
    return { handled: true, command: '/scout', replyText: res.summary };
  }

  if (cmd === '/review') {
    await handleBossReviewRequest({
      token: params.token,
      adminId: params.adminId,
      chatId: params.adminId,
      rawQuery: params.text,
    });
    return { handled: true, command: '/review' };
  }

  if (cmd === '/missing') {
    const state = loadWorkspace();
    const top = getTopMissingMovies(state.missingRequests, 15);
    const replyText =
      top.length === 0
        ? '🎬 Abhi tak Group mein koi missing movie request log nahi hui hai Boss.\nJaise hi users koi unavailable title maangenge, yahan ranked list ban jayegi!'
        : [
            '📋 Top Missing Movie Requests (Group -> Upload Priority):',
            '',
            ...top.map(
              (item, idx) =>
                `${idx + 1}. ${item.title} — ${item.count}x req${item.lastRequestedBy ? ` (last: ${item.lastRequestedBy})` : ''}`
            ),
            '',
            'Upload karne ke baad PM mein "<Title> db me check karo" bhejke instant channel post bana sakte ho!',
          ].join('\n');
    await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
    return { handled: true, command: '/missing', replyText };
  }

  if (cmd === '/taste') {
    const state = loadWorkspace();
    const ed = normalizeEditorialMemory(state.editorialMemory);
    const topCats = Object.entries(ed.categoryWeights || {})
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, 6)
      .map(([k, v]) => `${k}: ${v >= 0 ? '+' : ''}${v.toFixed(1)}`);
    const topActions = Object.entries(ed.actionWeights || {})
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, 4)
      .map(([k, v]) => `${k}: ${v >= 0 ? '+' : ''}${v.toFixed(1)}`);
    const regulars = ed.regularMembers
      .slice(0, 5)
      .map((m) => `${m.name}${m.interests.length > 0 ? ` (${m.interests.slice(0, 3).join('/')})` : ''}`);

    const replyText = [
      `🧠 ${state.brandName} Learned Preference Memory`,
      `• Feedback: ✅ ${ed.feedbackStats.approvedCount} approved | ❌ ${ed.feedbackStats.skippedCount} skipped | 🔄 ${ed.feedbackStats.regenCount} rewrites`,
      `• Preferred Tone: ${ed.preferredTone || 'balanced'}`,
      `• Category Weights: ${topCats.length > 0 ? topCats.join(', ') : 'Neutral (0 bias yet)'}`,
      `• Action Weights: ${topActions.length > 0 ? topActions.join(', ') : 'Neutral'}`,
      `• Group Regulars: ${regulars.length > 0 ? regulars.join(', ') : 'Listening...'}`,
      ed.learnedRules.length > 0
        ? `\n📌 Learned Rules:\n${ed.learnedRules.map((r) => `• ${r}`).join('\n')}`
        : '\n📌 Learned Rules: Approve/Skip 2+ posts to start shaping taste.',
    ].join('\n');

    await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
    return { handled: true, command: '/taste', replyText };
  }

  if (cmd === '/report' || cmd === '/status') {
    const state = loadWorkspace();
    const report = await runFullRealMonitorReport(state, { sendToAdminPm: false });
    state.lastMonitorReport = report;
    saveWorkspace(state);

    const topMissing = getTopMissingMovies(state.missingRequests, 3);
    const missingLine =
      topMissing.length > 0
        ? topMissing.map((m) => `${m.title} (${m.count}x)`).join(', ')
        : 'None yet';

    const replyText = [
      `📊 ${state.brandName} Live Health Report`,
      `• Mode: ${state.mode === 'autopilot' ? '🤖 Full Autopilot' : '🛡️ 1-Tap Approval'}`,
      `• Restart-Safe DB: ${isPgStateActive() ? '✅ PostgreSQL (ai_media_team_state)' : '💾 Local JSON'}`,
      `• Channel: ${report.channel.ok ? `${report.channel.title || report.channel.target} (${report.channel.memberCount ?? '?'} subs)` : report.channel.error || 'Not configured'}`,
      `• Group: ${report.group.ok ? `${report.group.title || report.group.target} (${report.group.memberCount ?? '?'} members)` : report.group.error || 'Not configured'}`,
      `• Group -> Channel Bridge: ${state.groupBridge.enabled ? `ON (${state.groupBridge.sentTodayCount}/${state.groupBridge.maxPerDay} today IST)` : 'PAUSED'}`,
      `• 7-Day Memory: ${state.memory7d.length} covered topics`,
      `• Spam Blocked: ${state.spamBlockedCount} | AI Calls Saved: ${state.aiCallsSavedCount}`,
      `• Top Missing Movies: ${missingLine}`,
      report.issues.length > 0
        ? `\n⚠️ Alerts (${report.issues.length}):\n${report.issues.slice(0, 3).map((i) => `- ${i.message}`).join('\n')}`
        : '\n✅ All systems green!',
    ].join('\n');

    await tgJson(params.token, 'sendMessage', { chat_id: params.adminId, text: replyText });
    return { handled: true, command: '/report', replyText };
  }

  return { handled: false };
}

async function handleIncomingGroupMessage(params: {
  token: string;
  msg: TelegramGroupOrPmMessage;
}): Promise<void> {
  const { msg } = params;
  if (!msg.chat?.id || msg.from?.is_bot) return;

  const configuredGroupId = process.env.TELEGRAM_GROUP_ID?.trim();
  if (configuredGroupId && String(msg.chat.id) !== configuredGroupId) {
    return;
  }

  const hasPhoto = Boolean(msg.photo && msg.photo.length > 0);
  const rawText = (msg.text || msg.caption || '').trim();
  if (!rawText && !hasPhoto) return;
  if (rawText.startsWith('/')) return;

  const state = loadWorkspace();
  if (!state.dostConfig.enabled && !state.dostConfig.spamFilterEnabled) return;

  const authorName = msg.from?.first_name || msg.from?.username || 'Dost';

  // 1. Zero-cost local spam check ALWAYS runs first (before any probability skip, Vision, or LLM call)
  if (rawText && state.dostConfig.spamFilterEnabled && checkSpamMessage(rawText).isSpam) {
    if (msg.message_id) {
      await tgJson(params.token, 'deleteMessage', {
        chat_id: msg.chat.id,
        message_id: msg.message_id,
      });
    }
    state.spamBlockedCount += 1;
    state.aiCallsSavedCount += 1;
    saveWorkspace(state);
    return;
  }

  const botUsernameLower = (runtimeStatus.botUsername || '').toLowerCase();
  const isReplyToBot = Boolean(
    msg.reply_to_message?.from &&
      ((botSelfId && msg.reply_to_message.from.id === botSelfId) ||
        (botUsernameLower && (msg.reply_to_message.from.username || '').toLowerCase() === botUsernameLower))
  );
  const mentionsBotUsername = Boolean(
    botUsernameLower && rawText.toLowerCase().includes(`@${botUsernameLower}`)
  );
  const forceReply = isReplyToBot || mentionsBotUsername;

  // Respect replyProbability BEFORE invoking Vision or LLM so skipped messages truly save quota
  const probabilityPass = forceReply || Math.random() <= (state.dostConfig.replyProbability || 0.4);
  if (!state.dostConfig.enabled || (!probabilityPass && !forceReply)) {
    if (rawText) {
      state.recentGroupChatter24h = recordGroupChatter24h(state.recentGroupChatter24h, rawText, authorName);
      state.groupConversationLog = recordGroupConversationTurn(state.groupConversationLog, {
        sender: 'member',
        authorName,
        text: rawText,
      });
      state.editorialMemory = recordGroupMemberInteraction(state.editorialMemory, {
        authorName,
        message: rawText,
      });
    }
    state.aiCallsSavedCount += 1;
    saveWorkspace(state);
    return;
  }

  // If member sent a movie poster/screenshot photo, inspect it with Free Vision
  let text = rawText;
  if (hasPhoto && msg.photo) {
    const fileId = msg.photo[msg.photo.length - 1]?.file_id;
    if (fileId) {
      const img = await fetchTelegramPhotoBase64(params.token, fileId);
      if (img) {
        const vision = await analyzeImageWithFreeVision({
          imageBase64: img.base64,
          mimeType: img.mimeType,
          promptHint: rawText || 'Identify movie/poster in group chat',
        });
        if (vision) {
          const visionInfo = [
            vision.detectedTitle ? `Movie/Poster: ${vision.detectedTitle}` : '',
            vision.extractedText ? `Text: ${vision.extractedText}` : '',
            vision.summary,
          ]
            .filter(Boolean)
            .join(' | ');
          text = rawText
            ? `${rawText} [Screenshot shows: ${visionInfo}]`
            : `bhai is movie poster/screenshot pe kya likha hai aur ye movie FlimfyBox pe hai kya? [${visionInfo}]`;
        }
      }
    }
  }
  if (!text) return;

  // Record non-spam human message into Layer 1 persisted conversation log + Layer 3 member profile
  state.recentGroupChatter24h = recordGroupChatter24h(state.recentGroupChatter24h, text, authorName);
  state.groupConversationLog = recordGroupConversationTurn(state.groupConversationLog, {
    sender: 'member',
    authorName,
    text,
  });
  state.editorialMemory = recordGroupMemberInteraction(state.editorialMemory, {
    authorName,
    message: text,
  });
  saveWorkspace(state);

  const memberProfile = state.editorialMemory?.regularMembers.find(
    (m) => m.name.toLowerCase() === authorName.toLowerCase()
  );

  const result = await generateMovieDostReply({
    authorName: authorName.slice(0, 32),
    message: text.slice(0, 600),
    history: (state.groupConversationLog || []).slice(-6),
    config: state.dostConfig,
    signals: state.lastSignals,
    recentMovieRecs7d: getRecentMovieRecs7d(state.memory7d),
    memberProfile,
    brandName: state.brandName,
    forceReply: forceReply || hasPhoto,
  });

  if (result.action === 'spam_deleted') {
    if (msg.message_id) {
      await tgJson(params.token, 'deleteMessage', {
        chat_id: msg.chat.id,
        message_id: msg.message_id,
      });
    }
    state.spamBlockedCount += 1;
    state.aiCallsSavedCount += 1;
    saveWorkspace(state);
    return;
  }

  if (result.action === 'skipped_to_save_quota') {
    state.aiCallsSavedCount += 1;
    saveWorkspace(state);
    return;
  }

  if (result.action === 'replied' && result.reply) {
    const replyMarkup =
      result.downloadButtons && result.downloadButtons.length > 0
        ? {
            inline_keyboard: result.downloadButtons.map((btn) => [
              { text: btn.label, url: btn.url },
            ]),
          }
        : undefined;

    await tgJson(params.token, 'sendMessage', {
      chat_id: msg.chat.id,
      text: result.reply,
      ...(msg.message_id
        ? { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } }
        : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });

    const latestState = loadWorkspace();
    latestState.groupConversationLog = recordGroupConversationTurn(latestState.groupConversationLog, {
      sender: 'dost',
      authorName: `${latestState.brandName} Movie-Dost`,
      text: result.reply,
    });

    if (result.downloadButtons && result.downloadButtons.length > 0) {
      for (const btn of result.downloadButtons) {
        latestState.memory7d = recordMemory7d(latestState.memory7d, {
          kind: 'movie_rec',
          topic: btn.title,
          channelScope: 'group',
        });
      }
    }
    if (result.missingTitle) {
      latestState.missingRequests = recordMissingMovieRequest(
        latestState.missingRequests,
        result.missingTitle,
        authorName
      );
    }
    saveWorkspace(latestState);
  }
}

async function handleQueueApprovalCallback(params: {
  token: string;
  cqId: string;
  data: string;
  chatId?: number;
  messageId?: number;
}): Promise<void> {
  const [action, draftId] = params.data.split(':', 2);
  if (!draftId || !['approve', 'skip', 'regen'].includes(action)) return;

  const state = loadWorkspace();
  const idx = state.queue.findIndex((d) => d.id === draftId);

  if (idx === -1) {
    await tgJson(params.token, 'answerCallbackQuery', {
      callback_query_id: params.cqId,
      text: 'Draft already handled or expired.',
    });
    return;
  }

  const item = state.queue[idx];
  const editPreviewNotice = async (text: string) => {
    if (!params.chatId || !params.messageId) return;
    const capRes = await tgJson(params.token, 'editMessageCaption', {
      chat_id: params.chatId,
      message_id: params.messageId,
      caption: text,
    });
    if (!capRes.ok) {
      await tgJson(params.token, 'editMessageText', {
        chat_id: params.chatId,
        message_id: params.messageId,
        text,
      });
    }
  };

  if (action === 'skip') {
    item.status = 'skipped';
    state.queue[idx] = item;
    state.editorialMemory = recordBossFeedback(state.editorialMemory, {
      outcome: 'skipped',
      topic: item.sourceTitle || item.headline,
      category: item.sourceCategory,
      brainAction: item.brainAction,
    });
    saveWorkspace(state);
    await tgJson(params.token, 'answerCallbackQuery', { callback_query_id: params.cqId, text: 'Draft skipped.' });
    await editPreviewNotice('❌ Skipped. Agle live trend pe nazar hai, Boss.');
    return;
  }

  if (action === 'approve') {
    await tgJson(params.token, 'answerCallbackQuery', {
      callback_query_id: params.cqId,
      text: 'Posting to Channel + Group...',
    });
    const pub = await publishDraftAutonomousToChannel({
      token: params.token,
      state,
      draft: item,
    });
    if (!pub.delivered) {
      await editPreviewNotice(`❌ Publish failed:\n${pub.dualReport}`);
      return;
    }
    state.queue[idx] = item;
    state.editorialMemory = recordBossFeedback(state.editorialMemory, {
      outcome: 'approved',
      topic: item.sourceTitle || item.headline,
      category: item.sourceCategory,
      brainAction: item.brainAction,
    });
    saveWorkspace(state);
    await editPreviewNotice(`✅ Publish Result:\n${pub.dualReport}`);
    return;
  }

  if (action === 'regen') {
    state.editorialMemory = recordBossFeedback(state.editorialMemory, {
      outcome: 'regenerated',
      topic: item.sourceTitle || item.headline,
      category: item.sourceCategory,
      brainAction: item.brainAction,
    });
    saveWorkspace(state);
    await tgJson(params.token, 'answerCallbackQuery', {
      callback_query_id: params.cqId,
      text: 'Regenerating fresher Hinglish draft...',
    });
    try {
      const isDbSpotlight = item.brainAction === 'SPOTLIGHT_DB_MOVIE';
      if (isDbSpotlight) {
        const movie = await lookupRichMovieInFlimfyBoxDb(item.sourceTitle);
        const fresh = await generateCreativeDraft({
          topicTitle: item.sourceTitle,
          sourceLabel: 'FlimfyBox DB',
          contextSummary: `Write a fresh 1-line Hinglish hook for "${item.sourceTitle}"`,
          hypeStage: 'post_release',
          bossDirection:
            'Write ONE punchy human 1-line Hinglish movie hook (max 12-16 words, ZERO em-dashes, ZERO markdown, ZERO URLs).',
          brandName: state.brandName,
          channelHandle: state.channelHandle,
        });
        const hook = cleanOneLineHinglishHook(fresh.caption, item.sourceTitle);
        item.caption = formatCinemaMinimalHtml(
          movie || { id: item.id, title: item.sourceTitle },
          hook
        );
        item.captionParseMode = 'HTML';
        if (movie?.posterUrl) item.posterUrl = movie.posterUrl;
        if (movie?.watchUrl) item.downloadUrl = movie.watchUrl;
        item.engineUsed = fresh.engineUsed;
        state.queue[idx] = item;
        saveWorkspace(state);

        if (params.chatId) {
          await sendDraftVisualOrText({
            token: params.token,
            chatId: String(params.chatId),
            draft: item,
            caption: item.caption,
            parseMode: 'HTML',
            replyMarkup: {
              inline_keyboard: [
                ...(item.downloadUrl
                  ? [
                      [{ text: '📤 Click Here To Download 📤', url: item.downloadUrl }],
                      [{ text: 'Join Channel', url: FLIMFYBOX_CHANNEL_URL }],
                    ]
                  : []),
                [{ text: '✅ Approve & Post (Channel + Group)', callback_data: `approve:${item.id}` }],
                [
                  { text: '🔄 Regenerate', callback_data: `regen:${item.id}` },
                  { text: '❌ Skip', callback_data: `skip:${item.id}` },
                ],
              ],
            },
          });
        }
        return;
      }

      const fresh = await generateCreativeDraft({
        topicTitle: item.sourceTitle,
        sourceLabel: item.sourceLabel,
        contextSummary: `Verified live source: ${item.sourceUrl}. Previous headline was "${item.headline}".`,
        hypeStage: item.hypeStage,
        bossDirection:
          'Write 2 crisp, authentic human Hinglish sentences (20-38 words) with real context and fan reaction + blunt 2-3 option plain poll. Zero bot cliches like "dekhna mat bhoolna".',
        brandName: state.brandName,
        channelHandle: state.channelHandle,
      });
      item.kicker = fresh.kicker;
      item.headline = fresh.headline;
      item.subline = fresh.subline;
      item.caption = fresh.caption;
      item.captionParseMode = 'HTML';
      item.pollQuestion = fresh.pollQuestion;
      item.pollOptions = fresh.pollOptions;
      item.posterTheme = fresh.posterTheme;
      item.backdropPreset = fresh.backdropPreset;
      item.engineUsed = fresh.engineUsed;
      state.queue[idx] = item;
      saveWorkspace(state);

      if (params.chatId) {
        const channelButtons = buildChannelButtonsForDraft(item).inline_keyboard;
        await sendDraftVisualOrText({
          token: params.token,
          chatId: String(params.chatId),
          draft: item,
          caption: formatChannelUpdateHtml(item),
          parseMode: 'HTML',
          replyMarkup: {
            inline_keyboard: [
              ...channelButtons,
              [{ text: '✅ Approve & Post (Channel + Group)', callback_data: `approve:${item.id}` }],
              [
                { text: '🔄 Regenerate', callback_data: `regen:${item.id}` },
                { text: '❌ Skip', callback_data: `skip:${item.id}` },
              ],
            ],
          },
        });
      }
    } catch {
      // Non-fatal
    }
  }
}

export function startUnifiedTelegramBotAndScheduler(): void {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const adminId = process.env.TELEGRAM_ADMIN_ID?.trim();
  if (!token) {
    return;
  }

  if (!pollerStarted) {
    pollerStarted = true;
    runtimeStatus.botPolling = true;

    // Fetch bot username/id once for group mentions & replies
    void fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(8000) })
      .then((r) => r.json())
      .then((data: { ok?: boolean; result?: { id?: number; username?: string } }) => {
        if (data.ok && data.result) {
          botSelfId = data.result.id ?? null;
          runtimeStatus.botUsername = data.result.username ?? null;
        }
      })
      .catch(() => undefined);

    let offset = 0;

    const pollOnce = async () => {
      let nextDelayMs = 2000;
      try {
        const url = new URL(`https://api.telegram.org/bot${token}/getUpdates`);
        url.searchParams.set('offset', String(offset));
        url.searchParams.set('timeout', '18');
        url.searchParams.set('allowed_updates', JSON.stringify(['message', 'callback_query']));

        const res = await fetch(url.toString(), { signal: AbortSignal.timeout(25000) });
        if (res.status === 409) {
          // Another bot process is polling simultaneously — back off cleanly
          runtimeStatus.conflictBackoff = true;
          nextDelayMs = 45000;
        } else if (res.ok) {
          runtimeStatus.conflictBackoff = false;
          runtimeStatus.lastPollOkAt = new Date().toISOString();
          const data = (await res.json()) as {
            ok?: boolean;
            result?: Array<{
              update_id: number;
              message?: TelegramGroupOrPmMessage;
              callback_query?: {
                id: string;
                from?: { id: number };
                data?: string;
                message?: { chat?: { id: number }; message_id: number };
              };
            }>;
          };

          for (const upd of data.result || []) {
            offset = Math.max(offset, upd.update_id + 1);

            if (upd.message) {
              const chatType = upd.message.chat?.type;
              // A. Private Admin PM
              if (chatType === 'private' && adminId && String(upd.message.from?.id || '') === adminId) {
                const rawText = (upd.message.text || '').trim();
                if (rawText.startsWith('/')) {
                  const cmdResult = await handleAdminPmCommand({ token, adminId, text: rawText });
                  if (cmdResult.handled) continue;
                }
                try {
                  await handleIncomingBossPmMessage({ token, adminId, msg: upd.message });
                } catch {
                  // Non-fatal
                }
                continue;
              }

              // B. Group Movie-Dost + Zero-Cost Spam Shield
              if (chatType === 'group' || chatType === 'supergroup') {
                try {
                  await handleIncomingGroupMessage({ token, msg: upd.message });
                } catch {
                  // Non-fatal
                }
                continue;
              }
            }

            const cq = upd.callback_query;
            if (!cq || !adminId || String(cq.from?.id || '') !== adminId || !cq.data) continue;

            if (cq.data.startsWith('boss_post:')) {
              try {
                await handleBossPmStudioCallback({
                  token,
                  adminId,
                  callbackQueryId: cq.id,
                  data: cq.data,
                  chatId: cq.message?.chat?.id,
                  messageId: cq.message?.message_id,
                });
              } catch {
                // Non-fatal
              }
              continue;
            }

            try {
              await handleQueueApprovalCallback({
                token,
                cqId: cq.id,
                data: cq.data,
                chatId: cq.message?.chat?.id,
                messageId: cq.message?.message_id,
              });
            } catch {
              // Non-fatal
            }
          }
        }
      } catch {
        nextDelayMs = 8000;
      }

      setTimeout(pollOnce, nextDelayMs);
    };

    setTimeout(pollOnce, 2000);
  }

  // 24/7 Autonomous IST Scheduler (Auto-Scout + Scheduled Channel/PM Drops)
  if (!schedulerStarted && adminId) {
    schedulerStarted = true;
    runtimeStatus.schedulerActive = true;

    const tickScheduler = async () => {
      try {
        const state = loadWorkspace();
        const { dateIst, minutesOfDay } = getCurrentIstClock();
        const firedKeys = new Set(state.lastAutoSlotKeys || []);

        // 1. Check enabled IST posting slots -> run Executive Brain (Observe -> Think -> Decide -> Act)
        for (const slot of state.schedule) {
          if (!slot.enabled || !/^\d{2}:\d{2}$/.test(slot.timeIst)) continue;
          const [sh, sm] = slot.timeIst.split(':').map(Number);
          const slotMin = sh * 60 + sm;
          const diff = minutesOfDay - slotMin;
          const slotKey = `${dateIst}:${slot.id}`;

          if (diff >= 0 && diff <= 2 && !firedKeys.has(slotKey)) {
            state.lastAutoSlotKeys = [...(state.lastAutoSlotKeys || []), slotKey].slice(-40);
            saveWorkspace(state);
            await runExecutiveBrainCycle({
              trigger: 'auto_2h',
              forceFreshScout: true,
            });
            return;
          }
        }

        // 2. True Autonomous 2-Hour Executive Brain Cycle (Observe -> Think -> Decide -> Act -> Remember)
        const brainIntervalMs = Math.max(1, Number(state.scoutIntervalHours) || 2) * 60 * 60 * 1000;
        const lastBrainTs = state.lastBrainCycleAt ? new Date(state.lastBrainCycleAt).getTime() : 0;
        if (!lastBrainTs || Date.now() - lastBrainTs >= brainIntervalMs) {
          await runExecutiveBrainCycle({
            trigger: 'auto_2h',
            forceFreshScout: true,
          });
          runtimeStatus.lastAutoScoutAt = new Date().toISOString();
        }
      } catch {
        // Non-fatal scheduler tick
      }
    };

    // First background check 30s after boot, then every 60s
    setTimeout(() => {
      void tickScheduler();
      setInterval(() => {
        void tickScheduler();
      }, 60 * 1000);
    }, 30 * 1000);
  }
}
