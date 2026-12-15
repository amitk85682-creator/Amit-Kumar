import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RefreshCw, Send, Copy, Check, ExternalLink, Sparkles, ImagePlus, X } from 'lucide-react';
import type { DraftItem, PosterTheme, ScoutSignal } from '../types';
import { BACKDROP_PRESETS, type BackdropPresetKey } from '../assets/backdrops';
import { PosterCanvas } from './PosterCanvas';
import { renderPosterToPngDataUrl } from '../utils/posterRenderer';
import { apiFetch } from '../utils/apiFetch';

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

interface AgentChatTurn {
  id: string;
  role: 'boss' | 'agent';
  text: string;
  visionNote?: string;
}

const QUICK_PROMPTS = [
  'Aaj weekend pe koi funny Bollywood vs Hollywood poll bana do',
  'King trailer aaj aane wala hai, hype post + poll likho',
  'Dune: Part Two db me check karo aur spotlight post banao',
];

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
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Interactive Creative Agent Chat state
  const [agentPrompt, setAgentPrompt] = useState('');
  const [agentBusy, setAgentBusy] = useState(false);
  const [chatHistory, setChatHistory] = useState<AgentChatTurn[]>([
    {
      id: 'welcome',
      role: 'agent',
      text: 'Namaste Boss! Koi bhi movie topic, idea, DB check, ya poster screenshot yahan bhejo — main turant Hinglish post + poll + poster bana dunga. Baad me "aur funny karo" bolke refine bhi kar sakte ho.',
    },
  ]);
  const [uploadedImage, setUploadedImage] = useState<{
    base64: string;
    mimeType: string;
    name: string;
  } | null>(null);
  const [activeMode, setActiveMode] = useState<'custom' | 'signal'>('custom');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedSignal =
    verifiedSignals.find((s) => s.id === selectedSignalId) || verifiedSignals[0] || null;

  // Poster & copy preview state
  const [kicker, setKicker] = useState('FLIMFYBOX SPECIAL');
  const [headline, setHeadline] = useState('');
  const [subline, setSubline] = useState(`Join ${channelHandle} for trailers, OTT & memes`);
  const [caption, setCaption] = useState('');
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState<string[]>([]);
  const [posterTheme, setPosterTheme] = useState<PosterTheme>('hype');
  const [backdropPreset, setBackdropPreset] = useState<BackdropPresetKey>('blockbuster');
  const [aspect, setAspect] = useState<'4:5' | '16:9'>('16:9');
  const [lastEngine, setLastEngine] = useState<string>('Ready for your topic or live signal');
  const [customPosterDataUrl, setCustomPosterDataUrl] = useState<string | null>(null);

  const convertDataUrlToPng = (dataUrl: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || 1280;
        canvas.height = img.naturalHeight || 720;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas context unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0);
        resolve(canvas.toDataURL('image/png'));
      };
      img.onerror = () => reject(new Error('Could not decode custom poster image'));
      img.src = dataUrl;
    });

  useEffect(() => {
    if (!selectedSignalId && verifiedSignals.length > 0) {
      setSelectedSignalId(verifiedSignals[0].id);
    }
  }, [verifiedSignals, selectedSignalId]);

  const handleImagePick = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setStatusMsg({ kind: 'error', text: 'Please select a PNG, JPG, or WEBP image.' });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.split(',')[1] || '';
      if (base64) {
        setUploadedImage({ base64, mimeType: file.type, name: file.name });
        setStatusMsg(null);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleAgentSubmit = async (e?: FormEvent, overridePrompt?: string) => {
    if (e) e.preventDefault();
    const text = (overridePrompt ?? agentPrompt).trim();
    if (!text && !uploadedImage) return;

    setAgentBusy(true);
    setStatusMsg(null);
    const bossTurn: AgentChatTurn = {
      id: `boss_${Date.now()}`,
      role: 'boss',
      text: text || `[Uploaded image: ${uploadedImage?.name}]`,
    };
    setChatHistory((prev) => [...prev, bossTurn]);
    if (!overridePrompt) setAgentPrompt('');

    const pendingUploadDataUrl = uploadedImage
      ? `data:${uploadedImage.mimeType};base64,${uploadedImage.base64}`
      : null;
    if (pendingUploadDataUrl) {
      setCustomPosterDataUrl(pendingUploadDataUrl);
    }

    try {
      const res = await apiFetch('/api/creative/chat', {
        method: 'POST',
        body: JSON.stringify({
          prompt: text,
          history: chatHistory.slice(-6).map((t) => ({ role: t.role, text: t.text })),
          imageBase64: uploadedImage?.base64,
          imageMimeType: uploadedImage?.mimeType,
          hasCustomPoster: Boolean(pendingUploadDataUrl || customPosterDataUrl),
          currentDraft:
            headline || caption
              ? { kicker, headline, subline, caption, pollQuestion, pollOptions, posterTheme, backdropPreset }
              : undefined,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        agentReply?: string;
        visionNote?: string;
        resolvedPosterDataUrl?: string;
        keepCustomPoster?: boolean;
        draft?: {
          kicker: string;
          headline: string;
          subline: string;
          caption: string;
          pollQuestion: string;
          pollOptions: string[];
          posterTheme: PosterTheme;
          backdropPreset: BackdropPresetKey;
          engineUsed: string;
        };
      };
      if (!res.ok || (!data.agentReply && !data.draft)) {
        setStatusMsg({ kind: 'error', text: data.error || 'Creative Agent failed to respond.' });
        return;
      }

      if (data.draft) {
        setActiveMode('custom');
        if (!data.keepCustomPoster) {
          setKicker(data.draft.kicker);
          setHeadline(data.draft.headline);
          setSubline(data.draft.subline);
          setCaption(data.draft.caption);
          setPollQuestion(data.draft.pollQuestion);
          setPollOptions(data.draft.pollOptions);
          setPosterTheme(data.draft.posterTheme);
          setBackdropPreset(data.draft.backdropPreset);
        }
        setLastEngine(data.draft.engineUsed);
      }
      if (data.resolvedPosterDataUrl) {
        setCustomPosterDataUrl(data.resolvedPosterDataUrl);
      } else if (pendingUploadDataUrl) {
        setCustomPosterDataUrl(pendingUploadDataUrl);
      }
      setUploadedImage(null);

      setChatHistory((prev) => [
        ...prev,
        {
          id: `agent_${Date.now()}`,
          role: 'agent',
          text: data.agentReply || 'Draft ready Boss!',
          visionNote: data.visionNote,
        },
      ]);
    } catch {
      setStatusMsg({ kind: 'error', text: 'Network error talking to Creative Agent.' });
    } finally {
      setAgentBusy(false);
    }
  };

  const handleGenerateFromSignal = async (addToQueue: boolean) => {
    if (!selectedSignal) return;
    setLoading(true);
    setStatusMsg(null);
    try {
      const created = await onGenerateFromLiveSignal({
        signal: selectedSignal,
        bossDirection: bossDirection.trim() || undefined,
        addToQueue,
      });
      if (created) {
        setActiveMode('signal');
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

  const handleSendToAdminPm = async () => {
    if (!headline.trim() || !caption.trim()) return;
    setLoading(true);
    setStatusMsg(null);
    try {
      const posterPngBase64 = customPosterDataUrl
        ? await convertDataUrlToPng(customPosterDataUrl)
        : await renderPosterToPngDataUrl({
            brandName,
            kicker,
            headline,
            subline,
            theme: posterTheme,
            backdropPreset,
            aspect,
          });

      if (activeMode === 'signal' && selectedSignal) {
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
        setStatusMsg({ kind: 'ok', text: 'Poster + Caption sent to Admin PM Approval Queue.' });
      } else {
        const res = await apiFetch('/api/creative/send-pm', {
          method: 'POST',
          body: JSON.stringify({
            kicker,
            headline,
            subline,
            caption,
            pollQuestion,
            pollOptions,
            posterTheme,
            backdropPreset,
            posterPngBase64,
          }),
        });
        const data = (await res.json()) as { ok?: boolean; adminPmSent?: boolean; error?: string };
        if (!res.ok || !data.ok) {
          setStatusMsg({ kind: 'error', text: data.error || 'Could not send to Admin PM.' });
          return;
        }
        setStatusMsg({
          kind: 'ok',
          text: data.adminPmSent
            ? 'Sent to your Telegram Admin PM for 1-Tap Approval!'
            : 'Saved to Boss Desk queue (Telegram PM not configured).',
        });
      }
    } finally {
      setLoading(false);
    }
  };

  const handleCopyCaption = async () => {
    const sourceLine = activeMode === 'signal' && selectedSignal ? `\n\nSource: ${selectedSignal.url}` : '';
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
          Talk directly to your Creative Agent, give any custom topic or upload a poster image, or pick a live Scout signal — then send straight to Admin PM for 1-Tap Approval.
        </p>
      </section>

      {statusMsg && (
        <div
          className={`rounded-lg border px-4 py-2.5 text-xs font-medium ${
            statusMsg.kind === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-700'
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12">
        {/* Left: Interactive Creative Agent + Live Signal Picker + Copy Controls */}
        <div className="space-y-6 xl:col-span-7">
          {/* 01. Interactive Creative Agent Chat & Custom Topic */}
          <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-rose-600" />
                <h3 className="text-base font-semibold text-zinc-950">
                  01. Talk to Creative Agent (Custom Topic / Image)
                </h3>
              </div>
              <span className="text-xs text-zinc-500">{lastEngine}</span>
            </div>

            {/* Chat Log */}
            <div className="max-h-56 space-y-2.5 overflow-y-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3.5 text-xs">
              {chatHistory.map((turn) => (
                <div
                  key={turn.id}
                  className={`flex ${turn.role === 'boss' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-lg px-3 py-2 leading-relaxed ${
                      turn.role === 'boss'
                        ? 'bg-zinc-950 text-white'
                        : 'border border-zinc-200 bg-white text-zinc-800'
                    }`}
                  >
                    <p>{turn.text}</p>
                    {turn.visionNote && (
                      <p className="mt-1 border-t border-zinc-100 pt-1 font-mono text-[10px] text-zinc-500">
                        Vision: {turn.visionNote}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Quick Idea Chips */}
            <div className="flex flex-wrap gap-1.5">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={agentBusy}
                  onClick={() => void handleAgentSubmit(undefined, q)}
                  className="rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11px] text-zinc-700 hover:border-rose-300 hover:bg-rose-50 cursor-pointer"
                >
                  {q}
                </button>
              ))}
            </div>

            {/* Uploaded Image Preview Pill */}
            {uploadedImage && (
              <div className="flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                <span>Attached for Free Vision: <strong>{uploadedImage.name}</strong></span>
                <button
                  type="button"
                  onClick={() => setUploadedImage(null)}
                  className="rounded p-0.5 hover:bg-rose-100 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <form onSubmit={(e) => void handleAgentSubmit(e)} className="flex flex-wrap gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => handleImagePick(e.target.files?.[0])}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                title="Upload poster or screenshot (Free Vision)"
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                <ImagePlus className="h-4 w-4 text-zinc-600" />
                Image
              </button>
              <input
                type="text"
                value={agentPrompt}
                onChange={(e) => setAgentPrompt(e.target.value)}
                placeholder="Topic ya instruction likho (e.g. 'King trailer hype post banao' ya 'aur funny karo')..."
                className="min-w-[220px] flex-1 rounded-lg border border-zinc-200 px-3.5 py-2.5 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-rose-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={agentBusy || (!agentPrompt.trim() && !uploadedImage)}
                className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap cursor-pointer"
              >
                <Sparkles className={`h-3.5 w-3.5 ${agentBusy ? 'animate-spin' : ''}`} />
                {agentBusy ? 'Thinking...' : 'Generate / Refine'}
              </button>
            </form>
          </div>

          {/* 02. Optional Live Scout Signal Picker */}
          <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-zinc-950">
                02. Or Draft From Live Scout Signal ({verifiedSignals.length})
              </h3>
              <button
                type="button"
                disabled={scoutLoading}
                onClick={onRunScout}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-60 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${scoutLoading ? 'animate-spin' : ''}`} />
                {scoutLoading ? 'Scanning...' : 'Refresh Live Scout'}
              </button>
            </div>

            {verifiedSignals.length === 0 ? (
              <p className="text-xs text-zinc-500">
                Live Scout abhi empty hai — aap upar Custom Topic / Creative Agent use kar sakte hain ya <strong>Refresh Live Scout</strong> click kar sakte hain.
              </p>
            ) : (
              <div className="space-y-3">
                <select
                  value={selectedSignal?.id || ''}
                  onChange={(e) => setSelectedSignalId(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-950 focus:border-rose-500 focus:outline-none"
                >
                  {verifiedSignals.map((sig) => (
                    <option key={sig.id} value={sig.id}>
                      [{sig.category.toUpperCase()}] {sig.title.slice(0, 95)}
                    </option>
                  ))}
                </select>

                {selectedSignal && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-xs">
                    <span className="text-zinc-600">
                      <strong className="font-medium text-zinc-900">{selectedSignal.source}</strong>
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

                <input
                  type="text"
                  value={bossDirection}
                  onChange={(e) => setBossDirection(e.target.value)}
                  placeholder="Optional Boss Direction (e.g. Keep it witty + sharp poll)"
                  className="w-full rounded-lg border border-zinc-200 px-3.5 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-rose-500 focus:outline-none"
                />

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={loading || !selectedSignal}
                    onClick={() => handleGenerateFromSignal(false)}
                    className="inline-flex items-center gap-2 rounded-lg bg-zinc-950 px-4 py-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap cursor-pointer"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                    Preview Signal Draft
                  </button>
                  <button
                    type="button"
                    disabled={loading || !selectedSignal}
                    onClick={() => handleGenerateFromSignal(true)}
                    className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" />
                    Generate &amp; Send to Admin PM
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 03. Customize Generated Poster & Caption */}
          <div className="rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-zinc-950">
                03. Customize Poster &amp; Caption
              </h3>
              <button
                type="button"
                disabled={!caption}
                onClick={handleCopyCaption}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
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
                placeholder="Type your headline or ask the Creative Agent above"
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
                rows={4}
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
                onClick={() => void handleSendToAdminPm()}
                className="inline-flex items-center gap-2 rounded-lg bg-zinc-950 px-4 py-2.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 whitespace-nowrap cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                {loading ? 'Sending...' : 'Send Edited Poster + Caption to Admin PM'}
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
                  onClick={() => setAspect('16:9')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    aspect === '16:9' ? 'bg-white text-zinc-950 shadow-xs' : 'text-zinc-600'
                  }`}
                >
                  16:9 Landscape
                </button>
                <button
                  type="button"
                  onClick={() => setAspect('4:5')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    aspect === '4:5' ? 'bg-white text-zinc-950 shadow-xs' : 'text-zinc-600'
                  }`}
                >
                  4:5 Portrait
                </button>
              </div>
            </div>

            {customPosterDataUrl ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                  <span className="font-medium">Using Your Original / Grounded Poster</span>
                  <button
                    type="button"
                    onClick={() => setCustomPosterDataUrl(null)}
                    className="font-medium text-rose-700 hover:underline cursor-pointer"
                  >
                    Switch to Template
                  </button>
                </div>
                <div className="overflow-hidden rounded-xl border border-zinc-200 bg-zinc-950">
                  <img
                    src={customPosterDataUrl}
                    alt={headline || 'Custom Poster'}
                    className="w-full max-h-[420px] object-contain mx-auto"
                  />
                </div>
              </div>
            ) : (
              <PosterCanvas
                brandName={brandName}
                kicker={kicker}
                headline={headline || selectedSignal?.title || 'Apna Topic Ya Idea Upar Likho'}
                subline={subline}
                theme={posterTheme}
                backdropPreset={backdropPreset}
                aspect={aspect}
                showDownloadButton
              />
            )}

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
    </div>
  );
}
