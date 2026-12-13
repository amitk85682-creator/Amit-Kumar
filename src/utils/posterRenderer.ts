import { BACKDROP_PRESETS, THEME_ACCENT, type BackdropPresetKey } from '../assets/backdrops';
import type { PosterTheme } from '../types';

export interface PosterRenderParams {
  brandName: string;
  kicker: string;
  headline: string;
  subline: string;
  theme: PosterTheme;
  backdropPreset: BackdropPresetKey;
  aspect?: '4:5' | '16:9';
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['FLIMFYBOX UPDATE'];
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

function loadBackdropImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export async function drawPosterOnCanvas(
  canvas: HTMLCanvasElement,
  params: PosterRenderParams
): Promise<boolean> {
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  const aspect = params.aspect || '4:5';
  const width = aspect === '4:5' ? 1080 : 1200;
  const height = aspect === '4:5' ? 1350 : 675;
  canvas.width = width;
  canvas.height = height;

  const preset = BACKDROP_PRESETS[params.backdropPreset] || BACKDROP_PRESETS.blockbuster;
  const accent = THEME_ACCENT[params.theme] || preset.accentHex;

  if (document.fonts && document.fonts.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Proceed with fallback system sans if font readiness fails
    }
  }

  const img = await loadBackdropImage(preset.src);
  ctx.clearRect(0, 0, width, height);

  // 1. Background image or cinema fallback gradient
  if (img && img.naturalWidth > 0) {
    const srcRatio = img.naturalWidth / img.naturalHeight;
    const dstRatio = width / height;
    let sx = 0;
    let sy = 0;
    let sw = img.naturalWidth;
    let sh = img.naturalHeight;
    if (srcRatio > dstRatio) {
      sw = img.naturalHeight * dstRatio;
      sx = (img.naturalWidth - sw) / 2;
    } else {
      sh = img.naturalWidth / dstRatio;
      sy = (img.naturalHeight - sh) / 2;
    }
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);
  } else {
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, preset.fallbackGradient[0]);
    grad.addColorStop(1, preset.fallbackGradient[1]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  // 2. Top scrim for brand header
  const topScrim = ctx.createLinearGradient(0, 0, 0, height * 0.22);
  topScrim.addColorStop(0, 'rgba(9, 9, 11, 0.72)');
  topScrim.addColorStop(1, 'rgba(9, 9, 11, 0)');
  ctx.fillStyle = topScrim;
  ctx.fillRect(0, 0, width, height * 0.24);

  // 3. Bottom editorial contrast scrim
  const bottomStart = aspect === '4:5' ? height * 0.34 : height * 0.18;
  const bottomScrim = ctx.createLinearGradient(0, bottomStart, 0, height);
  bottomScrim.addColorStop(0, 'rgba(9, 9, 11, 0)');
  bottomScrim.addColorStop(0.5, 'rgba(9, 9, 11, 0.78)');
  bottomScrim.addColorStop(1, 'rgba(9, 9, 11, 0.96)');
  ctx.fillStyle = bottomScrim;
  ctx.fillRect(0, bottomStart, width, height - bottomStart);

  const pad = aspect === '4:5' ? 68 : 64;

  // 4. Brand Mark
  ctx.fillStyle = accent;
  ctx.fillRect(pad, pad, 14, 38);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 32px "Bricolage Grotesque", sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText((params.brandName || 'FLIMFYBOX').toUpperCase(), pad + 28, pad + 3);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 2;
  ctx.strokeRect(24, 24, width - 48, height - 48);

  // 5. Copy Block
  const headlineSize = aspect === '4:5' ? 76 : 56;
  const lineHeight = aspect === '4:5' ? 88 : 66;
  ctx.font = `700 ${headlineSize}px "Bricolage Grotesque", sans-serif`;
  const lines = wrapCanvasText(
    ctx,
    params.headline || 'Cinema Update',
    width - pad * 2,
    aspect === '4:5' ? 4 : 3
  );

  const footerY = height - pad - 34;
  const dividerY = footerY - 26;
  const headlineBlockHeight = lines.length * lineHeight;
  const headlineStartY = dividerY - 34 - headlineBlockHeight;
  const kickerY = headlineStartY - 46;

  ctx.fillStyle = accent;
  ctx.font = '600 26px "JetBrains Mono", monospace';
  ctx.fillText((params.kicker || 'FLIMFYBOX UPDATE').toUpperCase(), pad, kickerY);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${headlineSize}px "Bricolage Grotesque", sans-serif`;
  lines.forEach((line, idx) => {
    ctx.fillText(line, pad, headlineStartY + idx * lineHeight);
  });

  ctx.fillStyle = 'rgba(255, 255, 255, 0.24)';
  ctx.fillRect(pad, dividerY, width - pad * 2, 2);

  ctx.fillStyle = 'rgba(244, 244, 245, 0.86)';
  ctx.font = '500 26px "DM Sans", sans-serif';
  const safeSubline = (params.subline || 'Join @FlimfyBoxOfficial').slice(0, 68);
  ctx.fillText(safeSubline, pad, footerY);

  return Boolean(img);
}

export async function renderPosterToPngDataUrl(params: PosterRenderParams): Promise<string> {
  const canvas = document.createElement('canvas');
  await drawPosterOnCanvas(canvas, params);
  return canvas.toDataURL('image/png');
}
