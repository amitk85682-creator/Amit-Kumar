"""
Shared Private Inbox / Storage Channel routing & safe delivery helpers for
FlimfyBoxUserBot (`t2t_userbot.py` and `userbot.py`).

Matches the `FlimfyBox-Bot` Distributed Channel Ingest contract:
  - Normal movies / series / anime (auto-post) -> NORMAL_INBOX_CHANNEL_ID
    (also accepts NORMAL_INBOX_CHANNELS / NORMAL_INBOX_CHANNEL)
  - Normal movies / series / anime (silent/archive, optional) -> NORMAL_ARCHIVE_INBOX_CHANNEL_ID
    (also accepts ARCHIVE_INBOX_CHANNEL_ID / NORMAL_SILENT_INBOX_CHANNEL_ID;
     falls back to NORMAL_INBOX_CHANNEL_ID when unset)
  - Adult (18+ / batch18) content -> ADULT_INBOX_CHANNEL_ID
    (also accepts ADULT_INBOX_CHANNELS / ADULT_INBOX_CHANNEL)
  - ZERO `/superbatch`, `/superdone`, `/batch18`, or `/done18` PM commands.
  - Preserves original filename, media document reference, and caption so
    `FlimfyBox-Bot`'s `channel_inbox_listener` can queue, group, dedupe,
    and replicate files automatically through PostgreSQL `channel_ingest_queue`.
"""

from __future__ import annotations

import asyncio
import logging
import os
import random
import re
from dataclasses import dataclass
from typing import Any, Dict, Iterable, Mapping, Optional, Union

log = logging.getLogger("T2T.Inbox")

ADULT_MODE_ALIASES = frozenset({"adult", "batch18", "18", "18+", "nsfw", "adult18"})
SILENT_PUBLISH_ALIASES = frozenset({"silent", "archive", "db_only", "no_post", "nopost", "storage_only"})

_ENTITY_CACHE: Dict[Union[int, str], Any] = {}


@dataclass(frozen=True)
class InboxTarget:
    mode: str                    # "normal" or "adult"
    publish_mode: str            # "post" or "silent"
    chat_ref: Union[int, str]    # Canonical negative int (-100...) or @username
    source: str                  # "env_normal" | "env_normal_archive" | "env_adult" | "channel_override"


@dataclass(frozen=True)
class InboxDeliveryResult:
    ok: bool
    status: str                  # "forwarded" | "retryable" | "needs_review" | "permanent_error"
    message_id: Optional[int] = None
    error_type: str = ""
    error_detail: str = ""


def normalize_batch_mode(raw_mode: Any) -> str:
    """Normalize channel batch_mode into canonical 'normal' or 'adult'."""
    token = str(raw_mode or "").strip().lower()
    if token in ADULT_MODE_ALIASES:
        return "adult"
    return "normal"


def normalize_publish_mode(raw_mode: Any) -> str:
    """Normalize channel publish_mode into canonical 'post' or 'silent'."""
    token = str(raw_mode or "").strip().lower()
    if token in SILENT_PUBLISH_ALIASES:
        return "silent"
    return "post"


def normalize_channel_ref(raw: Any) -> Optional[Union[int, str]]:
    """
    Parse a Telegram channel reference into canonical form:
      - Numeric channel IDs (`-1006007836184` or bare 9+ digit `6007836184`) -> negative int `-100...`
      - Negative group/chat IDs -> int
      - `@username` or `t.me/username` (when explicitly configured) -> `@username`
      - Empty or invalid -> None
    """
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        if raw == 0:
            return None
        digits = str(abs(raw))
        if raw > 0 and len(digits) >= 9:
            return int(f"-100{digits}")
        return raw

    text = str(raw).strip().strip('"').strip("'").strip()
    if not text:
        return None

    if text.lower().startswith("inbox:"):
        text = text.split(":", 1)[1].strip()
        if not text:
            return None

    try:
        value = int(text)
    except ValueError:
        value = None

    if value is not None:
        if value == 0:
            return None
        digits = str(abs(value))
        if value > 0 and len(digits) >= 9:
            return int(f"-100{digits}")
        return value

    m = re.match(r"^(?:https?://)?t\.me/([A-Za-z][A-Za-z0-9_]{3,})$", text, re.IGNORECASE)
    if m:
        return f"@{m.group(1)}"

    if text.startswith("@") and len(text) > 1:
        return text

    return None


def _is_numeric_channel_ref(raw: Any) -> bool:
    return isinstance(normalize_channel_ref(raw), int)


def _is_legacy_bot_destination(raw: Any) -> bool:
    """
    Detect legacy PM-bot `forward_to` values (e.g. 'FlimfyBoxBot', '@FlimfyBoxMoviesBot',
    '@FlimfyTestBot') so existing `t2t_channels` DB rows automatically migrate to the
    configured Private Inbox Channel without manual SQL edits.
    """
    text = str(raw or "").strip().lstrip("@").lower()
    if not text:
        return True
    if text.endswith("bot"):
        return True
    if text in {"flimfybox", "flimfy", "main_bot", "mainbot"}:
        return True
    return False


def _first_channel_ref_from_env(env: Mapping[str, str], keys: Iterable[str]) -> Optional[Union[int, str]]:
    for key in keys:
        raw = env.get(key)
        if not raw:
            continue
        for token in re.split(r"[\s,;]+", str(raw).strip()):
            ref = normalize_channel_ref(token)
            if ref is not None:
                return ref
    return None


def get_configured_inbox_channels(
    env: Optional[Mapping[str, str]] = None,
) -> Dict[str, Optional[Union[int, str]]]:
    """
    Read configured Normal, optional Normal-Archive (Silent), and Adult Private Inbox
    channels using the exact same environment variable names as `FlimfyBox-Bot`.
    """
    source_env = os.environ if env is None else env
    normal_ref = _first_channel_ref_from_env(
        source_env,
        ("NORMAL_INBOX_CHANNEL_ID", "NORMAL_INBOX_CHANNELS", "NORMAL_INBOX_CHANNEL"),
    )
    normal_archive_ref = _first_channel_ref_from_env(
        source_env,
        ("NORMAL_ARCHIVE_INBOX_CHANNEL_ID", "ARCHIVE_INBOX_CHANNEL_ID", "NORMAL_SILENT_INBOX_CHANNEL_ID"),
    )
    adult_ref = _first_channel_ref_from_env(
        source_env,
        ("ADULT_INBOX_CHANNEL_ID", "ADULT_INBOX_CHANNELS", "ADULT_INBOX_CHANNEL"),
    )
    return {
        "normal": normal_ref,
        "normal_archive": normal_archive_ref,
        "adult": adult_ref,
    }


def resolve_inbox_target(
    channel_data: Mapping[str, Any],
    env: Optional[Mapping[str, str]] = None,
) -> Optional[InboxTarget]:
    """
    Resolve which Private Inbox Channel should receive files from `channel_data`.

    Precedence:
      1. If `channel_data["forward_to"]` is an explicit numeric channel ID
         (e.g. `-1006007836184`), starts with `inbox:`, or is a non-bot `@channel_username`,
         honor that channel override.
      2. Otherwise (empty `forward_to`, or legacy bot username like `FlimfyBoxMoviesBot`),
         route by `batch_mode` and `publish_mode`:
           - `adult` / `batch18` -> `ADULT_INBOX_CHANNEL_ID`
           - `normal` + `publish_mode='silent'` -> `NORMAL_ARCHIVE_INBOX_CHANNEL_ID`
             (falls back to `NORMAL_INBOX_CHANNEL_ID` if archive inbox is not set)
           - `normal` + `publish_mode='post'` -> `NORMAL_INBOX_CHANNEL_ID`
    """
    mode = normalize_batch_mode(channel_data.get("batch_mode"))
    publish_mode = normalize_publish_mode(channel_data.get("publish_mode"))
    raw_forward_to = str(channel_data.get("forward_to") or "").strip()

    if raw_forward_to:
        if raw_forward_to.lower().startswith("inbox:") or _is_numeric_channel_ref(raw_forward_to):
            override_ref = normalize_channel_ref(raw_forward_to)
            if override_ref is not None:
                return InboxTarget(
                    mode=mode,
                    publish_mode=publish_mode,
                    chat_ref=override_ref,
                    source="channel_override",
                )
        elif not _is_legacy_bot_destination(raw_forward_to):
            override_ref = normalize_channel_ref(raw_forward_to)
            if override_ref is not None:
                return InboxTarget(
                    mode=mode,
                    publish_mode=publish_mode,
                    chat_ref=override_ref,
                    source="channel_override",
                )

    configured = get_configured_inbox_channels(env)
    if mode == "adult":
        chat_ref = configured.get("adult")
        if chat_ref is None:
            return None
        return InboxTarget(mode="adult", publish_mode=publish_mode, chat_ref=chat_ref, source="env_adult")

    if publish_mode == "silent" and configured.get("normal_archive") is not None:
        return InboxTarget(
            mode="normal",
            publish_mode="silent",
            chat_ref=configured["normal_archive"],  # type: ignore[arg-type]
            source="env_normal_archive",
        )

    chat_ref = configured.get("normal")
    if chat_ref is None:
        return None
    return InboxTarget(mode="normal", publish_mode=publish_mode, chat_ref=chat_ref, source="env_normal")


def channel_id_matches(entity_or_id: Any, target_id: int) -> bool:
    """Match Telethon entity/dialog IDs across `-100<id>`, `-<id>`, and bare `<id>` forms."""
    raw_id = getattr(entity_or_id, "id", entity_or_id)
    try:
        eid = int(raw_id)
        tid = int(target_id)
    except (TypeError, ValueError):
        return False
    if eid == tid:
        return True
    e_bare = str(abs(eid))
    t_bare = str(abs(tid))
    if str(tid).startswith("-100"):
        t_bare = str(tid)[4:]
    if str(eid).startswith("-100"):
        e_bare = str(eid)[4:]
    return e_bare == t_bare and len(t_bare) >= 6


def canonical_inbox_chat_id(entity: Any, fallback_ref: Union[int, str]) -> Optional[int]:
    """Return canonical Telegram Bot-API style `-100...` chat ID matching `channel_ingest_queue`."""
    if isinstance(fallback_ref, int):
        return normalize_channel_ref(fallback_ref)  # type: ignore[return-value]
    eid = getattr(entity, "id", None)
    if eid is None:
        return None
    return normalize_channel_ref(int(eid))  # type: ignore[return-value]


def clear_entity_cache() -> None:
    _ENTITY_CACHE.clear()


async def resolve_telethon_channel_entity(
    client: Any,
    chat_ref: Union[int, str],
    *,
    use_cache: bool = True,
) -> Any:
    """
    Resolve a Telegram channel entity robustly with Telethon StringSession:
      1. Check in-memory cache
      2. Try `client.get_entity(chat_ref)`
      3. Warm up dialog cache via `client.iter_dialogs()` and match by ID / username
    """
    if use_cache and chat_ref in _ENTITY_CACHE:
        return _ENTITY_CACHE[chat_ref]

    last_err: Optional[Exception] = None
    try:
        entity = await client.get_entity(chat_ref)
        if entity is not None:
            if use_cache:
                _ENTITY_CACHE[chat_ref] = entity
            return entity
    except Exception as exc:
        last_err = exc

    try:
        async for dialog in client.iter_dialogs():
            dialog_entity = getattr(dialog, "entity", None)
            dialog_id = getattr(dialog, "id", None)
            if isinstance(chat_ref, int):
                if (dialog_id is not None and channel_id_matches(dialog_id, chat_ref)) or (
                    dialog_entity is not None and channel_id_matches(dialog_entity, chat_ref)
                ):
                    if use_cache:
                        _ENTITY_CACHE[chat_ref] = dialog_entity
                    return dialog_entity
            elif isinstance(chat_ref, str):
                uname = (getattr(dialog_entity, "username", None) or "").strip().lower()
                if uname and uname == chat_ref.lstrip("@").lower():
                    if use_cache:
                        _ENTITY_CACHE[chat_ref] = dialog_entity
                    return dialog_entity
    except Exception as exc:
        if last_err is None:
            last_err = exc

    try:
        entity = await client.get_entity(chat_ref)
        if entity is not None:
            if use_cache:
                _ENTITY_CACHE[chat_ref] = entity
            return entity
    except Exception as exc:
        last_err = exc

    raise ValueError(
        f"Could not resolve inbox channel {chat_ref!r}. "
        f"Ensure the userbot account is a member/admin with Post Messages permission. ({last_err})"
    )


def _classify_delivery_exception(exc: BaseException) -> str:
    """
    Classify Telethon send exceptions to prevent duplicate sends on ambiguous
    transport failures while safely retrying FloodWait or definite pre-send rejections.
    """
    cls_name = type(exc).__name__
    cls_lower = cls_name.lower()
    msg = str(exc or "").lower()

    if "floodwait" in cls_lower or (hasattr(exc, "seconds") and "flood" in cls_lower):
        return "flood_wait"

    if any(
        tok in cls_lower
        for tok in (
            "timeout",
            "timedout",
            "connection",
            "network",
            "brokenpipe",
            "servererror",
            "badgateway",
            "serviceunavailable",
            "incompleteread",
        )
    ) or isinstance(exc, (asyncio.TimeoutError, TimeoutError, ConnectionError)):
        return "needs_review"

    if any(
        tok in cls_lower
        for tok in (
            "chatwriteforbidden",
            "channelprivate",
            "chatadminrequired",
            "userbannedinchannel",
            "chatrestricted",
            "peeridinvalid",
            "inputuserdeactivated",
            "mediaempty",
            "mediainvalid",
            "chatforwardsrestricted",
        )
    ) or any(
        tok in msg
        for tok in (
            "chat_write_forbidden",
            "channel_private",
            "chat_admin_required",
            "not enough rights",
            "have no rights",
            "peer_id_invalid",
            "banned from sending",
            "can't write in this chat",
        )
    ):
        return "permanent_error"

    if "filereferenceexpired" in cls_lower or "file_reference_expired" in msg:
        return "retryable"

    return "needs_review"


async def deliver_message_to_inbox(
    client: Any,
    inbox_entity: Any,
    source_message: Any,
    *,
    delivery_method: Optional[str] = None,
    max_flood_retries: int = 3,
    sleep_fn=asyncio.sleep,
    on_flood_wait=None,
) -> InboxDeliveryResult:
    """
    Deliver a single video/document message from a source channel into the target
    Private Inbox / Storage Channel.

    Default `delivery_method='send_file'` reuses the Telegram server-side document
    reference without re-uploading bytes, preserves filename + caption, and strips
    competitor forward headers (ideal for Zero-Hop Storage Channels).

    NEVER blindly retries ambiguous transport errors (`TimeoutError`, `ConnectionError`, etc.)
    so a file cannot be duplicated in the Inbox channel.
    """
    method = (delivery_method or os.environ.get("INBOX_DELIVERY_METHOD", "send_file")).strip().lower()
    if method not in {"send_file", "forward"}:
        method = "send_file"

    doc = getattr(getattr(source_message, "media", None), "document", None)
    caption = getattr(source_message, "text", None) or getattr(source_message, "message", None) or ""

    for attempt in range(max_flood_retries + 1):
        try:
            if method == "forward":
                try:
                    sent = await client.forward_messages(inbox_entity, source_message)
                except Exception as fwd_exc:
                    if "chatforwardsrestricted" in type(fwd_exc).__name__.lower() or "protected" in str(fwd_exc).lower():
                        if doc is None:
                            return InboxDeliveryResult(
                                ok=False,
                                status="permanent_error",
                                error_type=type(fwd_exc).__name__,
                                error_detail=str(fwd_exc)[:240],
                            )
                        sent = await client.send_file(
                            inbox_entity,
                            file=doc,
                            caption=caption,
                            force_document=False,
                        )
                    else:
                        raise
            else:
                if doc is None:
                    return InboxDeliveryResult(
                        ok=False,
                        status="permanent_error",
                        error_type="MissingDocument",
                        error_detail="Source message has no document media",
                    )
                sent = await client.send_file(
                    inbox_entity,
                    file=doc,
                    caption=caption,
                    force_document=False,
                )

            if isinstance(sent, list):
                sent = sent[0] if sent else None

            sent_id = getattr(sent, "id", None)
            if sent is not None:
                return InboxDeliveryResult(ok=True, status="forwarded", message_id=sent_id)

            return InboxDeliveryResult(
                ok=False,
                status="needs_review",
                error_type="EmptySendResult",
                error_detail="Telegram send returned None without raising",
            )
        except Exception as exc:
            kind = _classify_delivery_exception(exc)
            if kind == "flood_wait":
                wait_seconds = int(getattr(exc, "seconds", 30) or 30) + random.randint(3, 8)
                log.warning(
                    "  ⚠️ FLOOD WAIT on inbox delivery (%ss, attempt %s/%s)",
                    wait_seconds,
                    attempt + 1,
                    max_flood_retries + 1,
                )
                if attempt >= max_flood_retries:
                    return InboxDeliveryResult(
                        ok=False,
                        status="retryable",
                        error_type=type(exc).__name__,
                        error_detail=f"FloodWait persisted after {max_flood_retries + 1} attempts",
                    )
                await sleep_fn(wait_seconds)
                if on_flood_wait is not None:
                    await on_flood_wait()
                continue

            log.error(
                "  ❌ Inbox delivery error (%s -> %s): %s",
                type(exc).__name__,
                kind,
                str(exc)[:200],
            )
            return InboxDeliveryResult(
                ok=False,
                status=kind,
                error_type=type(exc).__name__,
                error_detail=str(exc)[:240],
            )

    return InboxDeliveryResult(
        ok=False,
        status="retryable",
        error_type="RetryExhausted",
        error_detail="Inbox delivery retry budget exhausted",
    )


def get_ingest_queue_summary(conn: Any) -> Optional[Dict[str, int]]:
    """
    Optionally read live `channel_ingest_queue` telemetry from the shared PostgreSQL DB
    so `/status` on the Userbot can show real-time downstream queue counts.
    """
    if not conn:
        return None
    cur = conn.cursor()
    try:
        cur.execute("SELECT state, COUNT(*) FROM channel_ingest_queue GROUP BY state")
        rows = cur.fetchall()
        return {str(state): int(count) for state, count in rows}
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        return None
    finally:
        cur.close()


def reconcile_inbox_forward_log(conn: Any) -> Dict[str, int]:
    """
    Reconcile `t2t_forward_log` entries whose `inbox_chat_id` & `inbox_message_id`
    exist in `FlimfyBox-Bot`'s `channel_ingest_queue`.
    """
    stats = {"checked": 0, "confirmed": 0, "dead_letter": 0}
    if not conn:
        return stats
    cur = conn.cursor()
    try:
        cur.execute(
            """
            SELECT f.channel_id, f.original_msg_id, q.state
            FROM t2t_forward_log AS f
            JOIN channel_ingest_queue AS q
              ON q.inbox_chat_id = f.inbox_chat_id
             AND q.inbox_message_id = f.inbox_message_id
            WHERE f.status = 'awaiting_inbox'
            """
        )
        rows = cur.fetchall()
        stats["checked"] = len(rows)
        for ch_id, orig_msg_id, q_state in rows:
            if q_state in ("completed", "duplicate", "downgrade_blocked", "skipped_junk", "pending", "claimed", "retry_wait"):
                cur.execute(
                    "UPDATE t2t_forward_log SET status = 'forwarded' "
                    "WHERE channel_id = %s AND original_msg_id = %s",
                    (ch_id, orig_msg_id),
                )
                stats["confirmed"] += 1
            elif q_state == "dead_letter":
                cur.execute(
                    "UPDATE t2t_forward_log SET status = 'needs_review' "
                    "WHERE channel_id = %s AND original_msg_id = %s",
                    (ch_id, orig_msg_id),
                )
                stats["dead_letter"] += 1
        conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
    finally:
        cur.close()
    return stats
