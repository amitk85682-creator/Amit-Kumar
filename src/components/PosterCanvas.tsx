import { useEffect, useRef } from 'react';
import { Download } from 'lucide-react';
import type { BackdropPresetKey } from '../assets/backdrops';
import type { PosterTheme } from '../types';
import { drawPosterOnCanvas } from '../utils/posterRenderer';

interface PosterCanvasProps {
  brandName: string;
  kicker: string;
  headline: string;
  subline: string;
  theme: PosterTheme;
  backdropPreset: BackdropPresetKey;
  aspect?: '4:5' | '16:9';
  showDownloadButton?: boolean;
  compact?: boolean;
}

export function PosterCanvas({
  brandName,
  kicker,
  headline,
  subline,
  theme,
  backdropPreset,
  aspect = '4:5',
  showDownloadButton = false,
  compact = false,
}: PosterCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const width = aspect === '4:5' ? 1080 : 1200;
  const height = aspect === '4:5' ? 1350 : 675;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    drawPosterOnCanvas(canvas, {
      brandName,
      kicker,
      headline,
      subline,
      theme,
      backdropPreset,
      aspect,
    }).catch(() => {
      if (!cancelled) {
        // Fallback gradient already handled inside drawPosterOnCanvas
      }
    });
    return () => {
      cancelled = true;
    };
  }, [brandName, kicker, headline, subline, theme, backdropPreset, aspect]);

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement('a');
    const slug = (headline || 'flimfybox-poster')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 42);
    link.download = `flimfybox-${slug || 'poster'}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  return (
    <div className="space-y-3">
      <div
        className={`relative overflow-hidden rounded-lg border border-zinc-200 bg-zinc-950 ${
          compact ? 'max-w-[260px]' : 'w-full'
        }`}
      >
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          className="block h-auto w-full"
          aria-label={`FlimfyBox poster preview: ${headline}`}
        />
      </div>

      {showDownloadButton && (
        <button
          type="button"
          onClick={handleDownload}
          className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-200 bg-white px-4 py-2.5 text-sm font-medium text-zinc-900 transition-colors hover:bg-zinc-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="h-4 w-4 text-zinc-600" />
          Download Poster PNG ({width}×{height})
        </button>
      )}
    </div>
  );
}
