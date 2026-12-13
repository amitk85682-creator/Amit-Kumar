import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import type { DostDownloadButton, ScoutSignal } from '../src/types.ts';
import { DEFAULT_MOVIE_QUALITIES, normalizeQualities } from './cinemaMinimal.ts';

export interface LiveFactItem {
  title: string;
  source: string;
  publishedAt: string;
  origin: 'scout_cache' | 'live_google_news' | 'live_tmdb';
}

export interface CatalogItem {
  id?: string;
  title: string;
  year?: string;
  type?: string;
  language?: string;
  genre?: string;
  contentTier?: string;
}

export interface DostGroundingContext {
  istNowLabel: string;
  istDateIso: string;
  facts: LiveFactItem[];
  catalogMatches: CatalogItem[];
  catalogConfigured: boolean;
  catalogChecked: boolean;
  specificTitleMissingInCatalog: boolean;
  requestedMissingTitle?: string;
  catalogSource?: string;
  factQueryUsed?: string;
}

const HINGLISH_STOPWORDS = new Set([
  'aaj', 'kal', 'raat', 'subah', 'shaam', 'bhai', 'bro', 'yaar', 'dost', 'boss', 'sir', 'ji',
  'kya', 'kab', 'kaise', 'kahan', 'kaun', 'kyu', 'kyun', 'koi', 'kuch', 'aur', 'par', 'pe',
  'mein', 'me', 'se', 'ko', 'ka', 'ki', 'ke', 'hai', 'hain', 'tha', 'thi', 'the', 'ho', 'hoga',
  'aa', 'aaya', 'aane', 'wala', 'wali', 'raha', 'rahi', 'rahe', 'kar', 'karo', 'karna', 'dekh',
  'dekhna', 'dekhu', 'dekhein', 'bata', 'batao', 'suggest', 'recommend', 'please', 'pls', 'plz',
  'mast', 'acchi', 'accha', 'best', 'good', 'nice', 'real', 'true', 'fake', 'liye', 'for',
  'the', 'is', 'are', 'was', 'were', 'will', 'can', 'you', 'your', 'my', 'on', 'in', 'to',
  'of', 'and', 'or', 'any', 'some', 'about', 'movie', 'movies', 'film', 'films', 'series',
  'web', 'show', 'shows', 'netflix', 'prime', 'hotstar', 'ott', 'flimfybox', 'flimfy', 'hype',
  'available', 'milegi', 'milega', 'mil', 'jayegi', 'jayega', 'download', 'link', 'watch',
  'kaisi', 'kaisa', 'mind', 'bending', 'underrated', 'worth', 'hai', 'bhi', 'nahi', 'ya',
]);

const GENRE_KEYWORDS = new Set([
  'thriller', 'horror', 'comedy', 'action', 'romcom', 'romance', 'sci-fi', 'scifi',
  'mystery', 'crime', 'suspense', 'drama', 'anime', 'south', 'bollywood', 'hollywood',
  'korean', 'kdrama', 'adventure', 'fantasy', 'documentary', 'family', 'animation',
]);

const CONVERSATIONAL_MARKERS_RE =
  /(\?|\b(bhai|bro|yaar|dost|koi|suggest|recommend|batao|bata|kaisi|kaisa|kaise|kab|when|why|kyu|kyun|dekhna|dekhu|dekh|hai|hain|kya|milegi|milega|mil|available|review|climax|ending|spoiler|hype|trailer|teaser|special look|news|update|best|top|mast|acchi|accha|underrated|vs|worth|good|bad|mid|flop|hit|collection|box office|watch|binge|watchlist|suggest|flimfy|flimfybox)\b)/i;

const EXPLICIT_TIER_RE = /(explicit|adult|nsfw|18\+|xxx|erotic)/i;

let pgPoolCache: {
  url: string;
  pool: Pool;
  columns: string[] | null;
  movieFilesColumns: string[] | null | undefined;
} | null = null;

function getReadOnlyPgPool(dbUrl: string): Pool {
  if (pgPoolCache && pgPoolCache.url === dbUrl) {
    return pgPoolCache.pool;
  }
  if (pgPoolCache) {
    pgPoolCache.pool.end().catch(() => {});
  }
  const isLocal = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(dbUrl);
  const pool = new Pool({
    connectionString: dbUrl,
    max: 3,
    connectionTimeoutMillis: 4500,
    idleTimeoutMillis: 15000,
    options: '-c default_transaction_read_only=on',
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  });
  pgPoolCache = { url: dbUrl, pool, columns: null, movieFilesColumns: undefined };
  return pool;
}

async function fetchMovieQualitiesMap(
  pool: Pool,
  dbUrl: string,
  movieIds: string[]
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const cleanIds = Array.from(new Set(movieIds.map((id) => String(id || '').trim()).filter(Boolean)));
  if (cleanIds.length === 0) return result;

  try {
    let mfCols = pgPoolCache && pgPoolCache.url === dbUrl ? pgPoolCache.movieFilesColumns : undefined;
    if (mfCols === undefined) {
      const colRes = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'movie_files'`
      );
      mfCols = colRes.rows.map((r) => r.column_name.toLowerCase());
      if (pgPoolCache && pgPoolCache.url === dbUrl) {
        pgPoolCache.movieFilesColumns = mfCols;
      }
    }
    if (!mfCols || mfCols.length === 0) return result;

    const fkCol = mfCols.find((c) => c === 'movie_id' || c === 'movieid' || c === 'movies_id');
    if (!fkCol) return result;

    const qualityCols = ['quality', 'resolution', 'label', 'file_name', 'filename', 'title', 'name', 'caption'].filter(
      (c) => mfCols!.includes(c)
    );
    if (qualityCols.length === 0) return result;

    const selectCols = qualityCols.map((c) => `"${c}"`).join(', ');
    const rowsRes = await pool.query<Record<string, unknown>>(
      `SELECT "${fkCol}"::text AS __movie_id, ${selectCols} FROM movie_files WHERE "${fkCol}"::text = ANY($1::text[])`,
      [cleanIds]
    );

    const rawByMovie = new Map<string, string[]>();
    for (const row of rowsRes.rows) {
      const mId = String(row.__movie_id ?? '').trim();
      if (!mId) continue;
      const bucket = rawByMovie.get(mId) || [];
      for (const col of qualityCols) {
        const v = row[col];
        if (v !== undefined && v !== null && String(v).trim()) {
          bucket.push(String(v).trim());
        }
      }
      rawByMovie.set(mId, bucket);
    }

    for (const [mId, rawVals] of rawByMovie.entries()) {
      result.set(mId, normalizeQualities(rawVals));
    }
  } catch {
    // Gracefully fall back to default qualities
  }

  return result;
}

export function isRawMovieSearchQuery(
  message: string,
  options?: { isMentioned?: boolean; isReplyToBot?: boolean }
): boolean {
  if (options?.isMentioned || options?.isReplyToBot) return false;
  const trimmed = (message || '').trim();
  if (!trimmed) return false;
  if (CONVERSATIONAL_MARKERS_RE.test(trimmed)) return false;

  // Strip punctuation/years to count core words
  const words = trimmed
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  // Plain 1-2 word raw search queries (or title + 4-digit year / season like "Pushpa 2 2024")
  // are meant for the main FlimfyBox search bot in the group — Movie-Dost stays silent to avoid clashing.
  if (words.length >= 1 && words.length <= 2) {
    return true;
  }
  if (words.length === 3 && (/^(19|20)\d{2}$/.test(words[2]) || /^s\d{1,2}$/i.test(words[2]))) {
    return true;
  }
  return false;
}

export function getCurrentIstInfo(): { istNowLabel: string; istDateIso: string } {
  const now = new Date();
  const istNowLabel = now.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  const istDateIso = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return { istNowLabel: `${istNowLabel} IST`, istDateIso };
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractSearchTokens(message: string): string[] {
  const cleaned = message
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[^a-zA-Z0-9\s:]/g, ' ')
    .toLowerCase();
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^:+|:+$/g, ''))
    .filter((t) => t.length >= 2 && !HINGLISH_STOPWORDS.has(t));
  return [...new Set(tokens)].slice(0, 8);
}

export function needsLiveFactCheck(message: string): boolean {
  const lower = message.toLowerCase();
  return /\b(kab|when|release|aaya|aane|aa raha|aa rahi|special look|trailer|teaser|first look|news|update|box office|collection|drop|dropped|hype|cast|rdj|doom|doomsday|avengers|marvel|dc|pushpa|kalki|war 2|toxic|king|spirit|ramayana|dune|spider|batman|one piece|jujutsu|demon slayer|solo leveling|season \d|part \d|leak|leaked|confirm|confirmed|official|real hai|review|verdict|hit|flop|ott date|ott release)\b/i.test(
    lower
  );
}

export function needsCatalogCheck(message: string): boolean {
  const lower = message.toLowerCase();
  return /\b(recommend|suggest|batao|bata de|dekhna|dekhu|kya dekhu|thriller|horror|comedy|action|romcom|romance|sci-fi|mystery|crime|suspense|mind-bending|underrated|series|movie|film|anime|netflix|prime|hotstar|jiocinema|ott|available|milegi|milega|mil jayegi|kahan dekhu|kaha dekhu|link|download|flimfybox|watchlist|binge|kaisi hai|kaisa hai|hai kya)\b/i.test(
    lower
  );
}

export function isRecommendationQuery(message: string): boolean {
  return /\b(recommend|suggest|batao|bata de|kya dekhu|koi\s+(?:mast|acchi|accha|best|good|badiya|new|underrated|thriller|horror|comedy|action|movie|film|series|anime)|watchlist|binge)\b/i.test(
    message
  );
}

export function searchScoutCache(message: string, signals: ScoutSignal[]): LiveFactItem[] {
  const tokens = extractSearchTokens(message);
  if (tokens.length === 0 || !Array.isArray(signals) || signals.length === 0) {
    return [];
  }

  const scored: Array<{ score: number; signal: ScoutSignal }> = [];
  for (const sig of signals) {
    const hay = `${sig.title} ${sig.summary} ${sig.source}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (hay.includes(token)) {
        score += token.length >= 5 ? 3 : 2;
      }
    }
    if (score >= 2) {
      scored.push({ score, signal: sig });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 4).map(({ signal }) => ({
    title: signal.title,
    source: signal.source,
    publishedAt: signal.publishedAt || 'Recent',
    origin: 'scout_cache',
  }));
}

async function fetchRssItemsSorted(
  query: string,
  matchTokens: string[]
): Promise<Array<LiveFactItem & { ts: number; matchScore: number }>> {
  const q = query.trim().slice(0, 140);
  if (!q) return [];
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'FlimfyBoxMovieDost/1.0' },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 40);
    const parsedList: Array<LiveFactItem & { ts: number; matchScore: number }> = [];

    for (const match of items) {
      const block = match[1];
      const titleRaw = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '';
      const pubDateRaw = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
      const sourceRaw = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] || 'Google News';
      const title = decodeXmlEntities(titleRaw);
      if (!title) continue;

      const parsedDate = pubDateRaw ? new Date(pubDateRaw) : null;
      const validTs = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.getTime() : 0;
      const formattedDate =
        validTs > 0
          ? new Date(validTs).toLocaleDateString('en-IN', {
              timeZone: 'Asia/Kolkata',
              day: 'numeric',
              month: 'short',
              year: 'numeric',
            })
          : pubDateRaw.trim() || 'Recent';

      const lowerTitle = title.toLowerCase();
      let matchScore = 0;
      for (const tok of matchTokens) {
        if (lowerTitle.includes(tok)) {
          matchScore += tok.length >= 5 ? 3 : 2;
        }
      }
      if (/\b(special look|companion|featurette|disney\+|trailer|release|dec|hindi)\b/i.test(lowerTitle)) {
        matchScore += 2;
      }

      parsedList.push({
        title,
        source: decodeXmlEntities(sourceRaw) || 'Google News',
        publishedAt: formattedDate,
        origin: 'live_google_news',
        ts: validTs,
        matchScore,
      });
    }

    parsedList.sort((a, b) => {
      const dayDiff = Math.floor(b.ts / 86_400_000) - Math.floor(a.ts / 86_400_000);
      if (dayDiff !== 0) return dayDiff;
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      return b.ts - a.ts;
    });
    return parsedList;
  } catch {
    return [];
  }
}

export async function fetchLiveGoogleNewsForQuery(
  rawQuery: string,
  tokens: string[] = []
): Promise<LiveFactItem[]> {
  const cleanTokens = tokens.length > 0 ? tokens : extractSearchTokens(rawQuery);
  const coreQuery = cleanTokens.slice(0, 4).join(' ') || rawQuery.trim();
  if (!coreQuery) return [];

  const [recent14d, broadNewest] = await Promise.all([
    fetchRssItemsSorted(`${coreQuery} when:14d`, cleanTokens),
    fetchRssItemsSorted(rawQuery.trim(), cleanTokens),
  ]);

  const combined: LiveFactItem[] = [];
  const seen = new Set<string>();
  const addItems = (list: Array<LiveFactItem & { ts: number; matchScore: number }>, limit: number) => {
    const strongFirst = [
      ...list.filter((i) => i.matchScore >= 4),
      ...list.filter((i) => i.matchScore < 4),
    ];
    let added = 0;
    for (const item of strongFirst) {
      const key = item.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({
        title: item.title,
        source: item.source,
        publishedAt: item.publishedAt,
        origin: 'live_google_news',
      });
      added += 1;
      if (added >= limit) break;
    }
  };

  addItems(recent14d, 4);
  addItems(broadNewest, 2);
  return combined.slice(0, 5);
}

async function fetchLiveTmdbSearch(rawQuery: string): Promise<LiveFactItem[]> {
  const apiKey = process.env.TMDB_API_KEY?.trim();
  const q = rawQuery.trim().slice(0, 100);
  if (!apiKey || !q) return [];
  const url = `https://api.themoviedb.org/3/search/multi?api_key=${encodeURIComponent(apiKey)}&query=${encodeURIComponent(q)}&include_adult=false&language=en-US&page=1`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'FlimfyBoxMovieDost/1.0' },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        media_type?: string;
        title?: string;
        name?: string;
        release_date?: string;
        first_air_date?: string;
        overview?: string;
      }>;
    };
    return (data.results || [])
      .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
      .slice(0, 3)
      .map((r) => {
        const name = (r.title || r.name || '').trim();
        const rel = r.release_date || r.first_air_date || 'Date TBA';
        const snippet = (r.overview || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        return {
          title: `${name} (${r.media_type === 'tv' ? 'Series' : 'Movie'}, Release: ${rel})${snippet ? ` - ${snippet}` : ''}`,
          source: 'TMDB Live',
          publishedAt: rel,
          origin: 'live_tmdb' as const,
        };
      })
      .filter((item) => Boolean(item.title));
  } catch {
    return [];
  }
}

function isSafeStandardItem(row: Record<string, unknown>): boolean {
  if (row.is_adult === true || row.adult === true) return false;
  const tierRaw = row.content_tier ?? row.contentTier ?? row.tier;
  if (tierRaw !== undefined && tierRaw !== null && String(tierRaw).trim() !== '') {
    const tier = String(tierRaw).trim().toLowerCase();
    if (tier !== 'standard') return false;
  }
  const combinedMeta = `${row.content_tier || ''} ${row.category || ''} ${row.genre || ''}`;
  if (EXPLICIT_TIER_RE.test(combinedMeta)) return false;
  return true;
}

function normalizeCatalogPayload(payload: unknown): CatalogItem[] {
  let rows: unknown[] = [];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const candidate =
      obj.results ||
      obj.items ||
      obj.movies ||
      obj.titles ||
      obj.data ||
      obj.content ||
      obj.catalog ||
      obj.files ||
      obj.rows ||
      obj.records;
    if (Array.isArray(candidate)) {
      rows = candidate;
    } else if (candidate && typeof candidate === 'object') {
      const nested = candidate as Record<string, unknown>;
      const inner = nested.items || nested.results || nested.movies || nested.data || nested.rows;
      if (Array.isArray(inner)) rows = inner;
    }
  }
  const items: CatalogItem[] = [];
  for (const row of rows.slice(0, 20)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (!isSafeStandardItem(r)) continue;
    const title = String(
      r.title || r.name || r.movie_name || r.movieTitle || r.file_name || r.movie || ''
    ).trim();
    if (!title) continue;
    const rawId = r.id ?? r.movie_id ?? r.movieId ?? r._id;
    const id = rawId !== undefined && rawId !== null && String(rawId).trim() ? String(rawId).trim() : undefined;
    const tier = r.content_tier ?? r.contentTier;
    items.push({
      id,
      title: title.slice(0, 120),
      year: r.year || r.release_year ? String(r.year || r.release_year).slice(0, 8) : undefined,
      type: r.type || r.media_type ? String(r.type || r.media_type).slice(0, 24) : undefined,
      language: r.language || r.lang ? String(r.language || r.lang).slice(0, 24) : undefined,
      genre: r.genre || r.genres ? String(r.genre || r.genres).slice(0, 60) : undefined,
      contentTier: tier ? String(tier).trim().toLowerCase() : 'standard',
    });
  }
  return items;
}

async function queryReadOnlyPostgresMovies(
  dbUrl: string,
  tokens: string[],
  allowRecommendationFallback: boolean
): Promise<CatalogItem[]> {
  try {
    const pool = getReadOnlyPgPool(dbUrl);
    let cols = pgPoolCache?.columns || null;
    if (!cols) {
      const colRes = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'movies'`
      );
      cols = colRes.rows.map((r) => r.column_name.toLowerCase());
      if (pgPoolCache && pgPoolCache.url === dbUrl) {
        pgPoolCache.columns = cols;
      }
    }
    if (!cols || cols.length === 0 || !cols.includes('id') || !cols.includes('title')) {
      return [];
    }

    const hasTier = cols.includes('content_tier');
    const tierClause = hasTier ? `LOWER(COALESCE(content_tier::text, '')) = 'standard'` : 'TRUE';
    const selectable = ['id', 'title'];
    for (const opt of ['release_year', 'year', 'genre', 'genres', 'language', 'type', 'media_type', 'content_tier']) {
      if (cols.includes(opt)) selectable.push(opt);
    }
    const selectList = selectable.map((c) => `"${c}"`).join(', ');
    const searchableExtra = ['genre', 'genres', 'category', 'description', 'overview', 'tags'].filter((c) =>
      cols!.includes(c)
    );

    const searchTokens = tokens.slice(0, 4);
    const titleTokens = searchTokens.filter((t) => !GENRE_KEYWORDS.has(t));
    const genreTokens = searchTokens.filter((t) => GENRE_KEYWORDS.has(t));

    // 1. Exact phrase / title token match on movies.title (standard tier ONLY)
    if (titleTokens.length > 0) {
      const phrasePattern = `%${titleTokens.slice(0, 3).join('%')}%`;
      const exactRes = await pool.query<Record<string, unknown>>(
        `SELECT ${selectList} FROM movies WHERE ${tierClause} AND LOWER(title) LIKE $1 ORDER BY id DESC LIMIT 6`,
        [phrasePattern]
      );
      if (exactRes.rows.length > 0) {
        return normalizeCatalogPayload(exactRes.rows).slice(0, 6);
      }

      // Try strongest individual title token (e.g. "maharaja" or "doomsday")
      const strongest = [...titleTokens].sort((a, b) => b.length - a.length)[0];
      if (strongest && strongest.length >= 3) {
        const singleRes = await pool.query<Record<string, unknown>>(
          `SELECT ${selectList} FROM movies WHERE ${tierClause} AND LOWER(title) LIKE $1 ORDER BY id DESC LIMIT 6`,
          [`%${strongest}%`]
        );
        if (singleRes.rows.length > 0) {
          return normalizeCatalogPayload(singleRes.rows).slice(0, 6);
        }
      }
    }

    // 2. Genre / mood search across genre/category/description columns (for recommendations like "thriller")
    if (genreTokens.length > 0 && searchableExtra.length > 0) {
      const genrePattern = `%${genreTokens[0]}%`;
      const orExpr = searchableExtra.map((col) => `LOWER(COALESCE("${col}"::text, '')) LIKE $1`).join(' OR ');
      const genreRes = await pool.query<Record<string, unknown>>(
        `SELECT ${selectList} FROM movies WHERE ${tierClause} AND (${orExpr}) ORDER BY id DESC LIMIT 6`,
        [genrePattern]
      );
      if (genreRes.rows.length > 0) {
        return normalizeCatalogPayload(genreRes.rows).slice(0, 6);
      }
    }

    // 3. Only for open-ended recommendations ("koi movie suggest karo"), fetch latest standard catalog picks
    if (allowRecommendationFallback) {
      const recentRes = await pool.query<Record<string, unknown>>(
        `SELECT ${selectList} FROM movies WHERE ${tierClause} ORDER BY id DESC LIMIT 8`
      );
      return normalizeCatalogPayload(recentRes.rows).slice(0, 6);
    }

    return [];
  } catch {
    return [];
  }
}

async function queryFlimfyBoxApi(
  apiUrlRaw: string,
  query: string,
  allowRecommendationFallback: boolean
): Promise<CatalogItem[]> {
  let parsedBase: URL;
  try {
    parsedBase = new URL(apiUrlRaw);
    if (parsedBase.protocol !== 'https:' && parsedBase.protocol !== 'http:') {
      return [];
    }
  } catch {
    return [];
  }

  const runGet = async (q: string): Promise<CatalogItem[]> => {
    const targetUrl = apiUrlRaw.includes('{query}')
      ? apiUrlRaw.replace('{query}', encodeURIComponent(q))
      : (() => {
          const u = new URL(parsedBase.toString());
          if (q) u.searchParams.set('q', q);
          if (!u.searchParams.has('limit')) u.searchParams.set('limit', '6');
          u.searchParams.set('content_tier', 'standard');
          return u.toString();
        })();
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'FlimfyBoxMovieDost/1.0' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return normalizeCatalogPayload(data).slice(0, 6);
  };

  try {
    if (query) {
      const exactItems = await runGet(query);
      if (exactItems.length > 0) return exactItems;

      const shortQuery = query.split(/\s+/).slice(0, 2).join(' ');
      if (shortQuery && shortQuery !== query) {
        const shortItems = await runGet(shortQuery);
        if (shortItems.length > 0) return shortItems;
      }
    }

    if (!allowRecommendationFallback) return [];

    const fallbackUrl = new URL(parsedBase.toString());
    fallbackUrl.searchParams.set('content_tier', 'standard');
    const fallbackRes = await fetch(fallbackUrl.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'FlimfyBoxMovieDost/1.0' },
      signal: AbortSignal.timeout(4000),
    });
    if (!fallbackRes.ok) return [];
    const fallbackData = (await fallbackRes.json()) as unknown;
    return normalizeCatalogPayload(fallbackData).slice(0, 6);
  } catch {
    return [];
  }
}

async function queryReadOnlyDatabase(
  dbUrlRaw: string,
  tokens: string[],
  allowRecommendationFallback: boolean
): Promise<CatalogItem[]> {
  if (/^postgres(ql)?:\/\//i.test(dbUrlRaw)) {
    return queryReadOnlyPostgresMovies(dbUrlRaw, tokens, allowRecommendationFallback);
  }
  if (/^mysql:\/\//i.test(dbUrlRaw)) {
    return [];
  }

  const cleanPath = dbUrlRaw.replace(/^sqlite:\/\/\//i, '').replace(/^file:/i, '').trim();
  if (!cleanPath) return [];

  const resolved = path.resolve(cleanPath);
  if (!fs.existsSync(resolved)) return [];

  if (resolved.endsWith('.json')) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as unknown;
      const all = normalizeCatalogPayload(parsed);
      if (tokens.length === 0) return allowRecommendationFallback ? all.slice(0, 6) : [];
      const matched = all.filter((item) => {
        const hay = `${item.title} ${item.genre || ''} ${item.language || ''}`.toLowerCase();
        return tokens.some((t) => hay.includes(t));
      });
      if (matched.length > 0) return matched.slice(0, 6);
      return allowRecommendationFallback ? all.slice(0, 6) : [];
    } catch {
      return [];
    }
  }

  try {
    const sqliteMod = (await import('node:sqlite')) as {
      DatabaseSync?: new (
        location: string,
        options?: { readOnly?: boolean }
      ) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> };
        close: () => void;
      };
    };
    if (!sqliteMod.DatabaseSync) return [];
    const db = new sqliteMod.DatabaseSync(resolved, { readOnly: true });
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((r) => String(r.name || ''));
      const targetTable = tables.find((t) => /^movies$/i.test(t));
      if (!targetTable) return [];

      const cols = db
        .prepare(`PRAGMA table_info("${targetTable}")`)
        .all()
        .map((r) => String(r.name || '').toLowerCase());
      if (!cols.includes('id') || !cols.includes('title')) return [];

      const tierClause = cols.includes('content_tier')
        ? `LOWER(COALESCE(content_tier, '')) = 'standard'`
        : '1=1';
      const genreCol = cols.find((c) => /^(genre|genres|category)$/.test(c));
      const searchWord = tokens.find((t) => !GENRE_KEYWORDS.has(t)) || tokens[0] || '';
      let rows: Array<Record<string, unknown>> = [];
      if (searchWord) {
        const pattern = `%${searchWord}%`;
        if (genreCol) {
          rows = db
            .prepare(
              `SELECT * FROM "${targetTable}" WHERE ${tierClause} AND (LOWER(title) LIKE ? OR LOWER("${genreCol}") LIKE ?) ORDER BY id DESC LIMIT 6`
            )
            .all(pattern, pattern);
        } else {
          rows = db
            .prepare(
              `SELECT * FROM "${targetTable}" WHERE ${tierClause} AND LOWER(title) LIKE ? ORDER BY id DESC LIMIT 6`
            )
            .all(pattern);
        }
      }
      if (rows.length === 0 && allowRecommendationFallback) {
        rows = db.prepare(`SELECT * FROM "${targetTable}" WHERE ${tierClause} ORDER BY id DESC LIMIT 6`).all();
      }
      return normalizeCatalogPayload(rows).slice(0, 6);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export function buildFlimfyBoxWatchUrl(movieId: string): string {
  const safeId = encodeURIComponent(String(movieId).trim());
  const rawApi = process.env.FLIMFYBOX_API_URL?.trim() || '';
  if (rawApi) {
    try {
      const parsed = new URL(rawApi);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        // Use clean base without query string or trailing slash (strip /api/... search suffix if present)
        const cleanPath = parsed.pathname.replace(/\/api(\/.*)?$/i, '').replace(/\/+$/, '');
        return `${parsed.origin}${cleanPath}/watch/${safeId}`;
      }
    } catch {
      // Fallback below
    }
  }
  return `https://t.me/FlimfyBoxBot?start=movie_${safeId}`;
}

export interface RichDbMovie {
  id: string;
  title: string;
  year?: string;
  rating?: string;
  genre?: string;
  language?: string;
  overview?: string;
  posterUrl?: string;
  qualities?: string[];
  watchUrl: string;
}

function resolvePosterUrl(rawPoster: unknown): string | undefined {
  const val = String(rawPoster || '').trim();
  if (!val) return undefined;
  if (/^https?:\/\//i.test(val)) return val;
  if (val.startsWith('/')) return `https://image.tmdb.org/t/p/w780${val}`;
  return undefined;
}

function normalizeRichMovieRow(row: Record<string, unknown>): RichDbMovie | null {
  if (!isSafeStandardItem(row)) return null;
  const title = String(row.title || row.name || row.movie_name || row.movieTitle || '').trim();
  const rawId = row.id ?? row.movie_id ?? row.movieId ?? row._id;
  const id = rawId !== undefined && rawId !== null && String(rawId).trim() ? String(rawId).trim() : '';
  if (!title || !id) return null;

  let year = String(row.year ?? row.release_year ?? '').trim().slice(0, 8);
  if (!year && row.release_date) {
    const m = String(row.release_date).match(/(19|20)\d{2}/);
    if (m) year = m[0];
  }
  const ratingRaw = row.rating ?? row.imdb_rating ?? row.vote_average;
  const rating =
    ratingRaw !== undefined && ratingRaw !== null && String(ratingRaw).trim()
      ? String(ratingRaw).trim().slice(0, 10)
      : undefined;
  const genreRaw = row.genre ?? row.genres ?? row.category;
  const genre = genreRaw ? String(genreRaw).trim().slice(0, 80) : undefined;
  const langRaw = row.language ?? row.lang ?? row.original_language;
  const language = langRaw ? String(langRaw).trim().slice(0, 40) : undefined;
  const overviewRaw = row.overview ?? row.description;
  const overview = overviewRaw ? String(overviewRaw).trim().slice(0, 240) : undefined;
  const posterUrl = resolvePosterUrl(
    row.poster_url ?? row.poster ?? row.poster_path ?? row.thumbnail_url ?? row.backdrop_url ?? row.image_url
  );

  const rawQualities = Array.isArray(row.qualities)
    ? row.qualities.map((q) => String(q))
    : row.quality
      ? [String(row.quality)]
      : undefined;

  return {
    id,
    title: title.slice(0, 120),
    year: year || undefined,
    rating,
    genre,
    language,
    overview,
    posterUrl,
    qualities: rawQualities ? normalizeQualities(rawQualities) : [...DEFAULT_MOVIE_QUALITIES],
    watchUrl: buildFlimfyBoxWatchUrl(id),
  };
}

export async function lookupRichMovieInFlimfyBoxDb(titleQuery: string): Promise<RichDbMovie | null> {
  const cleanQ = String(titleQuery || '').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return null;

  const tokens = cleanQ
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const dbUrl = process.env.FLIMFYBOX_DATABASE_URL?.trim() || '';
  const apiUrl = process.env.FLIMFYBOX_API_URL?.trim() || '';

  // 1. Read-only PostgreSQL lookup (strictly movies table where content_tier = 'standard')
  if (dbUrl && /^postgres(ql)?:\/\//i.test(dbUrl)) {
    try {
      const pool = getReadOnlyPgPool(dbUrl);
      let cols = pgPoolCache?.columns || null;
      if (!cols) {
        const colRes = await pool.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'movies'`
        );
        cols = colRes.rows.map((r) => r.column_name.toLowerCase());
        if (pgPoolCache && pgPoolCache.url === dbUrl) {
          pgPoolCache.columns = cols;
        }
      }
      if (cols && cols.includes('id') && cols.includes('title')) {
        const tierClause = cols.includes('content_tier')
          ? `LOWER(COALESCE(content_tier::text, '')) = 'standard'`
          : 'TRUE';
        const wanted = [
          'id', 'title', 'poster_url', 'poster', 'poster_path', 'thumbnail_url',
          'backdrop_url', 'image_url', 'year', 'release_year', 'release_date',
          'rating', 'imdb_rating', 'vote_average', 'genre', 'genres', 'category',
          'language', 'lang', 'original_language', 'overview', 'description', 'content_tier',
        ];
        const selectable = wanted.filter((c) => cols!.includes(c));
        const selectList = selectable.map((c) => `"${c}"`).join(', ');

        const patterns: string[] = [`%${cleanQ.toLowerCase()}%`];
        if (tokens.length > 0) {
          patterns.push(`%${tokens.slice(0, 4).join('%')}%`);
          const strongest = [...tokens].sort((a, b) => b.length - a.length)[0];
          if (strongest && strongest.length >= 4) {
            patterns.push(`%${strongest}%`);
          }
        }

        for (const pat of [...new Set(patterns)]) {
          const res = await pool.query<Record<string, unknown>>(
            `SELECT ${selectList} FROM movies WHERE ${tierClause} AND LOWER(title) LIKE $1 ORDER BY LENGTH(title) ASC, id DESC LIMIT 5`,
            [pat]
          );
          for (const row of res.rows) {
            const item = normalizeRichMovieRow(row);
            if (item) {
              const qMap = await fetchMovieQualitiesMap(pool, dbUrl, [item.id]);
              item.qualities = qMap.get(item.id) || [...DEFAULT_MOVIE_QUALITIES];
              return item;
            }
          }
        }
      }
    } catch {
      // Fall through to API fallback
    }
  }

  // 2. HTTP JSON API fallback
  if (apiUrl && /^https?:\/\//i.test(apiUrl)) {
    try {
      const u = new URL(apiUrl);
      u.searchParams.set('q', cleanQ);
      u.searchParams.set('limit', '5');
      u.searchParams.set('content_tier', 'standard');
      const res = await fetch(u.toString(), {
        headers: { Accept: 'application/json', 'User-Agent': 'FlimfyBoxBossPM/1.0' },
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown> | unknown[];
        const rows = Array.isArray(data)
          ? data
          : ((data.results || data.movies || data.items || data.data || []) as unknown[]);
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (r && typeof r === 'object') {
              const item = normalizeRichMovieRow(r as Record<string, unknown>);
              if (item) return item;
            }
          }
        }
      }
    } catch {
      // Return null
    }
  }

  return null;
}

/**
 * Strictly READ-ONLY query returning the latest newly added standard-tier movies/series
 * from FlimfyBox DB (NEVER touches or includes explicit or adult_videos).
 */
export async function fetchLatestStandardDbMovies(limit = 12): Promise<RichDbMovie[]> {
  const safeLimit = Math.min(25, Math.max(1, Math.round(limit)));
  const dbUrl = process.env.FLIMFYBOX_DATABASE_URL?.trim() || '';

  if (dbUrl && /^postgres(ql)?:\/\//i.test(dbUrl)) {
    try {
      const pool = getReadOnlyPgPool(dbUrl);
      let cols = pgPoolCache?.columns || null;
      if (!cols) {
        const colRes = await pool.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'movies'`
        );
        cols = colRes.rows.map((r) => r.column_name.toLowerCase());
        if (pgPoolCache && pgPoolCache.url === dbUrl) {
          pgPoolCache.columns = cols;
        }
      }
      if (cols && cols.includes('id') && cols.includes('title')) {
        const tierClause = cols.includes('content_tier')
          ? `LOWER(COALESCE(content_tier::text, '')) = 'standard'`
          : 'TRUE';
        const wanted = [
          'id', 'title', 'poster_url', 'poster', 'poster_path', 'thumbnail_url',
          'backdrop_url', 'image_url', 'year', 'release_year', 'release_date',
          'rating', 'imdb_rating', 'vote_average', 'genre', 'genres', 'category',
          'language', 'lang', 'original_language', 'overview', 'description', 'content_tier',
        ];
        const selectable = wanted.filter((c) => cols!.includes(c));
        const selectList = selectable.map((c) => `"${c}"`).join(', ');
        const orderCol = cols.includes('created_at') ? '"created_at" DESC NULLS LAST, id DESC' : 'id DESC';

        const res = await pool.query<Record<string, unknown>>(
          `SELECT ${selectList} FROM movies WHERE ${tierClause} ORDER BY ${orderCol} LIMIT $1`,
          [safeLimit]
        );
        const out: RichDbMovie[] = [];
        for (const row of res.rows) {
          const item = normalizeRichMovieRow(row);
          if (item) out.push(item);
        }
        if (out.length > 0) {
          const qMap = await fetchMovieQualitiesMap(
            pool,
            dbUrl,
            out.map((m) => m.id)
          );
          for (const item of out) {
            item.qualities = qMap.get(item.id) || [...DEFAULT_MOVIE_QUALITIES];
          }
        }
        return out;
      }
    } catch {
      // Fall through cleanly
    }
  }

  return [];
}

export function buildDownloadButtonsForReply(params: {
  replyText: string;
  userMessage: string;
  catalogMatches: CatalogItem[];
}): DostDownloadButton[] {
  const validCandidates = params.catalogMatches.filter(
    (c) => Boolean(c.id && c.title && (!c.contentTier || c.contentTier === 'standard'))
  );
  if (validCandidates.length === 0) return [];

  const lowerReply = params.replyText.toLowerCase();
  // If Movie-Dost explicitly said the movie is not available on FlimfyBox, do NOT attach a download button
  if (/\b(nahi hai|not available|abhi nahi|milegi nahi|available nahi|boss ko note)\b/i.test(lowerReply)) {
    return [];
  }

  const normalizeTitle = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normReply = normalizeTitle(params.replyText);
  const normUser = normalizeTitle(params.userMessage);

  // 1. Prefer movies explicitly mentioned in Movie-Dost's reply
  let chosen = validCandidates.filter((item) => {
    const nt = normalizeTitle(item.title);
    if (!nt || nt.length < 3) return false;
    if (normReply.includes(nt)) return true;
    // Also match core title before colon/parentheses (e.g. "Maharaja (2024)" -> "maharaja")
    const shortTitle = normalizeTitle(item.title.split(/[:(\-–]/)[0] || '');
    return shortTitle.length >= 4 && normReply.includes(shortTitle);
  });

  // 2. If user asked about a specific movie that directly matched in DB and Movie-Dost confirmed it
  if (chosen.length === 0) {
    const userDirect = validCandidates.filter((item) => {
      const shortTitle = normalizeTitle(item.title.split(/[:(\-–]/)[0] || '');
      return shortTitle.length >= 4 && normUser.includes(shortTitle);
    });
    if (userDirect.length > 0) {
      chosen = userDirect.slice(0, 1);
    }
  }

  // Deduplicate by id and cap at 2 buttons
  const unique: CatalogItem[] = [];
  const seenIds = new Set<string>();
  for (const item of chosen) {
    if (!item.id || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    unique.push(item);
    if (unique.length >= 2) break;
  }

  if (unique.length === 0) return [];

  return unique.map((movie) => ({
    id: movie.id!,
    title: movie.title,
    label:
      unique.length === 1
        ? '📤 Click Here To Download 📤'
        : `📤 Click Here To Download — ${movie.title.slice(0, 32)}`,
    url: buildFlimfyBoxWatchUrl(movie.id!),
  }));
}

export async function buildMovieDostGrounding(params: {
  message: string;
  signals: ScoutSignal[];
  recentMovieRecs7d?: string[];
}): Promise<DostGroundingContext> {
  const { istNowLabel, istDateIso } = getCurrentIstInfo();
  const tokens = extractSearchTokens(params.message);
  const exactQuery = tokens.slice(0, 6).join(' ');

  const looksLikeDirectTitle = tokens.length >= 2 && params.message.trim().split(/\s+/).length <= 12;
  const isRec = isRecommendationQuery(params.message);
  const doFacts = needsLiveFactCheck(params.message) || looksLikeDirectTitle;
  const doCatalog = needsCatalogCheck(params.message) || looksLikeDirectTitle;

  const dbUrl = process.env.FLIMFYBOX_DATABASE_URL?.trim() || '';
  const apiUrl = process.env.FLIMFYBOX_API_URL?.trim() || '';
  const catalogConfigured = Boolean(dbUrl || apiUrl);

  const cacheHits = doFacts ? searchScoutCache(params.message, params.signals) : [];

  // Prefer read-only FLIMFYBOX_DATABASE_URL (direct movies table with content_tier = 'standard') first,
  // falling back to FLIMFYBOX_API_URL when DB URL is not set.
  const lookupCatalog = async (): Promise<{ items: CatalogItem[]; source?: string }> => {
    if (!doCatalog || !catalogConfigured) return { items: [] };
    if (dbUrl) {
      const dbItems = await queryReadOnlyDatabase(dbUrl, tokens, isRec);
      if (dbItems.length > 0 || !apiUrl) {
        return { items: dbItems, source: 'FLIMFYBOX_DATABASE_URL' };
      }
    }
    if (apiUrl) {
      const apiItems = await queryFlimfyBoxApi(apiUrl, exactQuery, isRec);
      return { items: apiItems, source: 'FLIMFYBOX_API_URL' };
    }
    return { items: [] };
  };

  const [liveNewsHits, liveTmdbHits, catalogRes] = await Promise.all([
    doFacts && exactQuery.length >= 3
      ? fetchLiveGoogleNewsForQuery(exactQuery, tokens)
      : Promise.resolve<LiveFactItem[]>([]),
    doFacts && exactQuery.length >= 3
      ? fetchLiveTmdbSearch(tokens.slice(0, 4).join(' '))
      : Promise.resolve<LiveFactItem[]>([]),
    lookupCatalog(),
  ]);

  // For open-ended recommendations, avoid repeating movies already recommended in the last 7 days
  let finalCatalogMatches = catalogRes.items;
  if (isRec && params.recentMovieRecs7d && params.recentMovieRecs7d.length > 0 && finalCatalogMatches.length > 1) {
    const recentNorm = new Set(params.recentMovieRecs7d.map((t) => t.trim().toLowerCase()));
    const freshCatalog = finalCatalogMatches.filter((item) => !recentNorm.has(item.title.trim().toLowerCase()));
    if (freshCatalog.length > 0) {
      finalCatalogMatches = freshCatalog;
    }
  }

  const mergedFacts: LiveFactItem[] = [];
  const seenTitles = new Set<string>();
  const pushUnique = (item: LiveFactItem) => {
    const key = item.title.toLowerCase();
    if (!seenTitles.has(key)) {
      seenTitles.add(key);
      mergedFacts.push(item);
    }
  };

  for (const item of liveTmdbHits.slice(0, 2)) pushUnique(item);
  for (const item of liveNewsHits.slice(0, 4)) pushUnique(item);
  for (const item of cacheHits.slice(0, 2)) pushUnique(item);

  const nonGenreTokens = tokens.filter((t) => !GENRE_KEYWORDS.has(t));
  const specificTitleMissingInCatalog =
    doCatalog &&
    catalogConfigured &&
    !isRec &&
    nonGenreTokens.length > 0 &&
    finalCatalogMatches.length === 0;

  const requestedMissingTitle = specificTitleMissingInCatalog
    ? (exactQuery || nonGenreTokens.slice(0, 5).join(' '))
        .replace(/\b(download|link|chahiye|hai|kya|available|flimfybox|pe|par|db|mein|me|bhej|do|dedo|bhai|please|plz)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 70) || undefined
    : undefined;

  return {
    istNowLabel,
    istDateIso,
    facts: mergedFacts.slice(0, 6),
    catalogMatches: finalCatalogMatches,
    catalogConfigured,
    catalogChecked: doCatalog && catalogConfigured,
    specificTitleMissingInCatalog,
    requestedMissingTitle,
    catalogSource: catalogRes.source,
    factQueryUsed: doFacts && exactQuery.length >= 3 ? exactQuery : undefined,
  };
}

export function humanizeTelegramReply(rawReply: string, authorName?: string): string {
  let text = String(rawReply || '').trim();
  if (!text) return '';

  text = text.replace(/^["'“”]+|["'“”]+$/g, '').trim();

  text = text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-•*]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '');

  text = text.replace(/\s*[—–]\s*/g, ', ');

  if (authorName && authorName.trim().length >= 2) {
    const escaped = authorName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const formalOpening = new RegExp(`^(?:hey\\s+|hi\\s+|hello\\s+)?${escaped}\\s*[,!:-]\\s*`, 'i');
    text = text.replace(formalOpening, '');
  }

  const lines = text
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2);
  text = lines.join('\n');

  const emojiRe = /\p{Extended_Pictographic}/gu;
  let emojiCount = 0;
  text = text.replace(emojiRe, (match) => {
    emojiCount += 1;
    return emojiCount <= 1 ? match : '';
  });

  text = text
    .replace(/,\s*,+/g, ',')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,!?])/g, '$1')
    .trim();

  const words = text.split(/\s+/);
  if (words.length > 38) {
    const sliced = words.slice(0, 35).join(' ');
    const lastStop = Math.max(sliced.lastIndexOf('.'), sliced.lastIndexOf('!'), sliced.lastIndexOf('?'));
    text = lastStop >= 45 ? sliced.slice(0, lastStop + 1).trim() : sliced.replace(/[,;:\s]+$/, '').trim();
  }

  return text;
}
