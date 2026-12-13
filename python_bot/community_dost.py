"""Agent 3: Community Movie-Dost (Live IST Fact-Checked, FlimfyBox Standard DB + Inline Download Buttons, Raw Hinglish)."""
from __future__ import annotations

import datetime as dt
import html
import json
import os
import random
import re
import sqlite3
import urllib.parse
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from creative_director import generate_with_fallback


IST = ZoneInfo("Asia/Kolkata")

SPAM_PATTERNS = [
    re.compile(r"(https?://)?(t\.me|telegram\.me)/\+[A-Za-z0-9_-]+", re.I),
    re.compile(r"\b(crypto|betting|aviator|teen patti|earn daily|100% profit|dm for paid)\b", re.I),
    re.compile(r"(bit\.ly|tinyurl\.com|cutt\.ly)/\S+", re.I),
]

CINEMA_TRIGGERS = (
    "movie", "film", "trailer", "teaser", "special look", "ott", "netflix", "prime", "hotstar",
    "bollywood", "hollywood", "marvel", "avengers", "doomsday", "anime", "review", "recommend",
    "suggest", "batao", "dekhna", "kaisi hai", "flimfy", "climax", "spoiler", "series",
    "thriller", "box office", "release", "available", "milegi", "hai kya",
)

HINGLISH_STOPWORDS = {
    "aaj", "kal", "raat", "subah", "shaam", "bhai", "bro", "yaar", "dost", "boss", "sir", "ji",
    "kya", "kab", "kaise", "kahan", "kaun", "kyu", "kyun", "koi", "kuch", "aur", "par", "pe",
    "mein", "me", "se", "ko", "ka", "ki", "ke", "hai", "hain", "tha", "thi", "the", "ho", "hoga",
    "aa", "aaya", "aane", "wala", "wali", "raha", "rahi", "rahe", "kar", "karo", "karna", "dekh",
    "dekhna", "dekhu", "dekhein", "bata", "batao", "suggest", "recommend", "please", "pls", "plz",
    "mast", "acchi", "accha", "best", "good", "nice", "real", "true", "fake", "liye", "for",
    "the", "is", "are", "was", "were", "will", "can", "you", "your", "my", "on", "in", "to",
    "of", "and", "or", "any", "some", "about", "movie", "movies", "film", "films", "series",
    "web", "show", "shows", "netflix", "prime", "hotstar", "ott", "flimfybox", "flimfy", "hype",
    "available", "milegi", "milega", "mil", "jayegi", "jayega", "download", "link", "watch",
    "kaisi", "kaisa", "mind", "bending", "underrated", "worth", "bhi", "nahi", "ya",
}

GENRE_KEYWORDS = {
    "thriller", "horror", "comedy", "action", "romcom", "romance", "sci-fi", "scifi",
    "mystery", "crime", "suspense", "drama", "anime", "south", "bollywood", "hollywood",
    "korean", "kdrama", "adventure", "fantasy", "documentary", "family", "animation",
}

CONVERSATIONAL_MARKERS_RE = re.compile(
    r"(\?|\b(bhai|bro|yaar|dost|koi|suggest|recommend|batao|bata|kaisi|kaisa|kaise|kab|when|why|"
    r"kyu|kyun|dekhna|dekhu|dekh|hai|hain|kya|milegi|milega|mil|available|review|climax|ending|"
    r"spoiler|hype|trailer|teaser|special look|news|update|best|top|mast|acchi|accha|underrated|"
    r"vs|worth|good|bad|mid|flop|hit|collection|box office|watch|binge|watchlist|flimfy|flimfybox)\b)",
    re.I,
)

FACT_CHECK_RE = re.compile(
    r"\b(kab|when|release|aaya|aane|aa raha|aa rahi|special look|trailer|teaser|first look|news|"
    r"update|box office|collection|drop|dropped|hype|cast|rdj|doom|doomsday|avengers|marvel|dc|"
    r"pushpa|kalki|war 2|toxic|king|spirit|ramayana|dune|spider|batman|one piece|jujutsu|"
    r"demon slayer|solo leveling|season \d|part \d|leak|leaked|confirm|confirmed|official|"
    r"real hai|review|verdict|hit|flop|ott date|ott release)\b",
    re.I,
)

CATALOG_CHECK_RE = re.compile(
    r"\b(recommend|suggest|batao|bata de|dekhna|dekhu|kya dekhu|thriller|horror|comedy|action|"
    r"romcom|romance|sci-fi|mystery|crime|suspense|mind-bending|underrated|series|movie|film|"
    r"anime|netflix|prime|hotstar|jiocinema|ott|available|milegi|milega|mil jayegi|"
    r"kahan dekhu|kaha dekhu|link|download|flimfybox|watchlist|binge|kaisi hai|kaisa hai|hai kya)\b",
    re.I,
)

RECOMMENDATION_RE = re.compile(
    r"\b(recommend|suggest|batao|bata de|kya dekhu|koi\s+(?:mast|acchi|accha|best|good|badiya|new|"
    r"underrated|thriller|horror|comedy|action|movie|film|series|anime)|watchlist|binge)\b",
    re.I,
)

EXPLICIT_TIER_RE = re.compile(r"(explicit|adult|nsfw|18\+|xxx|erotic)", re.I)


def is_spam_message(text: str) -> bool:
    return any(pattern.search(text or "") for pattern in SPAM_PATTERNS)


def is_raw_movie_search_query(text: str, is_mentioned: bool = False, is_reply_to_bot: bool = False) -> bool:
    """Returns True for plain 1-2 word raw search queries (e.g. 'Pushpa 2', 'Maharaja') handled by main search bot."""
    if is_mentioned or is_reply_to_bot:
        return False
    trimmed = (text or "").strip()
    if not trimmed or CONVERSATIONAL_MARKERS_RE.search(trimmed):
        return False
    words = [w for w in re.sub(r"[^\w\s]", " ", trimmed).split() if w]
    if 1 <= len(words) <= 2:
        return True
    if len(words) == 3 and (re.fullmatch(r"(19|20)\d{2}", words[2]) or re.fullmatch(r"s\d{1,2}", words[2], re.I)):
        return True
    return False


def should_engage(text: str, is_mentioned: bool, is_reply_to_bot: bool, reply_rate: float = 0.35) -> bool:
    """Smart AI gating: never clashes with main search bot on raw 1-2 word queries; saves free-tier quota."""
    cleaned = (text or "").strip().lower()
    if len(cleaned) < 4:
        return False
    if is_raw_movie_search_query(text, is_mentioned=is_mentioned, is_reply_to_bot=is_reply_to_bot):
        return False
    if is_mentioned or is_reply_to_bot:
        return True
    if any(word in cleaned for word in CINEMA_TRIGGERS):
        return random.random() <= reply_rate
    return False


def _extract_tokens(message: str) -> list[str]:
    cleaned = re.sub(r"https?://\S+", " ", message or "", flags=re.I)
    cleaned = re.sub(r"[^a-zA-Z0-9\s]", " ", cleaned).lower()
    tokens: list[str] = []
    for tok in cleaned.split():
        if len(tok) >= 2 and tok not in HINGLISH_STOPWORDS and tok not in tokens:
            tokens.append(tok)
    return tokens[:8]


def _search_scout_cache(message: str, cached_signals: list[dict[str, Any]] | None) -> list[dict[str, str]]:
    tokens = _extract_tokens(message)
    if not tokens or not cached_signals:
        return []
    scored: list[tuple[int, dict[str, Any]]] = []
    for sig in cached_signals:
        hay = f"{sig.get('title', '')} {sig.get('summary', '')} {sig.get('source', '')}".lower()
        score = sum(3 if len(t) >= 5 else 2 for t in tokens if t in hay)
        if score >= 2:
            scored.append((score, sig))
    scored.sort(key=lambda item: item[0], reverse=True)
    return [
        {
            "title": str(sig.get("title", "")).strip(),
            "source": str(sig.get("source", "Scout Cache")).strip(),
            "published_at": str(sig.get("published_at") or sig.get("publishedAt") or "Recent").strip(),
        }
        for _, sig in scored[:4]
        if sig.get("title")
    ]


async def _fetch_rss_sorted(query: str, match_tokens: list[str]) -> list[tuple[float, int, dict[str, str]]]:
    q = query.strip()[:140]
    if not q:
        return []
    url = f"https://news.google.com/rss/search?q={urllib.parse.quote_plus(q)}&hl=en-IN&gl=IN&ceid=IN:en"
    try:
        async with httpx.AsyncClient(timeout=5.5) as client:
            res = await client.get(url, headers={"User-Agent": "FlimfyBoxMovieDost/1.0"})
            if res.status_code != 200:
                return []
            xml = res.text
    except Exception:
        return []

    parsed: list[tuple[float, int, dict[str, str]]] = []
    for idx, match in enumerate(re.finditer(r"<item>([\s\S]*?)</item>", xml, flags=re.I)):
        if idx >= 40:
            break
        block = match.group(1)
        title_m = re.search(r"<title>([\s\S]*?)</title>", block, flags=re.I)
        pub_m = re.search(r"<pubDate>([\s\S]*?)</pubDate>", block, flags=re.I)
        src_m = re.search(r"<source[^>]*>([\s\S]*?)</source>", block, flags=re.I)
        raw_title = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", title_m.group(1)) if title_m else ""
        title = html.unescape(re.sub(r"<[^>]+>", " ", raw_title)).strip()
        if not title:
            continue
        source = html.unescape(re.sub(r"<[^>]+>", " ", src_m.group(1))).strip() if src_m else "Google News"
        pub_raw = pub_m.group(1).strip() if pub_m else ""
        ts = 0.0
        pub_label = pub_raw or "Recent"
        if pub_raw:
            try:
                parsed_dt = parsedate_to_datetime(pub_raw).astimezone(IST)
                ts = parsed_dt.timestamp()
                pub_label = parsed_dt.strftime("%d %b %Y")
            except Exception:
                pass
        lower_t = title.lower()
        score = sum(3 if len(tok) >= 5 else 2 for tok in match_tokens if tok in lower_t)
        if re.search(r"\b(special look|companion|featurette|disney\+|trailer|release|hindi)\b", lower_t):
            score += 2
        parsed.append((ts, score, {"title": title, "source": source, "published_at": pub_label}))

    parsed.sort(key=lambda x: (int(x[0] // 86400), x[1], x[0]), reverse=True)
    return parsed


async def _fetch_live_google_news(query: str, tokens: list[str] | None = None) -> list[dict[str, str]]:
    clean_tokens = tokens or _extract_tokens(query)
    core_query = " ".join(clean_tokens[:4]) or query.strip()
    if not core_query:
        return []
    recent_14d = await _fetch_rss_sorted(f"{core_query} when:14d", clean_tokens)
    broad_newest = await _fetch_rss_sorted(query.strip(), clean_tokens)

    combined: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(rows: list[tuple[float, int, dict[str, str]]], limit: int) -> None:
        ordered = [r for r in rows if r[1] >= 4] + [r for r in rows if r[1] < 4]
        added = 0
        for _, _, item in ordered:
            key = item["title"].lower()
            if key in seen:
                continue
            seen.add(key)
            combined.append(item)
            added += 1
            if added >= limit:
                break

    _add(recent_14d, 4)
    _add(broad_newest, 2)
    return combined[:5]


async def _fetch_live_tmdb_search(query: str) -> list[dict[str, str]]:
    api_key = os.getenv("TMDB_API_KEY", "").strip()
    q = query.strip()[:100]
    if not api_key or not q:
        return []
    url = (
        f"https://api.themoviedb.org/3/search/multi"
        f"?api_key={urllib.parse.quote_plus(api_key)}&query={urllib.parse.quote_plus(q)}"
        f"&include_adult=false&language=en-US&page=1"
    )
    try:
        async with httpx.AsyncClient(timeout=4.5) as client:
            res = await client.get(url, headers={"User-Agent": "FlimfyBoxMovieDost/1.0"})
            if res.status_code != 200:
                return []
            payload = res.json()
    except Exception:
        return []

    out: list[dict[str, str]] = []
    for row in (payload.get("results") or []):
        mtype = row.get("media_type")
        if mtype not in ("movie", "tv"):
            continue
        name = (row.get("title") or row.get("name") or "").strip()
        if not name:
            continue
        rel = row.get("release_date") or row.get("first_air_date") or "Date TBA"
        overview = re.sub(r"\s+", " ", str(row.get("overview") or "")).strip()[:120]
        label = f"{name} ({'Series' if mtype == 'tv' else 'Movie'}, Release: {rel})"
        if overview:
            label = f"{label} - {overview}"
        out.append({"title": label, "source": "TMDB Live", "published_at": rel})
        if len(out) >= 2:
            break
    return out


def _is_safe_standard_row(row: dict[str, Any]) -> bool:
    if row.get("is_adult") is True or row.get("adult") is True:
        return False
    tier = row.get("content_tier") or row.get("contentTier") or row.get("tier")
    if tier is not None and str(tier).strip() != "":
        if str(tier).strip().lower() != "standard":
            return False
    meta = f"{row.get('content_tier', '')} {row.get('category', '')} {row.get('genre', '')}"
    if EXPLICIT_TIER_RE.search(meta):
        return False
    return True


def _normalize_catalog_rows(payload: Any) -> list[dict[str, str]]:
    rows: list[Any] = []
    if isinstance(payload, list):
        rows = payload
    elif isinstance(payload, dict):
        for key in ("results", "items", "movies", "titles", "data", "content", "catalog", "rows"):
            if isinstance(payload.get(key), list):
                rows = payload[key]
                break
    out: list[dict[str, str]] = []
    for row in rows[:20]:
        if not isinstance(row, dict) or not _is_safe_standard_row(row):
            continue
        title = str(row.get("title") or row.get("name") or row.get("movie_name") or "").strip()
        if not title:
            continue
        raw_id = row.get("id") if row.get("id") is not None else row.get("movie_id")
        movie_id = str(raw_id).strip() if raw_id is not None and str(raw_id).strip() else ""
        out.append(
            {
                "id": movie_id,
                "title": title[:120],
                "year": str(row.get("year") or row.get("release_year") or "")[:8],
                "language": str(row.get("language") or row.get("lang") or "")[:24],
                "genre": str(row.get("genre") or row.get("genres") or "")[:60],
                "content_tier": str(row.get("content_tier") or "standard").strip().lower(),
            }
        )
    return out[:6]


def _query_postgres_movies_readonly(
    db_url: str, tokens: list[str], allow_recommendation_fallback: bool
) -> list[dict[str, str]]:
    """Read-only PostgreSQL query strictly against movies table where content_tier = 'standard'."""
    try:
        import psycopg2  # type: ignore
        import psycopg2.extras  # type: ignore
    except Exception:
        return []

    conn = None
    try:
        conn = psycopg2.connect(db_url, connect_timeout=4, options="-c default_transaction_read_only=on")
        conn.set_session(readonly=True, autocommit=True)
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_schema = 'public' AND table_name = 'movies'"
            )
            cols = [str(r["column_name"]).lower() for r in cur.fetchall()]
            if "id" not in cols or "title" not in cols:
                return []

            tier_clause = "LOWER(COALESCE(content_tier::text, '')) = 'standard'" if "content_tier" in cols else "TRUE"
            selectable = ["id", "title"] + [
                c for c in ("release_year", "year", "genre", "genres", "language", "type", "content_tier") if c in cols
            ]
            select_sql = ", ".join(f'"{c}"' for c in selectable)
            extra_cols = [c for c in ("genre", "genres", "category", "description", "overview", "tags") if c in cols]

            search_tokens = tokens[:4]
            title_tokens = [t for t in search_tokens if t not in GENRE_KEYWORDS]
            genre_tokens = [t for t in search_tokens if t in GENRE_KEYWORDS]

            if title_tokens:
                phrase = f"%{'%'.join(title_tokens[:3])}%"
                cur.execute(
                    f"SELECT {select_sql} FROM movies WHERE {tier_clause} AND LOWER(title) LIKE %s ORDER BY id DESC LIMIT 6",
                    (phrase,),
                )
                rows = cur.fetchall()
                if rows:
                    return _normalize_catalog_rows([dict(r) for r in rows])

                strongest = max(title_tokens, key=len)
                if len(strongest) >= 3:
                    cur.execute(
                        f"SELECT {select_sql} FROM movies WHERE {tier_clause} AND LOWER(title) LIKE %s ORDER BY id DESC LIMIT 6",
                        (f"%{strongest}%",),
                    )
                    rows = cur.fetchall()
                    if rows:
                        return _normalize_catalog_rows([dict(r) for r in rows])

            if genre_tokens and extra_cols:
                or_expr = " OR ".join(f"LOWER(COALESCE(\"{c}\"::text, '')) LIKE %s" for c in extra_cols)
                params = tuple(f"%{genre_tokens[0]}%" for _ in extra_cols)
                cur.execute(
                    f"SELECT {select_sql} FROM movies WHERE {tier_clause} AND ({or_expr}) ORDER BY id DESC LIMIT 6",
                    params,
                )
                rows = cur.fetchall()
                if rows:
                    return _normalize_catalog_rows([dict(r) for r in rows])

            if allow_recommendation_fallback:
                cur.execute(f"SELECT {select_sql} FROM movies WHERE {tier_clause} ORDER BY id DESC LIMIT 8")
                return _normalize_catalog_rows([dict(r) for r in cur.fetchall()])
            return []
    except Exception:
        return []
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


async def _lookup_flimfybox_catalog(
    tokens: list[str], allow_recommendation_fallback: bool
) -> tuple[bool, list[dict[str, str]]]:
    db_url = os.getenv("FLIMFYBOX_DATABASE_URL", "").strip()
    api_url = os.getenv("FLIMFYBOX_API_URL", "").strip()
    if not api_url and not db_url:
        return False, []

    # 1. Prefer direct read-only FLIMFYBOX_DATABASE_URL (movies table where content_tier = 'standard')
    if db_url:
        if db_url.lower().startswith(("postgres://", "postgresql://")):
            pg_items = _query_postgres_movies_readonly(db_url, tokens, allow_recommendation_fallback)
            if pg_items or not api_url:
                return True, pg_items
        else:
            clean_path = re.sub(r"^(sqlite:///|file:)", "", db_url, flags=re.I).strip()
            file_path = Path(clean_path) if clean_path else None
            if file_path and file_path.exists():
                if file_path.suffix.lower() == ".json":
                    try:
                        items = _normalize_catalog_rows(json.loads(file_path.read_text(encoding="utf-8")))
                        matched = [
                            it for it in items
                            if any(t in f"{it.get('title', '')} {it.get('genre', '')}".lower() for t in tokens)
                        ] if tokens else []
                        if matched:
                            return True, matched[:6]
                        return True, items[:6] if allow_recommendation_fallback else []
                    except Exception:
                        return True, []
                try:
                    conn = sqlite3.connect(f"file:{file_path.resolve()}?mode=ro", uri=True)
                    conn.row_factory = sqlite3.Row
                    try:
                        tables = [
                            r[0]
                            for r in conn.execute(
                                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                            ).fetchall()
                        ]
                        target_table = next((t for t in tables if t.lower() == "movies"), "")
                        if target_table:
                            cols = [r[1].lower() for r in conn.execute(f'PRAGMA table_info("{target_table}")').fetchall()]
                            if "id" in cols and "title" in cols:
                                tier_clause = (
                                    "LOWER(COALESCE(content_tier, '')) = 'standard'"
                                    if "content_tier" in cols
                                    else "1=1"
                                )
                                search_word = next((t for t in tokens if t not in GENRE_KEYWORDS), tokens[0] if tokens else "")
                                rows = []
                                if search_word:
                                    rows = conn.execute(
                                        f'SELECT * FROM "{target_table}" WHERE {tier_clause} AND LOWER(title) LIKE ? ORDER BY id DESC LIMIT 6',
                                        (f"%{search_word}%",),
                                    ).fetchall()
                                if not rows and allow_recommendation_fallback:
                                    rows = conn.execute(
                                        f'SELECT * FROM "{target_table}" WHERE {tier_clause} ORDER BY id DESC LIMIT 6'
                                    ).fetchall()
                                return True, _normalize_catalog_rows([dict(r) for r in rows])
                    finally:
                        conn.close()
                except Exception:
                    return True, []

    # 2. Fallback: FLIMFYBOX_API_URL read-only HTTP JSON lookup
    query = " ".join(tokens[:4])
    if api_url and api_url.startswith(("https://", "http://")):
        try:
            async with httpx.AsyncClient(timeout=4.0) as client:
                if query:
                    parsed = urllib.parse.urlsplit(api_url)
                    qs = urllib.parse.parse_qs(parsed.query)
                    qs["q"] = [query]
                    qs.setdefault("limit", ["6"])
                    qs["content_tier"] = ["standard"]
                    target = urllib.parse.urlunsplit(
                        (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(qs, doseq=True), "")
                    )
                    res = await client.get(target, headers={"Accept": "application/json"})
                    if res.status_code == 200:
                        items = _normalize_catalog_rows(res.json())
                        if items:
                            return True, items
                if allow_recommendation_fallback:
                    fallback = await client.get(api_url, headers={"Accept": "application/json"})
                    if fallback.status_code == 200:
                        return True, _normalize_catalog_rows(fallback.json())
        except Exception:
            return True, []

    return True, []


def build_flimfybox_watch_url(movie_id: str) -> str:
    safe_id = urllib.parse.quote(str(movie_id).strip(), safe="")
    raw_api = os.getenv("FLIMFYBOX_API_URL", "").strip()
    if raw_api and raw_api.startswith(("https://", "http://")):
        parsed = urllib.parse.urlsplit(raw_api)
        clean_path = re.sub(r"/api(/.*)?$", "", parsed.path, flags=re.I).rstrip("/")
        return f"{parsed.scheme}://{parsed.netloc}{clean_path}/watch/{safe_id}"
    return f"https://t.me/FlimfyBoxBot?start=movie_{safe_id}"


def _resolve_poster_url(raw_poster: Any) -> str:
    val = str(raw_poster or "").strip()
    if not val:
        return ""
    if val.startswith(("https://", "http://")):
        return val
    if val.startswith("/"):
        return f"https://image.tmdb.org/t/p/w780{val}"
    return ""


DEFAULT_MOVIE_QUALITIES = ["1080p", "720p", "480p"]
_QUALITY_ORDER = ["4K", "2160p", "1440p", "1080p", "720p", "480p", "360p"]


def _normalize_qualities(raw_values: list[Any] | None) -> list[str]:
    if not raw_values:
        return list(DEFAULT_MOVIE_QUALITIES)
    found: set[str] = set()
    for raw in raw_values:
        s = str(raw or "").strip()
        if not s:
            continue
        matches = re.findall(r"\b(4k|2160p|1440p|1080p|720p|480p|360p)\b", s, flags=re.I)
        if matches:
            for m in matches:
                found.add("4K" if m.lower() == "4k" else m.lower())
        elif re.fullmatch(r"\d{3,4}p", s, flags=re.I):
            found.add(s.lower())
    if not found:
        return list(DEFAULT_MOVIE_QUALITIES)
    return sorted(
        found,
        key=lambda q: _QUALITY_ORDER.index(q) if q in _QUALITY_ORDER else 99,
    )


def _fetch_pg_movie_qualities(cur: Any, movie_id: str) -> list[str]:
    try:
        cur.execute(
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_schema = 'public' AND table_name = 'movie_files'"
        )
        mf_cols = [str(r["column_name"]).lower() for r in cur.fetchall()]
        if not mf_cols:
            return list(DEFAULT_MOVIE_QUALITIES)
        fk_col = next((c for c in mf_cols if c in ("movie_id", "movieid", "movies_id")), "")
        q_cols = [
            c for c in ("quality", "resolution", "label", "file_name", "filename", "title", "name", "caption")
            if c in mf_cols
        ]
        if not fk_col or not q_cols:
            return list(DEFAULT_MOVIE_QUALITIES)
        sel = ", ".join(f'"{c}"' for c in q_cols)
        cur.execute(
            f'SELECT {sel} FROM movie_files WHERE "{fk_col}"::text = %s',
            (str(movie_id),),
        )
        raw_vals: list[Any] = []
        for row in cur.fetchall():
            for col in q_cols:
                val = row.get(col)
                if val is not None and str(val).strip():
                    raw_vals.append(str(val).strip())
        return _normalize_qualities(raw_vals)
    except Exception:
        return list(DEFAULT_MOVIE_QUALITIES)


def _normalize_rich_movie_row(row: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(row, dict) or not _is_safe_standard_row(row):
        return None
    title = str(row.get("title") or row.get("name") or row.get("movie_name") or "").strip()
    raw_id = row.get("id") if row.get("id") is not None else row.get("movie_id")
    movie_id = str(raw_id).strip() if raw_id is not None and str(raw_id).strip() else ""
    if not title or not movie_id:
        return None

    poster_raw = (
        row.get("poster_url")
        or row.get("poster")
        or row.get("poster_path")
        or row.get("thumbnail_url")
        or row.get("backdrop_url")
        or row.get("image_url")
        or ""
    )
    rating_raw = row.get("rating") or row.get("imdb_rating") or row.get("vote_average") or ""
    year_raw = row.get("year") or row.get("release_year") or ""
    if not year_raw and row.get("release_date"):
        m_yr = re.search(r"(19|20)\d{2}", str(row.get("release_date")))
        if m_yr:
            year_raw = m_yr.group(0)

    raw_q = row.get("qualities")
    if isinstance(raw_q, list):
        qualities = _normalize_qualities(raw_q)
    elif row.get("quality"):
        qualities = _normalize_qualities([row.get("quality")])
    else:
        qualities = list(DEFAULT_MOVIE_QUALITIES)

    return {
        "id": movie_id,
        "title": title[:120],
        "year": str(year_raw)[:8].strip(),
        "rating": str(rating_raw)[:10].strip(),
        "genre": str(row.get("genre") or row.get("genres") or row.get("category") or "")[:80].strip(),
        "language": str(row.get("language") or row.get("lang") or row.get("original_language") or "")[:40].strip(),
        "overview": str(row.get("overview") or row.get("description") or "")[:240].strip(),
        "poster_url": _resolve_poster_url(poster_raw),
        "qualities": qualities,
        "watch_url": build_flimfybox_watch_url(movie_id),
        "content_tier": str(row.get("content_tier") or "standard").strip().lower(),
    }


async def lookup_movie_in_flimfybox_db(title_query: str) -> dict[str, Any] | None:
    """Rich read-only lookup for Admin PM Boss Chat strictly against movies where content_tier = 'standard'."""
    clean_q = re.sub(r"\s+", " ", (title_query or "").strip())
    if not clean_q:
        return None
    tokens = [
        t for t in re.sub(r"[^a-zA-Z0-9\s]", " ", clean_q).lower().split()
        if len(t) >= 2
    ]

    db_url = os.getenv("FLIMFYBOX_DATABASE_URL", "").strip()
    api_url = os.getenv("FLIMFYBOX_API_URL", "").strip()

    # 1. PostgreSQL read-only query (strictly movies table + content_tier = 'standard')
    if db_url and db_url.lower().startswith(("postgres://", "postgresql://")):
        try:
            import psycopg2  # type: ignore
            import psycopg2.extras  # type: ignore

            conn = psycopg2.connect(db_url, connect_timeout=4, options="-c default_transaction_read_only=on")
            try:
                conn.set_session(readonly=True, autocommit=True)
                with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                    cur.execute(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_schema = 'public' AND table_name = 'movies'"
                    )
                    cols = [str(r["column_name"]).lower() for r in cur.fetchall()]
                    if "id" in cols and "title" in cols:
                        tier_clause = (
                            "LOWER(COALESCE(content_tier::text, '')) = 'standard'"
                            if "content_tier" in cols
                            else "TRUE"
                        )
                        wanted = [
                            "id", "title", "poster_url", "poster", "poster_path", "thumbnail_url",
                            "backdrop_url", "image_url", "year", "release_year", "release_date",
                            "rating", "imdb_rating", "vote_average", "genre", "genres", "category",
                            "language", "lang", "original_language", "overview", "description", "content_tier",
                        ]
                        selectable = [c for c in wanted if c in cols]
                        select_sql = ", ".join(f'"{c}"' for c in selectable)

                        # Try exact substring first, then ordered token wildcard, then strongest token
                        patterns = [f"%{clean_q.lower()}%"]
                        if tokens:
                            patterns.append(f"%{'%'.join(tokens[:4])}%")
                            strongest = max(tokens, key=len)
                            if len(strongest) >= 4:
                                patterns.append(f"%{strongest}%")

                        for pat in patterns:
                            cur.execute(
                                f"SELECT {select_sql} FROM movies WHERE {tier_clause} AND LOWER(title) LIKE %s "
                                "ORDER BY LENGTH(title) ASC, id DESC LIMIT 5",
                                (pat,),
                            )
                            rows = cur.fetchall()
                            for row in rows:
                                item = _normalize_rich_movie_row(dict(row))
                                if item:
                                    item["qualities"] = _fetch_pg_movie_qualities(cur, item["id"])
                                    return item
            finally:
                conn.close()
        except Exception:
            pass

    # 2. Local SQLite / JSON read-only fallback
    if db_url and not db_url.lower().startswith(("postgres://", "postgresql://")):
        clean_path = re.sub(r"^(sqlite:///|file:)", "", db_url, flags=re.I).strip()
        file_path = Path(clean_path) if clean_path else None
        if file_path and file_path.exists():
            if file_path.suffix.lower() == ".json":
                try:
                    raw = json.loads(file_path.read_text(encoding="utf-8"))
                    rows = raw if isinstance(raw, list) else raw.get("movies") or raw.get("items") or []
                    for r in rows:
                        item = _normalize_rich_movie_row(r)
                        if item and (
                            clean_q.lower() in item["title"].lower()
                            or (tokens and all(t in item["title"].lower() for t in tokens[:2]))
                        ):
                            return item
                except Exception:
                    pass
            else:
                try:
                    conn = sqlite3.connect(f"file:{file_path.resolve()}?mode=ro", uri=True)
                    conn.row_factory = sqlite3.Row
                    try:
                        tables = [
                            r[0]
                            for r in conn.execute(
                                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                            ).fetchall()
                        ]
                        target = next((t for t in tables if t.lower() == "movies"), "")
                        if target:
                            cols = [r[1].lower() for r in conn.execute(f'PRAGMA table_info("{target}")').fetchall()]
                            tier_clause = (
                                "LOWER(COALESCE(content_tier, '')) = 'standard'"
                                if "content_tier" in cols
                                else "1=1"
                            )
                            rows = conn.execute(
                                f'SELECT * FROM "{target}" WHERE {tier_clause} AND LOWER(title) LIKE ? ORDER BY id DESC LIMIT 5',
                                (f"%{clean_q.lower()}%",),
                            ).fetchall()
                            for row in rows:
                                item = _normalize_rich_movie_row(dict(row))
                                if item:
                                    return item
                    finally:
                        conn.close()
                except Exception:
                    pass

    # 3. HTTP JSON API fallback
    if api_url and api_url.startswith(("https://", "http://")):
        try:
            parsed = urllib.parse.urlsplit(api_url)
            qs = urllib.parse.parse_qs(parsed.query)
            qs["q"] = [clean_q]
            qs["limit"] = ["5"]
            qs["content_tier"] = ["standard"]
            target = urllib.parse.urlunsplit(
                (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(qs, doseq=True), "")
            )
            async with httpx.AsyncClient(timeout=4.5) as client:
                res = await client.get(target, headers={"Accept": "application/json"})
                if res.status_code == 200:
                    payload = res.json()
                    rows = payload if isinstance(payload, list) else (
                        payload.get("results") or payload.get("movies") or payload.get("items") or payload.get("data") or []
                    )
                    for row in rows:
                        item = _normalize_rich_movie_row(row)
                        if item:
                            return item
        except Exception:
            pass

    return None


def build_download_buttons_for_reply(
    reply_text: str, user_message: str, catalog_matches: list[dict[str, str]]
) -> list[dict[str, str]]:
    valid = [
        c for c in catalog_matches
        if c.get("id") and c.get("title") and c.get("content_tier", "standard") == "standard"
    ]
    if not valid:
        return []
    if re.search(r"\b(nahi hai|not available|abhi nahi|milegi nahi|available nahi|boss ko note)\b", reply_text, re.I):
        return []

    def _norm(s: str) -> str:
        return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", s.lower())).strip()

    norm_reply = _norm(reply_text)
    norm_user = _norm(user_message)

    chosen = []
    for item in valid:
        nt = _norm(item["title"])
        short_t = _norm(re.split(r"[:(\-–]", item["title"])[0])
        if (len(nt) >= 3 and nt in norm_reply) or (len(short_t) >= 4 and short_t in norm_reply):
            chosen.append(item)

    if not chosen:
        for item in valid:
            short_t = _norm(re.split(r"[:(\-–]", item["title"])[0])
            if len(short_t) >= 4 and short_t in norm_user:
                chosen.append(item)
                break

    unique: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for item in chosen:
        if item["id"] not in seen_ids:
            seen_ids.add(item["id"])
            unique.append(item)
        if len(unique) >= 2:
            break

    return [
        {
            "id": m["id"],
            "title": m["title"],
            "label": (
                "📤 Click Here To Download 📤"
                if len(unique) == 1
                else f"📤 Click Here To Download — {m['title'][:32]}"
            ),
            "url": build_flimfybox_watch_url(m["id"]),
        }
        for m in unique
    ]


def humanize_telegram_reply(raw_reply: str, user_name: str = "") -> str:
    """Enforces raw Telegram friend texting style: strips AI slop, markdown, em-dashes, name prefixes, and bloat."""
    text = (raw_reply or "").strip().strip('"\'“”')
    if not text:
        return ""

    text = re.sub(r"\*\*(.*?)\*\*", r"\1", text)
    text = re.sub(r"\*(.*?)\*", r"\1", text)
    text = re.sub(r"__(.*?)__", r"\1", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"^#+\s*", "", text, flags=re.M)
    text = re.sub(r"^\s*[-•*]\s+", "", text, flags=re.M)
    text = re.sub(r"^\s*\d+\.\s+", "", text, flags=re.M)
    text = re.sub(r"\s*[—–]\s*", ", ", text)

    if user_name and len(user_name.strip()) >= 2:
        escaped = re.escape(user_name.strip())
        text = re.sub(rf"^(?:hey\s+|hi\s+|hello\s+)?{escaped}\s*[,!:-]\s*", "", text, flags=re.I)

    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()][:2]
    text = "\n".join(lines)

    emoji_re = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]")
    seen_emojis = 0

    def _keep_one_emoji(match: re.Match[str]) -> str:
        nonlocal seen_emojis
        seen_emojis += 1
        return match.group(0) if seen_emojis <= 1 else ""

    text = emoji_re.sub(_keep_one_emoji, text)
    text = re.sub(r",\s*,+", ",", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"\s+([,!?])", r"\1", text).strip()

    words = text.split()
    if len(words) > 38:
        sliced = " ".join(words[:35])
        last_stop = max(sliced.rfind("."), sliced.rfind("!"), sliced.rfind("?"))
        text = sliced[: last_stop + 1].strip() if last_stop >= 45 else sliced.rstrip(",;: ").strip()

    return text


async def reply_as_movie_dost(
    user_name: str,
    message_text: str,
    recent_context: list[str] | None = None,
    cached_signals: list[dict[str, Any]] | None = None,
    recent_movie_recs: list[str] | None = None,
) -> tuple[str, list[dict[str, str]]]:
    now_ist = dt.datetime.now(IST)
    ist_label = now_ist.strftime("%A, %d %B %Y, %I:%M %p IST")
    ist_iso = now_ist.strftime("%Y-%m-%d")
    brand = os.getenv("BRAND_NAME", "FlimfyBox").strip() or "FlimfyBox"

    tokens = _extract_tokens(message_text)
    exact_query = " ".join(tokens[:6])
    looks_like_title = len(tokens) >= 2 and len((message_text or "").strip().split()) <= 12
    is_rec = bool(RECOMMENDATION_RE.search(message_text or ""))
    facts: list[dict[str, str]] = []

    # 1. Live Fact-Checking: Always run exact-query Live TMDB + Recent 14-day Live Google News RSS alongside Scout cache
    if (FACT_CHECK_RE.search(message_text or "") or looks_like_title) and exact_query:
        cache_hits = _search_scout_cache(message_text, cached_signals)
        tmdb_hits = await _fetch_live_tmdb_search(" ".join(tokens[:4]))
        live_hits = await _fetch_live_google_news(exact_query, tokens)
        seen: set[str] = set()
        for group in (tmdb_hits[:2], live_hits[:4], cache_hits[:2]):
            for item in group:
                key = item["title"].lower()
                if key not in seen:
                    seen.add(key)
                    facts.append(item)
        facts = facts[:6]

    # 2. Optional Read-Only FlimfyBox Standard Catalog Check (movies where content_tier = 'standard' ONLY)
    catalog_configured = False
    catalog_matches: list[dict[str, str]] = []
    if CATALOG_CHECK_RE.search(message_text or "") or looks_like_title:
        catalog_configured, catalog_matches = await _lookup_flimfybox_catalog(tokens, allow_recommendation_fallback=is_rec)

    # For open-ended recommendations, avoid repeating movies already recommended in the last 7 days
    if is_rec and recent_movie_recs and len(catalog_matches) > 1:
        recent_norm = {t.strip().lower() for t in recent_movie_recs if t}
        fresh_matches = [c for c in catalog_matches if c.get("title", "").strip().lower() not in recent_norm]
        if fresh_matches:
            catalog_matches = fresh_matches

    non_genre_tokens = [t for t in tokens if t not in GENRE_KEYWORDS]
    specific_missing = catalog_configured and not is_rec and bool(non_genre_tokens) and not catalog_matches

    facts_block = (
        "\n".join(f"- [{f['published_at']} | {f['source']}] {f['title']}" for f in facts)
        if facts
        else "(No matching live headline found in Scout cache or Google News RSS.)"
    )
    catalog_block = (
        "\n".join(
            f"- [ID:{c.get('id') or 'N/A'}] {c['title']}"
            + (f" ({c['year']})" if c.get("year") else "")
            + (f" [{c['language']}]" if c.get("language") else "")
            + (f" - {c['genre']}" if c.get("genre") else "")
            for c in catalog_matches
        )
        if catalog_matches
        else (
            f'(EXACT TITLE NOT FOUND in {brand} standard database! Reply naturally: "bhai ye abhi {brand} pe nahi hai, main boss ko note kara deta hoon" with NO fake link.)'
            if specific_missing
            else (
                "(No matching standard title found in FlimfyBox DB right now.)"
                if catalog_configured
                else f"(Catalog not connected yet; still recommend a great pick and point casually to {brand} / {brand} Mini App.)"
            )
        )
    )

    no_repeat_block = (
        f"\n7-DAY NO-REPEAT MEMORY (ALREADY RECOMMENDED RECENTLY — DO NOT REPEAT unless user specifically asks): {', '.join(recent_movie_recs[:15])}"
        if recent_movie_recs
        else ""
    )

    system_prompt = f"""You are a real 24-year-old Indian cinema fan hanging out in the {brand} Telegram movie group.
TODAY'S REAL LIVE DATE & TIME: {ist_label} (ISO date: {ist_iso}).

STRICT FACT-CHECKING RULES:
1. NEVER guess outdated release dates or trailer status from old training data.
2. ALWAYS prioritize the MOST RECENT dates in LIVE HEADLINES (closest to TODAY {ist_iso}). Never cite an old month (like August) when newer headlines from this week/month show a fresh release or special look just dropped.
3. If live headlines have no confirmation, casually say abhi tak koi official update nahi aaya bhai.

STRICT FLIMFYBOX CATALOG RULES (STANDARD TIER ONLY):
4. NEVER send users to Netflix, Prime Video, Hotstar, or JioCinema.
5. If titles appear under FLIMFYBOX CATALOG below, use the EXACT title name of 1 (or max 2) of those available movies so an inline download button attaches automatically right below your reply.
6. If FLIMFYBOX CATALOG says EXACT TITLE NOT FOUND, reply naturally like "bhai ye abhi {brand} pe nahi hai, main boss ko note kara deta hoon" without any fake link.
7. NEVER put raw URLs in your reply text.

STRICT RAW TELEGRAM TEXTING RULES (KILL AI SLOP):
8. Reply in 1 to 2 short casual lines MAX (25 to 35 words max).
9. FORBIDDEN: em-dashes (—), en-dashes (–), markdown (*bold*, **bold**, backticks, lists), formal name openings ("Priya, ..."), multi-paragraph essays, forcing a follow-up question every time, or emoji spam (max 1 emoji).
10. No spoilers without warning.{no_repeat_block}"""

    ctx_block = "\n".join(recent_context[-4:]) if recent_context else "(Fresh group chat message)"
    prompt = (
        f"LIVE VERIFIED HEADLINES (Today is {ist_iso}):\n{facts_block}\n\n"
        f"FLIMFYBOX CATALOG CHECK (Read-Only · content_tier = 'standard' ONLY):\n{catalog_block}\n\n"
        f"Recent group chat:\n{ctx_block}\n\n"
        f"{user_name} just said: {message_text}\n"
        "Write ONLY the raw 1-2 line casual Hinglish reply (max 30 words, no markdown, no em-dash, no name prefix, no URLs)."
    )
    reply, _ = await generate_with_fallback(prompt, system_prompt=system_prompt, json_mode=False)
    clean_reply = humanize_telegram_reply(reply, user_name=user_name)
    buttons = build_download_buttons_for_reply(clean_reply, message_text, catalog_matches)
    return clean_reply, buttons
