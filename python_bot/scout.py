"""Agent 1: Trend, News, Trailer & Competitor Scout (100% Free, Zero Userbot)."""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from urllib.parse import quote_plus

import feedparser
import httpx
from bs4 import BeautifulSoup

from festivals import check_today_events


GOOGLE_NEWS_TOPICS = {
    "bollywood": "Bollywood movie trailer OR box office OR OTT release",
    "hollywood": "Marvel OR Avengers OR Hollywood trailer OR movie release",
    "ott": "Netflix India OR Prime Video India OR Hotstar web series release",
    "anime": "Anime movie release OR Demon Slayer OR One Piece OR Jujutsu Kaisen",
}

YOUTUBE_TRAILER_CHANNELS = {
    "Marvel Entertainment": "UCvC4D8onUfXzvjTOM-dBfEA",
    "Yash Raj Films": "UCbTLwN10NoCU4WDzLf1JMOA",
    "T-Series": "UCq-Fj5jknLsUf-MWSy4_brA",
    "Netflix India": "UCZSNzBgFub_WWil6TOTYwAg",
    "Sony Pictures India": "UCd1fG61K6mR1A33s2V15L2A",
    "Dharma Productions": "UCKQKIY2YlI4L5QVg7hhfjrQ",
}

HYPE_KEYWORDS = (
    "trailer",
    "teaser",
    "special look",
    "first look",
    "avengers",
    "doomsday",
    "box office",
    "release date",
    "official",
    "announced",
    "sequel",
    "post-credit",
    "ott release",
)

HANDLE_RE = re.compile(r"^[A-Za-z0-9_]{4,32}$")


@dataclass
class ScoutSignal:
    id: str
    source: str
    category: str
    title: str
    summary: str
    url: str
    published_at: str
    is_hype_event: bool = False
    hype_stage: str = "standard"  # "pre_hype" | "post_release" | "festival" | "standard"
    is_verified_live: bool = True
    backdrop_url: str | None = None
    tags: list[str] = field(default_factory=list)


def _make_id(prefix: str, key: str) -> str:
    return f"{prefix}_{hashlib.sha1(key.encode('utf-8')).hexdigest()[:10]}"


def _detect_hype(title: str) -> tuple[bool, str]:
    lower = title.lower()
    is_hype = any(kw in lower for kw in HYPE_KEYWORDS)
    if any(k in lower for k in ("today", "dropping", "aane wala", "countdown", "tonight", "upcoming")):
        return True, "pre_hype"
    if any(k in lower for k in ("official trailer", "special look", "teaser out", "out now", "review")):
        return True, "post_release"
    return is_hype, "standard"


async def scan_google_news(client: httpx.AsyncClient) -> list[ScoutSignal]:
    signals: list[ScoutSignal] = []
    for category, query in GOOGLE_NEWS_TOPICS.items():
        rss_url = (
            f"https://news.google.com/rss/search?q={quote_plus(query)}"
            "&hl=en-IN&gl=IN&ceid=IN:en"
        )
        try:
            resp = await client.get(rss_url, timeout=12.0)
            resp.raise_for_status()
            parsed = feedparser.parse(resp.text)
            for entry in parsed.entries[:5]:
                title = (entry.get("title") or "").strip()
                link = (entry.get("link") or "").strip()
                if not title or not link.startswith("https://"):
                    continue
                is_hype, stage = _detect_hype(title)
                signals.append(
                    ScoutSignal(
                        id=_make_id("gnews", title),
                        source="Google News RSS",
                        category=category,
                        title=title,
                        summary=BeautifulSoup(entry.get("summary", ""), "html.parser").get_text(" ", strip=True)[:220],
                        url=link,
                        published_at=entry.get("published") or datetime.now(timezone.utc).isoformat(),
                        is_hype_event=is_hype,
                        hype_stage=stage,
                        is_verified_live=True,
                    )
                )
        except Exception:
            continue
    return signals


async def scan_youtube_trailers(client: httpx.AsyncClient) -> list[ScoutSignal]:
    signals: list[ScoutSignal] = []
    for channel_name, channel_id in YOUTUBE_TRAILER_CHANNELS.items():
        url = f"https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}"
        try:
            resp = await client.get(url, timeout=12.0)
            resp.raise_for_status()
            parsed = feedparser.parse(resp.text)
            for entry in parsed.entries[:3]:
                title = (entry.get("title") or "").strip()
                video_id = (entry.get("yt_videoid") or "").strip()
                if not title or not video_id:
                    continue
                is_hype, stage = _detect_hype(title)
                if not is_hype and "trailer" not in title.lower() and "teaser" not in title.lower():
                    continue
                thumb = f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg"
                signals.append(
                    ScoutSignal(
                        id=_make_id("yt", video_id),
                        source=f"YouTube · {channel_name}",
                        category="trailer",
                        title=title,
                        summary=f"Fresh video drop on {channel_name}",
                        url=f"https://www.youtube.com/watch?v={video_id}",
                        published_at=entry.get("published") or datetime.now(timezone.utc).isoformat(),
                        is_hype_event=True,
                        hype_stage="post_release" if "out" in title.lower() or "official" in title.lower() else stage,
                        is_verified_live=True,
                        backdrop_url=thumb,
                    )
                )
        except Exception:
            continue
    return signals


async def scan_tmdb_trending(client: httpx.AsyncClient) -> list[ScoutSignal]:
    api_key = os.getenv("TMDB_API_KEY", "").strip()
    if not api_key:
        return []
    signals: list[ScoutSignal] = []
    for endpoint, label in (
        ("https://api.themoviedb.org/3/trending/movie/day", "TMDB Trending"),
        ("https://api.themoviedb.org/3/movie/upcoming?region=IN", "TMDB Upcoming India"),
    ):
        try:
            resp = await client.get(endpoint, params={"api_key": api_key, "language": "en-US"}, timeout=12.0)
            resp.raise_for_status()
            for item in resp.json().get("results", [])[:5]:
                title = item.get("title") or item.get("name") or ""
                movie_id = item.get("id")
                if not title or not movie_id:
                    continue
                backdrop = item.get("backdrop_path")
                signals.append(
                    ScoutSignal(
                        id=_make_id("tmdb", f"{movie_id}_{title}"),
                        source=label,
                        category="tmdb",
                        title=f"{title} ({(item.get('release_date') or 'TBA')[:4]})",
                        summary=(item.get("overview") or "")[:240],
                        url=f"https://www.themoviedb.org/movie/{movie_id}",
                        published_at=item.get("release_date") or datetime.now(timezone.utc).isoformat(),
                        is_hype_event=float(item.get("popularity", 0)) > 80,
                        hype_stage="pre_hype" if "Upcoming" in label else "standard",
                        is_verified_live=True,
                        backdrop_url=f"https://image.tmdb.org/t/p/w1280{backdrop}" if backdrop else None,
                    )
                )
        except Exception:
            continue
    return signals


DEFAULT_WATCHLIST = ["tseries", "Marvel_Studios_News", "hollywoodmoviesnews"]


def extract_public_handle(raw_value: str) -> str | None:
    """Extracts a clean public Telegram username from https://t.me/<user>, t.me/s/<user>, or @user."""
    val = (raw_value or "").strip()
    if not val or re.search(r"t\.me/(\+|joinchat/)", val, re.I) or re.match(r"^-\d{6,}$", val):
        return None
    cleaned = re.sub(r"^https?://(www\.)?(t\.me|telegram\.me)/(s/)?", "", val, flags=re.I)
    cleaned = re.sub(r"^(t\.me|telegram\.me)/(s/)?", "", cleaned, flags=re.I)
    cleaned = cleaned.lstrip("@").split("/")[0].split("?")[0].strip()
    return cleaned if HANDLE_RE.match(cleaned) else None


async def verify_public_channel(raw_value: str) -> tuple[bool, str, str]:
    """Verifies live whether a public Telegram channel has readable t.me/s/ posts."""
    handle = extract_public_handle(raw_value)
    if not handle:
        return (
            False,
            "",
            "Private invite links (t.me/+...) or numeric -100 IDs cannot be monitored via t.me/s/. Use a public t.me/<username> link or @username.",
        )
    url = f"https://t.me/s/{handle}"
    try:
        async with httpx.AsyncClient(headers={"User-Agent": "Mozilla/5.0 (compatible; FlimfyBoxScout/1.0)"}) as client:
            resp = await client.get(url, timeout=12.0, follow_redirects=True)
            resp.raise_for_status()
            soup = BeautifulSoup(resp.text, "html.parser")
            texts = soup.select(".tgme_widget_message_text")
            if not texts:
                return False, handle, f"@{handle} has no readable public web preview (private or invalid)."
            title_el = soup.select_one(".tgme_channel_info_header_title")
            title = title_el.get_text(" ", strip=True) if title_el else f"@{handle}"
            latest = texts[-1].get_text(" ", strip=True)[:120]
            return True, handle, f"Verified @{handle} ({title}) · {len(texts)} live posts readable. Latest: \"{latest}\""
    except Exception as exc:
        return False, handle, f"Could not reach t.me/s/{handle}: {exc}"


async def scan_public_telegram_channels(client: httpx.AsyncClient, handles: list[str]) -> list[ScoutSignal]:
    """Reads public Telegram channel web previews (t.me/s/<handle>) safely without any userbot."""
    signals: list[ScoutSignal] = []
    for raw in handles:
        handle = extract_public_handle(raw)
        if not handle:
            continue
        url = f"https://t.me/s/{handle}"
        try:
            resp = await client.get(url, timeout=12.0, follow_redirects=True)
            resp.raise_for_status()
            soup = BeautifulSoup(resp.text, "html.parser")
            messages = soup.select(".tgme_widget_message_wrap")[-4:]
            for msg in reversed(messages):
                text_el = msg.select_one(".tgme_widget_message_text")
                if not text_el:
                    continue
                text = text_el.get_text(" ", strip=True)
                if len(text) < 25:
                    continue
                first_line = text.split("\n")[0][:110]
                is_hype, stage = _detect_hype(text)
                link_el = msg.select_one("a.tgme_widget_message_date")
                verified_link = link_el["href"] if link_el and link_el.has_attr("href") else url
                if not verified_link.startswith("https://"):
                    verified_link = url
                signals.append(
                    ScoutSignal(
                        id=_make_id("tg", f"{handle}_{verified_link}_{first_line}"),
                        source=f"Telegram · @{handle}",
                        category="competitor",
                        title=first_line,
                        summary=text[:260],
                        url=verified_link,
                        published_at=datetime.now(timezone.utc).isoformat(),
                        is_hype_event=is_hype,
                        hype_stage=stage,
                        is_verified_live=True,
                    )
                )
        except Exception:
            continue
    return signals


async def run_full_scout(competitor_handles: list[str] | None = None) -> list[ScoutSignal]:
    env_handles = [
        h.strip() for h in os.getenv("COMPETITOR_CHANNELS", "").split(",") if h.strip()
    ]
    handles = competitor_handles or env_handles or DEFAULT_WATCHLIST
    today_year = datetime.now(timezone.utc).year
    festival_signals = [
        ScoutSignal(
            id=_make_id("fest", f"{today_year}_{ev.date_str}_{ev.name}"),
            source=f"Indian Festival Calendar (IST · {ev.date_str})",
            category="festival",
            title=f"{ev.name} Special",
            summary=ev.post_angle,
            url=f"https://www.timeanddate.com/holidays/india/{today_year}",
            published_at=datetime.now(timezone.utc).isoformat(),
            is_hype_event=True,
            hype_stage="festival",
            is_verified_live=True,
        )
        for ev in check_today_events()
    ]

    headers = {"User-Agent": "FlimfyBoxScout/1.0 (Official RSS & Public Web Preview Reader)"}
    async with httpx.AsyncClient(headers=headers) as client:
        results = await asyncio.gather(
            scan_google_news(client),
            scan_youtube_trailers(client),
            scan_tmdb_trending(client),
            scan_public_telegram_channels(client, handles),
            return_exceptions=True,
        )

    combined = list(festival_signals)
    for batch in results:
        if isinstance(batch, list):
            combined.extend(batch)

    # Strictly filter to verified live items with valid HTTPS source links
    verified = [s for s in combined if s.is_verified_live and s.url.startswith("https://")]
    verified.sort(key=lambda s: (not s.is_hype_event, s.category != "festival"))
    return verified
