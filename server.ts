import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createServer as createViteServer } from 'vite';
import {
  analyzeImageWithFreeVision,
  generateCreativeDraft,
  generateDailyBossBrief,
  generateHumanMovieReview,
  generateMovieDostReply,
} from './server/ai.ts';
import {
  extractPublicTelegramHandle,
  researchMovieFacts,
  resolveVisualBackdropForTopic,
  runLiveScout,
  verifyPublicTelegramChannel,
} from './server/scout.ts';
import { runFullRealMonitorReport } from './server/monitor.ts';
import {
  buildPreferenceGuidanceForDraft,
  getRecentMovieRecs7d,
  getTodayIstDate,
  isTopicInMemory7d,
  maybeSendGroupBridgeTeaser,
  normalizeGroupBridge,
  pruneMemory7d,
  rankSignalsByPreference,
  recordBossFeedback,
  recordGroupChatter24h,
  recordGroupConversationTurn,
  recordGroupMemberInteraction,
  recordMemory7d,
  recordMissingMovieRequest,
  upsertActiveEvent,
} from './server/memoryBridge.ts';
import { runMatrixSimulation } from './server/matrixSimulation.ts';
import { runExecutiveBrainCycle } from './server/executiveBrain.ts';
import {
  buildChannelButtonsForDraft,
  cleanOneLineHinglishHook,
  formatChannelUpdateHtml,
  formatCinemaMinimalHtml,
} from './server/cinemaMinimal.ts';
import { lookupRichMovieInFlimfyBoxDb } from './server/dostGrounding.ts';
import { handleBossPmTextMessage } from './server/bossPmStudio.ts';
import {
  getAutonomousBotStatus,
  handleAdminPmCommand,
  startUnifiedTelegramBotAndScheduler,
} from './server/autonomousBot.ts';
import {
  checkLoginRateLimit,
  claimFirstRunDashboardPassword,
  clearLoginFailures,
  clearSessionCookie,
  getAuthMode,
  getEnvDashboardPassword,
  isRequestAuthenticated,
  recordLoginFailure,
  requireDashboardAuth,
  setSessionCookie,
  verifyDashboardPassword,
} from './server/auth.ts';
import {
  initStateStore,
  isPgStateActive,
  loadDraftPosterPng,
  loadWorkspace,
  sanitizeStateForClient,
  saveDraftPosterPng,
  saveWorkspace,
} from './server/store.ts';
import type { DraftItem, IntegrationStatus, PythonBotFile } from './src/types.ts';

const PORT = Number(process.env.PORT || 3000);
const TELEGRAM_HANDLE_RE = /^[A-Za-z0-9_]{4,32}$/;

const PYTHON_BOT_MANIFEST: Array<{ name: string; role: string }> = [
  { name: 'main.py', role: '24/7 Runner, Boss PM Studio, Group Listener & Job Queue Scheduler' },
  { name: 'boss_studio.py', role: 'Boss PM Command & Instant Post Studio (Free-form, Media, /raw, Target Buttons)' },
  { name: 'scout.py', role: 'Agent 1 · Live RSS, YouTube RSS, TMDB & Public t.me/s Scraper' },
  { name: 'festivals.py', role: 'Real Today IST Date Indian Festival & Weekend Check' },
  { name: 'memory_bridge.py', role: '7-Day No-Repeat Memory & Group -> Channel Auto Bridge (1-2/day IST)' },
  { name: 'creative_director.py', role: 'Agent 2A · Groq Llama 3.3 70B Primary + Gemini Free Fallback' },
  { name: 'poster_studio.py', role: 'Agent 2B · Local Python Pillow 1080×1350 FlimfyBox Poster Studio' },
  { name: 'community_dost.py', role: 'Agent 3 · Hinglish Cinema-Buff Group Friend + Zero-Cost Spam Filter' },
  { name: 'telegram_boss.py', role: 'Agent 4 · Strict 1-Tap Admin PM Approval, /status & Group Monitor' },
  { name: 'requirements.txt', role: 'Zero-cost Python package list' },
  { name: '.env.example', role: 'Environment variables template (BotFather, Groq, Gemini, TMDB)' },
  { name: 'README.md', role: '₹0/month setup guide + BotFather Group Privacy OFF + Boss PM Studio' },
];

function getIntegrationStatus(channelHandle: string): IntegrationStatus {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
  const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim() || '';
  const groupId = process.env.TELEGRAM_GROUP_ID?.trim() || '';
  const botStatus = getAutonomousBotStatus();
  const botIdPrefix = token.includes(':') ? token.split(':')[0].trim() : '';
  const safeBotId = /^\d{5,15}$/.test(botIdPrefix) ? botIdPrefix : undefined;

  return {
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    groqConfigured: Boolean(process.env.GROQ_API_KEY?.trim()),
    tmdbConfigured: Boolean(process.env.TMDB_API_KEY?.trim()),
    telegramConfigured: Boolean(token && (process.env.TELEGRAM_ADMIN_ID?.trim() || channelId || groupId)),
    telegramChannelLabel: channelId || channelHandle,
    telegramGroupConfigured: Boolean(token && groupId),
    telegramGroupLabel: groupId || undefined,
    telegramBotId: safeBotId,
    telegramBotUsername: botStatus.botUsername || undefined,
    pgStateConfigured: isPgStateActive(),
    dashboardPasswordConfigured: Boolean(getEnvDashboardPassword()) || !getAuthMode().needsSetup,
  };
}

function assertVerifiedLiveDraft(draft: DraftItem): void {
  if (!draft.isVerifiedLive) {
    throw new Error('Blocked: Only live scouted RSS, YouTube, TMDB, Telegram, or real IST festival items can be queued or published.');
  }
  if (!draft.sourceUrl || !draft.sourceUrl.startsWith('https://')) {
    throw new Error('Blocked: Missing verified live source URL.');
  }
}

function buildAdminPmCaption(draft: DraftItem): string {
  const pollLines =
    draft.pollQuestion && draft.pollOptions.length >= 2
      ? `\n\nPoll Preview: ${draft.pollQuestion}\n${draft.pollOptions
          .map((o, i) => `${i + 1}. ${o}`)
          .join('\n')}`
      : '';

  const sourceBlock = `\n\nVerified Source (${draft.sourceLabel}):\n${draft.sourceUrl}`;
  const header = `[${draft.kicker}] ${draft.headline}\n\n`;
  const reserved = header.length + pollLines.length + sourceBlock.length;
  const maxCaptionBody = Math.max(120, 1020 - reserved);
  const body =
    draft.caption.length > maxCaptionBody
      ? `${draft.caption.slice(0, maxCaptionBody - 1)}…`
      : draft.caption;

  return `${header}${body}${pollLines}${sourceBlock}`.slice(0, 1024);
}

function buildChannelPhotoCaption(draft: DraftItem): string {
  return formatChannelUpdateHtml(draft);
}

async function fetchOriginalPosterBuffer(
  posterUrl: string | undefined
): Promise<{ buffer: Buffer; mime: string; ext: string } | null> {
  if (!posterUrl || !posterUrl.startsWith('https://')) return null;
  try {
    const parsed = new URL(posterUrl);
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
      return null;
    }
    const res = await fetch(posterUrl, {
      headers: { 'User-Agent': 'FlimfyBoxBot/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < 800 || arr.byteLength > 8 * 1024 * 1024) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isPng = ct.includes('png');
    return {
      buffer: Buffer.from(arr),
      mime: isPng ? 'image/png' : 'image/jpeg',
      ext: isPng ? 'png' : 'jpg',
    };
  } catch {
    return null;
  }
}

async function telegramSendPhotoMultipart(params: {
  token: string;
  chatId: string;
  posterBuffer: Buffer;
  filename: string;
  mimeType?: string;
  caption: string;
  parseMode?: 'HTML';
  replyMarkup?: Record<string, unknown>;
}): Promise<{ messageId?: number }> {
  const form = new FormData();
  form.append('chat_id', params.chatId);
  form.append('caption', params.caption.slice(0, 1024));
  if (params.parseMode) {
    form.append('parse_mode', params.parseMode);
  }
  if (params.replyMarkup) {
    form.append('reply_markup', JSON.stringify(params.replyMarkup));
  }
  const imgBlob = new Blob([new Uint8Array(params.posterBuffer)], {
    type: params.mimeType || 'image/png',
  });
  form.append('photo', imgBlob, params.filename);

  const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram sendPhoto failed: ${errText}`);
  }
  const data = (await res.json()) as { result?: { message_id?: number } };
  return { messageId: data.result?.message_id };
}

async function telegramSendPhotoUrl(params: {
  token: string;
  chatId: string;
  photoUrl: string;
  caption: string;
  parseMode?: 'HTML';
  replyMarkup?: Record<string, unknown>;
}): Promise<{ messageId?: number }> {
  const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPhoto`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: params.chatId,
      photo: params.photoUrl,
      caption: params.caption.slice(0, 1024),
      ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
      ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram sendPhoto (URL) failed: ${errText}`);
  }
  const data = (await res.json()) as { result?: { message_id?: number } };
  return { messageId: data.result?.message_id };
}

async function sendDraftToAdminPmForApproval(draft: DraftItem, posterBuffer: Buffer | null): Promise<boolean> {
  assertVerifiedLiveDraft(draft);
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const adminId = process.env.TELEGRAM_ADMIN_ID?.trim();
  if (!token || !adminId) return false;

  const isDbSpotlight = draft.brainAction === 'SPOTLIGHT_DB_MOVIE';
  const parseMode = 'HTML' as const;
  const caption = isDbSpotlight ? draft.caption.slice(0, 1024) : formatChannelUpdateHtml(draft);
  const channelButtons = buildChannelButtonsForDraft(draft).inline_keyboard;

  const replyMarkup = {
    inline_keyboard: [
      ...channelButtons,
      [
        {
          text: '✅ Approve & Post (Channel + Group)',
          callback_data: `approve:${draft.id}`,
        },
      ],
      [
        { text: '🔄 Regenerate', callback_data: `regen:${draft.id}` },
        { text: '❌ Skip', callback_data: `skip:${draft.id}` },
      ],
    ],
  };

  if (isDbSpotlight && draft.posterUrl) {
    const orig = await fetchOriginalPosterBuffer(draft.posterUrl);
    if (orig) {
      await telegramSendPhotoMultipart({
        token,
        chatId: adminId,
        posterBuffer: orig.buffer,
        filename: `poster-${draft.id}.${orig.ext}`,
        mimeType: orig.mime,
        caption,
        parseMode,
        replyMarkup,
      });
      return true;
    }
    await telegramSendPhotoUrl({
      token,
      chatId: adminId,
      photoUrl: draft.posterUrl,
      caption,
      parseMode,
      replyMarkup,
    });
    return true;
  }

  if (posterBuffer) {
    await telegramSendPhotoMultipart({
      token,
      chatId: adminId,
      posterBuffer,
      filename: `flimfybox-${draft.id}.png`,
      caption,
      parseMode,
      replyMarkup,
    });
    return true;
  }

  const fallbackImg =
    draft.posterUrl ||
    (await resolveVisualBackdropForTopic({
      title: `${draft.headline} ${draft.sourceTitle}`,
      sourceUrl: draft.sourceUrl,
    }));
  if (fallbackImg) {
    const orig = await fetchOriginalPosterBuffer(fallbackImg);
    if (orig) {
      await telegramSendPhotoMultipart({
        token,
        chatId: adminId,
        posterBuffer: orig.buffer,
        filename: `visual-${draft.id}.${orig.ext}`,
        mimeType: orig.mime,
        caption,
        parseMode,
        replyMarkup,
      });
      return true;
    }
  }

  return false;
}

async function telegramSendPollSafe(params: {
  token: string;
  chatId: string;
  question: string;
  options: string[];
  replyToMessageId?: number;
  isAnonymous?: boolean;
}): Promise<{ delivered: boolean; messageId?: number; error?: string }> {
  const cleanOptions = params.options
    .map((o) => String(o || '').trim().slice(0, 100))
    .filter((o) => o.length >= 1)
    .slice(0, 10);
  const cleanQuestion = String(params.question || '').trim().slice(0, 300);
  if (!cleanQuestion || cleanOptions.length < 2) {
    return { delivered: false, error: 'Poll skipped (needs question + at least 2 options).' };
  }

  const sendAttempt = async (withReply: boolean) => {
    const payload: Record<string, unknown> = {
      chat_id: params.chatId,
      question: cleanQuestion,
      // Telegram Bot API 7.3+ spec-compliant InputPollOption objects
      options: cleanOptions.map((text) => ({ text })),
      is_anonymous: params.isAnonymous !== false,
    };
    if (withReply && params.replyToMessageId) {
      payload.reply_parameters = { message_id: params.replyToMessageId, allow_sending_without_reply: true };
    }
    const res = await fetch(`https://api.telegram.org/bot${params.token}/sendPoll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: text };
    }
    try {
      const data = JSON.parse(text) as { result?: { message_id?: number } };
      return { ok: true, messageId: data.result?.message_id };
    } catch {
      return { ok: true };
    }
  };

  const first = await sendAttempt(Boolean(params.replyToMessageId));
  if (first.ok) {
    return { delivered: true, messageId: first.messageId };
  }
  // If reply_parameters failed (e.g. channel restriction), retry standalone poll cleanly
  if (params.replyToMessageId) {
    const second = await sendAttempt(false);
    if (second.ok) {
      return { delivered: true, messageId: second.messageId };
    }
    return { delivered: false, error: second.error || first.error };
  }
  return { delivered: false, error: first.error };
}

interface SingleChatDeliveryResult {
  target: string;
  delivered: boolean;
  messageId?: number;
  pollDelivered?: boolean;
  pollError?: string;
  error?: string;
}

async function publishDraftWithPhotoToChannel(
  draft: DraftItem,
  posterBuffer: Buffer | null
): Promise<{
  delivered: boolean;
  photoMessageId?: number;
  pollDelivered?: boolean;
  pollError?: string;
  channel: SingleChatDeliveryResult;
  group: SingleChatDeliveryResult;
  deliverySummary: string;
}> {
  assertVerifiedLiveDraft(draft);
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim() || '';
  const groupId = process.env.TELEGRAM_GROUP_ID?.trim() || '';

  if (!token || (!channelId && !groupId)) {
    const empty: SingleChatDeliveryResult = {
      target: '',
      delivered: false,
      error: 'TELEGRAM_BOT_TOKEN or target chat IDs not configured.',
    };
    return {
      delivered: false,
      channel: { ...empty, target: channelId },
      group: { ...empty, target: groupId },
      deliverySummary: 'Telegram Bot Token / Channel / Group IDs not configured.',
    };
  }

  const isDbSpotlight = draft.brainAction === 'SPOTLIGHT_DB_MOVIE';
  const parseMode = 'HTML' as const;
  const caption = isDbSpotlight ? draft.caption.slice(0, 1024) : buildChannelPhotoCaption(draft);
  const replyMarkup = buildChannelButtonsForDraft(draft);

  // Fetch original DB poster or resolved TMDB/YouTube visual ONCE so both Channel and Group receive the exact same clean image
  let effectivePosterUrl = draft.posterUrl;
  if (!isDbSpotlight && !posterBuffer && !effectivePosterUrl && draft.brainAction !== 'POST_FUNNY_POLL_OR_DEBATE') {
    effectivePosterUrl = await resolveVisualBackdropForTopic({
      title: `${draft.headline} ${draft.sourceTitle}`,
      sourceUrl: draft.sourceUrl,
    });
    if (effectivePosterUrl) draft.posterUrl = effectivePosterUrl;
  }
  const origPoster =
    (isDbSpotlight || !posterBuffer) && effectivePosterUrl
      ? await fetchOriginalPosterBuffer(effectivePosterUrl)
      : null;

  const deliverToSingleChat = async (chatId: string, label: string): Promise<SingleChatDeliveryResult> => {
    if (!chatId) {
      return { target: '', delivered: false, error: `${label} ID not configured in Secrets.` };
    }
    try {
      let messageId: number | undefined;
      if ((isDbSpotlight || !posterBuffer) && effectivePosterUrl) {
        if (origPoster) {
          const sent = await telegramSendPhotoMultipart({
            token,
            chatId,
            posterBuffer: origPoster.buffer,
            filename: `poster-${draft.id}.${origPoster.ext}`,
            mimeType: origPoster.mime,
            caption,
            parseMode,
            replyMarkup,
          });
          messageId = sent.messageId;
        } else {
          const sent = await telegramSendPhotoUrl({
            token,
            chatId,
            photoUrl: effectivePosterUrl,
            caption,
            parseMode,
            replyMarkup,
          });
          messageId = sent.messageId;
        }
      } else if (posterBuffer) {
        const sent = await telegramSendPhotoMultipart({
          token,
          chatId,
          posterBuffer,
          filename: `flimfybox-${draft.id}.png`,
          caption,
          parseMode,
          replyMarkup,
        });
        messageId = sent.messageId;
      } else {
        // Clean formatted HTML text fallback (only for text debates with no poster)
        const textRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: caption.slice(0, 4096),
            parse_mode: 'HTML',
            reply_markup: replyMarkup,
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!textRes.ok) {
          throw new Error(`Telegram sendMessage failed: ${await textRes.text()}`);
        }
        const parsed = (await textRes.json()) as { result?: { message_id?: number } };
        messageId = parsed.result?.message_id;
      }

      let pollDelivered = false;
      let pollError: string | undefined;
      if (draft.pollQuestion && draft.pollOptions.length >= 2) {
        const pollRes = await telegramSendPollSafe({
          token,
          chatId,
          question: draft.pollQuestion,
          options: draft.pollOptions,
          replyToMessageId: messageId,
          isAnonymous: true,
        });
        pollDelivered = pollRes.delivered;
        pollError = pollRes.error;
      }

      return { target: chatId, delivered: true, messageId, pollDelivered, pollError };
    } catch (err) {
      return {
        target: chatId,
        delivered: false,
        error: err instanceof Error ? err.message.slice(0, 220) : `${label} sendPhoto failed.`,
      };
    }
  };

  // Deliver to BOTH Channel and Group at the exact same time and capture BOTH responses
  const [channelRes, groupRes] = await Promise.all([
    deliverToSingleChat(channelId, 'Channel'),
    groupId && groupId !== channelId
      ? deliverToSingleChat(groupId, 'Group')
      : Promise.resolve<SingleChatDeliveryResult>({
          target: groupId,
          delivered: false,
          error: groupId ? 'Same as Channel ID' : 'TELEGRAM_GROUP_ID not set in Secrets.',
        }),
  ]);

  const chPart = channelRes.delivered
    ? `Channel (${channelId}): ✅ Posted${channelRes.messageId ? ` #${channelRes.messageId}` : ''}${channelRes.pollDelivered ? ' + Poll' : ''}`
    : `Channel (${channelId || 'unset'}): ❌ ${channelRes.error || 'Failed'}`;
  const grpPart = groupRes.delivered
    ? `Group (${groupId}): ✅ Posted${groupRes.messageId ? ` #${groupRes.messageId}` : ''}${groupRes.pollDelivered ? ' + Poll' : ''}`
    : `Group (${groupId || 'unset'}): ❌ ${groupRes.error || 'Failed'}`;
  const deliverySummary = `${chPart} | ${grpPart}`;

  if (!channelRes.delivered && !groupRes.delivered) {
    throw new Error(deliverySummary);
  }

  return {
    delivered: channelRes.delivered || groupRes.delivered,
    photoMessageId: channelRes.messageId ?? groupRes.messageId,
    pollDelivered: Boolean(channelRes.pollDelivered || groupRes.pollDelivered),
    pollError: channelRes.pollError || groupRes.pollError,
    channel: channelRes,
    group: groupRes,
    deliverySummary,
  };
}

async function sendBossBriefToAdminPm(briefContent: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const adminId = process.env.TELEGRAM_ADMIN_ID?.trim();
  if (!token || !adminId) return false;

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: adminId,
      text: `FlimfyBox Daily Boss Brief\n\n${briefContent}`.slice(0, 4096),
    }),
    signal: AbortSignal.timeout(12000),
  });
  return res.ok;
}

async function startServer() {
  // Hydrate restart-safe state from PostgreSQL ai_media_team_state (with local JSON fallback)
  const storeBoot = await initStateStore();
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '12mb' }));

  // 0A. Lightweight Unauthenticated Health Check for Render & UptimeRobot (5-minute pings)
  app.get('/api/health', (_req, res) => {
    const state = loadWorkspace();
    const botStatus = getAutonomousBotStatus();
    res.status(200).json({
      ok: true,
      service: 'flimfybox-ai-media-team',
      uptimeSec: Math.round(process.uptime()),
      mode: state.mode,
      pgStateActive: isPgStateActive(),
      botPolling: botStatus.botPolling,
      schedulerActive: botStatus.schedulerActive,
      conflictBackoff: botStatus.conflictBackoff,
      memory7dCount: state.memory7d.length,
      missingRequestsCount: (state.missingRequests || []).length,
      brainLogsCount: (state.brainLogs || []).length,
      lastBrainCycleAt: state.lastBrainCycleAt || null,
      dateIst: getTodayIstDate(),
    });
  });

  // 0B. Dashboard Password Lock Cookie Session Endpoints
  app.get('/api/auth/session', (req, res) => {
    const authMode = getAuthMode();
    res.json({
      authenticated: isRequestAuthenticated(req),
      needsSetup: authMode.needsSetup,
      source: authMode.source,
    });
  });

  app.post('/api/auth/setup', (req, res) => {
    const password = String((req.body as { password?: string })?.password || '');
    const claimed = claimFirstRunDashboardPassword(password);
    if (!claimed.ok) {
      res.status(400).json({ error: claimed.error || 'Could not set dashboard password.' });
      return;
    }
    setSessionCookie(req, res);
    res.json({ ok: true, authenticated: true });
  });

  app.post('/api/auth/login', (req, res) => {
    const limit = checkLoginRateLimit(req);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many failed attempts. Try again in ${limit.retryAfterSec || 60}s.`,
      });
      return;
    }
    const authMode = getAuthMode();
    if (authMode.needsSetup) {
      res.status(400).json({ error: 'Set up your dashboard password first.', needsSetup: true });
      return;
    }
    const password = String((req.body as { password?: string })?.password || '');
    if (!verifyDashboardPassword(password)) {
      recordLoginFailure(req);
      res.status(401).json({ error: 'Incorrect dashboard password.' });
      return;
    }
    clearLoginFailures(req);
    setSessionCookie(req, res);
    res.json({ ok: true, authenticated: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true, authenticated: false });
  });

  // Protect ALL remaining /api/* endpoints behind DASHBOARD_PASSWORD session cookie + CSRF check
  app.use('/api', requireDashboardAuth);

  // 1. Workspace State & Integration Readiness
  app.get('/api/state', (_req, res) => {
    const state = loadWorkspace();
    res.json({
      state: sanitizeStateForClient(state),
      integrations: getIntegrationStatus(state.channelHandle),
      storeBoot,
    });
  });

  // 2. Update Workspace Settings
  app.post('/api/settings', (req, res) => {
    const state = loadWorkspace();
    const body = req.body as Record<string, unknown>;

    if (body.mode === 'approval') {
      state.mode = 'approval';
    } else if (body.mode === 'autopilot') {
      // Require explicit user opt-in flag before enabling Full Autopilot
      if (body.confirmAutopilot !== true) {
        res.status(400).json({
          error: 'Explicit confirmation is required to switch from 1-Tap Admin PM Approval to Full Autopilot.',
        });
        return;
      }
      state.mode = 'autopilot';
    }

    if (typeof body.brandName === 'string' && body.brandName.trim()) {
      state.brandName = body.brandName.trim().slice(0, 40);
    }
    if (typeof body.channelHandle === 'string' && body.channelHandle.trim()) {
      const cleaned = body.channelHandle.trim().replace(/^@/, '');
      if (TELEGRAM_HANDLE_RE.test(cleaned)) {
        state.channelHandle = `@${cleaned}`;
      }
    }
    if (typeof body.scoutIntervalHours === 'number') {
      state.scoutIntervalHours = Math.min(12, Math.max(1, Math.round(body.scoutIntervalHours)));
    }
    if (Array.isArray(body.competitorHandles)) {
      const normalized = body.competitorHandles
        .map((h) => extractPublicTelegramHandle(String(h)).handle)
        .filter((h): h is string => Boolean(h));
      state.competitorHandles = [...new Set(normalized)].slice(0, 12);
    }
    if (Array.isArray(body.schedule)) {
      state.schedule = body.schedule.slice(0, 8).map((slot: Record<string, unknown>) => ({
        id: String(slot.id || crypto.randomUUID()),
        timeIst: String(slot.timeIst || '12:00').slice(0, 10),
        label: String(slot.label || 'Scheduled Post').slice(0, 60),
        contentType: String(slot.contentType || 'Cinema Update').slice(0, 60),
        enabled: Boolean(slot.enabled),
      }));
    }
    if (body.dostConfig && typeof body.dostConfig === 'object') {
      const dc = body.dostConfig as Record<string, unknown>;
      state.dostConfig = {
        enabled: typeof dc.enabled === 'boolean' ? dc.enabled : state.dostConfig.enabled,
        spamFilterEnabled:
          typeof dc.spamFilterEnabled === 'boolean'
            ? dc.spamFilterEnabled
            : state.dostConfig.spamFilterEnabled,
        replyProbability:
          typeof dc.replyProbability === 'number'
            ? Math.min(1, Math.max(0.1, dc.replyProbability))
            : state.dostConfig.replyProbability,
        banterStyle:
          dc.banterStyle === 'chill' || dc.banterStyle === 'mass' || dc.banterStyle === 'sarcastic'
            ? dc.banterStyle
            : state.dostConfig.banterStyle,
        spoilerGuard:
          typeof dc.spoilerGuard === 'boolean' ? dc.spoilerGuard : state.dostConfig.spoilerGuard,
      };
    }
    if (body.groupBridge && typeof body.groupBridge === 'object') {
      const gb = body.groupBridge as Record<string, unknown>;
      const current = normalizeGroupBridge(state.groupBridge, state.channelHandle);
      state.groupBridge = normalizeGroupBridge(
        {
          ...current,
          enabled: typeof gb.enabled === 'boolean' ? gb.enabled : current.enabled,
          maxPerDay:
            typeof gb.maxPerDay === 'number'
              ? Math.min(2, Math.max(1, Math.round(gb.maxPerDay)))
              : current.maxPerDay,
          publicChannelHandle:
            typeof gb.publicChannelHandle === 'string' && gb.publicChannelHandle.trim()
              ? gb.publicChannelHandle
              : current.publicChannelHandle,
        },
        state.channelHandle
      );
    }

    saveWorkspace(state);
    res.json({
      state: sanitizeStateForClient(state),
      integrations: getIntegrationStatus(state.channelHandle),
    });
  });

  // 2D. Group -> Channel Auto Bridge Manual Test Teaser
  app.post('/api/bridge/test', async (req, res) => {
    try {
      const state = loadWorkspace();
      const customHeadline = String((req.body as { headline?: string })?.headline || '').trim();
      const latestPublished = state.queue.find((d) => d.status === 'published');
      const latestPending = state.queue.find((d) => d.status === 'pending');
      const sampleHeadline =
        customHeadline ||
        latestPublished?.headline ||
        latestPending?.headline ||
        'Aaj ka bada Bollywood & Hollywood Cinema Poll';

      const result = await maybeSendGroupBridgeTeaser({
        state,
        headline: sampleHeadline,
        kicker: latestPublished?.kicker || 'HYPE DROP',
        hasPoll: true,
        isHype: true,
        channelMessageId: latestPublished?.telegramPhotoMessageId,
        forceTest: true,
      });

      saveWorkspace(state);
      res.json({ result, state: sanitizeStateForClient(state) });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to send test group bridge teaser.',
      });
    }
  });

  // 2E. Clear 7-Day No-Repeat Memory (and optionally working events/turns)
  app.post('/api/memory/clear', (req, res) => {
    const state = loadWorkspace();
    const clearAll = Boolean((req.body as { all?: boolean })?.all);
    state.memory7d = [];
    state.activeEvents = [];
    if (clearAll) {
      state.groupConversationLog = [];
    }
    saveWorkspace(state);
    res.json({ state: sanitizeStateForClient(state) });
  });

  // 2F. Matrix-Level Memory & Decision Simulation Audit
  app.post('/api/memory/simulate-matrix', (_req, res) => {
    const state = loadWorkspace();
    const report = runMatrixSimulation(state);
    res.json(report);
  });

  // 2E-2. Lightweight live Groq API key verification (no Telegram side-effects, never exposes key)
  app.get('/api/groq/test', async (_req, res) => {
    const rawKey = process.env.GROQ_API_KEY || '';
    const groqKey = rawKey.trim().replace(/^['"]|['"]$/g, '');
    if (!groqKey) {
      res.json({ ok: false, configured: false, error: 'GROQ_API_KEY is not set in environment.' });
      return;
    }

    const startedAt = Date.now();
    try {
      const modelsRes = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${groqKey}` },
        signal: AbortSignal.timeout(10000),
      });
      const modelsData = modelsRes.ok
        ? ((await modelsRes.json()) as { data?: Array<{ id?: string; active?: boolean }> })
        : null;
      const availableModels = (modelsData?.data || [])
        .filter((m) => m.id && m.active !== false)
        .map((m) => String(m.id));

      const preferredOrder = [
        process.env.GROQ_MODEL?.trim() || '',
        'openai/gpt-oss-120b',
        'qwen/qwen3.8-27b',
        'openai/gpt-oss-20b',
        'llama-3.3-70b-versatile',
      ].filter(Boolean);

      const candidateModel =
        preferredOrder.find((m) => availableModels.includes(m)) ||
        availableModels.find((m) => !/whisper|guard|tts|playai|orpheus|embed/i.test(m)) ||
        'openai/gpt-oss-120b';

      const payload: Record<string, unknown> = {
        model: candidateModel,
        messages: [{ role: 'user', content: 'Say "Groq online!" in 3 words max.' }],
        max_tokens: 160,
        temperature: 0.2,
      };
      if (candidateModel.startsWith('openai/gpt-oss')) {
        payload.reasoning_effort = 'low';
      }

      const gr = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      const latencyMs = Date.now() - startedAt;
      if (!gr.ok) {
        const errText = (await gr.text()).slice(0, 300);
        res.json({
          ok: false,
          configured: true,
          startsWithGsk: groqKey.startsWith('gsk_'),
          keyLength: groqKey.length,
          status: gr.status,
          latencyMs,
          model: candidateModel,
          availableModels,
          error: errText,
        });
        return;
      }
      const data = (await gr.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
      };
      const reply = (data.choices?.[0]?.message?.content || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
      res.json({
        ok: true,
        configured: true,
        startsWithGsk: groqKey.startsWith('gsk_'),
        keyLength: groqKey.length,
        status: gr.status,
        latencyMs,
        model: data.model || candidateModel,
        reply,
        availableModels,
      });
    } catch (err) {
      res.json({
        ok: false,
        configured: true,
        startsWithGsk: groqKey.startsWith('gsk_'),
        keyLength: groqKey.length,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : 'Network error calling Groq API',
      });
    }
  });

  // 2F. End-to-End Live Test Suite -> Strictly Sends Everything to Admin PM Only (Never Spams Channel)
  app.post('/api/telegram/live-test-pm', async (_req, res) => {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    const adminId = process.env.TELEGRAM_ADMIN_ID?.trim();
    if (!token || !adminId) {
      res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_ID are required.' });
      return;
    }

    const report: Record<string, unknown> = {};
    try {
      const state = loadWorkspace();
      // 1. Check webhook status
      const whRes = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, {
        signal: AbortSignal.timeout(8000),
      });
      const whData = (await whRes.json()) as { ok?: boolean; result?: { url?: string; pending_update_count?: number } };
      report.webhook = {
        active: Boolean(whData.result?.url),
        pendingUpdates: whData.result?.pending_update_count ?? 0,
      };

      // 2. Live Groq status check
      const groqKey = process.env.GROQ_API_KEY?.trim();
      if (groqKey) {
        try {
          const gr = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-120b',
              reasoning_effort: 'low',
              max_tokens: 120,
              messages: [{ role: 'user', content: 'Reply with JSON {"ok":true}' }],
              response_format: { type: 'json_object' },
            }),
            signal: AbortSignal.timeout(10000),
          });
          report.groq = { ok: gr.ok, status: gr.status, detail: gr.ok ? 'OK' : (await gr.text()).slice(0, 180) };
        } catch (err) {
          report.groq = { ok: false, detail: err instanceof Error ? err.message : 'Groq error' };
        }
      } else {
        report.groq = { ok: false, detail: 'Not configured' };
      }

      // 3. Generate a real live short draft from top live signal
      const signal = state.lastSignals.find((s) => s.isVerifiedLive && s.url.startsWith('https://'));
      const draftGenerated = await generateCreativeDraft({
        topicTitle: signal?.title || 'Avengers Doomsday Special Look Out Now',
        sourceLabel: signal?.source || 'FlimfyBox Live Test',
        contextSummary: signal?.summary || 'Live diagnostic test for short Hinglish caption and raw desi poll.',
        hypeStage: signal?.hypeStage || 'post_release',
        brandName: state.brandName,
        channelHandle: state.channelHandle,
      });
      report.draft = {
        engineUsed: draftGenerated.engineUsed,
        kicker: draftGenerated.kicker,
        headline: draftGenerated.headline,
        caption: draftGenerated.caption,
        pollQuestion: draftGenerated.pollQuestion,
        pollOptions: draftGenerated.pollOptions,
      };

      // 4. Build valid 400x500 PNG poster test buffer
      const zlib = await import('node:zlib');
      const w = 400;
      const h = 500;
      const raw = Buffer.alloc((w * 3 + 1) * h);
      for (let y = 0; y < h; y++) {
        const row = y * (w * 3 + 1);
        raw[row] = 0;
        for (let x = 0; x < w; x++) {
          raw[row + 1 + x * 3] = y < 120 ? 225 : 18;
          raw[row + 2 + x * 3] = y < 120 ? 29 : 18;
          raw[row + 3 + x * 3] = y < 120 ? 72 : 22;
        }
      }
      const crc32 = (buf: Buffer) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          c ^= buf[i];
          for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const makeChunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const testPng = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', zlib.deflateSync(raw)),
        makeChunk('IEND', Buffer.alloc(0)),
      ]);

      // 5. Send real Photo + short Hinglish caption + inline buttons to Admin PM
      const pmCaption = `[LIVE PM TEST · ${draftGenerated.kicker}]\n${draftGenerated.headline}\n\n${draftGenerated.caption}`;
      const photoRes = await telegramSendPhotoMultipart({
        token,
        chatId: adminId,
        posterBuffer: testPng,
        filename: 'flimfybox-live-test.png',
        caption: pmCaption,
        replyMarkup: {
          inline_keyboard: [
            [{ text: '📢 Join @FlimfyBoxx', url: 'https://t.me/FlimfyBoxx' }],
          ],
        },
      });
      report.pmPhoto = { ok: true, messageId: photoRes.messageId };

      // 6. Send real Follow-up Poll replying to the photo in Admin PM using InputPollOption[]
      const pollRes = await telegramSendPollSafe({
        token,
        chatId: adminId,
        question: draftGenerated.pollQuestion || 'Theatre jaoge ya OTT?',
        options:
          draftGenerated.pollOptions.length >= 2
            ? draftGenerated.pollOptions
            : ['First day theatre', 'OTT pe dekhunga', 'Skip'],
        replyToMessageId: photoRes.messageId,
        isAnonymous: false,
      });
      report.pmPoll = pollRes;

      res.json({ ok: true, report });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Live PM test failed.',
        report,
      });
    }
  });

  // 2G. Test Natural Hinglish Admin PM Command Live (e.g. DB check + movie post preview sent directly to Admin PM)
  app.post('/api/telegram/test-boss-pm', async (req, res) => {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    const adminId = process.env.TELEGRAM_ADMIN_ID?.trim();
    if (!token || !adminId) {
      res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_ID are required.' });
      return;
    }
    const text = String((req.body as { text?: string })?.text || '').trim();
    if (!text) {
      res.status(400).json({ error: 'Provide text instruction to test.' });
      return;
    }
    try {
      if (text.startsWith('/')) {
        const cmdRes = await handleAdminPmCommand({ token, adminId, text });
        if (cmdRes.handled) {
          res.json({ ok: true, result: cmdRes });
          return;
        }
      }
      const result = await handleBossPmTextMessage({
        token,
        adminId,
        chatId: adminId,
        text,
      });
      res.json({ ok: true, result });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Boss PM test failed.',
      });
    }
  });

  // 2B. Verify Any Public Telegram Channel Link / Username Live via t.me/s/
  app.post('/api/channels/verify', async (req, res) => {
    const input = String((req.body as { input?: string })?.input || '');
    const result = await verifyPublicTelegramChannel(input);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });

  // 2C. Full Real Channel, Group, Bot Account & Feeds Test Report (On-Demand)
  app.post('/api/monitor/test-run', async (req, res) => {
    try {
      const state = loadWorkspace();
      const sendToAdminPm = Boolean((req.body as { sendToAdminPm?: boolean })?.sendToAdminPm);
      const report = await runFullRealMonitorReport(state, { sendToAdminPm });
      state.lastMonitorReport = report;
      saveWorkspace(state);
      res.json({ report, state: sanitizeStateForClient(state) });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to run full monitor test report.',
      });
    }
  });

  // 3. Agent 1: Live Multi-Source Scout (Google News RSS, YouTube RSS, TMDB, Public t.me/s/, Real Today IST Festival Check)
  app.post('/api/scout/run', async (_req, res) => {
    try {
      const state = loadWorkspace();
      state.memory7d = pruneMemory7d(state.memory7d);
      const rawSignals = await runLiveScout(state.competitorHandles);
      const tagged = rawSignals.map((sig) => ({
        ...sig,
        recentlyCovered: isTopicInMemory7d(state.memory7d, {
          topic: sig.title,
          sourceUrl: sig.url,
          kind: sig.category === 'trailer' ? 'trailer' : 'news',
          stage: sig.hypeStage,
          channelScope: 'channel',
        }),
      }));
      // Prioritize fresh uncovered signals first (ranked by Boss preference), while keeping covered ones visible
      const freshUncovered = rankSignalsByPreference(
        tagged.filter((s) => !s.recentlyCovered),
        state.editorialMemory
      ).map((r) => r.signal);
      const signals = [
        ...freshUncovered,
        ...tagged.filter((s) => s.recentlyCovered),
      ];
      state.lastSignals = signals;
      state.lastScoutedAt = new Date().toISOString();
      saveWorkspace(state);
      res.json({ signals, lastScoutedAt: state.lastScoutedAt, memory7dCount: state.memory7d.length });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to run live Scout scan.',
      });
    }
  });

  // 3B. Autonomous Executive Brain Cycle (Observe -> Think -> Decide -> Act -> Remember)
  app.post('/api/brain/run', async (req, res) => {
    try {
      const forceFreshScout = (req.body as { forceFreshScout?: boolean })?.forceFreshScout !== false;
      const result = await runExecutiveBrainCycle({
        trigger: 'manual_dashboard',
        forceFreshScout,
      });
      if (result.busy) {
        res.status(409).json({ error: 'An Executive Brain cycle is already running.' });
        return;
      }
      res.json({
        ok: result.ok,
        log: result.log,
        draft: result.draft,
        state: sanitizeStateForClient(result.state),
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Executive Brain cycle failed.',
      });
    }
  });

  // 4. Agent 2: Creative Director Draft Generator (STRICTLY from verified live scouted signals only)
  app.post('/api/creative/generate', async (req, res) => {
    try {
      const state = loadWorkspace();
      const body = req.body as {
        signalId?: string;
        bossDirection?: string;
        addToQueue?: boolean;
      };

      const signalId = String(body.signalId || '').trim();
      const liveSignal = state.lastSignals.find((s) => s.id === signalId && s.isVerifiedLive);
      if (!liveSignal) {
        res.status(400).json({
          error:
            'Only verified live signals from RSS, YouTube, TMDB, Public Telegram, or today’s IST festival check can be drafted. Run Live Scout first.',
        });
        return;
      }
      if (!liveSignal.url || !liveSignal.url.startsWith('https://')) {
        res.status(400).json({
          error: 'Selected signal is missing a verified HTTPS source link.',
        });
        return;
      }

      const generated = await generateCreativeDraft({
        topicTitle: liveSignal.title,
        sourceLabel: liveSignal.source,
        contextSummary: liveSignal.summary,
        hypeStage: liveSignal.hypeStage,
        bossDirection: body.bossDirection ? String(body.bossDirection).slice(0, 300) : undefined,
        preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
        brandName: state.brandName,
        channelHandle: state.channelHandle,
      });

      // NEVER publish directly here — always create as pending until rendered poster PNG is attached & approved
      const draft: DraftItem = {
        id: `draft_${crypto.randomBytes(5).toString('hex')}`,
        status: 'pending',
        createdAt: new Date().toISOString(),
        sourceTitle: liveSignal.title,
        sourceLabel: liveSignal.source,
        sourceUrl: liveSignal.url,
        sourceCategory: liveSignal.category,
        isVerifiedLive: true,
        hypeStage: liveSignal.hypeStage,
        kicker: generated.kicker,
        headline: generated.headline,
        subline: generated.subline,
        caption: generated.caption,
        pollQuestion: generated.pollQuestion,
        pollOptions: generated.pollOptions,
        posterTheme: generated.posterTheme,
        backdropPreset: generated.backdropPreset,
        engineUsed: generated.engineUsed,
        posterSaved: false,
        adminPmSent: false,
        telegramDelivered: false,
      };

      if (body.addToQueue !== false) {
        state.queue = [draft, ...state.queue].slice(0, 40);
        saveWorkspace(state);
      }

      res.json({ draft, state: sanitizeStateForClient(state) });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'AI draft generation failed. Check GEMINI_API_KEY in Settings > Secrets.',
      });
    }
  });

  // 4B. Interactive Creative Director Agent Chat & Custom Topic Studio
  app.post('/api/creative/chat', async (req, res) => {
    try {
      const state = loadWorkspace();
      const body = req.body as {
        prompt?: string;
        history?: Array<{ role: 'boss' | 'agent'; text: string }>;
        imageBase64?: string;
        imageMimeType?: string;
        hasCustomPoster?: boolean;
        currentDraft?: {
          kicker?: string;
          headline?: string;
          subline?: string;
          caption?: string;
          pollQuestion?: string;
          pollOptions?: string[];
          posterTheme?: DraftItem['posterTheme'];
          backdropPreset?: DraftItem['backdropPreset'];
        };
      };

      const prompt = String(body.prompt || '').trim();
      const hasImage = Boolean(body.imageBase64 && body.imageBase64.trim().length > 64);
      if (!prompt && !hasImage) {
        res.status(400).json({ error: 'Enter a topic/instruction or upload an image.' });
        return;
      }

      // 1. Handle Boss asking why a template was generated / telling us to use their uploaded poster
      const askingAboutCustomPoster =
        /\b(jo poster|maine diya|mera poster|use my poster|poster ku gen|kyu gen|kyun gen|generate mat|template mat|yahi poster|wo use karo)\b/i.test(
          prompt
        );
      if (askingAboutCustomPoster && (body.hasCustomPoster || hasImage) && body.currentDraft?.headline) {
        res.json({
          agentReply:
            'Sorry Boss! Aapka diya hua original poster hi ab Live Poster Preview me set kar diya hai — koi template generate nahi hoga. Neeche "Send Edited Poster + Caption to Admin PM" dabate hi yahi exact poster Admin PM pe jayega!',
          keepCustomPoster: true,
          draft: {
            kicker: body.currentDraft.kicker || 'FLIMFYBOX SPECIAL',
            headline: body.currentDraft.headline,
            subline: body.currentDraft.subline || `Join ${state.channelHandle}`,
            caption: body.currentDraft.caption || '',
            pollQuestion: body.currentDraft.pollQuestion || '',
            pollOptions: body.currentDraft.pollOptions || [],
            posterTheme: body.currentDraft.posterTheme || 'hype',
            backdropPreset: body.currentDraft.backdropPreset || 'blockbuster',
            engineUsed: 'Boss Custom Poster',
          },
        });
        return;
      }

      // 2. Detect URLs in prompt (direct image URL vs webpage URL like RottenTomatoes/IMDb/TMDB)
      const urlMatch = prompt.match(/https?:\/\/[^\s]+/i);
      const rawUrl = urlMatch ? urlMatch[0] : '';
      const isDirectImageUrl = /\.(?:jpg|jpeg|png|webp)(?:\?.*)?$/i.test(rawUrl);

      let effectiveImageBase64 = hasImage ? body.imageBase64 : undefined;
      let effectiveMime = body.imageMimeType || 'image/png';
      let resolvedPosterDataUrl: string | undefined;

      if (hasImage && body.imageBase64) {
        resolvedPosterDataUrl = `data:${effectiveMime};base64,${body.imageBase64}`;
      } else if (isDirectImageUrl && rawUrl.startsWith('https://')) {
        const fetchedImg = await fetchOriginalPosterBuffer(rawUrl);
        if (fetchedImg) {
          effectiveImageBase64 = fetchedImg.buffer.toString('base64');
          effectiveMime = fetchedImg.mime;
          resolvedPosterDataUrl = `data:${fetchedImg.mime};base64,${effectiveImageBase64}`;
        }
      }

      let cleanPrompt = prompt;
      if (rawUrl) {
        const withoutUrl = prompt.replace(rawUrl, '').trim();
        if (withoutUrl) {
          cleanPrompt = withoutUrl;
        } else if (!isDirectImageUrl) {
          // Extract movie slug from webpage URL (e.g. /m/abigail_2024 -> Abigail 2024)
          try {
            const u = new URL(rawUrl);
            const seg = u.pathname
              .split('/')
              .filter(Boolean)
              .pop()
              ?.replace(/[_-]+/g, ' ')
              .trim();
            cleanPrompt = seg || '';
          } catch {
            cleanPrompt = '';
          }
        } else {
          cleanPrompt = '';
        }
      }

      // 3. Vision analysis if an image was uploaded OR fetched from image URL
      let visionNote = '';
      let visionTitle = '';
      if (effectiveImageBase64) {
        const vision = await analyzeImageWithFreeVision({
          imageBase64: effectiveImageBase64,
          mimeType: effectiveMime,
          promptHint: cleanPrompt || 'Analyze uploaded cinema poster/screenshot and identify exact movie title & year',
        });
        if (vision) {
          visionTitle = vision.detectedTitle || '';
          visionNote = [
            vision.detectedTitle ? `Title: ${vision.detectedTitle}` : '',
            vision.extractedText ? `Visible text: ${vision.extractedText}` : '',
            vision.releaseOrEventHint ? `Event/Date: ${vision.releaseOrEventHint}` : '',
            vision.summary,
          ]
            .filter(Boolean)
            .join(' | ');
        }
      }

      // 4. Detect if Boss pasted their own full Movie Review (preserve their rating/IMDb/#ID!)
      const isBossReviewPaste =
        /\b(my\s*rating|imdb)\b/i.test(cleanPrompt) && /#\d{2,6}|\d(?:\.\d)?\/10/i.test(cleanPrompt);

      const lookupSeed =
        cleanPrompt ||
        visionTitle ||
        (body.currentDraft?.headline && isDirectImageUrl ? body.currentDraft.headline : '') ||
        '';

      const [researchedFacts, dbLookupHint] = await Promise.all([
        lookupSeed && !isBossReviewPaste ? researchMovieFacts(lookupSeed) : Promise.resolve(null),
        lookupSeed && /\b(db|database|available|check kar|flimfybox pe)\b/i.test(cleanPrompt)
          ? lookupRichMovieInFlimfyBoxDb(lookupSeed)
          : Promise.resolve(null),
      ]);

      // If Boss didn't give an image, try fetching the real TMDB w1280 backdrop as poster!
      if (!resolvedPosterDataUrl && !body.hasCustomPoster && researchedFacts?.backdropUrl) {
        const tmdbBuf = await fetchOriginalPosterBuffer(researchedFacts.backdropUrl);
        if (tmdbBuf) {
          resolvedPosterDataUrl = `data:${tmdbBuf.mime};base64,${tmdbBuf.buffer.toString('base64')}`;
        }
      }

      if (isBossReviewPaste) {
        const titleLine = cleanPrompt.split(/\r?\n/)[0]?.trim() || researchedFacts?.title || 'Movie Review';
        const myRatingMatch = cleanPrompt.match(/my\s*rating\s*[-:]\s*([0-9.]+)\s*\/10\s*(?:\[([^\]]+)\])?/i);
        const imdbMatch = cleanPrompt.match(/imdb\s*[-:]\s*([0-9.]+)(?:\s*\/10)?/i);
        const idMatch = cleanPrompt.match(/#(\d{2,6})/);
        const bodyOnly = cleanPrompt
          .replace(titleLine, '')
          .replace(/my\s*rating\s*[-:][^\n]*/i, '')
          .replace(/imdb\s*[-:][^\n]*/i, '')
          .replace(/#\d{2,6}/g, '')
          .replace(/\s+/g, ' ')
          .trim();

        const formattedLines = [
          `🎬 ${titleLine}`,
          '',
          bodyOnly,
          '',
          myRatingMatch
            ? `⭐ My Rating: ${myRatingMatch[1]}/10${myRatingMatch[2] ? ` [${myRatingMatch[2]}]` : ''}`
            : '',
          imdbMatch ? `📊 IMDb: ${imdbMatch[1]}/10` : '',
          idMatch ? `🆔 #${idMatch[1]}` : '',
        ].filter((l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== ''));

        const reviewDraft = {
          kicker: 'FLIMFYBOX REVIEW',
          headline: titleLine.slice(0, 90),
          subline: `Join ${state.channelHandle} for honest reviews`,
          caption: formattedLines.join('\n').trim(),
          pollQuestion: `${titleLine.replace(/\s*\(\d{4}\)/, '')} aapne dekhi?`,
          pollOptions: ['Must Watch 🔥', 'Good Watch 👍', 'Skip ❌'],
          posterTheme: 'premiere' as const,
          backdropPreset: 'premiere' as const,
          engineUsed: 'Boss Review Formatter',
        };

        res.json({
          agentReply: resolvedPosterDataUrl
            ? `🎬 "${titleLine}" ka aapka review clean format me ready hai aur aapka poster bhi Preview me set hai Boss!`
            : `🎬 "${titleLine}" ka aapka review clean format me ready kar diya Boss! Rating, IMDb aur #ID exact rakha hai.`,
          visionNote: visionNote || undefined,
          resolvedPosterDataUrl,
          draft: reviewDraft,
        });
        return;
      }

      const historyContext = Array.isArray(body.history)
        ? body.history
            .slice(-6)
            .map((h) => `${h.role === 'boss' ? 'Boss' : 'Creative Agent'}: ${String(h.text || '').slice(0, 180)}`)
            .join('\n')
        : '';

      const currentDraftBlock =
        body.currentDraft?.headline || body.currentDraft?.caption
          ? `Current draft being refined -> Headline: "${body.currentDraft.headline || ''}", Caption: "${body.currentDraft.caption || ''}"`
          : '';

      const topicTitle = (
        (researchedFacts ? `${researchedFacts.title}${researchedFacts.year ? ` (${researchedFacts.year})` : ''}` : '') ||
        visionTitle ||
        dbLookupHint?.title ||
        cleanPrompt ||
        body.currentDraft?.headline ||
        'FlimfyBox Cinema Special'
      ).slice(0, 90);

      const contextParts = [
        cleanPrompt ? `Boss request: ${cleanPrompt}` : 'Boss provided a cinema poster/link for a post.',
        researchedFacts
          ? `[VERIFIED TMDB FACTS — DO NOT INVENT DATES/DIRECTORS] Title: ${researchedFacts.title} (${researchedFacts.year || 'TBA'}) | Release: ${researchedFacts.releaseDate || 'TBA'} | Director: ${researchedFacts.director || 'Unknown'} | Cast: ${researchedFacts.cast?.join(', ') || 'Unknown'} | Rating: ${researchedFacts.rating || 'N/A'} | Plot: ${researchedFacts.overview || ''}`
          : '',
        visionNote ? `Vision reading of poster: ${visionNote}` : '',
        dbLookupHint
          ? `Found in FlimfyBox DB: ${dbLookupHint.title} (${dbLookupHint.year || ''}) | ${dbLookupHint.genre || ''} | ${dbLookupHint.language || ''} | Rating: ${dbLookupHint.rating || 'N/A'}`
          : '',
        currentDraftBlock,
        historyContext ? `Recent chat:\n${historyContext}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const generated = await generateCreativeDraft({
        topicTitle,
        sourceLabel: dbLookupHint
          ? 'FlimfyBox DB'
          : researchedFacts
            ? 'TMDB Verified Facts'
            : effectiveImageBase64
              ? 'Boss Poster (Vision)'
              : 'Boss Custom Topic',
        contextSummary: contextParts,
        hypeStage: /diwali|holi|eid|festival/i.test(cleanPrompt)
          ? 'festival'
          : /coming|today|upcoming|aane wala/i.test(cleanPrompt)
            ? 'pre_hype'
            : 'standard',
        bossDirection:
          cleanPrompt ||
          'Write a crisp, natural Hinglish Telegram post grounded strictly in the verified facts and poster above. Never invent dates or directors.',
        preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
        brandName: state.brandName,
        channelHandle: state.channelHandle,
      });

      let agentReply = '';
      if (isDirectImageUrl && resolvedPosterDataUrl && !cleanPrompt) {
        agentReply = `🖼️ Link se aapka poster fetch karke Live Poster Preview me laga diya Boss! "${generated.headline}" ke liye caption + poll bhi ready hai.`;
      } else if (visionNote && resolvedPosterDataUrl) {
        agentReply = `👀 Aapki image dekh kar "${generated.headline}" ka draft ready hai aur aapka hi poster Preview me set kar diya hai Boss!`;
      } else if (researchedFacts) {
        agentReply = `🎬 ${researchedFacts.title} (${researchedFacts.year || 'N/A'}) — Dir: ${researchedFacts.director || 'N/A'} | Release: ${researchedFacts.releaseDate || 'N/A'} | Rating: ${researchedFacts.rating || 'N/A'}. Real TMDB facts + backdrop ke saath draft ready hai Boss!`;
      } else if (dbLookupHint) {
        agentReply = `📦 "${dbLookupHint.title}" FlimfyBox DB me mil gayi! Verified draft ready hai, preview check karo Boss.`;
      } else {
        agentReply = `✍️ "${generated.headline}" update ho gaya Boss — caption/poll preview me dekh lo, kuch badalna ho toh batao.`;
      }

      res.json({
        agentReply,
        visionNote: visionNote || undefined,
        resolvedPosterDataUrl,
        draft: generated,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Creative Agent chat failed.',
      });
    }
  });

  // 4C. Send Custom Creative Studio Draft + Rendered Poster PNG to Admin PM Approval
  app.post('/api/creative/send-pm', async (req, res) => {
    try {
      const state = loadWorkspace();
      const body = req.body as {
        kicker?: string;
        headline?: string;
        subline?: string;
        caption?: string;
        pollQuestion?: string;
        pollOptions?: string[];
        posterTheme?: DraftItem['posterTheme'];
        backdropPreset?: DraftItem['backdropPreset'];
        posterPngBase64?: string;
        sourceUrl?: string;
        sourceTitle?: string;
      };

      const headline = String(body.headline || '').trim();
      const caption = String(body.caption || '').trim();
      if (!headline || !caption) {
        res.status(400).json({ error: 'Headline and caption are required.' });
        return;
      }
      if (!body.posterPngBase64) {
        res.status(400).json({ error: 'Rendered poster PNG is required.' });
        return;
      }

      const publicHandle = state.channelHandle.replace(/^@/, '') || 'FlimfyBoxx';
      const safeSourceUrl =
        body.sourceUrl && body.sourceUrl.startsWith('https://')
          ? body.sourceUrl
          : `https://t.me/${publicHandle}`;

      const item: DraftItem = {
        id: `custom_${crypto.randomBytes(5).toString('hex')}`,
        status: 'pending',
        createdAt: new Date().toISOString(),
        sourceTitle: String(body.sourceTitle || headline).slice(0, 90),
        sourceLabel: 'Boss Creative Studio',
        sourceUrl: safeSourceUrl,
        sourceCategory: 'festival',
        isVerifiedLive: true,
        hypeStage: 'standard',
        kicker: String(body.kicker || 'BOSS STUDIO').slice(0, 28),
        headline: headline.slice(0, 90),
        subline: String(body.subline || `Join ${state.channelHandle}`).slice(0, 90),
        caption: caption.slice(0, 1800),
        pollQuestion: String(body.pollQuestion || '').slice(0, 200),
        pollOptions: Array.isArray(body.pollOptions)
          ? body.pollOptions.map((o) => String(o).trim()).filter(Boolean).slice(0, 3)
          : [],
        posterTheme: body.posterTheme || 'hype',
        backdropPreset: body.backdropPreset || 'blockbuster',
        engineUsed: 'Boss Creative Studio',
        posterSaved: true,
        adminPmSent: false,
        telegramDelivered: false,
      };

      const posterBuffer = saveDraftPosterPng(item.id, body.posterPngBase64);
      const pmSent = await sendDraftToAdminPmForApproval(item, posterBuffer);
      item.adminPmSent = pmSent;

      state.queue = [item, ...state.queue].slice(0, 40);
      saveWorkspace(state);

      res.json({
        ok: true,
        adminPmSent: pmSent,
        item,
        state: sanitizeStateForClient(state),
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to send custom draft to Admin PM.',
      });
    }
  });

  // 5. Attach Rendered Poster PNG & Dispatch to Admin PM (or Channel ONLY if Autopilot explicitly enabled)
  app.post('/api/queue/:id/poster', async (req, res) => {
    try {
      const state = loadWorkspace();
      const idx = state.queue.findIndex((d) => d.id === req.params.id);
      if (idx === -1) {
        res.status(404).json({ error: 'Draft item not found.' });
        return;
      }
      const item = state.queue[idx];
      assertVerifiedLiveDraft(item);

      const { posterPngBase64, dispatchMode } = req.body as {
        posterPngBase64?: string;
        dispatchMode?: 'auto' | 'admin_pm' | 'save_only';
      };

      if (typeof posterPngBase64 !== 'string' || !posterPngBase64.trim()) {
        res.status(400).json({ error: 'Rendered poster PNG image is required (text-only posts are disabled).' });
        return;
      }

      const posterBuffer = saveDraftPosterPng(item.id, posterPngBase64);
      item.posterSaved = true;

      let adminPmSent = false;
      let publishedByAutopilot = false;
      let bridgeResult: Awaited<ReturnType<typeof maybeSendGroupBridgeTeaser>> | undefined;

      if (dispatchMode !== 'save_only') {
        if (dispatchMode === 'admin_pm' || state.mode !== 'autopilot') {
          // Strict default: send poster + caption + source + poll preview + inline buttons to TELEGRAM_ADMIN_ID PM
          adminPmSent = await sendDraftToAdminPmForApproval(item, posterBuffer);
          if (adminPmSent) {
            item.adminPmSent = true;
          }
        } else if (state.mode === 'autopilot' && item.status === 'pending') {
          // Only when Full Autopilot is explicitly enabled
          const pub = await publishDraftWithPhotoToChannel(item, posterBuffer);
          item.status = 'published';
          item.publishedAt = new Date().toISOString();
          item.telegramDelivered = pub.delivered;
          item.telegramPhotoMessageId = pub.photoMessageId;
          item.telegramChannelDelivered = pub.channel.delivered;
          item.telegramChannelMessageId = pub.channel.messageId;
          item.telegramChannelError = pub.channel.error;
          item.telegramGroupDelivered = pub.group.delivered;
          item.telegramGroupMessageId = pub.group.messageId;
          item.telegramGroupError = pub.group.error;
          publishedByAutopilot = true;

          state.memory7d = recordMemory7d(state.memory7d, {
            kind: item.sourceCategory === 'trailer' ? 'trailer' : 'news',
            topic: item.sourceTitle || item.headline,
            sourceUrl: item.sourceUrl,
            stage: item.hypeStage,
            channelScope: 'channel',
          });
          if (item.hypeStage !== 'standard') {
            state.activeEvents = upsertActiveEvent(state.activeEvents, {
              topic: item.sourceTitle || item.headline,
              stage: item.hypeStage,
              sourceUrl: item.sourceUrl,
              notes: 'Published via Autopilot',
            });
          }
        }
      }

      state.queue[idx] = item;
      saveWorkspace(state);
      res.json({
        item,
        state: sanitizeStateForClient(state),
        adminPmSent,
        publishedByAutopilot,
        bridgeResult,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to attach poster PNG or dispatch to Telegram.',
      });
    }
  });

  // 6. Agent 4: Boss Queue Actions (Approve & Post WITH Poster Photo / Send Admin PM / Regenerate / Skip / Edit / Restore)
  app.post('/api/queue/:id/action', async (req, res) => {
    try {
      const state = loadWorkspace();
      const idx = state.queue.findIndex((d) => d.id === req.params.id);
      if (idx === -1) {
        res.status(404).json({ error: 'Draft item not found.' });
        return;
      }

      const item = state.queue[idx];
      const { action, updates, bossDirection, posterPngBase64 } = req.body as {
        action?: 'approve' | 'send_admin_pm' | 'skip' | 'regenerate' | 'update' | 'restore';
        updates?: Partial<DraftItem>;
        bossDirection?: string;
        posterPngBase64?: string;
      };

      let bridgeResult: Awaited<ReturnType<typeof maybeSendGroupBridgeTeaser>> | undefined;
      let deliverySummary: string | undefined;

      if (action === 'approve') {
        assertVerifiedLiveDraft(item);
        const isDbSpotlightWithOriginalPoster = Boolean(
          item.brainAction === 'SPOTLIGHT_DB_MOVIE' && item.posterUrl
        );

        let posterBuffer: Buffer | null = null;
        if (!isDbSpotlightWithOriginalPoster) {
          if (typeof posterPngBase64 === 'string' && posterPngBase64.trim()) {
            posterBuffer = saveDraftPosterPng(item.id, posterPngBase64);
            item.posterSaved = true;
          } else {
            posterBuffer = loadDraftPosterPng(item.id);
          }

          if (!posterBuffer) {
            res.status(400).json({
              error: 'Poster PNG image is required before publishing to Telegram (text-only publishing is blocked).',
            });
            return;
          }
        }

        try {
          const pub = await publishDraftWithPhotoToChannel(item, posterBuffer);
          item.status = 'published';
          item.publishedAt = new Date().toISOString();
          item.telegramDelivered = pub.delivered;
          item.telegramPhotoMessageId = pub.photoMessageId;
          item.telegramChannelDelivered = pub.channel.delivered;
          item.telegramChannelMessageId = pub.channel.messageId;
          item.telegramChannelError = pub.channel.error;
          item.telegramGroupDelivered = pub.group.delivered;
          item.telegramGroupMessageId = pub.group.messageId;
          item.telegramGroupError = pub.group.error;
          deliverySummary = pub.deliverySummary;

          state.memory7d = recordMemory7d(state.memory7d, {
            kind:
              item.brainAction === 'SPOTLIGHT_DB_MOVIE'
                ? 'movie_rec'
                : item.sourceCategory === 'trailer'
                  ? 'trailer'
                  : 'news',
            topic: item.sourceTitle || item.headline,
            sourceUrl: item.sourceUrl,
            stage: item.hypeStage,
            channelScope: 'channel',
          });
          if (item.hypeStage !== 'standard') {
            state.activeEvents = upsertActiveEvent(state.activeEvents, {
              topic: item.sourceTitle || item.headline,
              stage: item.hypeStage,
              sourceUrl: item.sourceUrl,
              notes: 'Approved via Dashboard',
            });
          }
          state.editorialMemory = recordBossFeedback(state.editorialMemory, {
            outcome: 'approved',
            topic: item.sourceTitle || item.headline,
            category: item.sourceCategory,
            brainAction: item.brainAction,
          });
        } catch (err) {
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Telegram Bot API sendPhoto failed.',
          });
          return;
        }
      } else if (action === 'send_admin_pm') {
        assertVerifiedLiveDraft(item);
        const isDbSpotlightWithOriginalPoster = Boolean(
          item.brainAction === 'SPOTLIGHT_DB_MOVIE' && item.posterUrl
        );
        const posterBuffer = isDbSpotlightWithOriginalPoster
          ? null
          : typeof posterPngBase64 === 'string' && posterPngBase64.trim()
            ? saveDraftPosterPng(item.id, posterPngBase64)
            : loadDraftPosterPng(item.id);

        if (!isDbSpotlightWithOriginalPoster && !posterBuffer) {
          res.status(400).json({
            error: 'Poster PNG image is required before sending to Admin PM.',
          });
          return;
        }
        if (!isDbSpotlightWithOriginalPoster) {
          item.posterSaved = true;
        }
        const sent = await sendDraftToAdminPmForApproval(item, posterBuffer);
        if (!sent) {
          res.status(400).json({
            error: 'Configure TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_ID in Settings > Secrets to receive 1-Tap Admin PM previews.',
          });
          return;
        }
        item.adminPmSent = true;
      } else if (action === 'skip') {
        item.status = 'skipped';
        state.editorialMemory = recordBossFeedback(state.editorialMemory, {
          outcome: 'skipped',
          topic: item.sourceTitle || item.headline,
          category: item.sourceCategory,
          brainAction: item.brainAction,
        });
      } else if (action === 'restore') {
        item.status = 'pending';
      } else if (action === 'update' && updates) {
        if (typeof updates.kicker === 'string') item.kicker = updates.kicker.slice(0, 32);
        if (typeof updates.headline === 'string') item.headline = updates.headline.slice(0, 90);
        if (typeof updates.subline === 'string') item.subline = updates.subline.slice(0, 100);
        if (typeof updates.caption === 'string') item.caption = updates.caption.slice(0, 2000);
        if (typeof updates.pollQuestion === 'string') item.pollQuestion = updates.pollQuestion.slice(0, 280);
        if (Array.isArray(updates.pollOptions)) {
          item.pollOptions = updates.pollOptions.map((o) => String(o).slice(0, 90)).slice(0, 4);
        }
        if (
          updates.posterTheme === 'hype' ||
          updates.posterTheme === 'festival' ||
          updates.posterTheme === 'premiere' ||
          updates.posterTheme === 'ott'
        ) {
          item.posterTheme = updates.posterTheme;
        }
        if (
          updates.backdropPreset === 'diwali' ||
          updates.backdropPreset === 'blockbuster' ||
          updates.backdropPreset === 'premiere' ||
          updates.backdropPreset === 'thriller'
        ) {
          item.backdropPreset = updates.backdropPreset;
        }
        if (typeof posterPngBase64 === 'string' && posterPngBase64.trim()) {
          saveDraftPosterPng(item.id, posterPngBase64);
          item.posterSaved = true;
        }
      } else if (action === 'regenerate') {
        assertVerifiedLiveDraft(item);
        state.editorialMemory = recordBossFeedback(state.editorialMemory, {
          outcome: 'regenerated',
          topic: item.sourceTitle || item.headline,
          category: item.sourceCategory,
          brainAction: item.brainAction,
        });
        if (item.brainAction === 'SPOTLIGHT_DB_MOVIE') {
          const movie = await lookupRichMovieInFlimfyBoxDb(item.sourceTitle);
          const fresh = await generateCreativeDraft({
            topicTitle: item.sourceTitle,
            sourceLabel: 'FlimfyBox DB',
            contextSummary: `Write a fresh 1-line Hinglish hook for "${item.sourceTitle}"`,
            hypeStage: 'post_release',
            bossDirection:
              bossDirection ||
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
          item.status = 'pending';
          item.adminPmSent = false;
        } else {
          const fresh = await generateCreativeDraft({
            topicTitle: item.sourceTitle,
            sourceLabel: item.sourceLabel,
            contextSummary: `Verified live source: ${item.sourceUrl}. Previous headline was "${item.headline}". Create a noticeably fresher, punchier Hinglish take.`,
            hypeStage: item.hypeStage,
            bossDirection:
              bossDirection ||
              'Make it ultra-short (1-2 simple lines, under 20 words) with a fresh blunt 2-3 option poll and zero emojis on poll options.',
            preferenceGuidance: buildPreferenceGuidanceForDraft(state.editorialMemory),
            brandName: state.brandName,
            channelHandle: state.channelHandle,
          });
          item.kicker = fresh.kicker;
          item.headline = fresh.headline;
          item.subline = fresh.subline;
          item.caption = fresh.caption;
          item.pollQuestion = fresh.pollQuestion;
          item.pollOptions = fresh.pollOptions;
          item.posterTheme = fresh.posterTheme;
          item.backdropPreset = fresh.backdropPreset;
          item.engineUsed = fresh.engineUsed;
          item.status = 'pending';
          item.posterSaved = false;
          item.adminPmSent = false;
        }
      } else {
        res.status(400).json({ error: 'Invalid queue action.' });
        return;
      }

      state.queue[idx] = item;
      saveWorkspace(state);
      res.json({ item, state: sanitizeStateForClient(state), bridgeResult, deliverySummary });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to process draft action.',
      });
    }
  });

  // 7. Daily Boss Brief Generator
  app.post('/api/brief/generate', async (req, res) => {
    try {
      const state = loadWorkspace();
      const sendToTelegram = Boolean((req.body as { sendToTelegram?: boolean })?.sendToTelegram);
      const pendingCount = state.queue.filter((d) => d.status === 'pending').length;
      const publishedCount = state.queue.filter((d) => d.status === 'published').length;

      const generated = await generateDailyBossBrief({
        signals: state.lastSignals,
        pendingCount,
        publishedCount,
        mode: state.mode,
        brandName: state.brandName,
      });

      state.dailyBrief = {
        generatedAt: new Date().toISOString(),
        content: generated.content,
        engineUsed: generated.engineUsed,
        signalCount: state.lastSignals.length,
      };
      saveWorkspace(state);

      let telegramSent = false;
      if (sendToTelegram) {
        telegramSent = await sendBossBriefToAdminPm(generated.content);
      }

      res.json({ brief: state.dailyBrief, telegramSent });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to generate Daily Boss Brief.',
      });
    }
  });

  // 8. Agent 3: Community Movie-Dost Live Simulator
  app.post('/api/dost/chat', async (req, res) => {
    try {
      const state = loadWorkspace();
      const body = req.body as {
        authorName?: string;
        message?: string;
        history?: Array<{ authorName: string; text: string; sender: string }>;
        forceReply?: boolean;
      };
      const message = String(body.message || '').trim();
      if (!message) {
        res.status(400).json({ error: 'Message cannot be empty.' });
        return;
      }

      const authorName = String(body.authorName || 'Aarav').slice(0, 32);
      const memberProfile = state.editorialMemory?.regularMembers.find(
        (m) => m.name.toLowerCase() === authorName.toLowerCase()
      );
      const persistedHistory =
        Array.isArray(body.history) && body.history.length > 0
          ? body.history.slice(-6)
          : (state.groupConversationLog || []).slice(-6);

      const result = await generateMovieDostReply({
        authorName,
        message: message.slice(0, 600),
        history: persistedHistory,
        config: state.dostConfig,
        signals: state.lastSignals,
        recentMovieRecs7d: getRecentMovieRecs7d(state.memory7d),
        memberProfile,
        brandName: state.brandName,
        forceReply: Boolean(body.forceReply),
      });

      if (result.action === 'spam_deleted') {
        state.spamBlockedCount += 1;
        state.aiCallsSavedCount += 1;
        saveWorkspace(state);
      } else if (result.action === 'skipped_to_save_quota') {
        state.aiCallsSavedCount += 1;
        state.recentGroupChatter24h = recordGroupChatter24h(
          state.recentGroupChatter24h,
          message,
          authorName
        );
        state.groupConversationLog = recordGroupConversationTurn(state.groupConversationLog, {
          sender: 'member',
          authorName,
          text: message,
        });
        state.editorialMemory = recordGroupMemberInteraction(state.editorialMemory, {
          authorName,
          message,
        });
        saveWorkspace(state);
      } else if (result.action === 'replied') {
        state.recentGroupChatter24h = recordGroupChatter24h(
          state.recentGroupChatter24h,
          message,
          authorName
        );
        state.groupConversationLog = recordGroupConversationTurn(state.groupConversationLog, {
          sender: 'member',
          authorName,
          text: message,
        });
        if (result.reply) {
          state.groupConversationLog = recordGroupConversationTurn(state.groupConversationLog, {
            sender: 'dost',
            authorName: `${state.brandName} Movie-Dost`,
            text: result.reply,
          });
        }
        state.editorialMemory = recordGroupMemberInteraction(state.editorialMemory, {
          authorName,
          message,
        });
        if (result.downloadButtons && result.downloadButtons.length > 0) {
          for (const btn of result.downloadButtons) {
            state.memory7d = recordMemory7d(state.memory7d, {
              kind: 'movie_rec',
              topic: btn.title,
              channelScope: 'group',
            });
          }
        }
        if (result.missingTitle) {
          state.missingRequests = recordMissingMovieRequest(
            state.missingRequests,
            result.missingTitle,
            authorName
          );
        }
        saveWorkspace(state);
      }

      res.json({
        ...result,
        spamBlockedCount: state.spamBlockedCount,
        aiCallsSavedCount: state.aiCallsSavedCount,
        memory7dCount: state.memory7d.length,
        missingRequestsCount: (state.missingRequests || []).length,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Community Movie-Dost reply failed.',
      });
    }
  });

  // 9. Export / Inspect Complete 24/7 Python Bot Suite
  app.get('/api/python-bot/files', (_req, res) => {
    const baseDir = path.resolve(process.cwd(), 'python_bot');
    const files: PythonBotFile[] = [];

    for (const entry of PYTHON_BOT_MANIFEST) {
      const resolved = path.resolve(baseDir, entry.name);
      if (!resolved.startsWith(baseDir + path.sep)) continue;
      if (!fs.existsSync(resolved)) continue;
      const content = fs.readFileSync(resolved, 'utf-8');
      files.push({
        name: entry.name,
        role: entry.role,
        lines: content.split('\n').length,
        content,
      });
    }

    res.json({ files });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `FlimfyBox AI Media Team server running on http://localhost:${PORT} (PG state: ${storeBoot.pgReady ? 'ON' : 'local JSON'})`
    );
    startUnifiedTelegramBotAndScheduler();
  });
}

startServer();
