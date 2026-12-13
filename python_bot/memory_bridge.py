"""7-Day No-Repeat Memory & Group -> Channel Auto Bridge (Max 1-2/day IST, Zero Spam)."""
from __future__ import annotations

import datetime as dt
import os
import re
import secrets
from typing import Any
from zoneinfo import ZoneInfo

from telegram import InlineKeyboardButton, InlineKeyboardMarkup

IST = ZoneInfo("Asia/Kolkata")
SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60
BRIDGE_COOLDOWN_SECONDS = 3 * 60 * 60  # Min 3h gap between teasers so group never feels spammy
SAFE_HANDLE_RE = re.compile(r"^[A-Za-z0-9_]{4,32}$")

MEMORY_STOPWORDS = {
    "the", "and", "for", "with", "from", "that", "this", "into", "over", "after", "before",
    "about", "what", "when", "where", "have", "will", "your", "more", "most", "very", "just",
    "official", "video", "watch", "new", "latest", "news", "update", "updates", "movie", "film",
    "movies", "films", "hindi", "india", "indian", "bollywood", "hollywood", "netflix", "prime",
    "hotstar", "disney", "youtube", "trailer", "teaser", "review", "box", "office", "day",
}


def get_today_ist_date() -> str:
    return dt.datetime.now(IST).strftime("%Y-%m-%d")


def extract_memory_tokens(topic: str) -> list[str]:
    cleaned = re.sub(r"https?://\S+", " ", str(topic or "").lower())
    cleaned = re.sub(r"[^a-z0-9\s]", " ", cleaned)
    tokens: list[str] = []
    for tok in cleaned.split():
        if len(tok) >= 3 and tok not in MEMORY_STOPWORDS and tok not in tokens:
            tokens.append(tok)
    return tokens[:10]


def prune_memory_7d(entries: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    if not isinstance(entries, list):
        return []
    cutoff = dt.datetime.now(dt.timezone.utc).timestamp() - SEVEN_DAYS_SECONDS
    active: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict) or not entry.get("topic") or not entry.get("recorded_at"):
            continue
        try:
            ts = dt.datetime.fromisoformat(str(entry["recorded_at"]).replace("Z", "+00:00")).timestamp()
            if ts >= cutoff:
                active.append(entry)
        except Exception:
            continue
    return active[:250]


def is_topic_in_memory_7d(
    entries: list[dict[str, Any]] | None,
    topic: str,
    source_url: str = "",
) -> bool:
    active = prune_memory_7d(entries)
    norm_url = (source_url or "").strip().lower()
    norm_topic = (topic or "").strip().lower()
    cand_tokens = extract_memory_tokens(topic)

    for entry in active:
        entry_url = str(entry.get("source_url") or "").strip().lower()
        if norm_url and entry_url and entry_url == norm_url:
            return True
        if str(entry.get("topic") or "").strip().lower() == norm_topic:
            return True
        entry_tokens = entry.get("tokens") or extract_memory_tokens(str(entry.get("topic") or ""))
        if len(cand_tokens) >= 2 and len(entry_tokens) >= 2:
            entry_set = set(entry_tokens)
            overlap = sum(1 for t in cand_tokens if t in entry_set)
            min_len = min(len(cand_tokens), len(entry_tokens))
            if overlap >= 2 and (overlap / min_len) >= 0.6:
                return True
    return False


def record_memory_7d(
    entries: list[dict[str, Any]] | None,
    kind: str,
    topic: str,
    source_url: str = "",
) -> list[dict[str, Any]]:
    clean_topic = str(topic or "").strip()[:140]
    active = prune_memory_7d(entries)
    if not clean_topic:
        return active
    if is_topic_in_memory_7d(active, clean_topic, source_url=source_url):
        return active

    next_entry = {
        "id": f"mem_{secrets.token_hex(4)}",
        "kind": kind,
        "topic": clean_topic,
        "tokens": extract_memory_tokens(clean_topic),
        "source_url": source_url.strip() or None,
        "recorded_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    }
    return ([next_entry] + active)[:250]


def get_recent_movie_recs_7d(entries: list[dict[str, Any]] | None) -> list[str]:
    return [
        str(e["topic"])
        for e in prune_memory_7d(entries)
        if e.get("kind") == "movie_rec" and e.get("topic")
    ][:25]


def normalize_group_bridge(bridge: dict[str, Any] | None) -> dict[str, Any]:
    today_ist = get_today_ist_date()
    env_enabled = os.getenv("GROUP_BRIDGE_ENABLED", "true").strip().lower() not in ("0", "false", "no", "off")
    try:
        env_max = max(1, min(2, int(os.getenv("GROUP_BRIDGE_MAX_PER_DAY", "2"))))
    except Exception:
        env_max = 2

    if not isinstance(bridge, dict):
        return {
            "enabled": env_enabled,
            "max_per_day": env_max,
            "public_channel_handle": "",
            "sent_today_date_ist": today_ist,
            "sent_today_count": 0,
            "last_bridged_at": None,
            "last_teaser_text": "",
        }

    same_day = bridge.get("sent_today_date_ist") == today_ist
    raw_max = int(bridge.get("max_per_day") or env_max)
    return {
        "enabled": bool(bridge.get("enabled", env_enabled)),
        "max_per_day": max(1, min(2, raw_max)),
        "public_channel_handle": str(bridge.get("public_channel_handle") or "").lstrip("@").strip(),
        "sent_today_date_ist": today_ist,
        "sent_today_count": max(0, int(bridge.get("sent_today_count") or 0)) if same_day else 0,
        "last_bridged_at": bridge.get("last_bridged_at"),
        "last_teaser_text": str(bridge.get("last_teaser_text") or ""),
    }


def build_casual_group_teaser(headline: str, has_poll: bool, kicker: str = "") -> str:
    short_h = re.sub(r"\s*[—–]\s*", ", ", str(headline or "naya cinema update"))
    short_h = re.sub(r"[*_`]", "", short_h).strip()[:68]
    if has_poll:
        return f'bhai channel pe abhi "{short_h}" pe mast poll daala hai, jaake vote maaro 🔥'
    if re.search(r"diwali|holi|eid|festiv|weekend", f"{kicker} {short_h}", re.I):
        return f'bhai channel pe aaj ka special "{short_h}" drop ho gaya hai, check kar lo 🎬'
    return f'bhai channel pe abhi "{short_h}" ka zabardast update daala hai, miss mat karna 🔥'


async def _resolve_live_channel_username(bot, fallback_handle: str = "") -> str:
    channel_id = os.getenv("TELEGRAM_CHANNEL_ID", "").strip()
    if channel_id:
        try:
            chat = await bot.get_chat(channel_id)
            resolved = chat.username or (
                chat.active_usernames[0] if getattr(chat, "active_usernames", None) else ""
            )
            if resolved and SAFE_HANDLE_RE.fullmatch(resolved):
                return resolved
        except Exception:
            pass

    for candidate in (fallback_handle, channel_id.lstrip("@")):
        clean = str(candidate or "").lstrip("@").strip()
        if SAFE_HANDLE_RE.fullmatch(clean):
            return clean
    return "FlimfyBoxx"


async def maybe_send_group_bridge_teaser(
    bot,
    state: dict[str, Any],
    headline: str,
    kicker: str = "",
    has_poll: bool = False,
    is_hype: bool = False,
    channel_message_id: int | None = None,
    force_test: bool = False,
) -> tuple[bool, str]:
    """Sends max 1-2 casual 1-line teasers/day (IST) to TELEGRAM_GROUP_ID with Join Channel button."""
    bridge = normalize_group_bridge(state.get("group_bridge"))
    state["group_bridge"] = bridge

    group_id = os.getenv("TELEGRAM_GROUP_ID", "").strip()
    if not group_id:
        return False, "TELEGRAM_GROUP_ID not configured."

    if not force_test:
        if not bridge["enabled"]:
            return False, "Group -> Channel Auto Bridge is paused."
        if not has_poll and not is_hype:
            return False, "Not a hype drop or poll (skipping to keep group spam-free)."
        if bridge["sent_today_count"] >= bridge["max_per_day"]:
            return False, f"Daily cap reached ({bridge['sent_today_count']}/{bridge['max_per_day']} IST)."
        if bridge.get("last_bridged_at"):
            try:
                last_ts = dt.datetime.fromisoformat(str(bridge["last_bridged_at"]).replace("Z", "+00:00")).timestamp()
                if (dt.datetime.now(dt.timezone.utc).timestamp() - last_ts) < BRIDGE_COOLDOWN_SECONDS:
                    return False, "3-hour anti-spam cooldown active."
            except Exception:
                pass

    handle = await _resolve_live_channel_username(bot, bridge.get("public_channel_handle", ""))
    bridge["public_channel_handle"] = handle

    teaser_text = build_casual_group_teaser(headline=headline, has_poll=has_poll, kicker=kicker)
    button_label = f"📢 Join @{handle}"
    button_url = (
        f"https://t.me/{handle}/{channel_message_id}"
        if channel_message_id and channel_message_id > 0
        else f"https://t.me/{handle}"
    )

    await bot.send_message(
        chat_id=group_id,
        text=teaser_text,
        reply_markup=InlineKeyboardMarkup([[InlineKeyboardButton(button_label, url=button_url)]]),
    )

    bridge["sent_today_count"] = int(bridge["sent_today_count"]) + 1
    bridge["last_bridged_at"] = dt.datetime.now(dt.timezone.utc).isoformat()
    bridge["last_teaser_text"] = teaser_text
    state["group_bridge"] = bridge
    return True, button_label
