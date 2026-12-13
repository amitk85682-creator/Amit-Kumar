"""Boss PM Command & Instant Post Studio (Strictly TELEGRAM_ADMIN_ID Only).

Capabilities:
1. Natural Hinglish DB Check + Movie Post:
   e.g. "Dune: Part Two db me check karo hai ya nahi agar hai to iski mast post bana do"
   - Queries FlimfyBox read-only DB (movies table, content_tier = 'standard' ONLY).
   - If NOT found: replies "Boss, '<title>' abhi FlimfyBox DB mein nahi mili."
   - If FOUND: uses real poster_url + metadata + real Download button (📤 Click Here To Download 📤)
     and sends full photo preview with [📢 Post to Channel] [💬 Post to Group] [🔄 Rewrite] [❌ Cancel].
2. Admin Video / Photo / GIF + Context-to-Post:
   - Accepts ANY photo, video, GIF (animation), or document WITH a caption OR forwarded first
     followed by a text explanation within 3 minutes!
   - Preserves exact Telegram file_id, writes a fresh Hinglish caption, and shows 1-tap target buttons.
3. Free-form Boss Prompts in PM & /raw <text> untouched posting.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import html
import io
import json
import os
import re
import secrets
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import httpx
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import ContextTypes

from community_dost import lookup_movie_in_flimfybox_db
from creative_director import (
    create_caption_for_boss_media,
    create_caption_for_db_movie,
    create_draft_from_boss_prompt,
    generate_with_fallback,
)
from memory_bridge import maybe_send_group_bridge_teaser, record_memory_7d
from poster_studio import render_flimfybox_poster


STUDIO_STATE_FILE = Path("boss_studio_state.json")
PENDING_MEDIA_FILE = Path("boss_pending_media.json")
STUDIO_POSTERS_DIR = Path("generated_posters")
PENDING_MEDIA_TTL_SECONDS = 180  # 3 minutes window to follow up media with text context

DB_CHECK_INTENT_RE = re.compile(
    r"\b(db\s*me(?:in)?|database\s*me(?:in)?|db\s+check|check\s+kar(?:o|na)?|"
    r"flimfybox\s*(?:db|pe|par)\s*(?:hai|check)|hai\s+ya\s+nahi|available\s+hai\s+kya|"
    r"db\s+mein\s+hai|mil\s+jayegi\s+kya)\b",
    re.I,
)


@dataclass
class BossStudioPost:
    post_id: str
    kind: str  # "ai_poster" | "raw_text" | "media" | "db_movie"
    is_raw: bool
    boss_prompt: str
    headline: str
    kicker: str
    caption: str
    poll_question: str = ""
    poll_options: list[str] = field(default_factory=list)
    poster_theme: str = "hype"
    poster_path: str = ""
    media_type: str = ""  # "photo" | "video" | "animation" | "document"
    media_file_id: str = ""
    media_filename: str = ""
    poster_url: str = ""
    download_label: str = ""
    download_url: str = ""
    movie_meta: dict[str, Any] = field(default_factory=dict)


def _is_boss(update: Update) -> bool:
    admin_id = int(os.getenv("TELEGRAM_ADMIN_ID", "0") or 0)
    return bool(admin_id and update.effective_user and update.effective_user.id == admin_id)


def _load_studio_posts() -> dict[str, dict[str, Any]]:
    if STUDIO_STATE_FILE.exists():
        try:
            return json.loads(STUDIO_STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def _save_studio_posts(posts: dict[str, dict[str, Any]]) -> None:
    STUDIO_STATE_FILE.write_text(json.dumps(posts, indent=2), encoding="utf-8")


def _save_pending_media(admin_id: int, entry: dict[str, Any] | None) -> None:
    data: dict[str, Any] = {}
    if PENDING_MEDIA_FILE.exists():
        try:
            data = json.loads(PENDING_MEDIA_FILE.read_text(encoding="utf-8"))
        except Exception:
            data = {}
    key = str(admin_id)
    if entry is None:
        data.pop(key, None)
    else:
        data[key] = entry
    PENDING_MEDIA_FILE.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _pop_valid_pending_media(admin_id: int) -> dict[str, Any] | None:
    if not PENDING_MEDIA_FILE.exists():
        return None
    try:
        data = json.loads(PENDING_MEDIA_FILE.read_text(encoding="utf-8"))
    except Exception:
        return None
    entry = data.get(str(admin_id))
    if not isinstance(entry, dict):
        return None
    try:
        received_ts = float(entry.get("received_ts", 0))
    except Exception:
        received_ts = 0
    _save_pending_media(admin_id, None)
    now_ts = dt.datetime.now(dt.timezone.utc).timestamp()
    if (now_ts - received_ts) <= PENDING_MEDIA_TTL_SECONDS and entry.get("media_file_id"):
        return entry
    return None


def _build_studio_keyboard(
    post_id: str,
    allow_rewrite: bool = True,
    rewrite_label: str = "🔄 Rewrite Funnier",
) -> InlineKeyboardMarkup:
    row0 = [InlineKeyboardButton("🚀 Post to Channel + Group", callback_data=f"boss_post:both:{post_id}")]
    row1 = [
        InlineKeyboardButton("📢 Post to Channel", callback_data=f"boss_post:channel:{post_id}"),
        InlineKeyboardButton("💬 Post to Group", callback_data=f"boss_post:group:{post_id}"),
    ]
    row2 = []
    if allow_rewrite:
        row2.append(InlineKeyboardButton(rewrite_label, callback_data=f"boss_post:rewrite:{post_id}"))
    row2.append(InlineKeyboardButton("❌ Cancel", callback_data=f"boss_post:cancel:{post_id}"))
    return InlineKeyboardMarkup([row0, row1, row2])


FLIMFYBOX_CHANNEL_URL = "https://t.me/FlimfyBoxx"
FLIMFYBOX_BACKUP_URL = "https://t.me/FlimfyBoxBackUp"
DEFAULT_QUALITIES = ["1080p", "720p", "480p"]


def _build_official_flimfybox_buttons(watch_url: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [InlineKeyboardButton("📤 Click Here To Download 📤", url=watch_url)],
            [InlineKeyboardButton("Join Channel", url=FLIMFYBOX_CHANNEL_URL)],
        ]
    )


def _build_db_movie_preview_keyboard(post_id: str, watch_url: str) -> InlineKeyboardMarkup:
    rows = []
    if watch_url:
        rows.append([InlineKeyboardButton("📤 Click Here To Download 📤", url=watch_url)])
        rows.append([InlineKeyboardButton("Join Channel", url=FLIMFYBOX_CHANNEL_URL)])
    rows.append([InlineKeyboardButton("🚀 Post to Channel + Group", callback_data=f"boss_post:both:{post_id}")])
    rows.append(
        [
            InlineKeyboardButton("📢 Post to Channel", callback_data=f"boss_post:channel:{post_id}"),
            InlineKeyboardButton("💬 Post to Group", callback_data=f"boss_post:group:{post_id}"),
        ]
    )
    rows.append(
        [
            InlineKeyboardButton("🔄 Rewrite", callback_data=f"boss_post:rewrite:{post_id}"),
            InlineKeyboardButton("❌ Cancel", callback_data=f"boss_post:cancel:{post_id}"),
        ]
    )
    return InlineKeyboardMarkup(rows)


def _build_publish_reply_markup(post: BossStudioPost) -> InlineKeyboardMarkup | None:
    if post.kind == "db_movie" and post.download_url:
        return _build_official_flimfybox_buttons(post.download_url)
    if post.download_url and post.download_label:
        return InlineKeyboardMarkup([[InlineKeyboardButton(post.download_label, url=post.download_url)]])
    return None


def _clean_one_line_hinglish_hook(raw_hook: str, fallback_title: str = "") -> str:
    text = re.sub(r"<[^>]+>", " ", str(raw_hook or ""))
    text = re.sub(r"[\r\n]+", " ", text)
    text = re.sub(r"\s*[—–]\s*", ", ", text)
    text = re.sub(r"[*_`~#]", "", text)
    text = text.strip(" \"'“”‘’")
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        text = (
            f"{fallback_title} dekhne ke baad neend udna pakka hai, miss mat karna!"
            if fallback_title
            else "Full paisa vasool watch hai, ek baar start kiya toh rukoge nahi!"
        )
    words = text.split()
    if len(words) > 16:
        text = " ".join(words[:16]).rstrip(",;:.-!?") + "!"
    return text


def _format_imdb_html(raw: Any) -> str:
    cleaned = re.sub(r"/10", "", str(raw or ""), flags=re.I).replace("★", "").strip()
    if not cleaned or cleaned.lower() in ("n/a", "pending"):
        return "★ Pending"
    try:
        num = float(cleaned)
        if 0 < num <= 10:
            return f"★ {html.escape(f'{num:.1f}')}/10"
    except ValueError:
        pass
    return "★ Pending"


def _format_db_movie_caption(post: BossStudioPost) -> str:
    meta = post.movie_meta or {}
    title_raw = str(meta.get("title") or post.headline or "UNTITLED").strip()
    title_upper = html.escape(title_raw.upper())

    year_raw = str(meta.get("year") or "").strip()
    year_m = re.search(r"\b(19\d{2}|20\d{2})\b", year_raw)
    year_clean = year_m.group(1) if year_m else ("" if year_raw in ("", "0", "N/A", "n/a") else year_raw)
    title_line = (
        f"🎬 <b>{title_upper}</b> <code>({html.escape(year_clean)})</code>"
        if year_clean
        else f"🎬 <b>{title_upper}</b>"
    )

    hook = html.escape(_clean_one_line_hinglish_hook(post.caption, title_raw))

    raw_genres = re.split(r"[,/|•]+", str(meta.get("genre") or ""))
    genres = []
    for g in raw_genres:
        g_clean = g.strip()
        if g_clean and g_clean.lower() not in ("n/a", "unknown") and g_clean not in genres:
            genres.append(g_clean)
    genre_html = " • ".join(html.escape(g) for g in genres[:4]) if genres else "Cinema"

    lang_raw = re.sub(r"\s+", " ", str(meta.get("language") or "")).strip()
    audio_html = html.escape(lang_raw) if lang_raw and lang_raw.lower() not in ("n/a", "unknown") else "Hindi"

    raw_quals = meta.get("qualities")
    quals = [str(q).strip() for q in raw_quals if str(q).strip()] if isinstance(raw_quals, list) and raw_quals else list(DEFAULT_QUALITIES)
    quality_html = " • ".join(f"<code>{html.escape(q)}</code>" for q in quals)

    imdb_html = _format_imdb_html(meta.get("rating"))

    lines = [
        title_line,
        "",
        f"<blockquote>✨ <i>{hook}</i>",
        f"✦ <b>Genre:</b> {genre_html}",
        f"✦ <b>Audio:</b> {audio_html}",
        f"✦ <b>Quality:</b> {quality_html}",
        f"✦ <b>IMDb:</b> {imdb_html}",
        "",
        "━━━━━━━━━━━━━━━",
        f"🔔 <b>Backup:</b> <a href='{FLIMFYBOX_BACKUP_URL}'>Join FlimfyBox Backup</a>",
        "<b>⬇ Tap below to download</b></blockquote>",
    ]
    return "\n".join(lines)[:1024]


def _format_preview_caption(post: BossStudioPost) -> str:
    if post.kind == "db_movie":
        return _format_db_movie_caption(post)

    poll_block = ""
    if post.poll_question and len(post.poll_options) >= 2:
        opts = "\n".join(f"{i + 1}. {opt}" for i, opt in enumerate(post.poll_options[:3]))
        poll_block = f"\n\n📊 Poll Follow-up:\n{post.poll_question}\n{opts}"

    if post.is_raw:
        text = post.caption or "(Raw media without caption)"
        return f"{text}{poll_block}"[:1024]

    header = f"[{post.kicker}] {post.headline}\n\n" if post.kind == "ai_poster" else ""
    max_body = max(120, 1020 - len(header) - len(poll_block))
    body = post.caption if len(post.caption) <= max_body else post.caption[: max_body - 1] + "…"
    return f"{header}{body}{poll_block}"[:1024]


def _format_publish_caption(post: BossStudioPost) -> str:
    if post.kind == "db_movie":
        return _format_db_movie_caption(post)
    if post.is_raw:
        return post.caption[:1024]
    if post.kind == "ai_poster":
        return f"{post.kicker}\n{post.headline}\n\n{post.caption}"[:1024]
    return post.caption[:1024]


async def _fetch_poster_bytes(poster_url: str) -> bytes | None:
    if not poster_url or not poster_url.startswith(("https://", "http://")):
        return None
    try:
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            res = await client.get(poster_url, headers={"User-Agent": "FlimfyBoxBot/1.0"})
            if res.status_code == 200 and len(res.content) > 1000:
                return res.content
    except Exception:
        return None
    return None


async def _send_post_object(
    bot,
    chat_id: int | str,
    post: BossStudioPost,
    caption_override: str | None = None,
    reply_markup: InlineKeyboardMarkup | None = None,
    send_poll_followup: bool = False,
) -> int:
    """Sends preview or final published post preserving exact media/poster + optional download button & poll."""
    caption = caption_override if caption_override is not None else _format_publish_caption(post)
    markup = reply_markup if reply_markup is not None else _build_publish_reply_markup(post)

    if post.kind == "media" and post.media_file_id:
        if post.media_type == "photo":
            sent = await bot.send_photo(
                chat_id=chat_id,
                photo=post.media_file_id,
                caption=caption[:1024] if caption else None,
                reply_markup=markup,
            )
        elif post.media_type == "video":
            sent = await bot.send_video(
                chat_id=chat_id,
                video=post.media_file_id,
                caption=caption[:1024] if caption else None,
                reply_markup=markup,
            )
        elif post.media_type == "animation":
            sent = await bot.send_animation(
                chat_id=chat_id,
                animation=post.media_file_id,
                caption=caption[:1024] if caption else None,
                reply_markup=markup,
            )
        else:
            sent = await bot.send_document(
                chat_id=chat_id,
                document=post.media_file_id,
                caption=caption[:1024] if caption else None,
                reply_markup=markup,
            )
    elif post.kind == "db_movie":
        photo_bytes = None
        if post.poster_path and Path(post.poster_path).exists():
            photo_bytes = Path(post.poster_path).read_bytes()
        elif post.poster_url:
            photo_bytes = await _fetch_poster_bytes(post.poster_url)
        if photo_bytes:
            sent = await bot.send_photo(
                chat_id=chat_id,
                photo=io.BytesIO(photo_bytes),
                caption=caption[:1024],
                parse_mode="HTML",
                reply_markup=markup,
            )
        elif post.poster_url:
            sent = await bot.send_photo(
                chat_id=chat_id,
                photo=post.poster_url,
                caption=caption[:1024],
                parse_mode="HTML",
                reply_markup=markup,
            )
        else:
            sent = await bot.send_message(
                chat_id=chat_id,
                text=caption[:4096],
                parse_mode="HTML",
                reply_markup=markup,
            )
    elif post.kind == "ai_poster" and post.poster_path and Path(post.poster_path).exists():
        poster_bytes = Path(post.poster_path).read_bytes()
        sent = await bot.send_photo(
            chat_id=chat_id,
            photo=io.BytesIO(poster_bytes),
            caption=caption[:1024],
            reply_markup=markup,
        )
    else:
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(caption or post.caption)[:4096],
            reply_markup=markup,
        )

    if send_poll_followup and post.poll_question and len(post.poll_options) >= 2:
        clean_opts = [str(o).strip()[:100] for o in post.poll_options if str(o).strip()][:3]
        if len(clean_opts) >= 2:
            try:
                await bot.send_poll(
                    chat_id=chat_id,
                    question=post.poll_question[:300],
                    options=clean_opts,
                    is_anonymous=True,
                    reply_to_message_id=sent.message_id,
                )
            except Exception:
                try:
                    await bot.send_poll(
                        chat_id=chat_id,
                        question=post.poll_question[:300],
                        options=clean_opts,
                        is_anonymous=True,
                    )
                except Exception:
                    pass
    return int(sent.message_id)


async def _extract_db_movie_title(text: str) -> str:
    """Extracts the movie/series title from natural Hinglish DB check instructions."""
    quoted = re.search(r'["\'“”]([^"\'“”]{2,80})["\'“”]', text)
    if quoted:
        return quoted.group(1).strip()

    # Strip everything from the DB-check phrase onwards if the title comes first
    # e.g. "Dune: Part Two db me check karo hai ya nahi agar hai to iski mast post bana do"
    before_match = re.split(
        r"\b(?:ko\s+)?(?:db|database|flimfybox)\b|\bcheck\s+kar|\bhai\s+ya\s+nahi|\bavailable\s+hai",
        text,
        maxsplit=1,
        flags=re.I,
    )[0]
    cleaned = re.sub(
        r"^(?:bhai|boss|yaar|please|pls|plz|zara|ek\s+bar|ek\s+baar|check\s+karo|dekhna|dekho)\s+",
        "",
        before_match.strip(" ,:-?"),
        flags=re.I,
    ).strip(" ,:-?")
    if 2 <= len(cleaned) <= 80:
        return cleaned

    # Fallback: ask LLM cleanly for just the movie/series title
    try:
        raw, _ = await generate_with_fallback(
            f'Extract ONLY the movie or web-series title from this Hinglish admin message as JSON {{"title": "..."}}:\n{text}',
            system_prompt="Extract the exact movie or series title mentioned. Return strict JSON with key title.",
            json_mode=True,
        )
        parsed = json.loads(raw)
        title = str(parsed.get("title") or "").strip()
        if title:
            return title[:80]
    except Exception:
        pass
    return cleaned or text[:60]


async def cmd_raw_post(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """/raw <text> in Boss PM — previews exact text as-is without any AI rewriting."""
    if not _is_boss(update) or not update.effective_message:
        return
    raw_text = (update.effective_message.text or "").partition(" ")[2].strip()
    if not raw_text:
        await update.effective_message.reply_text(
            "Usage: /raw <your exact post text>\n"
            "Or send any photo/video/GIF/file with /raw in the caption to post it untouched."
        )
        return

    post_id = secrets.token_hex(5)
    post = BossStudioPost(
        post_id=post_id,
        kind="raw_text",
        is_raw=True,
        boss_prompt=raw_text,
        headline="",
        kicker="RAW POST",
        caption=raw_text,
    )
    posts = _load_studio_posts()
    posts[post_id] = asdict(post)
    _save_studio_posts(posts)

    await _send_post_object(
        context.bot,
        chat_id=update.effective_chat.id,
        post=post,
        caption_override=f"📝 RAW PREVIEW (No AI Rewrite):\n\n{raw_text}"[:4096],
        reply_markup=_build_studio_keyboard(post_id, allow_rewrite=False),
    )


async def _create_media_post_preview(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
    media_type: str,
    media_file_id: str,
    media_filename: str,
    instruction: str,
) -> None:
    msg = update.effective_message
    status_msg = await msg.reply_text(f"🎬 Cooking a fresh Hinglish caption for your {media_type}...")
    try:
        draft = await create_caption_for_boss_media(
            instruction=instruction,
            media_type=media_type,
            filename=media_filename,
        )
        post_id = secrets.token_hex(5)
        post = BossStudioPost(
            post_id=post_id,
            kind="media",
            is_raw=False,
            boss_prompt=instruction,
            headline=draft.headline,
            kicker=draft.kicker,
            caption=draft.caption,
            poll_question=draft.poll_question,
            poll_options=draft.poll_options,
            poster_theme=draft.poster_theme,
            media_type=media_type,
            media_file_id=media_file_id,
            media_filename=media_filename,
        )
        posts = _load_studio_posts()
        posts[post_id] = asdict(post)
        _save_studio_posts(posts)

        await status_msg.delete()
        await _send_post_object(
            context.bot,
            chat_id=update.effective_chat.id,
            post=post,
            caption_override=_format_preview_caption(post),
            reply_markup=_build_studio_keyboard(post_id, allow_rewrite=True, rewrite_label="🔄 Rewrite Funnier"),
        )
    except Exception as exc:
        await status_msg.edit_text(f"Could not generate media caption: {exc}")


async def handle_boss_pm_text(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Handles:
    1) Follow-up context text within 3 minutes of forwarded/uploaded media
    2) Natural Hinglish DB Check + Movie Post (standard tier only, real poster_url + Download button)
    3) Any general free-form Boss idea / poster prompt
    """
    if not _is_boss(update) or not update.effective_message or not update.effective_message.text:
        return

    prompt_text = update.effective_message.text.strip()
    if not prompt_text:
        return

    admin_id = update.effective_user.id

    # 1. Check if Boss forwarded/uploaded a video/photo/GIF within the last 3 minutes without caption
    pending_media = _pop_valid_pending_media(admin_id)
    if pending_media:
        await _create_media_post_preview(
            update,
            context,
            media_type=str(pending_media.get("media_type", "photo")),
            media_file_id=str(pending_media.get("media_file_id", "")),
            media_filename=str(pending_media.get("media_filename", "")),
            instruction=prompt_text,
        )
        return

    # 2. Natural Hinglish FlimfyBox DB Check + Movie Post
    if DB_CHECK_INTENT_RE.search(prompt_text):
        title_query = await _extract_db_movie_title(prompt_text)
        status_msg = await update.effective_message.reply_text(
            f"🔎 FlimfyBox DB mein '{title_query}' check kar raha hoon..."
        )
        movie = await lookup_movie_in_flimfybox_db(title_query)
        if not movie:
            await status_msg.edit_text(f"Boss, '{title_query}' abhi FlimfyBox DB mein nahi mili.")
            return

        try:
            draft = await create_caption_for_db_movie(movie, boss_instruction=prompt_text)
            post_id = secrets.token_hex(5)
            poster_path = ""

            # Send clean original DB poster_url directly (NO square blurred canvas!)
            poster_bytes = await _fetch_poster_bytes(movie.get("poster_url", ""))
            STUDIO_POSTERS_DIR.mkdir(exist_ok=True)
            if poster_bytes:
                poster_path = str(STUDIO_POSTERS_DIR / f"db_{post_id}.jpg")
                Path(poster_path).write_bytes(poster_bytes)

            post = BossStudioPost(
                post_id=post_id,
                kind="db_movie",
                is_raw=False,
                boss_prompt=prompt_text,
                headline=movie["title"],
                kicker="FLIMFYBOX DROP",
                caption=_clean_one_line_hinglish_hook(draft.caption, movie["title"]),
                poll_question="",
                poll_options=[],
                poster_theme="hype",
                poster_path=poster_path,
                poster_url=movie.get("poster_url", ""),
                download_label="📤 Click Here To Download 📤",
                download_url=movie.get("watch_url", ""),
                movie_meta=movie,
            )
            posts = _load_studio_posts()
            posts[post_id] = asdict(post)
            _save_studio_posts(posts)

            await status_msg.delete()
            await _send_post_object(
                context.bot,
                chat_id=update.effective_chat.id,
                post=post,
                caption_override=_format_preview_caption(post),
                reply_markup=_build_db_movie_preview_keyboard(post_id, post.download_url),
            )
            return
        except Exception as exc:
            await status_msg.edit_text(f"DB movie post banana fail hua: {exc}")
            return

    # 3. Free-form Boss Idea -> Short Hinglish Post + Pillow Poster
    status_msg = await update.effective_message.reply_text("🎬 Cooking your Hinglish post + FlimfyBox poster...")
    try:
        draft = await create_draft_from_boss_prompt(prompt_text)
        poster_bytes = await render_flimfybox_poster(
            headline=draft.headline,
            kicker=draft.kicker,
            theme=draft.poster_theme,
        )
        STUDIO_POSTERS_DIR.mkdir(exist_ok=True)
        post_id = secrets.token_hex(5)
        poster_path = str(STUDIO_POSTERS_DIR / f"boss_{post_id}.png")
        Path(poster_path).write_bytes(poster_bytes)

        post = BossStudioPost(
            post_id=post_id,
            kind="ai_poster",
            is_raw=False,
            boss_prompt=prompt_text,
            headline=draft.headline,
            kicker=draft.kicker,
            caption=draft.caption,
            poll_question=draft.poll_question,
            poll_options=draft.poll_options,
            poster_theme=draft.poster_theme,
            poster_path=poster_path,
        )
        posts = _load_studio_posts()
        posts[post_id] = asdict(post)
        _save_studio_posts(posts)

        await status_msg.delete()
        await _send_post_object(
            context.bot,
            chat_id=update.effective_chat.id,
            post=post,
            caption_override=_format_preview_caption(post),
            reply_markup=_build_studio_keyboard(post_id, allow_rewrite=True, rewrite_label="🔄 Rewrite Funnier"),
        )
    except Exception as exc:
        await status_msg.edit_text(f"Draft generation failed: {exc}")


async def handle_boss_pm_media(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Preserves ANY photo, video, GIF, or file sent/forwarded by Boss in PM.
    - If sent WITH caption: generates Hinglish caption immediately + preview with buttons.
    - If sent WITHOUT caption: holds file_id for 3 minutes waiting for Boss's context text.
    """
    if not _is_boss(update) or not update.effective_message:
        return

    msg = update.effective_message
    media_type = ""
    media_file_id = ""
    media_filename = ""

    if msg.photo:
        media_type = "photo"
        media_file_id = msg.photo[-1].file_id
    elif msg.video:
        media_type = "video"
        media_file_id = msg.video.file_id
        media_filename = msg.video.file_name or ""
    elif msg.animation:
        media_type = "animation"
        media_file_id = msg.animation.file_id
        media_filename = msg.animation.file_name or ""
    elif msg.document:
        media_type = "document"
        media_file_id = msg.document.file_id
        media_filename = msg.document.file_name or ""
    else:
        return

    raw_caption = (msg.caption or "").strip()
    is_raw_cmd = raw_caption.lower() == "/raw" or raw_caption.lower().startswith("/raw ")

    if is_raw_cmd:
        post_id = secrets.token_hex(5)
        exact_caption = raw_caption[4:].strip()
        post = BossStudioPost(
            post_id=post_id,
            kind="media",
            is_raw=True,
            boss_prompt=exact_caption,
            headline="",
            kicker="RAW MEDIA",
            caption=exact_caption,
            media_type=media_type,
            media_file_id=media_file_id,
            media_filename=media_filename,
        )
        posts = _load_studio_posts()
        posts[post_id] = asdict(post)
        _save_studio_posts(posts)

        preview_text = (
            f"📝 RAW MEDIA PREVIEW (No AI Rewrite):\n\n{exact_caption}"
            if exact_caption
            else "📝 RAW MEDIA PREVIEW (No caption)"
        )
        await _send_post_object(
            context.bot,
            chat_id=update.effective_chat.id,
            post=post,
            caption_override=preview_text[:1024],
            reply_markup=_build_studio_keyboard(post_id, allow_rewrite=False),
        )
        return

    # 2-Step Media Flow: Forwarded/sent without caption -> store for 3 minutes waiting for context text!
    if not raw_caption:
        _save_pending_media(
            update.effective_user.id,
            {
                "media_type": media_type,
                "media_file_id": media_file_id,
                "media_filename": media_filename,
                "received_ts": dt.datetime.now(dt.timezone.utc).timestamp(),
            },
        )
        await msg.reply_text(
            f"🎬 {media_type.title()} save kar liya Boss!\n"
            "3 min ke andar context likh ke bhej do (e.g. kis movie/scene ka hai), main mast Hinglish caption + buttons bana dunga."
        )
        return

    await _create_media_post_preview(
        update,
        context,
        media_type=media_type,
        media_file_id=media_file_id,
        media_filename=media_filename,
        instruction=raw_caption,
    )


async def handle_boss_studio_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Handles [📢 Post to Channel] [💬 Post to Group] [🔄 Rewrite / Funnier] [❌ Cancel]."""
    query = update.callback_query
    if not query or not _is_boss(update):
        return
    await query.answer()

    parts = (query.data or "").split(":", 2)
    if len(parts) != 3 or parts[0] != "boss_post":
        return

    action, post_id = parts[1], parts[2]
    posts = _load_studio_posts()
    raw_entry = posts.get(post_id)
    if not raw_entry:
        try:
            await query.edit_message_caption("Draft expired or already handled.")
        except Exception:
            await query.edit_message_text("Draft expired or already handled.")
        return

    # Filter known dataclass fields for backwards compatibility with older saved JSON
    valid_fields = set(BossStudioPost.__dataclass_fields__.keys())
    post = BossStudioPost(**{k: v for k, v in raw_entry.items() if k in valid_fields})

    async def _finish_preview_message(note: str) -> None:
        try:
            await query.edit_message_caption(note)
        except Exception:
            await query.edit_message_text(note)

    if action == "cancel":
        posts.pop(post_id, None)
        _save_studio_posts(posts)
        await _finish_preview_message("❌ Cancelled. Agla idea bhejo jab ready ho, Boss!")
        return

    if action == "both":
        channel_id = os.getenv("TELEGRAM_CHANNEL_ID", "").strip()
        group_id = os.getenv("TELEGRAM_GROUP_ID", "").strip()
        if not channel_id and not group_id:
            await context.bot.send_message(
                chat_id=update.effective_chat.id,
                text="Set TELEGRAM_CHANNEL_ID and TELEGRAM_GROUP_ID in your .env file before posting.",
            )
            return

        async def _send_safe(target_id: str, missing_label: str) -> tuple[bool, int | None, str]:
            if not target_id:
                return False, None, f"{missing_label} not set in .env"
            try:
                mid = await _send_post_object(
                    context.bot,
                    chat_id=target_id,
                    post=post,
                    send_poll_followup=True,
                )
                return True, mid, ""
            except Exception as exc:
                return False, None, str(exc)[:140]

        (ch_ok, ch_mid, ch_err), (gr_ok, gr_mid, gr_err) = await asyncio.gather(
            _send_safe(channel_id, "TELEGRAM_CHANNEL_ID"),
            _send_safe(group_id, "TELEGRAM_GROUP_ID"),
        )

        ch_line = (
            f"📢 Channel ({channel_id or 'unset'}): "
            + (f"✅ Posted (#{ch_mid})" if ch_ok else f"❌ Failed: {ch_err}")
        )
        gr_line = (
            f"💬 Group ({group_id or 'unset'}): "
            + (f"✅ Posted (#{gr_mid})" if gr_ok else f"❌ Failed: {gr_err}")
        )

        if ch_ok or gr_ok:
            posts.pop(post_id, None)
            _save_studio_posts(posts)
            try:
                from telegram_boss import _load_state as _load_bot_state, _save_state as _save_bot_state

                bot_state = _load_bot_state()
                topic_text = post.headline or post.boss_prompt or post.caption[:80]
                bot_state["memory_7d"] = record_memory_7d(
                    bot_state.get("memory_7d"),
                    kind="movie_rec" if post.kind == "db_movie" else "news",
                    topic=topic_text,
                )
                _save_bot_state(bot_state)
            except Exception:
                pass

        header = (
            "✅ Publish Result (Channel + Group):"
            if (ch_ok and gr_ok)
            else ("⚠️ Partial Publish Result:" if (ch_ok or gr_ok) else "❌ Publish Failed:")
        )
        await _finish_preview_message(f"{header}\n{ch_line}\n{gr_line}")
        return

    if action in ("channel", "group"):
        target_env = "TELEGRAM_CHANNEL_ID" if action == "channel" else "TELEGRAM_GROUP_ID"
        target_chat_id = os.getenv(target_env, "").strip()
        if not target_chat_id:
            await context.bot.send_message(
                chat_id=update.effective_chat.id,
                text=f"Set {target_env} in your .env file before posting there.",
            )
            return

        dest_label = f"📢 Channel ({target_chat_id})" if action == "channel" else f"💬 Group ({target_chat_id})"
        try:
            sent_msg_id = await _send_post_object(
                context.bot,
                chat_id=target_chat_id,
                post=post,
                send_poll_followup=True,
            )
        except Exception as exc:
            await _finish_preview_message(f"{dest_label}: ❌ Failed: {str(exc)[:160]}")
            return

        posts.pop(post_id, None)
        _save_studio_posts(posts)

        bridge_note = ""
        if action == "channel":
            try:
                from telegram_boss import _load_state as _load_bot_state, _save_state as _save_bot_state

                bot_state = _load_bot_state()
                topic_text = post.headline or post.boss_prompt or post.caption[:80]
                bot_state["memory_7d"] = record_memory_7d(
                    bot_state.get("memory_7d"),
                    kind="movie_rec" if post.kind == "db_movie" else "news",
                    topic=topic_text,
                )
                bridged, bridge_label = await maybe_send_group_bridge_teaser(
                    context.bot,
                    bot_state,
                    headline=topic_text,
                    kicker=post.kicker,
                    has_poll=bool(post.poll_question and len(post.poll_options) >= 2),
                    is_hype=True,
                    channel_message_id=sent_msg_id,
                )
                _save_bot_state(bot_state)
                if bridged:
                    bridge_note = f"\nGroup teaser sent ({bridge_label})."
            except Exception:
                pass

        await _finish_preview_message(f"{dest_label}: ✅ Posted (#{sent_msg_id}){bridge_note}")
        return

    if action == "rewrite":
        rewrite_btn_label = "🔄 Rewrite Funnier"
        if post.kind == "db_movie":
            fresh = await create_caption_for_db_movie(
                post.movie_meta or {"title": post.headline},
                boss_instruction=post.boss_prompt,
                funnier=True,
                previous_caption=post.caption,
            )
            post.caption = _clean_one_line_hinglish_hook(fresh.caption, post.headline)
            rewrite_btn_label = "🔄 Rewrite"
        elif post.kind == "media":
            fresh = await create_caption_for_boss_media(
                instruction=post.boss_prompt,
                media_type=post.media_type,
                filename=post.media_filename,
                funnier=True,
                previous_caption=post.caption,
            )
            post.headline = fresh.headline
            post.kicker = fresh.kicker
            post.caption = fresh.caption
            post.poll_question = fresh.poll_question
            post.poll_options = fresh.poll_options
        else:
            fresh = await create_draft_from_boss_prompt(
                post.boss_prompt,
                funnier=True,
                previous_caption=post.caption,
            )
            poster_bytes = await render_flimfybox_poster(
                headline=fresh.headline,
                kicker=fresh.kicker,
                theme=fresh.poster_theme,
            )
            STUDIO_POSTERS_DIR.mkdir(exist_ok=True)
            if not post.poster_path:
                post.poster_path = str(STUDIO_POSTERS_DIR / f"boss_{post.post_id}.png")
            Path(post.poster_path).write_bytes(poster_bytes)
            post.headline = fresh.headline
            post.kicker = fresh.kicker
            post.caption = fresh.caption
            post.poll_question = fresh.poll_question
            post.poll_options = fresh.poll_options
            post.poster_theme = fresh.poster_theme

        posts[post_id] = asdict(post)
        _save_studio_posts(posts)

        await _send_post_object(
            context.bot,
            chat_id=update.effective_chat.id,
            post=post,
            caption_override=_format_preview_caption(post),
            reply_markup=(
                _build_db_movie_preview_keyboard(post_id, post.download_url)
                if post.kind == "db_movie"
                else _build_studio_keyboard(post_id, allow_rewrite=True, rewrite_label=rewrite_btn_label)
            ),
        )
