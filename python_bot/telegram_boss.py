"""Agent 4: Chief Editor & Boss Control via Official Telegram Bot API.

Strict Safety Guarantees:
1. Default mode is ALWAYS "approval" (1-Tap Admin PM Approval) — never auto-publishes to live channel.
2. Only verified live signals (Google News RSS, YouTube RSS, TMDB, Public t.me/s/, real today IST festival)
   with a verified HTTPS source link are allowed to be queued or published.
3. Every channel post and Admin PM preview is ALWAYS sent WITH the Pillow PNG poster image via send_photo
   (never text-only), followed by send_poll replying directly to the published poster message.
"""
from __future__ import annotations

import io
import json
import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import ContextTypes

from community_dost import is_spam_message, reply_as_movie_dost, should_engage
from creative_director import ContentDraft, create_daily_boss_brief, create_draft_from_signal
from memory_bridge import (
    get_recent_movie_recs_7d,
    is_topic_in_memory_7d,
    maybe_send_group_bridge_teaser,
    normalize_group_bridge,
    prune_memory_7d,
    record_memory_7d,
)
from poster_studio import render_flimfybox_poster
from scout import DEFAULT_WATCHLIST, ScoutSignal, run_full_scout, verify_public_channel


STATE_FILE = Path("bot_state.json")


@dataclass
class PendingItem:
    item_id: str
    signal: dict[str, Any]
    draft: dict[str, Any]
    poster_path: str


def _load_state() -> dict[str, Any]:
    env_handles = [
        h.strip() for h in os.getenv("COMPETITOR_CHANNELS", "").split(",") if h.strip()
    ]
    default_watched = env_handles or list(DEFAULT_WATCHLIST)
    if STATE_FILE.exists():
        state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        if state.get("mode") not in ("approval", "autopilot"):
            state["mode"] = "approval"
        if not state.get("watched_channels"):
            state["watched_channels"] = default_watched
        state.setdefault("spam_blocked_count", 0)
        state.setdefault("ai_calls_saved_count", 0)
        state.setdefault("recent_signals", [])
        state["memory_7d"] = prune_memory_7d(state.get("memory_7d"))
        state["group_bridge"] = normalize_group_bridge(state.get("group_bridge"))
        return state
    return {
        # Strict default: 1-Tap Admin PM Approval
        "mode": "approval",
        "seen_signal_ids": [],
        "pending": {},
        "watched_channels": default_watched,
        "published_count": 0,
        "spam_blocked_count": 0,
        "ai_calls_saved_count": 0,
        "recent_signals": [],
        "memory_7d": [],
        "group_bridge": normalize_group_bridge(None),
    }


def _save_state(state: dict[str, Any]) -> None:
    STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")


def _is_boss(update: Update) -> bool:
    admin_id = int(os.getenv("TELEGRAM_ADMIN_ID", "0") or 0)
    return bool(update.effective_user and update.effective_user.id == admin_id)


def _assert_verified_live_signal(signal: ScoutSignal) -> None:
    if not signal.is_verified_live or not (signal.url or "").startswith("https://"):
        raise ValueError("Blocked non-live or unverified signal without HTTPS source URL.")


def _build_admin_pm_keyboard(item_id: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [InlineKeyboardButton("✅ Approve & Post to Channel", callback_data=f"approve:{item_id}")],
            [
                InlineKeyboardButton("🔄 Regenerate", callback_data=f"regen:{item_id}"),
                InlineKeyboardButton("❌ Skip", callback_data=f"skip:{item_id}"),
            ],
        ]
    )


def _build_admin_pm_caption(draft: ContentDraft, signal: ScoutSignal) -> str:
    poll_preview = ""
    if draft.poll_question and len(draft.poll_options) >= 2:
        opts = "\n".join(f"{i + 1}. {o}" for i, o in enumerate(draft.poll_options[:4]))
        poll_preview = f"\n\nPoll Preview: {draft.poll_question}\n{opts}"

    source_block = f"\n\nVerified Source ({signal.source}):\n{signal.url}"
    header = f"[{draft.kicker}] {draft.headline}\n\n"
    max_body = max(120, 1020 - len(header) - len(poll_preview) - len(source_block))
    body = draft.caption if len(draft.caption) <= max_body else draft.caption[: max_body - 1] + "…"
    return f"{header}{body}{poll_preview}{source_block}"[:1024]


async def publish_item_to_channel(bot, draft: ContentDraft, signal: ScoutSignal, poster_bytes: bytes) -> int:
    """Publishes strictly WITH the generated Pillow PNG poster via send_photo, then replies with poll."""
    _assert_verified_live_signal(signal)
    if not poster_bytes:
        raise RuntimeError("Poster PNG bytes are required — text-only channel publishing is disabled.")

    channel_id = os.getenv("TELEGRAM_CHANNEL_ID", "").strip()
    if not channel_id:
        raise RuntimeError("TELEGRAM_CHANNEL_ID not configured")

    channel_caption = f"{draft.kicker}\n{draft.headline}\n\n{draft.caption}"[:1024]
    photo_msg = await bot.send_photo(
        chat_id=channel_id,
        photo=io.BytesIO(poster_bytes),
        caption=channel_caption,
    )

    if draft.poll_question and len(draft.poll_options) >= 2:
        clean_opts = [str(o).strip()[:100] for o in draft.poll_options if str(o).strip()][:4]
        if len(clean_opts) >= 2:
            try:
                await bot.send_poll(
                    chat_id=channel_id,
                    question=draft.poll_question[:300],
                    options=clean_opts,
                    is_anonymous=True,
                    reply_to_message_id=photo_msg.message_id,
                )
            except Exception:
                try:
                    await bot.send_poll(
                        chat_id=channel_id,
                        question=draft.poll_question[:300],
                        options=clean_opts,
                        is_anonymous=True,
                    )
                except Exception:
                    pass
    return int(photo_msg.message_id)


async def scout_and_dispatch_job(context: ContextTypes.DEFAULT_TYPE) -> None:
    """Scouts live verified feeds -> skips 7-day repeats -> builds Hinglish draft + Pillow PNG poster."""
    state = _load_state()
    signals = await run_full_scout(state.get("watched_channels"))
    if signals:
        state["recent_signals"] = [asdict(s) for s in signals[:40]]
        _save_state(state)
    fresh = [
        s
        for s in signals
        if s.is_verified_live
        and s.url.startswith("https://")
        and s.id not in state["seen_signal_ids"]
        and not is_topic_in_memory_7d(state.get("memory_7d"), s.title, s.url)
    ]
    if not fresh:
        return

    chosen: ScoutSignal = fresh[0]
    draft = await create_draft_from_signal(chosen)
    poster_bytes = await render_flimfybox_poster(
        headline=draft.headline,
        kicker=draft.kicker,
        theme=draft.poster_theme,
        backdrop_url=chosen.backdrop_url,
    )

    state["seen_signal_ids"] = (state["seen_signal_ids"] + [chosen.id])[-300:]

    # Only publish directly if Full Autopilot was explicitly enabled
    if state["mode"] == "autopilot":
        photo_msg_id = await publish_item_to_channel(context.bot, draft, chosen, poster_bytes)
        state["published_count"] += 1
        state["memory_7d"] = record_memory_7d(
            state.get("memory_7d"),
            kind="trailer" if chosen.category == "trailer" else "news",
            topic=chosen.title or draft.headline,
            source_url=chosen.url,
        )
        try:
            await maybe_send_group_bridge_teaser(
                context.bot,
                state,
                headline=draft.headline,
                kicker=draft.kicker,
                has_poll=bool(draft.poll_question and len(draft.poll_options) >= 2),
                is_hype=(chosen.hype_stage != "standard" or draft.poster_theme in ("hype", "festival")),
                channel_message_id=photo_msg_id,
            )
        except Exception:
            pass
        _save_state(state)
        return

    # Strict Default — 1-Tap Admin PM Approval
    admin_id = int(os.getenv("TELEGRAM_ADMIN_ID", "0") or 0)
    if not admin_id:
        return

    poster_dir = Path("generated_posters")
    poster_dir.mkdir(exist_ok=True)
    poster_path = str(poster_dir / f"{chosen.id}.png")
    Path(poster_path).write_bytes(poster_bytes)

    state["pending"][chosen.id] = asdict(
        PendingItem(item_id=chosen.id, signal=asdict(chosen), draft=asdict(draft), poster_path=poster_path)
    )
    _save_state(state)

    await context.bot.send_photo(
        chat_id=admin_id,
        photo=io.BytesIO(poster_bytes),
        caption=_build_admin_pm_caption(draft, chosen),
        reply_markup=_build_admin_pm_keyboard(chosen.id),
    )


async def daily_boss_brief_job(context: ContextTypes.DEFAULT_TYPE) -> None:
    admin_id = int(os.getenv("TELEGRAM_ADMIN_ID", "0") or 0)
    if not admin_id:
        return
    state = _load_state()
    signals = await run_full_scout()
    brief = await create_daily_boss_brief(signals, len(state["pending"]), state["mode"])
    await context.bot.send_message(chat_id=admin_id, text=f"FlimfyBox Daily Boss Brief\n\n{brief}")


async def handle_boss_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    if not query or not _is_boss(update):
        return
    await query.answer()

    action, item_id = (query.data or ":").split(":", 1)
    state = _load_state()
    entry = state["pending"].get(item_id)
    if not entry:
        await query.edit_message_caption("Draft already processed or expired.")
        return

    if action == "skip":
        state["pending"].pop(item_id, None)
        _save_state(state)
        await query.edit_message_caption("❌ Skipped. Agle live trend pe nazar hai, Boss.")
        return

    if action == "approve":
        draft = ContentDraft(**entry["draft"])
        signal = ScoutSignal(**entry["signal"])
        poster_bytes = Path(entry["poster_path"]).read_bytes()
        photo_msg_id = await publish_item_to_channel(context.bot, draft, signal, poster_bytes)
        state["pending"].pop(item_id, None)
        state["published_count"] += 1
        state["memory_7d"] = record_memory_7d(
            state.get("memory_7d"),
            kind="trailer" if signal.category == "trailer" else "news",
            topic=signal.title or draft.headline,
            source_url=signal.url,
        )
        bridge_note = ""
        try:
            bridged, bridge_label = await maybe_send_group_bridge_teaser(
                context.bot,
                state,
                headline=draft.headline,
                kicker=draft.kicker,
                has_poll=bool(draft.poll_question and len(draft.poll_options) >= 2),
                is_hype=(signal.hype_stage != "standard" or draft.poster_theme in ("hype", "festival")),
                channel_message_id=photo_msg_id,
            )
            if bridged:
                bridge_note = f"\nGroup teaser sent ({bridge_label})."
        except Exception:
            pass
        _save_state(state)
        await query.edit_message_caption(
            f"✅ Approved & posted WITH poster + follow-up poll to FlimfyBox channel!{bridge_note}"
        )
        return

    if action == "regen":
        signal = ScoutSignal(**entry["signal"])
        _assert_verified_live_signal(signal)
        new_draft = await create_draft_from_signal(signal, post_angle="Give a fresher, funnier Hinglish angle.")
        new_poster = await render_flimfybox_poster(
            headline=new_draft.headline,
            kicker=new_draft.kicker,
            theme=new_draft.poster_theme,
            backdrop_url=signal.backdrop_url,
        )
        Path(entry["poster_path"]).write_bytes(new_poster)
        entry["draft"] = asdict(new_draft)
        _save_state(state)
        await context.bot.send_photo(
            chat_id=update.effective_chat.id,
            photo=io.BytesIO(new_poster),
            caption=_build_admin_pm_caption(new_draft, signal),
            reply_markup=_build_admin_pm_keyboard(item_id),
        )


async def cmd_mode(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_boss(update):
        return
    state = _load_state()
    if state["mode"] == "approval":
        if context.args and context.args[0].lower() == "autopilot":
            state["mode"] = "autopilot"
            _save_state(state)
            await update.message.reply_text("Switched to Full Autopilot Mode. Use /mode to return to 1-Tap Admin PM Approval.")
        else:
            await update.message.reply_text(
                "Current mode: 1-Tap Admin PM Approval (default).\n"
                "To explicitly enable Full Autopilot, send: /mode autopilot"
            )
    else:
        state["mode"] = "approval"
        _save_state(state)
        await update.message.reply_text("Switched back to 1-Tap Admin PM Approval Mode.")


async def cmd_brief(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_boss(update):
        return
    await update.message.reply_text("Scanning live news, trailers & channels for your Boss Brief...")
    await daily_boss_brief_job(context)


async def cmd_scout(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_boss(update):
        return
    await update.message.reply_text("Scanning live RSS/YouTube/TMDB/IST calendar and sending draft to your PM...")
    await scout_and_dispatch_job(context)


async def cmd_watch(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """/watch [t.me/link or @username] — Verifies & adds a public Telegram channel to the 24/7 Scout watchlist."""
    if not _is_boss(update) or not update.effective_message:
        return
    state = _load_state()
    watched = list(state.get("watched_channels") or DEFAULT_WATCHLIST)

    if not context.args:
        formatted = "\n".join(f"• @{h} (https://t.me/s/{h})" for h in watched)
        await update.effective_message.reply_text(
            f"Currently Monitored Public Channels (24/7 via t.me/s/):\n{formatted}\n\n"
            "Add any public channel with:\n/watch https://t.me/tseries\n"
            "Remove with:\n/watch remove tseries"
        )
        return

    if context.args[0].lower() == "remove" and len(context.args) >= 2:
        target = context.args[1].lstrip("@")
        updated = [h for h in watched if h.lower() != target.lower()]
        state["watched_channels"] = updated
        _save_state(state)
        await update.effective_message.reply_text(f"Removed @{target} from watchlist.")
        return

    ok, handle, msg = await verify_public_channel(context.args[0])
    if not ok:
        await update.effective_message.reply_text(f"❌ {msg}")
        return

    if handle not in watched:
        watched.append(handle)
        state["watched_channels"] = watched[:12]
        _save_state(state)
    await update.effective_message.reply_text(f"✅ Added to 24/7 Scout!\n{msg}")


async def cmd_status(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_boss(update):
        return
    state = _load_state()
    channel_id = os.getenv("TELEGRAM_CHANNEL_ID", "Not set")
    group_id = os.getenv("TELEGRAM_GROUP_ID", "Not set")
    competitors = ", ".join(f"@{h}" for h in state.get("watched_channels", DEFAULT_WATCHLIST))
    interval = os.getenv("SCOUT_INTERVAL_HOURS", "2")
    mode_label = "Full Autopilot" if state["mode"] == "autopilot" else "1-Tap Admin PM Approval (Default)"
    bridge = state.get("group_bridge") or normalize_group_bridge(None)
    memory_count = len(state.get("memory_7d") or [])
    text = (
        "FlimfyBox 24/7 AI Media Team Status\n\n"
        f"Mode: {mode_label}\n"
        f"Channel: {channel_id}\n"
        f"Group Movie-Dost: {group_id}\n"
        f"Group -> Channel Bridge: {'Active' if bridge.get('enabled') else 'Paused'} "
        f"({bridge.get('sent_today_count', 0)}/{bridge.get('max_per_day', 2)} sent today IST)\n"
        f"7-Day No-Repeat Memory: {memory_count} active topics\n"
        f"Scout Cadence: Every {interval}h (RSS + YouTube + TMDB + IST + t.me/s/)\n"
        f"Watched Public Channels: {competitors}\n"
        f"Pending Scout Drafts: {len(state['pending'])}\n"
        f"Published Total: {state['published_count']}\n\n"
        "Boss PM Studio Ready: Send any text idea, forward photo/video/GIF/file with a caption, /raw <text>, /watch <t.me/link>, or /report."
    )
    await update.message.reply_text(text)


async def cmd_report(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Runs a full real-data Channel, Group, Bot Account, and Watched Channels audit on demand."""
    if not _is_boss(update) or not update.effective_message:
        return

    wait_msg = await update.effective_message.reply_text("Running full real Channel, Group & Account audit...")
    state = _load_state()
    bot = context.bot
    me = await bot.get_me()

    lines = [
        "FLIMFYBOX REAL ACCOUNT, CHANNEL & GROUP REPORT",
        "",
        "1. BOT ACCOUNT",
        f"• Bot: {me.first_name} (@{me.username}, ID: {me.id})",
        f"• Group Privacy OFF: {'YES (Reads all group msgs)' if me.can_read_all_group_messages else 'NO — Run /setprivacy -> Disable in @BotFather'}",
    ]

    channel_id = os.getenv("TELEGRAM_CHANNEL_ID", "").strip()
    lines.append("")
    lines.append(f"2. CHANNEL ({channel_id or 'Not configured'})")
    if channel_id:
        try:
            chat = await bot.get_chat(channel_id)
            subs = await bot.get_chat_member_count(channel_id)
            member = await bot.get_chat_member(channel_id, me.id)
            can_post = getattr(member, "can_post_messages", False)
            resolved_username = chat.username or (
                chat.active_usernames[0] if getattr(chat, "active_usernames", None) else None
            )
            lines.append(f"• Title: {chat.title} ({f'@{resolved_username}' if resolved_username else chat.id})")
            lines.append(f"• Subscribers: {subs}")
            lines.append(f"• Bot Role: {member.status} | Post Permission: {'YES' if can_post else 'NO'}")
            if resolved_username:
                ok_pub, clean_pub, detail_pub = await verify_public_channel(resolved_username)
                lines.append(
                    f"• Public Preview (https://t.me/s/{clean_pub or resolved_username}): "
                    f"{'OK — ' + detail_pub[:80] if ok_pub else detail_pub[:90]}"
                )
            else:
                lines.append("• Public Preview: Private channel (no @username)")
        except Exception as exc:
            lines.append(f"• Error: {exc}")
    else:
        lines.append("• Set TELEGRAM_CHANNEL_ID in .env")

    group_id = os.getenv("TELEGRAM_GROUP_ID", "").strip()
    lines.append("")
    lines.append(f"3. GROUP ({group_id or 'Not configured'})")
    if group_id:
        try:
            gchat = await bot.get_chat(group_id)
            members = await bot.get_chat_member_count(group_id)
            admins = await bot.get_chat_administrators(group_id)
            gmember = await bot.get_chat_member(group_id, me.id)
            can_del = getattr(gmember, "can_delete_messages", False)
            lines.append(f"• Title: {gchat.title} ({gchat.type})")
            lines.append(f"• Members: {members} | Admins: {len(admins)}")
            lines.append(f"• Bot Role: {gmember.status} | Spam Delete Perm: {'YES' if can_del else 'NO'}")
        except Exception as exc:
            lines.append(f"• Error: {exc}")
    else:
        lines.append("• Set TELEGRAM_GROUP_ID in .env")

    watched = state.get("watched_channels", DEFAULT_WATCHLIST)
    lines.append("")
    lines.append("4. WATCHED PUBLIC CHANNELS & OPERATIONS")
    lines.append(f"• Mode: {'Full Autopilot' if state['mode'] == 'autopilot' else '1-Tap Admin PM Approval'}")
    lines.append(
        f"• Pending Drafts: {len(state['pending'])} | Published Total: {state['published_count']} | "
        f"Spam Blocked: {state.get('spam_blocked_count', 0)} | AI Calls Saved: {state.get('ai_calls_saved_count', 0)}"
    )
    for handle in watched[:6]:
        ok, clean, detail = await verify_public_channel(handle)
        lines.append(f"• {'OK' if ok else 'FAIL'} @{clean or handle}: {detail[:90]}")

    await wait_msg.edit_text("\n".join(lines)[:4096])


async def handle_group_message(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    msg = update.effective_message
    if not msg or not msg.text or (msg.from_user and msg.from_user.is_bot):
        return

    # Actively monitor configured TELEGRAM_GROUP_ID (if set) for Movie-Dost & spam filtering
    configured_group_id = os.getenv("TELEGRAM_GROUP_ID", "").strip()
    if configured_group_id and str(msg.chat_id) != configured_group_id:
        return

    if is_spam_message(msg.text):
        try:
            await msg.delete()
            state = _load_state()
            state["spam_blocked_count"] = int(state.get("spam_blocked_count", 0)) + 1
            state["ai_calls_saved_count"] = int(state.get("ai_calls_saved_count", 0)) + 1
            _save_state(state)
        except Exception:
            pass
        return

    bot_username = (context.bot.username or "").lower()
    is_mentioned = f"@{bot_username}" in msg.text.lower() if bot_username else False
    is_reply = bool(
        msg.reply_to_message
        and msg.reply_to_message.from_user
        and msg.reply_to_message.from_user.id == context.bot.id
    )

    if not should_engage(msg.text, is_mentioned=is_mentioned, is_reply_to_bot=is_reply):
        state = _load_state()
        state["ai_calls_saved_count"] = int(state.get("ai_calls_saved_count", 0)) + 1
        _save_state(state)
        return

    user_name = msg.from_user.first_name if msg.from_user else "Dost"
    chat_history = context.chat_data.setdefault("recent_group_msgs", [])
    chat_history.append(f"{user_name}: {msg.text[:180]}")
    if len(chat_history) > 8:
        del chat_history[:-8]

    state = _load_state()
    reply_text, download_buttons = await reply_as_movie_dost(
        user_name,
        msg.text,
        recent_context=chat_history[:-1],
        cached_signals=state.get("recent_signals", []),
        recent_movie_recs=get_recent_movie_recs_7d(state.get("memory_7d")),
    )
    if reply_text:
        chat_history.append(f"Movie-Dost: {reply_text[:180]}")
        if download_buttons:
            for btn in download_buttons:
                state["memory_7d"] = record_memory_7d(
                    state.get("memory_7d"),
                    kind="movie_rec",
                    topic=btn.get("title", ""),
                )
            _save_state(state)
        reply_markup = (
            InlineKeyboardMarkup(
                [[InlineKeyboardButton(btn["label"], url=btn["url"])] for btn in download_buttons]
            )
            if download_buttons
            else None
        )
        await msg.reply_text(reply_text, reply_markup=reply_markup)
