import { GoogleGenAI } from '@google/genai';
import { extractPublicTelegramHandle, verifyPublicTelegramChannel } from './scout.ts';
import type {
  FullMonitorReport,
  MonitorFeedCheck,
  MonitorRecentPost,
  WorkspaceState,
} from '../src/types.ts';

function decodeHtml(input: string): string {
  return input
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTelegramViews(raw: string): number {
  const s = raw.trim().toUpperCase();
  if (!s) return 0;
  if (s.endsWith('M')) return Math.round(parseFloat(s) * 1_000_000) || 0;
  if (s.endsWith('K')) return Math.round(parseFloat(s) * 1_000) || 0;
  return parseInt(s.replace(/[^0-9]/g, ''), 10) || 0;
}

async function callTelegramApi<T>(
  token: string,
  method: string,
  params?: Record<string, string | number>
): Promise<{ ok: boolean; result?: T; description?: string }> {
  const url = new URL(`https://api.telegram.org/bot${token}/${method}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
  const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
  return json;
}

async function fetchPublicChannelRecentPosts(
  handleOrLink: string,
  hasProtectedContent?: boolean
): Promise<{
  posts: MonitorRecentPost[];
  checkedHandle?: string;
  previewUrl?: string;
  note?: string;
}> {
  const parsed = extractPublicTelegramHandle(handleOrLink);
  if (!parsed.handle) {
    return {
      posts: [],
      note: 'Channel has no public @username, so public t.me/s/ web preview is unavailable.',
    };
  }
  const baseUrl = `https://t.me/s/${parsed.handle}`;
  try {
    const res = await fetch(baseUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      return {
        posts: [],
        checkedHandle: parsed.handle,
        previewUrl: baseUrl,
        note: `Fetched ${baseUrl} (HTTP ${res.status}), no public posts readable.`,
      };
    }
    const finalUrl = res.url || baseUrl;
    const html = await res.text();
    const blocks = html.split('<div class="tgme_widget_message_wrap').slice(1);
    const posts: MonitorRecentPost[] = [];

    for (const block of blocks.slice(-10).reverse()) {
      const textRaw =
        block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1] || '';
      const viewsRaw =
        block.match(/<span class="tgme_widget_message_views"[^>]*>([^<]+)<\/span>/)?.[1] || '';
      const href =
        block.match(/<a class="tgme_widget_message_date"[^>]*href="(https:\/\/t\.me\/[^"]+)"/)?.[1] ||
        baseUrl;
      const dt = block.match(/<time[^>]*datetime="([^"]+)"/)?.[1] || '';

      const cleanText = decodeHtml(textRaw) || '(Media / photo / video post without text)';
      const viewsStr = viewsRaw.trim() || '0';
      posts.push({
        url: href.startsWith('https://t.me/') ? href : baseUrl,
        text: cleanText.slice(0, 180),
        views: viewsStr,
        viewsNumber: parseTelegramViews(viewsStr),
        publishedAt: dt,
      });
    }

    if (posts.length === 0) {
      let note = `Checked ${baseUrl} using resolved @${parsed.handle}, and 0 public web preview posts were returned.`;
      if (hasProtectedContent) {
        note = `Checked ${baseUrl} using resolved @${parsed.handle}, but "Restrict Saving Content" (has_protected_content) is enabled on this channel so Telegram hides public web preview posts.`;
      } else if (!finalUrl.includes('/s/')) {
        note = `Checked ${baseUrl} using resolved @${parsed.handle}, but Telegram redirected to ${finalUrl} (public web preview is restricted or not enabled by Telegram for @${parsed.handle}).`;
      }
      return { posts: [], checkedHandle: parsed.handle, previewUrl: baseUrl, note };
    }

    return { posts, checkedHandle: parsed.handle, previewUrl: baseUrl };
  } catch (err) {
    return {
      posts: [],
      checkedHandle: parsed.handle,
      previewUrl: baseUrl,
      note: `Could not reach ${baseUrl}: ${err instanceof Error ? err.message : 'network error'}.`,
    };
  }
}

async function checkExternalFeeds(state: WorkspaceState): Promise<MonitorFeedCheck[]> {
  const checks: MonitorFeedCheck[] = [];

  // 1. Google News India RSS
  const gStart = Date.now();
  try {
    const res = await fetch(
      'https://news.google.com/rss/search?q=Bollywood+OR+Hollywood+trailer&hl=en-IN&gl=IN&ceid=IN:en',
      { signal: AbortSignal.timeout(8000) }
    );
    const xml = res.ok ? await res.text() : '';
    const count = (xml.match(/<item>/g) || []).length;
    checks.push({
      name: 'Google News India RSS',
      kind: 'rss',
      ok: res.ok && count > 0,
      latencyMs: Date.now() - gStart,
      itemCount: count,
      detail: res.ok ? `${count} live headlines fetched` : `HTTP ${res.status}`,
    });
  } catch (err) {
    checks.push({
      name: 'Google News India RSS',
      kind: 'rss',
      ok: false,
      latencyMs: Date.now() - gStart,
      itemCount: 0,
      detail: err instanceof Error ? err.message : 'Feed unreachable',
    });
  }

  // 2. YouTube Official Trailers RSS (try Red Chillies & Marvel, with cloud-503 fallback RSS)
  const ytStart = Date.now();
  try {
    let ytCount = 0;
    let lastStatus = 0;
    for (const cid of ['UCjJKg01HAP01xCLVhDmnLhw', 'UCvC4D8onUfXzvjTOM-dBfEA']) {
      const res = await fetch(
        `https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; FlimfyBoxScout/1.0)',
            Accept: 'application/atom+xml, application/xml, text/xml',
          },
          signal: AbortSignal.timeout(7000),
        }
      );
      lastStatus = res.status;
      if (res.ok) {
        const xml = await res.text();
        ytCount = (xml.match(/<entry>/g) || []).length;
        if (ytCount > 0) break;
      }
    }

    if (ytCount > 0) {
      checks.push({
        name: 'YouTube Official Trailers RSS',
        kind: 'youtube',
        ok: true,
        latencyMs: Date.now() - ytStart,
        itemCount: ytCount,
        detail: `${ytCount} recent official videos readable`,
      });
    } else {
      // Cloud IP 503 fallback: verify Google News site:youtube.com trailer feed
      const fbRes = await fetch(
        `https://news.google.com/rss/search?q=${encodeURIComponent(
          'site:youtube.com official trailer Bollywood OR Marvel OR Netflix India'
        )}&hl=en-IN&gl=IN&ceid=IN:en`,
        { headers: { 'User-Agent': 'FlimfyBoxScout/1.0' }, signal: AbortSignal.timeout(7000) }
      );
      const fbXml = fbRes.ok ? await fbRes.text() : '';
      const fbCount = (fbXml.match(/<item>/g) || []).length;
      checks.push({
        name: 'YouTube Official Trailers RSS',
        kind: 'youtube',
        ok: fbRes.ok && fbCount > 0,
        latencyMs: Date.now() - ytStart,
        itemCount: fbCount,
        detail:
          fbRes.ok && fbCount > 0
            ? `Fallback RSS active (${fbCount} trailers; direct YT HTTP ${lastStatus})`
            : `HTTP ${lastStatus || fbRes.status}`,
      });
    }
  } catch (err) {
    checks.push({
      name: 'YouTube Official Trailers RSS',
      kind: 'youtube',
      ok: false,
      latencyMs: Date.now() - ytStart,
      itemCount: 0,
      detail: err instanceof Error ? err.message : 'Feed unreachable',
    });
  }

  // 3. TMDB Free API
  const tmdbKey = process.env.TMDB_API_KEY?.trim();
  if (tmdbKey) {
    const tStart = Date.now();
    try {
      const res = await fetch(
        `https://api.themoviedb.org/3/trending/movie/day?api_key=${encodeURIComponent(tmdbKey)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      const data = res.ok ? ((await res.json()) as { results?: unknown[] }) : {};
      const count = data.results?.length || 0;
      checks.push({
        name: 'TMDB Free API',
        kind: 'tmdb',
        ok: res.ok && count > 0,
        latencyMs: Date.now() - tStart,
        itemCount: count,
        detail: res.ok ? `${count} trending movies + HD backdrops ready` : `HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({
        name: 'TMDB Free API',
        kind: 'tmdb',
        ok: false,
        latencyMs: Date.now() - tStart,
        itemCount: 0,
        detail: err instanceof Error ? err.message : 'TMDB error',
      });
    }
  } else {
    checks.push({
      name: 'TMDB Free API',
      kind: 'tmdb',
      ok: true,
      latencyMs: 0,
      itemCount: 0,
      detail: 'Optional · Using built-in high-res cinema poster plates',
    });
  }

  // 4. AI Brains Check (Groq + Gemini)
  checks.push({
    name: 'Gemini Free Tier (Server SDK)',
    kind: 'ai',
    ok: Boolean(process.env.GEMINI_API_KEY?.trim()),
    latencyMs: 0,
    itemCount: process.env.GEMINI_API_KEY?.trim() ? 1 : 0,
    detail: process.env.GEMINI_API_KEY?.trim()
      ? 'GEMINI_API_KEY configured on server'
      : 'Missing GEMINI_API_KEY in Secrets',
  });
  checks.push({
    name: 'Groq Free Tier (Llama 3.3 70B)',
    kind: 'ai',
    ok: Boolean(process.env.GROQ_API_KEY?.trim()),
    latencyMs: 0,
    itemCount: process.env.GROQ_API_KEY?.trim() ? 1 : 0,
    detail: process.env.GROQ_API_KEY?.trim()
      ? 'Primary Groq Free Tier active'
      : 'Optional · Falling back to Gemini Free Tier',
  });

  // 5. Every Watched Public Telegram Channel (t.me/s/<handle>)
  const channelResults = await Promise.all(
    state.competitorHandles.map(async (handle) => {
      const start = Date.now();
      const v = await verifyPublicTelegramChannel(handle);
      return {
        name: `Public Channel · @${handle}`,
        kind: 'telegram_channel' as const,
        ok: v.ok,
        latencyMs: Date.now() - start,
        itemCount: v.postCount || 0,
        detail: v.ok
          ? `${v.title} · ${v.postCount} live posts readable`
          : v.error || 'Not readable via t.me/s/',
      };
    })
  );

  return [...checks, ...channelResults];
}

async function generateHinglishExecutiveAudit(report: Omit<FullMonitorReport, 'executiveSummary' | 'summaryEngine'>): Promise<{ text: string; engine: string }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const compactFacts = {
    botAccount: report.botAccount,
    channel: {
      configured: report.channel.configured,
      target: report.channel.target,
      ok: report.channel.ok,
      title: report.channel.title,
      memberCount: report.channel.memberCount,
      botStatus: report.channel.botStatus,
      canPostMessages: report.channel.canPostMessages,
      recentPostsCount: report.channel.recentPostsCount,
      avgViews: report.channel.avgViews,
      topViews: report.channel.topViews,
      error: report.channel.error,
    },
    group: {
      configured: report.group.configured,
      target: report.group.target,
      ok: report.group.ok,
      title: report.group.title,
      memberCount: report.group.memberCount,
      adminCount: report.group.adminCount,
      botStatus: report.group.botStatus,
      canDeleteMessages: report.group.canDeleteMessages,
      privacyDisabledForBot: report.group.privacyDisabledForBot,
      error: report.group.error,
    },
    adminPm: report.adminPm,
    operations: report.operations,
    issues: report.issues,
    feedHealth: report.feedChecks.map((f) => ({ name: f.name, ok: f.ok, items: f.itemCount })),
  };

  const fallbackText =
    report.issues.length === 0
      ? `Sab systems clean hain Boss! Channel (${report.channel.title || report.channel.target}) aur Group (${report.group.title || report.group.target}) dono live connected hain, aur 24/7 Scout feeds smoothly chal rahe hain.`
      : `Audit complete. ${report.issues.length} action item(s) mile hain: ${report.issues
          .map((i) => `[${i.area}] ${i.message}`)
          .join(' | ')}`;

  if (!apiKey) {
    return { text: fallbackText, engine: 'Deterministic Audit' };
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const res = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: `Analyze this REAL live Telegram Channel, Group & Bot Account diagnostic report and write a crisp, honest 4-bullet Hinglish Boss Summary.
Never invent numbers — only cite the exact numbers and booleans in the JSON below.
Highlight:
1. Channel & Group live health (exact member/subscriber counts & recent views if present)
2. Bot account & permission check (explicitly flag if Group Privacy is ON or any admin permission is missing)
3. Scout & watched public channels health
4. Next 1-2 exact fixes or growth steps for the Boss.
Keep it under 150 words, plain text with clean bullets (no heavy markdown).

JSON DATA:
${JSON.stringify(compactFacts)}`,
      config: {
        systemInstruction:
          'You are FlimfyBox Chief Editor reporting a strictly factual, real-data diagnostic report in natural Hinglish.',
      },
    });
    const text = (res.text ?? '').trim();
    return { text: text || fallbackText, engine: 'Gemini Free Tier' };
  } catch {
    return { text: fallbackText, engine: 'Deterministic Audit' };
  }
}

export function formatReportForTelegramPm(report: FullMonitorReport): string {
  const lines: string[] = [
    `FlimfyBox Full Real Test Report`,
    `Generated: ${new Date(report.generatedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST (${report.durationMs}ms)`,
    ``,
    `1. BOT ACCOUNT`,
    report.botAccount.ok
      ? `• @${report.botAccount.username} (ID: ${report.botAccount.id})\n• Group Privacy OFF: ${report.botAccount.canReadAllGroupMessages ? 'YES (Can read group msgs)' : 'NO — Disable /setprivacy in @BotFather'}`
      : `• Status: ${report.botAccount.error || 'Not configured'}`,
    ``,
    `2. CHANNEL (${report.channel.username ? `@${report.channel.username} · ${report.channel.target}` : report.channel.target})`,
    report.channel.ok
      ? `• Title: ${report.channel.title}\n• Subscribers: ${report.channel.memberCount ?? 'N/A'}\n• Bot Role: ${report.channel.botStatus || 'unknown'} | Post Permission: ${report.channel.canPostMessages ? 'YES' : 'NO'}\n• Recent Public Posts (${report.channel.publicPreviewUrl || 't.me/s/'}): ${report.channel.recentPostsCount} | Avg Views: ${report.channel.avgViews} | Top Views: ${report.channel.topViews}`
      : `• Status: ${report.channel.error || 'Not connected'}`,
    ``,
    `3. GROUP (${report.group.target})`,
    report.group.ok
      ? `• Title: ${report.group.title}\n• Members: ${report.group.memberCount ?? 'N/A'} | Admins: ${report.group.adminCount ?? 'N/A'}\n• Bot Role: ${report.group.botStatus || 'unknown'} | Spam Delete Perm: ${report.group.canDeleteMessages ? 'YES' : 'NO'}`
      : `• Status: ${report.group.error || 'Not connected'}`,
    ``,
    `4. OPERATIONS & FEEDS`,
    `• Mode: ${report.operations.mode === 'autopilot' ? 'Full Autopilot' : '1-Tap Admin PM Approval'}`,
    `• Pending: ${report.operations.pendingDrafts} | Published: ${report.operations.publishedDrafts} | Spam Blocked: ${report.operations.spamBlockedCount}`,
    `• Healthy Feeds: ${report.feedChecks.filter((f) => f.ok).length}/${report.feedChecks.length}`,
  ];

  if (report.issues.length > 0) {
    lines.push('', 'ISSUES FOUND:');
    for (const issue of report.issues) {
      lines.push(`• [${issue.severity.toUpperCase()} · ${issue.area}] ${issue.message}`);
    }
  }

  lines.push('', 'BOSS SUMMARY:', report.executiveSummary);
  return lines.join('\n').slice(0, 4096);
}

export async function runFullRealMonitorReport(
  state: WorkspaceState,
  options?: { sendToAdminPm?: boolean }
): Promise<FullMonitorReport> {
  const startedAt = Date.now();
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
  const channelTarget = process.env.TELEGRAM_CHANNEL_ID?.trim() || state.channelHandle;
  const groupTarget = process.env.TELEGRAM_GROUP_ID?.trim() || '';
  const adminTarget = process.env.TELEGRAM_ADMIN_ID?.trim() || '';

  const issues: FullMonitorReport['issues'] = [];

  // 1. Bot Account Audit (getMe)
  const botAccount: FullMonitorReport['botAccount'] = {
    configured: Boolean(token),
    ok: false,
  };

  if (!token) {
    botAccount.error = 'TELEGRAM_BOT_TOKEN is not set in server Secrets (.env).';
    issues.push({
      severity: 'critical',
      area: 'Bot Account',
      message: 'Set TELEGRAM_BOT_TOKEN in Settings > Secrets to inspect live Bot, Channel, and Group data.',
    });
  } else {
    try {
      const me = await callTelegramApi<{
        id: number;
        first_name: string;
        username?: string;
        can_join_groups?: boolean;
        can_read_all_group_messages?: boolean;
        supports_inline_queries?: boolean;
      }>(token, 'getMe');
      if (me.ok && me.result) {
        botAccount.ok = true;
        botAccount.id = me.result.id;
        botAccount.firstName = me.result.first_name;
        botAccount.username = me.result.username;
        botAccount.canJoinGroups = me.result.can_join_groups;
        botAccount.canReadAllGroupMessages = me.result.can_read_all_group_messages;
        botAccount.supportsInlineQueries = me.result.supports_inline_queries;

        if (me.result.can_read_all_group_messages === false) {
          issues.push({
            severity: 'warning',
            area: 'Group Privacy',
            message:
              'BotFather Group Privacy is currently ON. Send /setprivacy -> Disable in @BotFather so Movie-Dost can read all group messages.',
          });
        }
      } else {
        botAccount.error = me.description || 'Invalid TELEGRAM_BOT_TOKEN.';
        issues.push({
          severity: 'critical',
          area: 'Bot Account',
          message: `Telegram getMe failed: ${botAccount.error}`,
        });
      }
    } catch (err) {
      botAccount.error = err instanceof Error ? err.message : 'Telegram API unreachable.';
      issues.push({
        severity: 'critical',
        area: 'Bot Account',
        message: botAccount.error,
      });
    }
  }

  // 2. Channel Audit (Bot API + Public t.me/s/ recent posts & real views)
  const channel: FullMonitorReport['channel'] = {
    configured: Boolean(process.env.TELEGRAM_CHANNEL_ID?.trim()),
    target: channelTarget,
    ok: false,
    recentPostsCount: 0,
    avgViews: 0,
    topViews: 0,
    recentPosts: [],
  };

  if (token && botAccount.ok && process.env.TELEGRAM_CHANNEL_ID?.trim()) {
    try {
      const [chatRes, countRes, memberRes] = await Promise.all([
        callTelegramApi<{
          id: number;
          title?: string;
          username?: string;
          active_usernames?: string[];
          description?: string;
          has_protected_content?: boolean;
        }>(token, 'getChat', { chat_id: channelTarget }),
        callTelegramApi<number>(token, 'getChatMemberCount', { chat_id: channelTarget }),
        botAccount.id
          ? callTelegramApi<{
              status: string;
              can_post_messages?: boolean;
              can_edit_messages?: boolean;
              can_delete_messages?: boolean;
            }>(token, 'getChatMember', { chat_id: channelTarget, user_id: botAccount.id })
          : Promise.resolve({ ok: false, result: undefined }),
      ]);

      if (chatRes.ok && chatRes.result) {
        channel.ok = true;
        channel.id = chatRes.result.id;
        channel.title = chatRes.result.title;
        channel.username = chatRes.result.username || chatRes.result.active_usernames?.[0];
        channel.description = chatRes.result.description;
        channel.hasProtectedContent = Boolean(chatRes.result.has_protected_content);
        if (countRes.ok && typeof countRes.result === 'number') {
          channel.memberCount = countRes.result;
        }
        if (memberRes.ok && memberRes.result) {
          channel.botStatus = memberRes.result.status;
          channel.canPostMessages = Boolean(memberRes.result.can_post_messages);
          channel.canEditMessages = Boolean(memberRes.result.can_edit_messages);
          channel.canDeleteMessages = Boolean(memberRes.result.can_delete_messages);

          if (memberRes.result.status !== 'administrator' || !memberRes.result.can_post_messages) {
            issues.push({
              severity: 'critical',
              area: 'Channel Permissions',
              message: `Bot is "${memberRes.result.status}" in ${channel.username ? `@${channel.username}` : channelTarget} without Post Messages permission. Promote bot to Channel Admin.`,
            });
          }
        }
      } else {
        channel.error = chatRes.description || 'Could not inspect channel via Telegram Bot API.';
        issues.push({
          severity: 'critical',
          area: 'Channel',
          message: `Channel check failed for ${channelTarget}: ${channel.error}`,
        });
      }
    } catch (err) {
      channel.error = err instanceof Error ? err.message : 'Channel check error.';
    }
  } else if (!process.env.TELEGRAM_CHANNEL_ID?.trim()) {
    channel.error = 'TELEGRAM_CHANNEL_ID not set in server Secrets (.env).';
    issues.push({
      severity: 'warning',
      area: 'Channel',
      message: 'Set TELEGRAM_CHANNEL_ID in Settings > Secrets to audit live subscribers & admin permissions.',
    });
  }

  // Strictly fetch https://t.me/s/<username> using the resolved chat.username from Telegram getChat
  // (never pass a numeric -100... TELEGRAM_CHANNEL_ID to t.me/s/)
  const resolvedPublicHandle =
    channel.username ||
    extractPublicTelegramHandle(channelTarget).handle ||
    '';

  if (resolvedPublicHandle) {
    const preview = await fetchPublicChannelRecentPosts(
      resolvedPublicHandle,
      channel.hasProtectedContent
    );
    channel.publicPreviewHandle = preview.checkedHandle || resolvedPublicHandle;
    channel.publicPreviewUrl = preview.previewUrl || `https://t.me/s/${resolvedPublicHandle}`;
    channel.publicPreviewNote = preview.note;
    if (preview.posts.length > 0) {
      channel.recentPosts = preview.posts;
      channel.recentPostsCount = preview.posts.length;
      const totalViews = preview.posts.reduce((sum, p) => sum + p.viewsNumber, 0);
      channel.avgViews = Math.round(totalViews / preview.posts.length);
      channel.topViews = Math.max(...preview.posts.map((p) => p.viewsNumber));
    }
  } else {
    channel.publicPreviewNote =
      'Channel does not have a public @username resolved from Telegram getChat, so public t.me/s/ web preview posts cannot be fetched.';
  }

  // 3. Group Audit (getChat + getChatMemberCount + getChatMember + getChatAdministrators)
  const group: FullMonitorReport['group'] = {
    configured: Boolean(groupTarget),
    target: groupTarget || 'Not configured',
    ok: false,
    privacyDisabledForBot: botAccount.canReadAllGroupMessages,
  };

  if (token && botAccount.ok && groupTarget) {
    try {
      const [chatRes, countRes, adminsRes, memberRes] = await Promise.all([
        callTelegramApi<{
          id: number;
          title?: string;
          username?: string;
          type?: string;
          description?: string;
        }>(token, 'getChat', { chat_id: groupTarget }),
        callTelegramApi<number>(token, 'getChatMemberCount', { chat_id: groupTarget }),
        callTelegramApi<unknown[]>(token, 'getChatAdministrators', { chat_id: groupTarget }),
        botAccount.id
          ? callTelegramApi<{
              status: string;
              can_delete_messages?: boolean;
              can_restrict_members?: boolean;
              can_pin_messages?: boolean;
            }>(token, 'getChatMember', { chat_id: groupTarget, user_id: botAccount.id })
          : Promise.resolve({ ok: false, result: undefined }),
      ]);

      if (chatRes.ok && chatRes.result) {
        group.ok = true;
        group.id = chatRes.result.id;
        group.title = chatRes.result.title;
        group.username = chatRes.result.username;
        group.chatType = chatRes.result.type;
        group.description = chatRes.result.description;
        if (countRes.ok && typeof countRes.result === 'number') {
          group.memberCount = countRes.result;
        }
        if (adminsRes.ok && Array.isArray(adminsRes.result)) {
          group.adminCount = adminsRes.result.length;
        }
        if (memberRes.ok && memberRes.result) {
          group.botStatus = memberRes.result.status;
          group.canDeleteMessages = Boolean(memberRes.result.can_delete_messages);
          group.canRestrictMembers = Boolean(memberRes.result.can_restrict_members);
          group.canPinMessages = Boolean(memberRes.result.can_pin_messages);

          if (!memberRes.result.can_delete_messages) {
            issues.push({
              severity: 'warning',
              area: 'Group Spam Shield',
              message:
                'Bot lacks Delete Messages permission in your Group. Make bot Group Admin so local spam link deletion works.',
            });
          }
        }
      } else {
        group.error = chatRes.description || 'Could not inspect group via Telegram Bot API.';
        issues.push({
          severity: 'critical',
          area: 'Group',
          message: `Group check failed for ${groupTarget}: ${group.error}`,
        });
      }
    } catch (err) {
      group.error = err instanceof Error ? err.message : 'Group check error.';
    }
  } else if (!groupTarget) {
    group.error = 'TELEGRAM_GROUP_ID not set in server Secrets (.env).';
    issues.push({
      severity: 'warning',
      area: 'Group',
      message: 'Set TELEGRAM_GROUP_ID in Settings > Secrets to audit live group member count & spam shield permissions.',
    });
  }

  // 4. Admin PM Audit (getChat on TELEGRAM_ADMIN_ID)
  const adminPm: FullMonitorReport['adminPm'] = {
    configured: Boolean(adminTarget),
    target: adminTarget || 'Not configured',
    ok: false,
  };

  if (token && botAccount.ok && adminTarget) {
    try {
      const adminChat = await callTelegramApi<{
        id: number;
        first_name?: string;
        last_name?: string;
        username?: string;
      }>(token, 'getChat', { chat_id: adminTarget });
      if (adminChat.ok && adminChat.result) {
        adminPm.ok = true;
        adminPm.id = adminChat.result.id;
        adminPm.name = [adminChat.result.first_name, adminChat.result.last_name]
          .filter(Boolean)
          .join(' ');
        adminPm.username = adminChat.result.username;
      } else {
        adminPm.error =
          adminChat.description ||
          'Admin PM not reachable yet — open your bot on Telegram and tap /start once.';
        issues.push({
          severity: 'warning',
          area: 'Admin PM',
          message: adminPm.error,
        });
      }
    } catch (err) {
      adminPm.error = err instanceof Error ? err.message : 'Admin PM check failed.';
    }
  } else if (!adminTarget) {
    adminPm.error = 'TELEGRAM_ADMIN_ID not set in server Secrets (.env).';
    issues.push({
      severity: 'warning',
      area: 'Admin PM',
      message: 'Set TELEGRAM_ADMIN_ID in Settings > Secrets to receive 1-Tap Approval previews & Daily Boss Briefs.',
    });
  }

  // 5. External Feeds + Watched Public Channels Health
  const feedChecks = await checkExternalFeeds(state);
  for (const fc of feedChecks) {
    if (!fc.ok && fc.kind !== 'ai') {
      issues.push({
        severity: 'warning',
        area: fc.name,
        message: fc.detail,
      });
    }
  }

  const operations: FullMonitorReport['operations'] = {
    mode: state.mode,
    pendingDrafts: state.queue.filter((d) => d.status === 'pending').length,
    publishedDrafts: state.queue.filter((d) => d.status === 'published').length,
    skippedDrafts: state.queue.filter((d) => d.status === 'skipped').length,
    activeScheduleSlots: state.schedule.filter((s) => s.enabled).length,
    totalScheduleSlots: state.schedule.length,
    watchedChannelsCount: state.competitorHandles.length,
    spamBlockedCount: state.spamBlockedCount,
    aiCallsSavedCount: state.aiCallsSavedCount,
    scoutIntervalHours: state.scoutIntervalHours,
  };

  const baseReport = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    botAccount,
    channel,
    group,
    adminPm,
    operations,
    feedChecks,
    issues,
  };

  const summary = await generateHinglishExecutiveAudit(baseReport);
  const fullReport: FullMonitorReport = {
    ...baseReport,
    durationMs: Date.now() - startedAt,
    executiveSummary: summary.text,
    summaryEngine: summary.engine,
  };

  // Optional: Deliver full report straight to Admin PM on Telegram
  if (options?.sendToAdminPm && token && adminTarget) {
    try {
      const sendRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: adminTarget,
          text: formatReportForTelegramPm(fullReport),
        }),
        signal: AbortSignal.timeout(12000),
      });
      fullReport.adminPm.pmTestSent = sendRes.ok;
    } catch {
      fullReport.adminPm.pmTestSent = false;
    }
  }

  return fullReport;
}
