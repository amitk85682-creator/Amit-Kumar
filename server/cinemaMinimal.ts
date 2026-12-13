export interface CinemaMinimalMovieInput {
  id: string;
  title: string;
  year?: string | number | null;
  rating?: string | number | null;
  genre?: string | string[] | null;
  language?: string | null;
  qualities?: string[] | null;
}

export const FLIMFYBOX_CHANNEL_URL = 'https://t.me/FlimfyBoxx';
export const FLIMFYBOX_BACKUP_URL = 'https://t.me/FlimfyBoxBackUp';
export const DEFAULT_MOVIE_QUALITIES = ['1080p', '720p', '480p'];

const QUALITY_ORDER = ['4K', '2160p', '1440p', '1080p', '720p', '480p', '360p'];

export function escapeTelegramHtml(input: string): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function cleanOneLineHinglishHook(rawHook: string, fallbackTitle?: string): string {
  let text = String(rawHook || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/[*_`~#]/g, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) {
    text = fallbackTitle
      ? `${fallbackTitle} dekhne ke baad neend udna pakka hai, miss mat karna!`
      : 'Full paisa vasool watch hai, ek baar start kiya toh rukoge nahi!';
  }

  // Keep it crisp: max 16 words
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > 16) {
    text = words.slice(0, 16).join(' ').replace(/[,:;.\-!?]+$/, '') + '!';
  }

  return text;
}

export function normalizeQualities(rawValues?: Array<string | null | undefined> | null): string[] {
  if (!rawValues || rawValues.length === 0) return [...DEFAULT_MOVIE_QUALITIES];

  const found = new Set<string>();
  for (const raw of rawValues) {
    const str = String(raw ?? '').trim();
    if (!str) continue;

    const matches = str.match(/\b(4k|2160p|1440p|1080p|720p|480p|360p)\b/gi);
    if (matches && matches.length > 0) {
      for (const m of matches) {
        const lower = m.toLowerCase();
        if (lower === '4k') found.add('4K');
        else found.add(lower);
      }
    } else if (/^\d{3,4}p$/i.test(str)) {
      found.add(str.toLowerCase());
    }
  }

  if (found.size === 0) return [...DEFAULT_MOVIE_QUALITIES];

  return Array.from(found).sort((a, b) => {
    const idxA = QUALITY_ORDER.indexOf(a);
    const idxB = QUALITY_ORDER.indexOf(b);
    if (idxA === -1 && idxB === -1) return b.localeCompare(a);
    if (idxA === -1) return 1;
    if (idxB === -1) return -1;
    return idxA - idxB;
  });
}

function formatGenres(genre?: string | string[] | null): string {
  const list = Array.isArray(genre)
    ? genre.flatMap((g) => String(g || '').split(/[,/|•]+/))
    : String(genre || '').split(/[,/|•]+/);

  const cleaned = list
    .map((g) => g.trim())
    .filter((g) => Boolean(g) && g.toLowerCase() !== 'n/a' && g.toLowerCase() !== 'unknown');

  const unique = Array.from(new Set(cleaned)).slice(0, 4);
  if (unique.length === 0) return 'Cinema';
  return unique.map(escapeTelegramHtml).join(' • ');
}

function formatLanguage(language?: string | null): string {
  const cleaned = String(language || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.toLowerCase() === 'n/a' || cleaned.toLowerCase() === 'unknown') {
    return 'Hindi';
  }
  return escapeTelegramHtml(cleaned);
}

function formatYear(year?: string | number | null): string {
  const cleaned = String(year ?? '').trim();
  if (!cleaned || cleaned === '0' || cleaned.toLowerCase() === 'n/a') return '';
  const match = cleaned.match(/\b(19\d{2}|20\d{2})\b/);
  return match ? match[1] : cleaned;
}

function formatImdbRating(rating?: string | number | null): string {
  const raw = String(rating ?? '')
    .replace(/\/10/i, '')
    .replace(/★/g, '')
    .trim();
  if (!raw || raw.toLowerCase() === 'n/a' || raw.toLowerCase() === 'pending') {
    return '★ Pending';
  }
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 10) {
    return '★ Pending';
  }
  return `★ ${escapeTelegramHtml(num.toFixed(1))}/10`;
}

export function formatCinemaMinimalHtml(movie: CinemaMinimalMovieInput, rawHook: string): string {
  const titleUpper = escapeTelegramHtml(String(movie.title || 'UNTITLED').trim().toUpperCase());
  const yearStr = formatYear(movie.year);
  const titleLine = yearStr
    ? `🎬 <b>${titleUpper}</b> <code>(${escapeTelegramHtml(yearStr)})</code>`
    : `🎬 <b>${titleUpper}</b>`;

  const hook = escapeTelegramHtml(cleanOneLineHinglishHook(rawHook, movie.title));
  const genres = formatGenres(movie.genre);
  const audio = formatLanguage(movie.language);
  const qualities = normalizeQualities(movie.qualities)
    .map((q) => `<code>${escapeTelegramHtml(q)}</code>`)
    .join(' • ');
  const imdb = formatImdbRating(movie.rating);

  return [
    titleLine,
    '',
    `<blockquote>✨ <i>${hook}</i>`,
    `✦ <b>Genre:</b> ${genres}`,
    `✦ <b>Audio:</b> ${audio}`,
    `✦ <b>Quality:</b> ${qualities}`,
    `✦ <b>IMDb:</b> ${imdb}`,
    '',
    '━━━━━━━━━━━━━━━',
    `🔔 <b>Backup:</b> <a href='${FLIMFYBOX_BACKUP_URL}'>Join FlimfyBox Backup</a>`,
    '<b>⬇ Tap below to download</b></blockquote>',
  ].join('\n');
}

export function buildOfficialFlimfyBoxButtons(watchUrl: string): {
  inline_keyboard: Array<Array<{ text: string; url: string }>>;
} {
  return {
    inline_keyboard: [
      [{ text: '📤 Click Here To Download 📤', url: watchUrl }],
      [{ text: 'Join Channel', url: FLIMFYBOX_CHANNEL_URL }],
    ],
  };
}
