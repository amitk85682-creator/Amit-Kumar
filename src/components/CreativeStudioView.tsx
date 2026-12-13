import { useEffect, useState } from 'react';
import { RefreshCw, Send, Copy, Check, ExternalLink } from 'lucide-react';
import type { DraftItem, PosterTheme, ScoutSignal } from '../types';
import { BACKDROP_PRESETS, type BackdropPresetKey } from '../assets/backdrops';
import { PosterCanvas } from './PosterCanvas';
import { renderPosterToPngDataUrl } from '../utils/posterRenderer';

interface CreativeStudioViewProps {
  brandName: string;
  channelHandle: string;
  signals: ScoutSignal[];
  scoutLoading: boolean;
  onRunScout: () => Promise<void>;
  onGenerateFromLiveSignal: (payload: {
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
  }) => Promise<DraftItem | null>;
}

export function CreativeStudioView({
  brandName,
  channelHandle,
  signals,
  scoutLoading,
  onRunScout,
  onGenerateFromLiveSignal,
}: CreativeStudioViewProps) {
  const verifiedSignals = signals.filter((s) => s.isVerifiedLive && s.url.startsWith('https://'));
  const [selectedSignalId, setSelectedSignalId] = useState<string>(verifiedSignals[0]?.id || '');
  const [bossDirection, setBossDirection] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const selectedSignal =
    verifiedSignals.find((s) => s.id === selectedSignalId) || verifiedSignals[0] || null;

  // Poster & copy preview state (always starts empty until generated from a verified live signal)
  const [kicker, setKicker] = useState('LIVE UPDATE');
  const [headline, setHeadline] = useState('');
  const [subline, setSubline] = useState(`Verified cinema news on ${channelHandle}`);
  const [caption, setCaption] = useState('');
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState<string[]>([]);
  const [posterTheme, setPosterTheme] = useState<PosterTheme>('hype');
  const [backdropPreset, setBackdropPreset] = useState<BackdropPresetKey>('blockbuster');
  const [aspect, setAspect] = useState<'4:5' | '16:9'>('4:5');
  const [lastEngine, setLastEngine] = useState<string>('Select a live signal to generate');

  useEffect(() => {
    if (!selectedSignalId && verifiedSignals.length > 0) {
      setSelectedSignalId(verifiedSignals[0].id);
    }
  }, [verifiedSignals, selectedSignalId]);

  const handleGenerate = async (addToQueue: boolean) => {
    if (!selectedSignal) return;
    setLoading(true);
    try {
      const created = await onGenerateFromLiveSignal({
        signal: selectedSignal,
        bossDirection: bossDirection.trim() || undefined,
        addToQueue,
      });
      if (created) {
        setKicker(created.kicker);
        setHeadline(created.headline);
        setSubline(created.subline);
        setCaption(created.caption);
        setPollQuestion(created.pollQuestion);
        setPollOptions(created.pollOptions);
        setPosterTheme(created.posterTheme);
        setBackdropPreset(created.backdropPreset);
        setLastEngine(created.engineUsed);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleQueueCurrentEdited = async () => {
    if (!selectedSignal || !headline.trim() || !caption.trim()) return;
    setLoading(true);
    try {
      const posterPngBase64 = await renderPosterToPngDataUrl({
        brandName,
        kicker,
        headline,
        subline,
        theme: posterTheme,
        backdropPreset,
        aspect,
      });
      await onGenerateFromLiveSignal({
        signal: selectedSignal,
        bossDirection: bossDirection.trim() || undefined,
        addToQueue: true,
        customOverrides: {
          kicker,
          headline,
          subline,
          caption,
          pollQuestion,
          pollOptions,
          posterTheme,
          backdropPreset,
        },
        posterPngBase64,
      });
    } finally {
      setLoading(false);
    }
  };

  const handleCopyCaption = async () => {
    const sourceLine = selectedSignal ? `\n\nSource: ${selectedSignal.url}` : '';
    const fullText = `${kicker}\n${headline}\n\n${caption}${sourceLine}`;
    await navigator.clipboard.writeText(fullText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="space-y-8">
      <section className="border-b border-zinc-200 pb-5">
        <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
          Creative Director &amp; FlimfyBox Poster Studio
        </h2>
        <p className="mt-1 text-sm text-zinc-600">
          Pick any live verified RSS, YouTube, TMDB, Telegram, or real IST calendar signal to craft a Hinglish caption, poll, and PNG poster sent first to Admin PM for 1-Tap Approval.
        </p>
      </section>

      {verifiedSignals.length === 0 ? (
        <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
          <p className="text-base font-semibold text-zinc-950">
            No live scouted signals loaded yet
          </p>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-zinc-500">
            To prevent fake or hardcoded news from ever reaching Telegram, Creative Studio drafts strictly from live RSS, YouTube, TMDB, public Telegram, or real IST calendar feeds.
          </p>
          <button
            type="button"
            disabled={scoutLoading}
            onClick={onRunScout}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${scoutLoading ? 'animate-spin' : ''}`} />
            {scoutLoading ? 'Scanning Live Feeds...' : 'Run Live Scout First'}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
          {/* Left: Verified Live Signal Selector + Copy & Poster Controls */}
          <div className="space-y-6 xl:col-span-7">
            <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-zinc-950">
                  01. Select Verified Live Signal
                </h3>
                <span className="text-xs text-zinc-500">{lastEngine}</span>
              </div>

              <div className="space-y-3">
                <label className="block text-xs font-medium text-zinc-700">
                  Live Scouted Feed Item ({verifiedSignals.length} verified)
                  <select
                    value={selectedSignal?.id || ''}
                    onChange={(e) => setSelectedSignalId(e.target.value)}
                    className="mt-1.5 w-full rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                  >
                    {verifiedSignals.map((sig) => (
                      <option key={sig.id} value={sig.id}>
                        [{sig.category.toUpperCase()}] {sig.title.slice(0, 95)}
                      </option>
                    ))}
                  </select>
                </label>

                {selectedSignal && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs">
                    <span className="text-zinc-600">
                      <strong className="font-medium text-zinc-900">{selectedSignal.source}</strong> · Verified HTTPS link attached to Admin PM
                    </span>
                    <a
                      href={selectedSignal.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-rose-600 hover:underline whitespace-nowrap"
                    >
                      Inspect Source
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                )}

                <label className="block text-xs font-medium text-zinc-700">
                  Optional Boss Direction
                  <input
                    type="text"
                    value={bossDirection}
                    onChange={(e) => setBossDirection(e.target.value)}
                    placeholder="e.g. Keep it witty and ask a sharp theatre vs OTT poll"
                    className="mt-1.5 w-full rounded-lg border border-zinc-200 px-3.5 py-2.5 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-rose-500 focus:outline-none"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  disabled={loading || !selectedSignal}
                  onClick={() => handleGenerate(false)}
                  className="inline-flex items-center gap-2 rounded-lg bg-zinc-950 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                  {loading ? 'Generating Draft...' : 'Preview Draft & Poster'}
                </button>

                <button
                  type="button"
                  disabled={loading || !selectedSignal}
                  onClick={() => handleGenerate(true)}
                  className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  Generate &amp; Send to Admin PM Approval
                </button>
              </div>
            </div>

            {/* Customize Generated Poster & Caption */}
            <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-zinc-950">
                  02. Customize Poster &amp; Caption
                </h3>
                <button
                  type="button"
                  disabled={!caption}
                  onClick={handleCopyCaption}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? 'Copied' : 'Copy Caption'}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="block text-xs font-medium text-zinc-700">
                  Editorial Kicker
                  <input
                    type="text"
                    value={kicker}
                    onChange={(e) => setKicker(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                  />
                </label>

                <label className="block text-xs font-medium text-zinc-700">
                  Poster Accent Theme
                  <select
                    value={posterTheme}
                    onChange={(e) => setPosterTheme(e.target.value as PosterTheme)}
                    className="mt-1 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                  >
                    <option value="hype">Blockbuster Crimson (Hype)</option>
                    <option value="festival">Diwali Gold (Festival)</option>
                    <option value="premiere">Theatre Red (Bollywood Premiere)</option>
                    <option value="ott">Midnight Blue (OTT / Thriller)</option>
                  </select>
                </label>
              </div>

              <label className="block text-xs font-medium text-zinc-700">
                Poster Headline
                <input
                  type="text"
                  value={headline}
                  onChange={(e) => setHeadline(e.target.value)}
                  placeholder="Click 'Preview Draft & Poster' above to generate from the live signal"
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                />
              </label>

              <label className="block text-xs font-medium text-zinc-700">
                Footer Subline
                <input
                  type="text"
                  value={subline}
                  onChange={(e) => setSubline(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                />
              </label>

              <div>
                <span className="block text-xs font-medium text-zinc-700">Cinema Backdrop Plate</span>
                <div className="mt-2 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {Object.values(BACKDROP_PRESETS).map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      onClick={() => setBackdropPreset(preset.key)}
                      className={`group overflow-hidden rounded-lg border text-left transition-colors cursor-pointer ${
                        backdropPreset === preset.key
                          ? 'border-rose-600 ring-1 ring-rose-600'
                          : 'border-zinc-200 hover:border-zinc-300'
                      }`}
                    >
                      <img
                        src={preset.src}
                        alt={preset.label}
                        referrerPolicy="no-referrer"
                        className="h-14 w-full object-cover"
                      />
                      <span className="block truncate px-2 py-1.5 text-[11px] font-medium text-zinc-800">
                        {preset.label}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <label className="block text-xs font-medium text-zinc-700">
                Hinglish Telegram Caption
                <textarea
                  rows={5}
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Generated Hinglish caption will appear here..."
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm leading-relaxed text-zinc-950 focus:border-rose-500 focus:outline-none"
                />
              </label>

              {headline.trim() && caption.trim() && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={handleQueueCurrentEdited}
                  className="inline-flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-2 text-xs font-medium text-zinc-900 hover:bg-zinc-100 whitespace-nowrap cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  Send Edited Poster + Caption to Admin PM Queue
                </button>
              )}
            </div>
          </div>

          {/* Right: Live High-Res Poster Canvas & Export */}
          <div className="space-y-4 xl:col-span-5">
            <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-zinc-950">Live Poster Preview</h3>
                <div className="inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-0.5">
                  <button
                    type="button"
                    onClick={() => setAspect('4:5')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                      aspect === '4:5' ? 'bg-white text-zinc-950 shadow-xs' : 'text-zinc-600'
                    }`}
                  >
                    4:5 Portrait
                  </button>
                  <button
                    type="button"
                    onClick={() => setAspect('16:9')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                      aspect === '16:9' ? 'bg-white text-zinc-950 shadow-xs' : 'text-zinc-600'
                    }`}
                  >
                    16:9 News Card
                  </button>
                </div>
              </div>

              <PosterCanvas
                brandName={brandName}
                kicker={kicker}
                headline={headline || selectedSignal?.title || 'Select a live signal'}
                subline={subline}
                theme={posterTheme}
                backdropPreset={backdropPreset}
                aspect={aspect}
                showDownloadButton
              />

              {pollQuestion && pollOptions.length > 0 && (
                <div className="border-t border-zinc-100 pt-4">
                  <p className="text-xs font-medium text-zinc-500">Follow-up Poll Preview (Sent after Poster)</p>
                  <p className="mt-1 text-sm font-medium text-zinc-900">{pollQuestion}</p>
                  <ul className="mt-2 space-y-1.5 text-xs text-zinc-600">
                    {pollOptions.map((opt, idx) => (
                      <li key={idx} className="flex items-center gap-2">
                        <span className="font-mono text-zinc-400 tabular-nums">0{idx + 1}</span>
                        <span>{opt}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
