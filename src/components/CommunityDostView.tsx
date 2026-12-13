import { useState } from 'react';
import { ExternalLink, Send, ShieldCheck, Trash2 } from 'lucide-react';
import type { DostChatMessage, DostConfig, DostDownloadButton } from '../types';

interface CommunityDostViewProps {
  config: DostConfig;
  spamBlockedCount: number;
  aiCallsSavedCount: number;
  onUpdateConfig: (next: DostConfig) => Promise<void>;
  onSendGroupMessage: (payload: {
    authorName: string;
    message: string;
    history: DostChatMessage[];
  }) => Promise<{
    action: 'spam_deleted' | 'skipped_to_save_quota' | 'replied';
    reply?: string;
    downloadButtons?: DostDownloadButton[];
    reason: string;
    engineUsed?: string;
  } | null>;
}

const QUICK_TESTS: Array<{ label: string; author: string; text: string }> = [
  {
    label: 'Ask about Avengers: Doomsday',
    author: 'Rohan',
    text: 'Bhai Avengers Doomsday ka special look kab aa raha hai? RDJ as Doom hype real hai kya?',
  },
  {
    label: 'Request thriller pick',
    author: 'Priya',
    text: 'Aaj raat ke liye koi mast mind-bending thriller movie suggest karo',
  },
  {
    label: 'Ask about Maharaja',
    author: 'Vikram',
    text: 'Bhai maharaja kaisi hai? FlimfyBox pe milegi kya?',
  },
  {
    label: 'Test raw search (no clash)',
    author: 'Aman',
    text: 'Pushpa 2',
  },
  {
    label: 'Test zero-cost spam filter',
    author: 'CryptoBot99',
    text: 'Join t.me/+freeAviatorSignal earn daily 100% profit guaranteed crypto!',
  },
];

export function CommunityDostView({
  config,
  spamBlockedCount,
  aiCallsSavedCount,
  onUpdateConfig,
  onSendGroupMessage,
}: CommunityDostViewProps) {
  const [authorName, setAuthorName] = useState('Aarav');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<DostChatMessage[]>([
    {
      id: 'welcome_1',
      sender: 'dost',
      authorName: 'FlimfyBox Movie-Dost',
      text: 'aur bhai log aaj kya dekhne ka scene hai, theatre ya FlimfyBox pe koi mast thriller?',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      meta: 'Live IST Fact-Check + FlimfyBox Catalog Aware',
    },
  ]);

  const dispatchMessage = async (author: string, text: string) => {
    if (!text.trim() || sending) return;
    const nowLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const memberMsg: DostChatMessage = {
      id: `m_${Date.now()}`,
      sender: 'member',
      authorName: author,
      text: text.trim(),
      timestamp: nowLabel,
    };

    const nextHistory = [...messages, memberMsg];
    setMessages(nextHistory);
    setInput('');
    setSending(true);

    try {
      const result = await onSendGroupMessage({
        authorName: author,
        message: text.trim(),
        history: nextHistory,
      });

      if (!result) return;

      if (result.action === 'spam_deleted') {
        setMessages((prev) => [
          ...prev.slice(0, -1),
          {
            id: `sys_${Date.now()}`,
            sender: 'system',
            authorName: 'Local Spam Guard',
            text: `Auto-deleted message from ${author} — ${result.reason}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          },
        ]);
      } else if (result.action === 'skipped_to_save_quota') {
        setMessages((prev) => [
          ...prev,
          {
            id: `sys_${Date.now()}`,
            sender: 'system',
            authorName: 'Quota Guard',
            text: result.reason,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          },
        ]);
      } else if (result.reply) {
        setMessages((prev) => [
          ...prev,
          {
            id: `d_${Date.now()}`,
            sender: 'dost',
            authorName: 'FlimfyBox Movie-Dost',
            text: result.reply!,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            meta: `${result.engineUsed || 'AI'} · ${result.reason}`,
            downloadButtons: result.downloadButtons,
          },
        ]);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-8">
      <section className="flex flex-col gap-2 border-b border-zinc-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
            Community Movie-Dost &amp; Spam Shield
          </h2>
          <p className="mt-1 text-sm text-zinc-600">
            Test your real-human Hinglish cinema group friend live. Spam links and dry small talk cost zero AI calls.
          </p>
        </div>

        <div className="flex items-center gap-4 text-xs text-zinc-500">
          <span>
            Spam Deleted:{' '}
            <strong className="font-mono font-semibold text-zinc-900 tabular-nums">
              {spamBlockedCount}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            AI Calls Saved:{' '}
            <strong className="font-mono font-semibold text-zinc-900 tabular-nums">
              {aiCallsSavedCount}
            </strong>
          </span>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
        {/* Live Group Chat Simulator */}
        <div className="flex flex-col rounded-xl border border-zinc-200 bg-white xl:col-span-8">
          <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5">
            <div>
              <p className="text-sm font-semibold text-zinc-950">FlimfyBox Cinema Adda (Group Simulator)</p>
              <p className="text-xs text-zinc-500">
                Raw 1-2 line Hinglish · Live IST + RSS fact-check · FlimfyBox catalog first
              </p>
            </div>
            <button
              type="button"
              onClick={() => setMessages(messages.slice(0, 1))}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 whitespace-nowrap cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear Chat
            </button>
          </div>

          {/* Quick Scenario Chips (Functional buttons) */}
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 bg-zinc-50/70 px-5 py-3">
            <span className="text-xs text-zinc-500">Quick tests:</span>
            {QUICK_TESTS.map((qt) => (
              <button
                key={qt.label}
                type="button"
                disabled={sending}
                onClick={() => dispatchMessage(qt.author, qt.text)}
                className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-950 whitespace-nowrap cursor-pointer"
              >
                {qt.label}
              </button>
            ))}
          </div>

          {/* Messages Stream */}
          <div className="min-h-[340px] max-h-[460px] flex-1 space-y-4 overflow-y-auto px-5 py-5">
            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex flex-col ${
                  m.sender === 'member'
                    ? 'items-end'
                    : m.sender === 'system'
                      ? 'items-center'
                      : 'items-start'
                }`}
              >
                {m.sender === 'system' ? (
                  <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-xs text-zinc-600">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                    <span>
                      <strong className="font-medium text-zinc-900">{m.authorName}:</strong> {m.text}
                    </span>
                  </div>
                ) : (
                  <div
                    className={`max-w-[85%] rounded-xl px-4 py-3 ${
                      m.sender === 'member'
                        ? 'bg-zinc-950 text-white'
                        : 'border border-zinc-200 bg-zinc-50 text-zinc-900'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-4 text-[11px]">
                      <span
                        className={`font-semibold ${
                          m.sender === 'member' ? 'text-zinc-300' : 'text-rose-600'
                        }`}
                      >
                        {m.authorName}
                      </span>
                      <span
                        className={`font-mono tabular-nums ${
                          m.sender === 'member' ? 'text-zinc-400' : 'text-zinc-400'
                        }`}
                      >
                        {m.timestamp}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-line text-sm leading-relaxed">{m.text}</p>
                    {m.downloadButtons && m.downloadButtons.length > 0 && (
                      <div className="mt-2.5 flex flex-col gap-1.5">
                        {m.downloadButtons.map((btn) => (
                          <a
                            key={`${m.id}_${btn.id}`}
                            href={btn.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={`${btn.title} — ${btn.url}`}
                            className="inline-flex items-center justify-center gap-2 rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:border-rose-400 hover:bg-rose-50 hover:text-rose-700"
                          >
                            <span className="truncate">{btn.label}</span>
                            <ExternalLink className="h-3 w-3 shrink-0 text-zinc-400" />
                          </a>
                        ))}
                      </div>
                    )}
                    {m.meta && (
                      <p className="mt-2 border-t border-zinc-200/70 pt-1.5 text-[11px] text-zinc-500">
                        {m.meta}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ))}

            {sending && (
              <div className="text-xs text-zinc-500">Movie-Dost is typing a Hinglish reply...</div>
            )}
          </div>

          {/* Input Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              dispatchMessage(authorName, input);
            }}
            className="flex flex-col gap-2.5 border-t border-zinc-200 p-4 sm:flex-row sm:items-center"
          >
            <input
              type="text"
              value={authorName}
              onChange={(e) => setAuthorName(e.target.value)}
              aria-label="Simulated group member name"
              className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-900 sm:w-28 focus:border-rose-500 focus:outline-none"
              placeholder="Name"
            />
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Type a group message in Hinglish or paste a spam link to test..."
              className="flex-1 rounded-lg border border-zinc-200 px-3.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-rose-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" />
              Send
            </button>
          </form>
        </div>

        {/* Right: Persona & Quota Controls */}
        <aside className="space-y-6 xl:col-span-4">
          <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-5">
            <h3 className="text-base font-semibold text-zinc-950">Movie-Dost Persona Controls</h3>

            <div>
              <span className="block text-xs font-medium text-zinc-700">Banter Style</span>
              <div className="mt-2 grid grid-cols-3 gap-1 rounded-lg border border-zinc-200 bg-zinc-100 p-1">
                {(
                  [
                    { id: 'chill', label: 'Chill Buddy' },
                    { id: 'mass', label: 'Mass Fan' },
                    { id: 'sarcastic', label: 'Witty Roast' },
                  ] as const
                ).map((style) => (
                  <button
                    key={style.id}
                    type="button"
                    onClick={() => onUpdateConfig({ ...config, banterStyle: style.id })}
                    className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      config.banterStyle === style.id
                        ? 'bg-white text-zinc-950 shadow-xs'
                        : 'text-zinc-600 hover:text-zinc-950'
                    }`}
                  >
                    {style.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-700">Organic Reply Frequency</span>
                <span className="font-mono font-medium text-zinc-950 tabular-nums">
                  {Math.round(config.replyProbability * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={10}
                max={100}
                step={5}
                value={Math.round(config.replyProbability * 100)}
                onChange={(e) =>
                  onUpdateConfig({ ...config, replyProbability: Number(e.target.value) / 100 })
                }
                className="mt-2 w-full accent-rose-600 cursor-pointer"
              />
              <p className="mt-1 text-xs text-zinc-500">
                Direct @mentions always get a reply; general cinema chatter uses this rate to preserve free-tier quota.
              </p>
            </div>

            <div className="space-y-3 border-t border-zinc-100 pt-4">
              <label className="flex items-start justify-between gap-3 cursor-pointer">
                <div>
                  <span className="block text-sm font-medium text-zinc-900">
                    Zero-Cost Local Spam Filter
                  </span>
                  <span className="block text-xs text-zinc-500">
                    Deletes betting, crypto &amp; invite-link spam via regex before AI runs.
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={config.spamFilterEnabled}
                  onChange={(e) =>
                    onUpdateConfig({ ...config, spamFilterEnabled: e.target.checked })
                  }
                  className="mt-1 h-4 w-4 accent-rose-600"
                />
              </label>

              <label className="flex items-start justify-between gap-3 cursor-pointer">
                <div>
                  <span className="block text-sm font-medium text-zinc-900">
                    Spoiler Guard Enabled
                  </span>
                  <span className="block text-xs text-zinc-500">
                    Adds a quick warning before discussing fresh movie twists.
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={config.spoilerGuard}
                  onChange={(e) => onUpdateConfig({ ...config, spoilerGuard: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-rose-600"
                />
              </label>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
