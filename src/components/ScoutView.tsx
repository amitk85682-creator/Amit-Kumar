import { useMemo, useState } from 'react';
import { RefreshCw, Search, ExternalLink } from 'lucide-react';
import type { ScoutSignal, SignalCategory } from '../types';

interface ScoutViewProps {
  signals: ScoutSignal[];
  lastScoutedAt: string | null;
  competitorHandles: string[];
  scoutLoading: boolean;
  draftingSignalId: string | null;
  onRunScout: () => Promise<void>;
  onCreateDraftFromSignal: (signal: ScoutSignal) => Promise<void>;
}

const CATEGORY_TABS: Array<{ id: 'all' | SignalCategory; label: string }> = [
  { id: 'all', label: 'All Live Signals' },
  { id: 'festival', label: 'Today IST Calendar' },
  { id: 'trailer', label: 'YouTube Trailers' },
  { id: 'bollywood', label: 'Bollywood' },
  { id: 'hollywood', label: 'Hollywood' },
  { id: 'ott', label: 'OTT' },
  { id: 'anime', label: 'Anime' },
  { id: 'tmdb', label: 'TMDB' },
  { id: 'competitor', label: 'Telegram Channels' },
  { id: 'trends', label: 'Google Trends' },
  { id: 'meme', label: 'Memes & Viral' },
  { id: 'world_news', label: 'India / World News' },
];

export function ScoutView({
  signals,
  lastScoutedAt,
  competitorHandles,
  scoutLoading,
  draftingSignalId,
  onRunScout,
  onCreateDraftFromSignal,
}: ScoutViewProps) {
  const [category, setCategory] = useState<'all' | SignalCategory>('all');
  const [query, setQuery] = useState('');

  const filteredSignals = useMemo(() => {
    return signals.filter((s) => {
      if (!s.isVerifiedLive) return false;
      if (category !== 'all' && s.category !== category) return false;
      if (query.trim()) {
        const q = query.trim().toLowerCase();
        return (
          s.title.toLowerCase().includes(q) ||
          s.summary.toLowerCase().includes(q) ||
          s.source.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [signals, category, query]);

  const istDateLabel = new Date().toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  return (
    <div className="space-y-8">
      {/* Header & Live Scan Bar */}
      <section className="flex flex-col gap-4 border-b border-zinc-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
            Live Trend, News, Trailer &amp; Competitor Scout
          </h2>
          <p className="mt-1 text-sm text-zinc-600">
            Strictly verified live items from Google News RSS, YouTube official trailer RSS, TMDB, public{' '}
            <span className="font-mono text-xs">t.me/s/</span> ({competitorHandles.map((h) => `@${h}`).join(', ') || 'none'}), and real IST date check ({istDateLabel}). Zero fake or hardcoded demo items.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {lastScoutedAt && (
            <span className="font-mono text-xs text-zinc-500 tabular-nums whitespace-nowrap">
              Last scan {new Date(lastScoutedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <button
            type="button"
            disabled={scoutLoading}
            onClick={onRunScout}
            className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${scoutLoading ? 'animate-spin' : ''}`} />
            {scoutLoading ? 'Scanning Live Feeds...' : 'Run Live Scout Now'}
          </button>
        </div>
      </section>

      {/* Live Scouted Feed */}
      <section className="space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-100 p-1">
            {CATEGORY_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCategory(tab.id)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  category === tab.id
                    ? 'bg-white text-zinc-950 shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-950'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="relative w-full lg:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter live headlines, trailers, channels..."
              className="w-full rounded-lg border border-zinc-200 bg-white py-2 pl-9 pr-3 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-rose-500 focus:outline-none"
            />
          </div>
        </div>

        {scoutLoading && signals.length === 0 ? (
          <div className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white">
            {[1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="flex items-center justify-between gap-4 p-4">
                <div className="space-y-2 flex-1">
                  <div className="h-3 w-48 rounded bg-zinc-100" />
                  <div className="h-4 w-3/4 rounded bg-zinc-200/80" />
                </div>
                <div className="h-8 w-36 rounded-lg bg-zinc-100" />
              </div>
            ))}
          </div>
        ) : filteredSignals.length === 0 ? (
          <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
            <p className="text-base font-semibold text-zinc-900">
              {signals.length === 0
                ? 'Run Live Scout to pull verified entertainment feeds'
                : 'No live signals match this filter'}
            </p>
            <p className="mx-auto mt-1.5 max-w-md text-sm text-zinc-500">
              {signals.length === 0
                ? 'Fetches live Google News RSS, official YouTube trailer feeds, TMDB trending movies, public t.me/s previews, and checks today’s real IST date.'
                : 'Switch back to All Live Signals or clear your search filter.'}
            </p>
            {signals.length === 0 && (
              <button
                type="button"
                onClick={onRunScout}
                className="mt-5 inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4" />
                Scan Live Feeds Now
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white">
            {filteredSignals.map((signal) => {
              const busy = draftingSignalId === signal.id;
              return (
                <div
                  key={signal.id}
                  className="flex flex-col gap-3 p-4 transition-colors hover:bg-zinc-50/70 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                      <span className="font-medium text-zinc-700">{signal.source}</span>
                      <span aria-hidden="true">·</span>
                      <span className="capitalize">{signal.category}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-emerald-700 font-medium">Verified Live</span>
                      {signal.isHypeEvent && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-rose-600">
                            {signal.hypeStage === 'pre_hype'
                              ? 'Pre-Hype Event'
                              : signal.hypeStage === 'post_release'
                                ? 'Fresh Drop'
                                : signal.hypeStage === 'festival'
                                  ? 'Today IST Event'
                                  : 'Trending Hype'}
                          </span>
                        </>
                      )}
                      {signal.recentlyCovered && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-amber-700">Covered &lt;7d</span>
                        </>
                      )}
                    </div>

                    <p className="text-sm font-semibold text-zinc-950">{signal.title}</p>
                    {signal.summary && (
                      <p className="line-clamp-2 text-xs leading-relaxed text-zinc-600">
                        {signal.summary}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {signal.url && signal.url.startsWith('https://') && (
                      <a
                        href={signal.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0"
                      >
                        Verified Source
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onCreateDraftFromSignal(signal)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {busy ? 'Drafting & Rendering PNG...' : 'Draft & Send to Admin PM'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
