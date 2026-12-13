import { useState } from 'react';
import {
  Play,
  Send,
  Copy,
  Check,
  Download,
  ExternalLink,
  AlertTriangle,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import type { FullMonitorReport, IntegrationStatus } from '../types';

interface MonitorViewProps {
  report: FullMonitorReport | null | undefined;
  integrations: IntegrationStatus;
  running: boolean;
  onRunTest: (sendToAdminPm: boolean) => Promise<void>;
}

function StatusLabel({ ok, yesText = 'OK', noText = 'Action Needed' }: { ok?: boolean; yesText?: string; noText?: string }) {
  return ok ? (
    <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
      {yesText}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 font-medium text-rose-600">
      <XCircle className="h-3.5 w-3.5 shrink-0" />
      {noText}
    </span>
  );
}

function buildPlainTextReport(report: FullMonitorReport): string {
  const lines = [
    `FLIMFYBOX FULL REAL ACCOUNT, CHANNEL & GROUP REPORT`,
    `Generated: ${new Date(report.generatedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST (${report.durationMs} ms)`,
    ``,
    `--- EXECUTIVE SUMMARY (${report.summaryEngine || 'Audit'}) ---`,
    report.executiveSummary,
    ``,
    `--- 1. BOT ACCOUNT ---`,
    report.botAccount.ok
      ? `Bot: ${report.botAccount.firstName} (@${report.botAccount.username}, ID: ${report.botAccount.id}) | Group Privacy OFF: ${report.botAccount.canReadAllGroupMessages ? 'YES' : 'NO'}`
      : `Error: ${report.botAccount.error || 'Not configured'}`,
    ``,
    `--- 2. CHANNEL (${report.channel.target}) ---`,
    report.channel.ok
      ? `Title: ${report.channel.title} | Subscribers: ${report.channel.memberCount ?? 'N/A'} | Bot Role: ${report.channel.botStatus} | Post Perm: ${report.channel.canPostMessages ? 'YES' : 'NO'} | Edit Perm: ${report.channel.canEditMessages ? 'YES' : 'NO'} | Delete Perm: ${report.channel.canDeleteMessages ? 'YES' : 'NO'}`
      : `Status: ${report.channel.error || 'Not connected'}`,
    `Recent Public Posts: ${report.channel.recentPostsCount} | Avg Views: ${report.channel.avgViews} | Top Views: ${report.channel.topViews}`,
    ``,
    `--- 3. GROUP (${report.group.target}) ---`,
    report.group.ok
      ? `Title: ${report.group.title} (${report.group.chatType}) | Members: ${report.group.memberCount ?? 'N/A'} | Admins: ${report.group.adminCount ?? 'N/A'} | Bot Role: ${report.group.botStatus} | Delete Spam Perm: ${report.group.canDeleteMessages ? 'YES' : 'NO'} | Group Privacy OFF: ${report.group.privacyDisabledForBot ? 'YES' : 'NO'}`
      : `Status: ${report.group.error || 'Not connected'}`,
    ``,
    `--- 4. ADMIN PM (${report.adminPm.target}) ---`,
    report.adminPm.ok
      ? `Admin: ${report.adminPm.name || 'Boss'} (${report.adminPm.username ? '@' + report.adminPm.username : 'no username'}, ID: ${report.adminPm.id})`
      : `Status: ${report.adminPm.error || 'Not connected'}`,
    ``,
    `--- 5. OPERATIONS ---`,
    `Mode: ${report.operations.mode} | Pending: ${report.operations.pendingDrafts} | Published: ${report.operations.publishedDrafts} | Skipped: ${report.operations.skippedDrafts}`,
    `Schedule Slots Active: ${report.operations.activeScheduleSlots}/${report.operations.totalScheduleSlots} | Scout Interval: ${report.operations.scoutIntervalHours}h | Spam Blocked: ${report.operations.spamBlockedCount} | AI Calls Saved: ${report.operations.aiCallsSavedCount}`,
    ``,
    `--- 6. LIVE FEEDS & WATCHED CHANNELS ---`,
    ...report.feedChecks.map(
      (f) => `[${f.ok ? 'OK' : 'FAIL'}] ${f.name}: ${f.detail} (${f.latencyMs}ms)`
    ),
  ];

  if (report.channel.recentPosts.length > 0) {
    lines.push('', '--- 7. RECENT LIVE CHANNEL POSTS ---');
    for (const post of report.channel.recentPosts) {
      lines.push(`• [${post.views} views] ${post.text} (${post.url})`);
    }
  }

  if (report.issues.length > 0) {
    lines.push('', '--- ISSUES & ACTION ITEMS ---');
    for (const issue of report.issues) {
      lines.push(`• [${issue.severity.toUpperCase()} · ${issue.area}] ${issue.message}`);
    }
  }

  return lines.join('\n');
}

export function MonitorView({ report, integrations, running, onRunTest }: MonitorViewProps) {
  const [copied, setCopied] = useState(false);

  const handleCopyText = async () => {
    if (!report) return;
    await navigator.clipboard.writeText(buildPlainTextReport(report));
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadJson = () => {
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flimfybox-real-report-${new Date(report.generatedAt).toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const healthyFeeds = report ? report.feedChecks.filter((f) => f.ok).length : 0;

  return (
    <div className="space-y-8">
      {/* Header & On-Demand Test Run Bar */}
      <section className="flex flex-col gap-4 border-b border-zinc-200 pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
            Channel, Group &amp; Account Monitor
          </h2>
          <p className="mt-1 text-sm text-zinc-600">
            Run a live end-to-end diagnostic anytime to inspect real Telegram subscribers, group members, bot permissions, Group Privacy status, recent post views, and all 24/7 Scout feeds.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={running}
            onClick={() => onRunTest(false)}
            className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="h-3.5 w-3.5" />
            {running ? 'Running Live Audit...' : 'Run Full Test Report'}
          </button>

          {integrations.telegramConfigured && (
            <button
              type="button"
              disabled={running}
              onClick={() => onRunTest(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-950 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" />
              Test &amp; Send to Admin PM
            </button>
          )}

          {report && (
            <>
              <button
                type="button"
                onClick={handleCopyText}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied' : 'Copy Report'}
              </button>
              <button
                type="button"
                onClick={handleDownloadJson}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                Export JSON
              </button>
            </>
          )}
        </div>
      </section>

      {!report ? (
        <div className="rounded-xl border border-zinc-200 bg-white p-12 text-center">
          <p className="text-base font-semibold text-zinc-950">
            No live audit report run yet
          </p>
          <p className="mx-auto mt-1.5 max-w-lg text-sm text-zinc-500">
            Click <strong>Run Full Test Report</strong> to query your real Telegram Bot account, Channel subscribers &amp; recent post views, Group member count &amp; spam-delete permissions, Admin PM reachability, and every RSS/YouTube/public Telegram Scout source live.
          </p>
          <button
            type="button"
            disabled={running}
            onClick={() => onRunTest(false)}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-60 cursor-pointer"
          >
            <Play className="h-4 w-4" />
            {running ? 'Running Live Test...' : 'Run Full Test Report Now'}
          </button>
        </div>
      ) : (
        <div className="space-y-8">
          {/* Top Real-Data KPI Strip */}
          <section className="grid grid-cols-2 divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="p-5">
              <p className="text-xs font-medium text-zinc-500">Channel Subscribers</p>
              <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
                {report.channel.ok && typeof report.channel.memberCount === 'number'
                  ? report.channel.memberCount.toLocaleString()
                  : '—'}
              </p>
              <p className="mt-1 text-xs text-zinc-500 truncate">
                {report.channel.title || report.channel.target}
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs font-medium text-zinc-500">Group Members</p>
              <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
                {report.group.ok && typeof report.group.memberCount === 'number'
                  ? report.group.memberCount.toLocaleString()
                  : '—'}
              </p>
              <p className="mt-1 text-xs text-zinc-500 truncate">
                {report.group.title || report.group.target}
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs font-medium text-zinc-500">Avg Recent Post Views</p>
              <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
                {report.channel.recentPostsCount > 0
                  ? report.channel.avgViews.toLocaleString()
                  : '—'}
              </p>
              <p className="mt-1 text-xs text-zinc-500">
                Top post: <span className="font-mono tabular-nums">{report.channel.topViews.toLocaleString()}</span> · {report.channel.recentPostsCount} posts
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs font-medium text-zinc-500">Healthy Feeds &amp; Channels</p>
              <p className="mt-1.5 font-mono text-2xl font-semibold text-zinc-950 tabular-nums">
                {healthyFeeds}/{report.feedChecks.length}
              </p>
              <p className="mt-1 text-xs text-zinc-500">
                Audit completed in <span className="font-mono tabular-nums">{report.durationMs}ms</span>
              </p>
            </div>
          </section>

          {/* Boss Executive Audit + Issues Found */}
          <section className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            <div className="rounded-xl border border-zinc-200 bg-white p-6 xl:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 pb-3">
                <h3 className="text-base font-semibold text-zinc-950">
                  Executive Boss Audit Summary
                </h3>
                <div className="flex items-center gap-2 text-xs text-zinc-500">
                  <span>{report.summaryEngine || 'Live Audit'}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {new Date(report.generatedAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
              </div>
              <p className="mt-4 whitespace-pre-line text-sm leading-relaxed text-zinc-700">
                {report.executiveSummary}
              </p>
            </div>

            <div className="rounded-xl border border-zinc-200 bg-white p-6 xl:col-span-5">
              <div className="flex items-center justify-between border-b border-zinc-100 pb-3">
                <h3 className="text-base font-semibold text-zinc-950">
                  Action Items &amp; Blockers
                </h3>
                <span className="font-mono text-xs text-zinc-500 tabular-nums">
                  {report.issues.length} found
                </span>
              </div>

              {report.issues.length === 0 ? (
                <div className="mt-4 flex items-start gap-2.5 text-sm text-emerald-800">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 text-emerald-600 shrink-0" />
                  <p>
                    All checks passed. Bot account, Channel permissions, Group Privacy, Admin PM, and live Scout feeds are healthy.
                  </p>
                </div>
              ) : (
                <ul className="mt-4 divide-y divide-zinc-100">
                  {report.issues.map((issue, idx) => (
                    <li key={idx} className="flex items-start gap-2.5 py-2.5 first:pt-0 last:pb-0 text-xs">
                      <AlertTriangle
                        className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                          issue.severity === 'critical' ? 'text-rose-600' : 'text-amber-600'
                        }`}
                      />
                      <div>
                        <span
                          className={`font-semibold ${
                            issue.severity === 'critical' ? 'text-rose-700' : 'text-amber-800'
                          }`}
                        >
                          {issue.area}
                        </span>
                        <p className="mt-0.5 text-zinc-600 leading-relaxed">{issue.message}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* Complete 4-Part Telegram Account / Channel / Group / Admin PM Diagnostics */}
          <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* 1. Bot Account */}
            <div className="rounded-xl border border-zinc-200 bg-white p-6">
              <div className="flex items-center justify-between border-b border-zinc-100 pb-3">
                <h3 className="text-base font-semibold text-zinc-950">01. Bot Account Audit</h3>
                <StatusLabel ok={report.botAccount.ok} yesText="Authenticated" noText="Not Connected" />
              </div>
              {report.botAccount.ok ? (
                <dl className="mt-3 divide-y divide-zinc-100 text-xs">
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Bot Name &amp; Username</dt>
                    <dd className="font-medium text-zinc-950">
                      {report.botAccount.firstName} (<span className="font-mono">@{report.botAccount.username}</span>)
                    </dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Bot Numeric ID</dt>
                    <dd className="font-mono text-zinc-900 tabular-nums">{report.botAccount.id}</dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Can Join Groups</dt>
                    <dd><StatusLabel ok={report.botAccount.canJoinGroups} yesText="Enabled" noText="Disabled" /></dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Group Privacy OFF (Reads All Group Messages)</dt>
                    <dd>
                      <StatusLabel
                        ok={report.botAccount.canReadAllGroupMessages}
                        yesText="Privacy OFF (Ready)"
                        noText="Privacy ON (Disable in BotFather)"
                      />
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="mt-4 text-xs text-rose-600">{report.botAccount.error}</p>
              )}
            </div>

            {/* 2. Admin PM */}
            <div className="rounded-xl border border-zinc-200 bg-white p-6">
              <div className="flex items-center justify-between border-b border-zinc-100 pb-3">
                <h3 className="text-base font-semibold text-zinc-950">02. Admin PM &amp; Boss Operations</h3>
                <StatusLabel ok={report.adminPm.ok} yesText="PM Reachable" noText="Needs Setup" />
              </div>
              <dl className="mt-3 divide-y divide-zinc-100 text-xs">
                <div className="flex justify-between py-2.5">
                  <dt className="text-zinc-500">Admin Account</dt>
                  <dd className="font-medium text-zinc-950">
                    {report.adminPm.ok
                      ? `${report.adminPm.name || 'Admin'} ${report.adminPm.username ? `(@${report.adminPm.username})` : ''}`
                      : report.adminPm.error || report.adminPm.target}
                  </dd>
                </div>
                <div className="flex justify-between py-2.5">
                  <dt className="text-zinc-500">Publishing Safety Mode</dt>
                  <dd className="font-medium text-zinc-950">
                    {report.operations.mode === 'autopilot'
                      ? 'Full Autopilot'
                      : '1-Tap Admin PM Approval (Safe Default)'}
                  </dd>
                </div>
                <div className="flex justify-between py-2.5">
                  <dt className="text-zinc-500">Queue Breakdown</dt>
                  <dd className="font-mono text-zinc-900 tabular-nums">
                    Pending {report.operations.pendingDrafts} · Published {report.operations.publishedDrafts} · Skipped {report.operations.skippedDrafts}
                  </dd>
                </div>
                <div className="flex justify-between py-2.5">
                  <dt className="text-zinc-500">Schedule &amp; Quota Efficiency</dt>
                  <dd className="font-mono text-zinc-900 tabular-nums">
                    {report.operations.activeScheduleSlots}/{report.operations.totalScheduleSlots} slots · {report.operations.spamBlockedCount} spam blocked · {report.operations.aiCallsSavedCount} AI calls saved
                  </dd>
                </div>
              </dl>
            </div>

            {/* 3. Channel Deep Audit */}
            <div className="rounded-xl border border-zinc-200 bg-white p-6">
              <div className="flex items-center justify-between border-b border-zinc-100 pb-3">
                <h3 className="text-base font-semibold text-zinc-950">03. Your Channel Deep Audit</h3>
                <StatusLabel ok={report.channel.ok} yesText="Connected" noText="Check Secret" />
              </div>
              {report.channel.ok ? (
                <dl className="mt-3 divide-y divide-zinc-100 text-xs">
                  <div className="flex justify-between gap-4 py-2.5">
                    <dt className="text-zinc-500">Channel Title &amp; Handle</dt>
                    <dd className="font-medium text-zinc-950 text-right">
                      {report.channel.title} {report.channel.username ? `(@${report.channel.username})` : ''}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Numeric Channel ID</dt>
                    <dd className="font-mono text-zinc-900 tabular-nums">{report.channel.id}</dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Live Subscriber Count</dt>
                    <dd className="font-mono font-semibold text-zinc-950 tabular-nums">
                      {report.channel.memberCount?.toLocaleString() ?? 'N/A'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Bot Role in Channel</dt>
                    <dd className="font-mono capitalize text-zinc-900">{report.channel.botStatus || 'unknown'}</dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Can Post Photos &amp; Polls</dt>
                    <dd><StatusLabel ok={report.channel.canPostMessages} yesText="Allowed" noText="Missing Admin Perm" /></dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Can Edit / Delete Posts</dt>
                    <dd className="font-mono text-zinc-700">
                      Edit: {report.channel.canEditMessages ? 'Yes' : 'No'} · Delete: {report.channel.canDeleteMessages ? 'Yes' : 'No'}
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="mt-4 text-xs text-rose-600">{report.channel.error}</p>
              )}
            </div>

            {/* 4. Group Deep Audit */}
            <div className="rounded-xl border border-zinc-200 bg-white p-6">
              <div className="flex items-center justify-between border-b border-zinc-100 pb-3">
                <h3 className="text-base font-semibold text-zinc-950">04. Your Group &amp; Movie-Dost Audit</h3>
                <StatusLabel ok={report.group.ok} yesText="Connected" noText="Check Secret" />
              </div>
              {report.group.ok ? (
                <dl className="mt-3 divide-y divide-zinc-100 text-xs">
                  <div className="flex justify-between gap-4 py-2.5">
                    <dt className="text-zinc-500">Group Title &amp; Type</dt>
                    <dd className="font-medium text-zinc-950 text-right">
                      {report.group.title} ({report.group.chatType})
                    </dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Numeric Group ID</dt>
                    <dd className="font-mono text-zinc-900 tabular-nums">{report.group.id}</dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Live Member / Admin Count</dt>
                    <dd className="font-mono font-semibold text-zinc-950 tabular-nums">
                      {report.group.memberCount?.toLocaleString() ?? 'N/A'} members · {report.group.adminCount ?? 'N/A'} admins
                    </dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Bot Role in Group</dt>
                    <dd className="font-mono capitalize text-zinc-900">{report.group.botStatus || 'unknown'}</dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Spam Auto-Delete Permission</dt>
                    <dd><StatusLabel ok={report.group.canDeleteMessages} yesText="Active" noText="Promote Bot to Admin" /></dd>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <dt className="text-zinc-500">Movie-Dost Full Group Read</dt>
                    <dd>
                      <StatusLabel
                        ok={report.group.privacyDisabledForBot}
                        yesText="Reads All Messages"
                        noText="Privacy Mode Blocking"
                      />
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="mt-4 text-xs text-rose-600">{report.group.error}</p>
              )}
            </div>
          </section>

          {/* 5. Recent Live Posts & Real Views from Your Channel */}
          <section className="rounded-xl border border-zinc-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-6 py-4">
              <div>
                <h3 className="text-base font-semibold text-zinc-950">
                  05. Recent Live Channel Posts &amp; Real Views
                </h3>
                <p className="mt-0.5 text-xs text-zinc-500">
                  Fetched from{' '}
                  <span className="font-mono">
                    {report.channel.publicPreviewUrl ||
                      (report.channel.username
                        ? `https://t.me/s/${report.channel.username}`
                        : 'public t.me/s/ preview')}
                  </span>{' '}
                  {report.channel.username ? (
                    <>
                      using resolved <span className="font-mono">@{report.channel.username}</span> from Telegram{' '}
                      <span className="font-mono">getChat</span>.
                    </>
                  ) : (
                    '(requires a public @username).'
                  )}
                </p>
              </div>
              <span className="font-mono text-xs text-zinc-500 tabular-nums">
                {report.channel.recentPostsCount} posts scanned
              </span>
            </div>

            {report.channel.recentPosts.length === 0 ? (
              <div className="px-6 py-8 text-xs text-zinc-500">
                {report.channel.publicPreviewNote ||
                  (report.channel.username
                    ? `Checked https://t.me/s/${report.channel.username} using resolved @${report.channel.username}, and no public web preview posts were returned.`
                    : `No public @username was returned by Telegram getChat for ${report.channel.target}. Private channels without a public @username do not have a t.me/s/ web preview.`)}
              </div>
            ) : (
              <div className="divide-y divide-zinc-100">
                {report.channel.recentPosts.map((post, idx) => (
                  <div
                    key={`${post.url}_${idx}`}
                    className="flex flex-col gap-2 px-6 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-zinc-900 line-clamp-2">{post.text}</p>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-zinc-500">
                        <span className="font-mono tabular-nums">
                          {post.publishedAt
                            ? new Date(post.publishedAt).toLocaleString('en-IN', {
                                dateStyle: 'medium',
                                timeStyle: 'short',
                              })
                            : 'Recent'}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-4 shrink-0">
                      <span className="font-mono text-xs font-semibold text-zinc-900 tabular-nums">
                        {post.views} views
                      </span>
                      <a
                        href={post.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 hover:underline whitespace-nowrap"
                      >
                        Open
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 6. All Live Scout Feeds, AI Stack & Watched Public Channels Health Table */}
          <section className="rounded-xl border border-zinc-200 bg-white overflow-hidden">
            <div className="border-b border-zinc-200 px-6 py-4">
              <h3 className="text-base font-semibold text-zinc-950">
                06. Live Scout Feeds, AI Stack &amp; Watched Channels Health
              </h3>
              <p className="mt-0.5 text-xs text-zinc-500">
                Real live probe results measured during this test run.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-zinc-200 bg-zinc-50 text-zinc-500">
                  <tr>
                    <th className="px-6 py-3 font-medium">Source / Engine</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium text-right">Items Read</th>
                    <th className="px-4 py-3 font-medium text-right">Latency</th>
                    <th className="px-6 py-3 font-medium">Live Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {report.feedChecks.map((fc) => (
                    <tr key={fc.name} className="hover:bg-zinc-50/60">
                      <td className="px-6 py-3 font-medium text-zinc-950 whitespace-nowrap">
                        {fc.name}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <StatusLabel ok={fc.ok} yesText="Healthy" noText="Failed" />
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-zinc-700 tabular-nums">
                        {fc.itemCount}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-zinc-500 tabular-nums">
                        {fc.latencyMs > 0 ? `${fc.latencyMs}ms` : '—'}
                      </td>
                      <td className="px-6 py-3 text-zinc-600">{fc.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
