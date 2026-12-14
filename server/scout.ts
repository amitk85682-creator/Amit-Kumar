import crypto from 'node:crypto';
import type { HypeStage, ScoutSignal, SignalCategory } from '../src/types.ts';

const GOOGLE_NEWS_QUERIES: Array<{ category: SignalCategory; query: string }> = [
  { category: 'bollywood', query: 'Bollywood movie trailer OR box office OR OTT release' },
  { category: 'hollywood', query: 'Avengers OR Marvel OR Hollywood trailer OR movie release' },
  { category: 'ott', query: 'Netflix India OR Prime Video India OR JioHotstar web series' },
  { category: 'anime', query: 'Anime movie India release OR Demon Slayer OR One Piece' },
];

const YOUTUBE_CHANNELS: Array<{ name: string; id: string }> = [
  { name: 'Red Chillies Entertainment', id: 'UCjJKg01HAP01xCLVhDmnLhw' },
  { name: 'Yash Raj Films', id: 'UCbTLwN10NoCU4WDzLf1JMOA' },
  { name: 'T-Series', id: 'UCq-Fj5jknLsUf-MWSy4_brA' },
  { name: 'Marvel Entertainment', id: 'UCvC4D8onUfXzvjTOM-dBfEA' },
  { name: 'Netflix India', id: 'UCZSNzBgFub_WWil6TOTYwAg' },
  { name: 'Sony Pictures India', id: 'UCd1fG61K6mR1A33s2V15L2A' },
];

const INDIAN_FESTIVALS: Array<{ mmdd?: string; yyyymmdd?: string; name: string; angle: string }> = [
  { mmdd: '01-01', name: 'New Year Cinema Special', angle: 'Most awaited Bollywood & Hollywood movies of the year + fan poll' },
  { mmdd: '01-26', name: 'Republic Day', angle: 'Top patriotic Indian films to watch today + FlimfyBox tribute poster' },
  { mmdd: '02-14', name: "Valentine's Day", angle: 'Singles vs Couples Bollywood watchlist — funny Hinglish debate' },
  // Lunar calendar festivals vary each year — explicit multi-year IST dates
  { yyyymmdd: '2026-03-04', name: 'Holi Special', angle: 'Iconic Bollywood Holi scenes & colourful festive FlimfyBox wishes' },
  { yyyymmdd: '2027-03-22', name: 'Holi Special', angle: 'Iconic Bollywood Holi scenes & colourful festive FlimfyBox wishes' },
  { yyyymmdd: '2028-03-11', name: 'Holi Special', angle: 'Iconic Bollywood Holi scenes & colourful festive FlimfyBox wishes' },
  { yyyymmdd: '2026-03-20', name: 'Eid-ul-Fitr', angle: 'Eid Mubarak + biggest Eid box-office blockbusters poll' },
  { yyyymmdd: '2027-03-10', name: 'Eid-ul-Fitr', angle: 'Eid Mubarak + biggest Eid box-office blockbusters poll' },
  { yyyymmdd: '2028-02-27', name: 'Eid-ul-Fitr', angle: 'Eid Mubarak + biggest Eid box-office blockbusters poll' },
  { mmdd: '08-15', name: 'Independence Day', angle: 'August 15 box office clash review + classic patriotic cinema' },
  { yyyymmdd: '2026-10-20', name: 'Dussehra Special', angle: 'Greatest cinema villains of all time — Bollywood vs Hollywood poll' },
  { yyyymmdd: '2027-10-10', name: 'Dussehra Special', angle: 'Greatest cinema villains of all time — Bollywood vs Hollywood poll' },
  { yyyymmdd: '2028-09-28', name: 'Dussehra Special', angle: 'Greatest cinema villains of all time — Bollywood vs Hollywood poll' },
  { yyyymmdd: '2026-11-08', name: 'Diwali Mega Special', angle: 'Happy Diwali FlimfyBox family — Diwali box-office dhamaka & family movie night picks' },
  { yyyymmdd: '2027-10-29', name: 'Diwali Mega Special', angle: 'Happy Diwali FlimfyBox family — Diwali box-office dhamaka & family movie night picks' },
  { yyyymmdd: '2028-10-17', name: 'Diwali Mega Special', angle: 'Happy Diwali FlimfyBox family — Diwali box-office dhamaka & family movie night picks' },
  { mmdd: '12-25', name: 'Christmas & Year-End', angle: 'Cozy winter binge list + Best Film of the Year community poll' },
];

function makeId(prefix: string, seed: string): string {
  return `${prefix}_${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 10)}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/\s+/g, ' ')
    .trim();
}

function detectHype(text: string): { isHypeEvent: boolean; hypeStage: HypeStage } {
  const lower = text.toLowerCase();
  const hasHypeKeyword = /(trailer|teaser|special look|first look|avengers|doomsday|box office|release date|sequel|official|ott release|blockbuster)/.test(lower);
  if (/(to release today|releasing today|what to expect|ahead of|set to drop|dropping today|coming today|tonight|countdown|upcoming|aane wala|set to release)/.test(lower)) {
    return { isHypeEvent: true, hypeStage: 'pre_hype' };
  }
  if (/(official trailer|special look|teaser out|out now|just dropped|trailer review|movie review)/.test(lower)) {
    return { isHypeEvent: true, hypeStage: 'post_release' };
  }
  return { isHypeEvent: hasHypeKeyword, hypeStage: 'standard' };
}

const CLICKBAIT_TITLE_RE = /\b(2000-crore|1000-crore tsunami|will blow your mind|you won't believe|shocking truth|breaks the internet)\b/i;
const UNTRUSTED_OUTLET_RE = /\b(howl\.link|trendkia|bit\.ly|tinyurl|bollywoodtadka)\b/i;
const TRUSTED_NEWS_OUTLETS = [
  'india today', 'india tv', 'ndtv', 'ndtv profit', 'hindustan times', 'times of india',
  'the times of india', 'indian express', 'the indian express', 'moneycontrol', 'pinkvilla',
  'bollywood hungama', 'koimoi', 'filmibeat', 'news18', 'variety', 'deadline',
  'the hollywood reporter', 'hollywood reporter', 'ign', 'collider', 'mint', 'livemint',
  'economic times', 'the economic times', 'times now', 'mid-day', 'deccan chronicle',
  'ani', 'pti', 'firstpost', 'ottplay', 'mensxp', 'scroll.in', 'the hindu', 'wion', 'khaleej times',
];

export function isCredibleEntertainmentHeadline(rawTitle: string): boolean {
  const clean = String(rawTitle || '').trim();
  if (!clean || clean.length < 16) return false;
  if (CLICKBAIT_TITLE_RE.test(clean)) return false;
  const outletPart = (clean.match(/\s[-|–—]\s([^|–—-]{2,60})$/)?.[1] || '').trim().toLowerCase();
  if (!outletPart) return false;
  if (UNTRUSTED_OUTLET_RE.test(outletPart)) return false;
  return TRUSTED_NEWS_OUTLETS.some((trusted) => outletPart === trusted || outletPart.includes(trusted));
}

export function isFreshNewsTimestamp(pubRaw: string, maxAgeHours = 48): boolean {
  if (!pubRaw) return true;
  const ts = new Date(pubRaw).getTime();
  if (Number.isNaN(ts)) return true;
  return Date.now() - ts <= maxAgeHours * 60 * 60 * 1000;
}

function cleanGoogleNewsDescription(descRaw: string, title: string): string {
  // Google News RSS <description> contains <ol><li>...</li></ol> of multiple outlets; grab only the first snippet
  const firstLi = descRaw.match(/<li[^>]*>([\s\S]*?)<\/li>/i)?.[1] || descRaw;
  const decoded = decodeHtmlEntities(firstLi).replace(/\s+/g, ' ').trim();
  if (!decoded || decoded.toLowerCase() === title.toLowerCase()) return '';
  return decoded.slice(0, 200);
}

export function getFestivalSignals(nowOverride?: Date): ScoutSignal[] {
  const baseDate = nowOverride || new Date();
  const istNow = new Date(baseDate.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const mm = String(istNow.getMonth() + 1).padStart(2, '0');
  const dd = String(istNow.getDate()).padStart(2, '0');
  const mmdd = `${mm}-${dd}`;
  const yyyy = istNow.getFullYear();
  const yyyymmdd = `${yyyy}-${mmdd}`;

  // Strictly match ONLY today's real IST date against verified Indian festivals
  const matched = INDIAN_FESTIVALS.filter(
    (f) => (f.yyyymmdd && f.yyyymmdd === yyyymmdd) || (f.mmdd && f.mmdd === mmdd)
  );
  if (matched.length > 0) {
    return matched.map((f) => ({
      id: makeId('fest', `${yyyy}-${mmdd}_${f.name}`),
      source: `Indian Festival Calendar (IST · ${yyyy}-${mmdd})`,
      category: 'festival',
      title: `${f.name} (${dd}/${mm}/${yyyy} IST)`,
      summary: f.angle,
      url: `https://www.timeanddate.com/holidays/india/${yyyy}`,
      publishedAt: istNow.toISOString(),
      isHypeEvent: true,
      hypeStage: 'festival',
      isVerifiedLive: true,
    }));
  }

  // Real Friday / Weekend cinema calendar match on today's actual IST day
  const day = istNow.getDay();
  if (day === 5) {
    return [
      {
        id: makeId('fest', `friday_${yyyy}-${mmdd}`),
        source: `Indian Cinema Calendar (IST · ${yyyy}-${mmdd})`,
        category: 'festival',
        title: `Friday Release Day (${dd}/${mm}/${yyyy} IST)`,
        summary: 'Aaj Friday hai — theatre outing ya ghar pe OTT binge? Poll + fresh weekend watchlist.',
        url: `https://www.timeanddate.com/calendar/?year=${yyyy}&country=35`,
        publishedAt: istNow.toISOString(),
        isHypeEvent: true,
        hypeStage: 'festival',
        isVerifiedLive: true,
      },
    ];
  }

  if (day === 0 || day === 6) {
    return [
      {
        id: makeId('fest', `weekend_${yyyy}-${mmdd}`),
        source: `Indian Cinema Calendar (IST · ${yyyy}-${mmdd})`,
        category: 'festival',
        title: `Weekend Watchlist Club (${dd}/${mm}/${yyyy} IST)`,
        summary: 'Weekend cinema adda — share your honest theatre or OTT pick with FlimfyBox.',
        url: `https://www.timeanddate.com/calendar/?year=${yyyy}&country=35`,
        publishedAt: istNow.toISOString(),
        isHypeEvent: true,
        hypeStage: 'festival',
        isVerifiedLive: true,
      },
    ];
  }

  // No festival or weekend today — return empty rather than faking one
  return [];
}

async function fetchGoogleNews(): Promise<ScoutSignal[]> {
  const results: ScoutSignal[] = [];

  await Promise.allSettled(
    GOOGLE_NEWS_QUERIES.map(async ({ category, query }) => {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-IN&gl=IN&ceid=IN:en`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'FlimfyBoxScout/1.0' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return;
      const xml = await res.text();
      const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
      for (const block of itemMatches.slice(0, 4)) {
        const titleRaw = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
        const linkRaw = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
        const pubRaw = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '';
        const descRaw = block.match(/<description>([\s\S]*?)<\/description>/)?.[1] || '';

        const title = decodeHtmlEntities(titleRaw);
        const cleanLink = linkRaw.trim();
        if (!title || !cleanLink.startsWith('https://')) continue;
        if (!isCredibleEntertainmentHeadline(title)) continue;
        if (!isFreshNewsTimestamp(pubRaw, 48)) continue;
        const { isHypeEvent, hypeStage } = detectHype(title);
        results.push({
          id: makeId('gnews', title),
          source: 'Google News RSS',
          category,
          title,
          summary: cleanGoogleNewsDescription(descRaw, title) || title,
          url: cleanLink,
          publishedAt: pubRaw ? new Date(pubRaw).toISOString() : new Date().toISOString(),
          isHypeEvent,
          hypeStage,
          isVerifiedLive: true,
        });
      }
    })
  );

  return results;
}

async function fetchYouTubeTrailers(): Promise<ScoutSignal[]> {
  const results: ScoutSignal[] = [];

  await Promise.allSettled(
    YOUTUBE_CHANNELS.map(async (channel) => {
      const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${channel.id}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'FlimfyBoxScout/1.0' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return;
      const xml = await res.text();
      const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
      for (const entry of entries.slice(0, 3)) {
        const title = decodeHtmlEntities(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '');
        const videoId = (entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1] || '').trim();
        const published = (entry.match(/<published>([^<]+)<\/published>/)?.[1] || '').trim();
        if (!title || !videoId) continue;
        const { isHypeEvent, hypeStage } = detectHype(title);
        results.push({
          id: makeId('yt', videoId),
          source: `YouTube · ${channel.name}`,
          category: 'trailer',
          title,
          summary: `Official video upload on ${channel.name} — ready for instant Hinglish reaction & poll.`,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          publishedAt: published || new Date().toISOString(),
          isHypeEvent: isHypeEvent || /trailer|teaser|look|promo/i.test(title),
          hypeStage: /trailer|teaser|special look|official/i.test(title) ? 'post_release' : hypeStage,
          isVerifiedLive: true,
          backdropUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        });
      }
    })
  );

  return results;
}

const TELEGRAM_HANDLE_REGEX = /^[A-Za-z0-9_]{4,32}$/;

export function extractPublicTelegramHandle(input: string): {
  handle: string | null;
  error?: string;
} {
  const raw = String(input || '').trim();
  if (!raw) return { handle: null, error: 'Enter a public Telegram channel link or @username.' };

  // Detect private invite links or numeric channel IDs clearly
  if (/t\.me\/(\+|joinchat\/)/i.test(raw) || /^-\d{6,}$/.test(raw)) {
    return {
      handle: null,
      error:
        'Private invite links (t.me/+...) and numeric -100 IDs cannot be monitored via t.me/s/ without a userbot. Use a public channel link (t.me/username) or @username.',
    };
  }

  let candidate = raw
    .replace(/^https?:\/\/(www\.)?(t\.me|telegram\.me)\/(s\/)?/i, '')
    .replace(/^(t\.me|telegram\.me)\/(s\/)?/i, '')
    .replace(/^@/, '')
    .split(/[/?#]/)[0]
    .trim();

  if (!TELEGRAM_HANDLE_REGEX.test(candidate)) {
    return {
      handle: null,
      error: 'Invalid public username. Paste a link like https://t.me/tseries or @tseries.',
    };
  }
  return { handle: candidate };
}

export async function verifyPublicTelegramChannel(input: string): Promise<{
  ok: boolean;
  handle?: string;
  title?: string;
  postCount?: number;
  latestSnippet?: string;
  previewUrl?: string;
  error?: string;
}> {
  const parsed = extractPublicTelegramHandle(input);
  if (!parsed.handle) {
    return { ok: false, error: parsed.error };
  }
  const handle = parsed.handle;
  const previewUrl = `https://t.me/s/${handle}`;

  try {
    const res = await fetch(previewUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FlimfyBoxScout/1.0)' },
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) {
      return { ok: false, handle, error: `Could not reach ${previewUrl} (HTTP ${res.status}).` };
    }
    const html = await res.text();
    const titleRaw =
      html.match(/<div class="tgme_channel_info_header_title"[^>]*><span[^>]*>([\s\S]*?)<\/span>/)?.[1] ||
      '';
    const title = decodeHtmlEntities(titleRaw) || `@${handle}`;
    const matches = [
      ...html.matchAll(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/g),
    ];
    if (matches.length === 0) {
      return {
        ok: false,
        handle,
        error: `@${handle} is either private, does not exist, or has public web preview disabled.`,
      };
    }
    const latestClean = decodeHtmlEntities(matches[matches.length - 1]?.[1] || '');
    return {
      ok: true,
      handle,
      title,
      postCount: matches.length,
      latestSnippet: latestClean.slice(0, 160),
      previewUrl,
    };
  } catch (err) {
    return {
      ok: false,
      handle,
      error: err instanceof Error ? err.message : 'Network error verifying Telegram channel.',
    };
  }
}

async function fetchPublicTelegramChannels(handles: string[]): Promise<ScoutSignal[]> {
  const results: ScoutSignal[] = [];
  const validHandles = handles
    .map((h) => extractPublicTelegramHandle(h).handle)
    .filter((h): h is string => Boolean(h))
    .slice(0, 8);

  await Promise.allSettled(
    validHandles.map(async (handle) => {
      // Strictly constructed public Telegram web preview URL (zero userbot, SSRF-safe)
      const baseUrl = `https://t.me/s/${handle}`;
      const res = await fetch(baseUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FlimfyBoxScout/1.0)' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) return;
      const html = await res.text();

      const blocks = html.split('<div class="tgme_widget_message_wrap').slice(1);
      for (const block of blocks.slice(-4).reverse()) {
        const textMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
        const clean = decodeHtmlEntities(textMatch?.[1] || '');
        if (clean.length < 24) continue;
        const postHref =
          block.match(/<a class="tgme_widget_message_date"[^>]*href="(https:\/\/t\.me\/[^"]+)"/)?.[1] ||
          baseUrl;
        const datetimeIso =
          block.match(/<time[^>]*datetime="([^"]+)"/)?.[1] || new Date().toISOString();

        const photoMatch = block.match(/tgme_widget_message_photo_wrap[^>]*background-image:url\('(https:\/\/[^']+)'\)/i);
        const title = clean.slice(0, 108) + (clean.length > 108 ? '...' : '');
        const { isHypeEvent, hypeStage } = detectHype(clean);
        results.push({
          id: makeId('tg', `${handle}_${postHref}_${title}`),
          source: `Public Telegram · @${handle}`,
          category: 'competitor',
          title,
          summary: clean.slice(0, 260),
          url: postHref.startsWith('https://t.me/') ? postHref : baseUrl,
          publishedAt: datetimeIso,
          isHypeEvent,
          hypeStage,
          isVerifiedLive: true,
          backdropUrl: photoMatch?.[1] || undefined,
        });
      }
    })
  );

  return results;
}

async function fetchTmdbTrending(): Promise<ScoutSignal[]> {
  const apiKey = process.env.TMDB_API_KEY?.trim();
  if (!apiKey) return [];

  const results: ScoutSignal[] = [];
  try {
    const res = await fetch(
      `https://api.themoviedb.org/3/trending/movie/day?api_key=${encodeURIComponent(apiKey)}&language=en-US`,
      { signal: AbortSignal.timeout(9000) }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        id: number;
        title?: string;
        overview?: string;
        release_date?: string;
        popularity?: number;
        backdrop_path?: string;
      }>;
    };
    for (const movie of (data.results || []).slice(0, 5)) {
      if (!movie.title) continue;
      results.push({
        id: makeId('tmdb', `${movie.id}`),
        source: 'TMDB Free API · Trending',
        category: 'tmdb',
        title: `${movie.title} (${(movie.release_date || 'TBA').slice(0, 4)})`,
        summary: (movie.overview || '').slice(0, 220),
        url: `https://www.themoviedb.org/movie/${movie.id}`,
        publishedAt: movie.release_date || new Date().toISOString(),
        isHypeEvent: (movie.popularity || 0) > 85,
        hypeStage: 'standard',
        isVerifiedLive: true,
        backdropUrl: movie.backdrop_path ? `https://image.tmdb.org/t/p/w1280${movie.backdrop_path}` : undefined,
      });
    }
  } catch {
    return [];
  }
  return results;
}

export async function runLiveScout(competitorHandles: string[]): Promise<ScoutSignal[]> {
  const festivalSignals = getFestivalSignals();
  const [news, yt, tg, tmdb] = await Promise.all([
    fetchGoogleNews(),
    fetchYouTubeTrailers(),
    fetchPublicTelegramChannels(competitorHandles),
    fetchTmdbTrending(),
  ]);

  const merged = [...festivalSignals, ...yt, ...tmdb, ...news, ...tg];

  // Deduplicate by ID and sort hype/festival first
  const seen = new Set<string>();
  const unique = merged.filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });

  unique.sort((a, b) => {
    if (a.category === 'festival' && b.category !== 'festival') return -1;
    if (b.category === 'festival' && a.category !== 'festival') return 1;
    if (a.isHypeEvent !== b.isHypeEvent) return a.isHypeEvent ? -1 : 1;
    return 0;
  });

  return unique.slice(0, 28);
}

function extractYouTubeVideoId(url?: string): string | null {
  if (!url) return null;
  const watchMatch = url.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (watchMatch?.[1]) return watchMatch[1];
  const shortMatch = url.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  return shortMatch?.[1] || null;
}

export function buildTmdbSearchCandidates(rawTitle: string): string[] {
  const candidates: string[] = [];

  // 1. Quoted title takes top priority (e.g., "Shah Rukh Khan's 'King' Trailer..." -> "King")
  const quotedMatches = [...rawTitle.matchAll(/['"‘’“”]([A-Za-z0-9][A-Za-z0-9\s:.-]{1,40})['"‘’“”]/g)];
  for (const m of quotedMatches) {
    const q = m[1].trim();
    if (q.length >= 2 && !/^(trailer|teaser|review|official)$/i.test(q)) {
      candidates.push(q);
    }
  }

  // 2. Title before colon often names the film (e.g., "King trailer to release today: What to expect...")
  const beforeColon = rawTitle.split(/[:|–—-]/)[0] || '';
  const cleanBeforeColon = beforeColon
    .replace(/\b(official|trailer|teaser|special look|first look|to release today|releasing today|drop|drops|dropped|out now|release date|box office|collection|review|update|news|netflix|prime video|hotstar|jiohotstar|ott|hindi|dubbed|full movie|watch|breaking|marvel|bollywood|hollywood|what to expect)\b/gi, ' ')
    .replace(/['"‘’“”!?()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanBeforeColon.length >= 2 && cleanBeforeColon.split(/\s+/).length <= 4) {
    candidates.push(cleanBeforeColon);
  }

  const withoutOutlet = rawTitle
    .replace(/\s[-|–—]\s[^-|–—]{2,50}$/, '')
    .replace(/\b(shah rukh khan'?s?|salman khan'?s?|ranbir kapoor'?s?|hrithik roshan'?s?|prabhas'?s?|allu arjun'?s?|shraddha kapoor'?s?|suhana khan'?s?)\b/gi, ' ')
    .replace(/\b(official|trailer|teaser|special look|first look|to release today|releasing today|what to expect|drop|drops|dropped|out now|release date|box office|collection|review|update|news|netflix|prime video|hotstar|jiohotstar|ott|hindi|dubbed|full movie|watch|breaking|marvel|bollywood|hollywood)\b/gi, ' ')
    .replace(/[|!?:;"'‘’“”()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (withoutOutlet.length >= 2) candidates.push(withoutOutlet.slice(0, 50));

  const words = withoutOutlet.split(/\s+/).filter((w) => w.length >= 2);
  if (words.length >= 3) candidates.push(words.slice(0, 3).join(' '));
  if (words.length >= 2) candidates.push(words.slice(0, 2).join(' '));
  if (words.length >= 1 && words[0].length >= 3) candidates.push(words[0]);

  return Array.from(new Set(candidates.map((c) => c.trim()).filter((c) => c.length >= 2))).slice(0, 4);
}

interface TmdbTitleMatch {
  title?: string;
  name?: string;
  release_date?: string;
  first_air_date?: string;
  backdrop_path?: string | null;
  poster_path?: string | null;
  popularity?: number;
}

export function pickBestTmdbMovieOrTvBackdrop(
  results: TmdbTitleMatch[],
  query: string,
  preferIndianOrRecentYear = true
): string | undefined {
  const normQ = query.trim().toLowerCase();
  const currentYear = new Date().getFullYear();

  const scored = results
    .filter((r) => Boolean(r.backdrop_path || r.poster_path))
    .map((r) => {
      const title = String(r.title || r.name || '').trim().toLowerCase();
      const dateStr = String(r.release_date || r.first_air_date || '');
      const year = Number(dateStr.slice(0, 4)) || 0;
      let score = 0;

      // Exact title match beats partial matches like "The Lion King" or "Return of the King"
      if (title === normQ) score += 120;
      else if (title.startsWith(normQ)) score += 35;
      else if (title.includes(normQ)) score += 15;

      // Prefer recent or upcoming releases over 20-year-old classics
      if (preferIndianOrRecentYear && year >= currentYear - 2 && year <= currentYear + 3) {
        score += 55;
      } else if (year > 0 && year < currentYear - 10) {
        score -= 15;
      }

      // Strongly prefer landscape 16:9 backdrop over vertical poster
      if (r.backdrop_path) score += 30;
      score += Math.min(20, (r.popularity || 0) / 10);

      return { r, score };
    })
    .sort((a, b) => b.score - a.score);

  const best = scored[0]?.r;
  if (!best) return undefined;
  if (best.backdrop_path) return `https://image.tmdb.org/t/p/w1280${best.backdrop_path}`;
  if (best.poster_path) return `https://image.tmdb.org/t/p/w780${best.poster_path}`;
  return undefined;
}

/**
 * Resolves a real HD LANDSCAPE visual (YouTube thumbnail or TMDB movie/TV backdrop)
 * so autonomous news/trailer posts NEVER use cropped actor portrait headshots.
 */
export async function resolveVisualBackdropForTopic(params: {
  title: string;
  sourceUrl?: string;
  existingUrl?: string;
}): Promise<string | undefined> {
  if (params.existingUrl && params.existingUrl.startsWith('https://')) {
    return params.existingUrl;
  }

  const ytId = extractYouTubeVideoId(params.sourceUrl);
  if (ytId) {
    return `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
  }

  const apiKey = process.env.TMDB_API_KEY?.trim();
  const candidates = buildTmdbSearchCandidates(params.title);

  if (apiKey) {
    const isBearer = apiKey.startsWith('eyJ');
    for (const query of candidates) {
      for (const endpoint of ['movie', 'tv'] as const) {
        try {
          const tmdbUrl = isBearer
            ? `https://api.themoviedb.org/3/search/${endpoint}?query=${encodeURIComponent(query)}&include_adult=false&language=en-US`
            : `https://api.themoviedb.org/3/search/${endpoint}?api_key=${encodeURIComponent(apiKey)}&query=${encodeURIComponent(query)}&include_adult=false&language=en-US`;
          const res = await fetch(tmdbUrl, {
            headers: isBearer ? { Authorization: `Bearer ${apiKey}` } : undefined,
            signal: AbortSignal.timeout(6000),
          });
          if (!res.ok) continue;
          const data = (await res.json()) as { results?: TmdbTitleMatch[] };
          const pickedUrl = pickBestTmdbMovieOrTvBackdrop(data.results || [], query);
          if (pickedUrl) return pickedUrl;
        } catch {
          // Try next candidate/endpoint
        }
      }
    }
  }

  // Zero-key fallback: Wikipedia opensearch + REST summary image for major movies/shows
  for (const query of candidates.slice(0, 2)) {
    try {
      const searchRes = await fetch(
        `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(`${query} film`)}&limit=2&namespace=0&format=json`,
        { headers: { 'User-Agent': 'FlimfyBoxBot/1.0' }, signal: AbortSignal.timeout(5000) }
      );
      if (!searchRes.ok) continue;
      const openData = (await searchRes.json()) as [string, string[]];
      const pageTitle = openData?.[1]?.[0];
      if (!pageTitle) continue;
      const sumRes = await fetch(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle.replace(/\s+/g, '_'))}`,
        { headers: { 'User-Agent': 'FlimfyBoxBot/1.0' }, signal: AbortSignal.timeout(5000) }
      );
      if (!sumRes.ok) continue;
      const sumData = (await sumRes.json()) as {
        description?: string;
        originalimage?: { source?: string; width?: number; height?: number };
        thumbnail?: { source?: string; width?: number; height?: number };
      };
      const isFilmPage = /(film|movie|cinema|television series|web series|anime)/i.test(sumData.description || '');
      if (!isFilmPage) continue;
      const imgObj = sumData.originalimage?.source ? sumData.originalimage : sumData.thumbnail;
      const wikiImg = imgObj?.source;
      const dimsOk =
        !imgObj?.width || !imgObj?.height || imgObj.width >= imgObj.height * 0.85;
      if (dimsOk && wikiImg && wikiImg.startsWith('https://') && !/\.svg(\?|$)/i.test(wikiImg)) {
        return wikiImg;
      }
    } catch {
      // Ignore
    }
  }
  return undefined;
}

export function inspectImageBufferDimensions(
  buffer: Buffer
): { width: number; height: number; isLandscapeOrSquare: boolean } | null {
  if (!buffer || buffer.length < 24) return null;

  // PNG IHDR header: 89 50 4E 47 ... width @ 16..19, height @ 20..23 (big-endian)
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer.length >= 24
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height, isLandscapeOrSquare: width / height >= 0.85 };
    }
  }

  // JPEG SOF0 (0xC0) / SOF2 (0xC2) markers
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) {
          return { width, height, isLandscapeOrSquare: width / height >= 0.85 };
        }
      }
      const segLen = buffer.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }

  return null;
}

