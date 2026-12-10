"""
T2T Userbot — Telegram-to-Telegram Private Inbox Channel Forwarder
Delivers MKV/MP4 video files from source channels directly into FlimfyBox's
Private Inbox / Storage Channels (`NORMAL_INBOX_CHANNEL_ID`, optional
`NORMAL_ARCHIVE_INBOX_CHANNEL_ID`, and `ADULT_INBOX_CHANNEL_ID`) for
asynchronous processing via PostgreSQL `channel_ingest_queue`.
"""
import os, re, sys, random, asyncio, logging
from datetime import datetime, timedelta
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

try:
    from telethon import TelegramClient, events, errors
    from telethon.tl.types import DocumentAttributeFilename, DocumentAttributeVideo, MessageMediaDocument
    from telethon.sessions import StringSession
except ImportError:
    print("pip install telethon")
    sys.exit(1)

import db_utils
import inbox_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", datefmt="%H:%M:%S")
log = logging.getLogger("T2T")

# Config
API_ID = int(os.environ.get("API_ID", 2040))
API_HASH = os.environ.get("API_HASH", "b18441a1ff607e10a989891a5462e627")
OWNER_ID = int(os.environ.get("OWNER_ID", 0))
SESSION_STRING = os.environ.get("USERBOT_SESSION", "")
CHANNEL_COOLDOWN = 3600
FILE_DELAY_MIN = float(os.environ.get("INBOX_FILE_DELAY_MIN", "1.5"))
FILE_DELAY_MAX = float(os.environ.get("INBOX_FILE_DELAY_MAX", "2.5"))
BATCH_MIN = int(os.environ.get("INBOX_BATCH_SIZE", "15"))
BATCH_MAX = int(os.environ.get("INBOX_BATCH_MAX", "20"))
BATCH_PAUSE_MIN = float(os.environ.get("INBOX_BATCH_PAUSE_MIN", "10"))
BATCH_PAUSE_MAX = float(os.environ.get("INBOX_BATCH_PAUSE_MAX", "20"))
MAX_FILES_PER_RUN = int(os.environ.get("MAX_FILES_PER_RUN", "200"))
MIN_MSG_GAP = 5
_last_msg_time = 0.0
is_paused = False
_resume_event = None

client = None


def _build_telethon_client():
    if not SESSION_STRING:
        return None
    session_storage = StringSession(SESSION_STRING)
    return TelegramClient(
        session_storage,
        API_ID,
        API_HASH,
        device_model="Desktop",
        system_version="Windows 11",
        app_version="4.14.9",
    )


if SESSION_STRING:
    client = _build_telethon_client()

# ── DB Setup ──
def t2t_ensure_tables(conn):
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE IF NOT EXISTS t2t_channels (
            id SERIAL PRIMARY KEY,
            channel_link TEXT NOT NULL UNIQUE,
            channel_id BIGINT,
            channel_title TEXT,
            status TEXT DEFAULT 'pending',
            priority INTEGER DEFAULT 0,
            last_forwarded_msg_id INTEGER DEFAULT 0,
            total_files_found INTEGER DEFAULT 0,
            total_files_forwarded INTEGER DEFAULT 0,
            added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            started_at TIMESTAMP,
            completed_at TIMESTAMP,
            notes TEXT,
            scan_exhausted BOOLEAN DEFAULT FALSE,
            pending_batch_id TEXT
        );
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS t2t_forward_log (
            id SERIAL PRIMARY KEY,
            channel_id INTEGER REFERENCES t2t_channels(id) ON DELETE CASCADE,
            original_msg_id INTEGER NOT NULL,
            filename TEXT,
            file_size BIGINT,
            forwarded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            status TEXT DEFAULT 'forwarded',
            bot_batch_id TEXT,
            bot_message_id BIGINT,
            UNIQUE(channel_id, original_msg_id)
        );
    """)
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS scan_exhausted BOOLEAN DEFAULT FALSE")
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS pending_batch_id TEXT")
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS forward_to TEXT")
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS batch_mode TEXT DEFAULT 'normal'")
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS publish_mode TEXT DEFAULT 'post'")
    cur.execute("ALTER TABLE t2t_forward_log ADD COLUMN IF NOT EXISTS bot_batch_id TEXT")
    cur.execute("ALTER TABLE t2t_forward_log ADD COLUMN IF NOT EXISTS bot_message_id BIGINT")
    cur.execute("ALTER TABLE t2t_forward_log ADD COLUMN IF NOT EXISTS inbox_chat_id BIGINT")
    cur.execute("ALTER TABLE t2t_forward_log ADD COLUMN IF NOT EXISTS inbox_message_id BIGINT")
    cur.execute("ALTER TABLE t2t_forward_log ADD COLUMN IF NOT EXISTS inbox_mode TEXT")
    conn.commit()
    cur.close()

def t2t_add_channel(conn, link, batch_mode="normal", publish_mode="post"):
    cur = conn.cursor()
    mode = "batch18" if inbox_router.normalize_batch_mode(batch_mode) == "adult" else "normal"
    pub = inbox_router.normalize_publish_mode(publish_mode)
    try:
        cur.execute(
            "INSERT INTO t2t_channels (channel_link, batch_mode, publish_mode) VALUES (%s, %s, %s) "
            "ON CONFLICT (channel_link) DO NOTHING RETURNING id",
            (link.strip(), mode, pub),
        )
        conn.commit()
        r = cur.fetchone()
        cur.close()
        return r[0] if r else None
    except Exception as e:
        conn.rollback()
        cur.close()
        log.error(f"Add channel error: {e}")
        return None

def t2t_fetch_next_channel(conn):
    """Atomically lease one channel so multiple userbot workers cannot overlap."""
    cur = conn.cursor()
    try:
        cur.execute("""
            WITH candidate AS (
                SELECT c.id, c.status
                FROM t2t_channels AS c
                WHERE (
                      c.status = 'pending'
                      OR (
                          c.status = 'done'
                          AND c.completed_at IS NOT NULL
                          AND c.completed_at < (CURRENT_TIMESTAMP - INTERVAL '24 hours')
                      )
                      OR (
                          c.status = 'processing'
                          AND c.started_at IS NOT NULL
                          AND c.started_at < (CURRENT_TIMESTAMP - INTERVAL '2 hours')
                      )
                  )
                ORDER BY
                    CASE c.status
                        WHEN 'pending' THEN 0
                        WHEN 'processing' THEN 1
                        ELSE 2
                    END,
                    CASE WHEN c.status = 'done' THEN c.completed_at END ASC NULLS LAST,
                    c.priority DESC,
                    c.id ASC
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            )
            UPDATE t2t_channels AS c
            SET status = 'processing',
                started_at = CURRENT_TIMESTAMP,
                completed_at = CASE WHEN c.status = 'done' THEN NULL ELSE c.completed_at END,
                pending_batch_id = NULL,
                notes = CASE
                    WHEN c.status = 'processing' THEN 'Recovered stale userbot lease'
                    ELSE NULL
                END
            FROM candidate
            WHERE c.id = candidate.id
            RETURNING c.id, c.channel_link, c.channel_id, c.channel_title,
                      c.last_forwarded_msg_id, c.total_files_found,
                      c.total_files_forwarded, c.forward_to,
                      COALESCE(c.batch_mode, 'normal'), COALESCE(c.publish_mode, 'post')
        """)
        row = cur.fetchone()
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        cur.close()

    if not row:
        return None
    return {
        "id": row[0], "link": row[1], "channel_id": row[2], "title": row[3],
        "last_msg_id": row[4], "found": row[5], "forwarded": row[6],
        "forward_to": row[7],
        "batch_mode": inbox_router.normalize_batch_mode(row[8]),
        "publish_mode": inbox_router.normalize_publish_mode(row[9]),
    }

def t2t_update_channel(conn, ch_id, **kwargs):
    cur = conn.cursor()
    sets = []
    vals = []
    for k, v in kwargs.items():
        sets.append(f"{k} = %s")
        vals.append(v)
    vals.append(ch_id)
    cur.execute(f"UPDATE t2t_channels SET {', '.join(sets)} WHERE id = %s", vals)
    conn.commit()
    cur.close()

def t2t_log_forward(
    conn,
    ch_id,
    msg_id,
    filename,
    file_size,
    status="forwarded",
    inbox_chat_id=None,
    inbox_message_id=None,
    inbox_mode=None,
):
    """Persist a source-file checkpoint; callers must not send if this fails."""
    cur = conn.cursor()
    try:
        cur.execute(
            """
            INSERT INTO t2t_forward_log
                (channel_id, original_msg_id, filename, file_size, status,
                 inbox_chat_id, inbox_message_id, inbox_mode)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s)
            ON CONFLICT (channel_id, original_msg_id) DO UPDATE
            SET filename = EXCLUDED.filename,
                file_size = EXCLUDED.file_size,
                forwarded_at = CURRENT_TIMESTAMP,
                status = EXCLUDED.status,
                inbox_chat_id = COALESCE(EXCLUDED.inbox_chat_id, t2t_forward_log.inbox_chat_id),
                inbox_message_id = COALESCE(EXCLUDED.inbox_message_id, t2t_forward_log.inbox_message_id),
                inbox_mode = COALESCE(EXCLUDED.inbox_mode, t2t_forward_log.inbox_mode)
            """,
            (ch_id, msg_id, filename, file_size, status, inbox_chat_id, inbox_message_id, inbox_mode),
        )
        conn.commit()
        return True
    except Exception as e:
        conn.rollback()
        log.error("Forward checkpoint failed (%s)", type(e).__name__)
        return False
    finally:
        cur.close()

def t2t_is_already_forwarded(conn, ch_id, msg_id):
    cur = conn.cursor()
    cur.execute(
        """
        SELECT 1 FROM t2t_forward_log
        WHERE channel_id = %s AND original_msg_id = %s
          AND status IN ('forwarded', 'awaiting_inbox', 'sending', 'unrecoverable', 'needs_review')
        """,
        (ch_id, msg_id),
    )
    r = cur.fetchone()
    cur.close()
    return r is not None

def t2t_reconcile_pending_batches(conn):
    """Reconcile any inbox deliveries against FlimfyBox-Bot's `channel_ingest_queue`."""
    stats = inbox_router.reconcile_inbox_forward_log(conn)
    if stats.get("checked"):
        log.info(
            "  🛰️ Reconciled inbox queue log: checked=%s confirmed=%s dead_letter=%s",
            stats["checked"],
            stats["confirmed"],
            stats["dead_letter"],
        )
    return stats

def t2t_get_all_channels(conn):
    cur = conn.cursor()
    cur.execute(
        "SELECT id, channel_link, channel_title, status, total_files_forwarded, "
        "last_forwarded_msg_id, COALESCE(batch_mode, 'normal'), COALESCE(publish_mode, 'post') "
        "FROM t2t_channels ORDER BY id"
    )
    rows = cur.fetchall()
    cur.close()
    return rows

# ── Helpers ──
def is_video_file(message):
    if not message.media or not isinstance(message.media, MessageMediaDocument):
        return False
    doc = message.media.document
    if not doc:
        return False
    mime = doc.mime_type or ""
    if mime in ("video/x-matroska", "video/mp4"):
        return True
    for attr in doc.attributes:
        if isinstance(attr, DocumentAttributeFilename):
            name = attr.file_name.lower()
            if name.endswith((".mkv", ".mp4")):
                return True
    return False

def get_filename(message):
    if message.media and isinstance(message.media, MessageMediaDocument):
        doc = message.media.document
        if doc:
            for attr in doc.attributes:
                if isinstance(attr, DocumentAttributeFilename):
                    return attr.file_name
    return "unknown"

def get_file_size(message):
    if message.media and isinstance(message.media, MessageMediaDocument):
        doc = message.media.document
        if doc and doc.size:
            return doc.size
    return 0

async def human_delay(label=""):
    d = random.uniform(FILE_DELAY_MIN, FILE_DELAY_MAX)
    if label:
        log.info(f"  🕐 {label} — {d:.1f}s wait...")
    await asyncio.sleep(d)

async def safe_send_message(entity, text, **kwargs):
    global _last_msg_time
    now = asyncio.get_event_loop().time()
    elapsed = now - _last_msg_time
    if elapsed < MIN_MSG_GAP:
        w = MIN_MSG_GAP - elapsed + random.uniform(1, 4)
        await asyncio.sleep(w)
    for attempt in range(3):
        try:
            result = await client.send_message(entity, text, **kwargs)
            _last_msg_time = asyncio.get_event_loop().time()
            return result
        except errors.FloodWaitError as e:
            w = e.seconds + random.randint(5, 15)
            log.warning(f"  ⚠️ FLOOD WAIT: {w}s — checking account health...")
            await asyncio.sleep(w)
            await safety_check()  # SpamBot check on FloodWait
        except Exception as e:
            log.error(f"  ❌ Send error ({attempt+1}/3): {e}")
            if attempt < 2:
                await asyncio.sleep(random.uniform(10, 20))
            else:
                raise
    return None

async def _wait_for_correlated_bot_reply(entity, request_message, timeout, markers):
    """Wait for a reply to this command, ignoring older batch responses."""
    request_id = getattr(request_message, "id", None)
    if request_id is None:
        raise RuntimeError("Telegram command did not return a message id")
    deadline = asyncio.get_running_loop().time() + timeout
    marker_values = tuple(marker.upper() for marker in markers)
    while asyncio.get_running_loop().time() < deadline:
        messages = await client.get_messages(entity, limit=100)
        for message in reversed(messages):
            if getattr(message, "out", False) or getattr(message, "id", 0) <= request_id:
                continue
            reply_to = getattr(message, "reply_to_msg_id", None)
            if reply_to is not None and reply_to != request_id:
                continue
            text_value = str(getattr(message, "raw_text", None) or getattr(message, "message", "") or "")
            upper = text_value.upper()
            if any(marker in upper for marker in marker_values):
                return message
        await asyncio.sleep(2)
    raise asyncio.TimeoutError("The main bot did not acknowledge the command in time")

async def safe_send_file(entity, file, **kwargs):
    """Send file WITHOUT the heavy MIN_MSG_GAP — burst-friendly."""
    for attempt in range(3):
        try:
            result = await client.send_file(entity, file, **kwargs)
            return result
        except errors.FloodWaitError as e:
            w = e.seconds + random.randint(5, 15)
            log.warning(f"  ⚠️ FLOOD WAIT on send_file: {w}s — checking account health...")
            await asyncio.sleep(w)
            await safety_check()  # SpamBot check on FloodWait
        except Exception as e:
            log.error(f"  ❌ send_file error ({attempt+1}/3): {e}")
            if attempt < 2:
                await asyncio.sleep(random.uniform(5, 10))
            else:
                return None
    return None

# ── Pause/Resume ──
async def trigger_pause(reason):
    global is_paused
    log.error(f"🛑 PAUSE: {reason}")
    is_paused = True
    if OWNER_ID:
        try:
            await client.send_message(OWNER_ID,
                f"🛑 **T2T Bot Paused!**\n**Reason:** `{reason}`\nSend `/resume` to continue.")
        except: pass

async def wait_for_resume():
    global _resume_event, is_paused
    if not is_paused:
        return
    if _resume_event is None:
        _resume_event = asyncio.Event()
    _resume_event.clear()
    log.info("  ⏸️ Waiting for /resume...")
    await _resume_event.wait()
    log.info("  ▶️ Resumed!")

def register_commands():
    @client.on(events.NewMessage(pattern=r'^/resume$', incoming=True))
    async def handle_resume(event):
        global is_paused, _resume_event
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        if not is_paused:
            await event.reply("✅ Bot is not paused.")
            return
        is_paused = False
        await event.reply("▶️ **Resumed!**")
        if _resume_event:
            _resume_event.set()

    @client.on(events.NewMessage(pattern=r'^/pause$', incoming=True))
    async def handle_pause(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        await trigger_pause("Manual pause by owner")
        await event.reply("⏸️ Bot paused.")

    @client.on(events.NewMessage(pattern=r'^/addchannel\s+(.+)', incoming=True))
    async def handle_addchannel(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        parts = event.pattern_match.group(1).strip().split()
        link = parts[0]
        mode = inbox_router.normalize_batch_mode(parts[1] if len(parts) > 1 else "normal")
        pub_mode = inbox_router.normalize_publish_mode(parts[2] if len(parts) > 2 else "post")
        conn = db_utils.get_db_connection()
        if not conn:
            await event.reply("❌ DB connection failed")
            return
        t2t_ensure_tables(conn)
        cid = t2t_add_channel(conn, link, batch_mode=mode, publish_mode=pub_mode)
        db_utils.close_db_connection(conn)
        if cid:
            await event.reply(f"✅ Channel added (ID: {cid} | mode: `{mode}` | publish: `{pub_mode}`)\n`{link}`")
        else:
            await event.reply(f"⚠️ Channel already exists or error.\n`{link}`")

    @client.on(events.NewMessage(pattern=r'^/channels$', incoming=True))
    async def handle_channels(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        conn = db_utils.get_db_connection()
        if not conn:
            await event.reply("❌ DB error")
            return
        t2t_ensure_tables(conn)
        rows = t2t_get_all_channels(conn)
        db_utils.close_db_connection(conn)
        if not rows:
            await event.reply("📭 No channels added yet.\nUse `/addchannel <link> [normal|adult] [post|silent]`")
            return
        icons = {"pending": "⏳", "processing": "🔄", "done": "✅", "failed": "❌", "paused": "⏸️"}
        lines = ["📋 **T2T Source Channels (Private Inbox Pipeline):**\n"]
        for r in rows:
            cid, link, title, status, fwd, last_id, bmode, pmode = r
            icon = icons.get(status, "❓")
            mode_tag = "🔞" if inbox_router.normalize_batch_mode(bmode) == "adult" else "🎬"
            pub_tag = "🔇" if inbox_router.normalize_publish_mode(pmode) == "silent" else "📢"
            name = title or (link[:30] if link else str(cid))
            lines.append(f"{icon}{mode_tag}{pub_tag} `{cid}` | **{name}** | {status} | {fwd} files | last_msg: {last_id}")
        await event.reply("\n".join(lines))

    @client.on(events.NewMessage(pattern=r'^/skipchannel$', incoming=True))
    async def handle_skip(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        conn = db_utils.get_db_connection()
        if not conn:
            await event.reply("❌ DB error")
            return
        ch = t2t_fetch_next_channel(conn)
        if not ch:
            await event.reply("No pending channel to skip.")
            db_utils.close_db_connection(conn)
            return
        t2t_update_channel(conn, ch["id"], status="paused", notes="Skipped by owner")
        db_utils.close_db_connection(conn)
        await event.reply(f"⏭️ Skipped channel: {ch['title'] or ch['link']}")

    @client.on(events.NewMessage(pattern=r'^/status$', incoming=True))
    async def handle_status(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        status = "⏸️ PAUSED" if is_paused else "▶️ RUNNING"
        inboxes = inbox_router.get_configured_inbox_channels()
        normal_inbox = inboxes.get("normal") or "Not set"
        archive_inbox = inboxes.get("normal_archive") or "Fallback to Normal"
        adult_inbox = inboxes.get("adult") or "Not set"
        conn = db_utils.get_db_connection()
        if conn:
            t2t_ensure_tables(conn)
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) FROM t2t_channels WHERE status='pending'")
            pending = cur.fetchone()[0]
            cur.execute("SELECT COUNT(*) FROM t2t_channels WHERE status='processing'")
            processing = cur.fetchone()[0]
            cur.execute("SELECT COUNT(*) FROM t2t_channels WHERE status='done'")
            done = cur.fetchone()[0]
            cur.close()
            queue_summary = inbox_router.get_ingest_queue_summary(conn)
            db_utils.close_db_connection(conn)
            queue_line = ""
            if queue_summary is not None:
                q_pending = queue_summary.get("pending", 0) + queue_summary.get("claimed", 0) + queue_summary.get("retry_wait", 0)
                q_done = queue_summary.get("completed", 0)
                q_dlq = queue_summary.get("dead_letter", 0)
                queue_line = f"\n🛰️ DB Ingest Queue: active={q_pending} | completed={q_done} | dlq={q_dlq}"
            await event.reply(
                f"📊 **T2T Status (Private Inbox Pipeline)**\n\n"
                f"State: {status}\n"
                f"📥 Normal Inbox: `{normal_inbox}`\n"
                f"🔇 Archive Inbox: `{archive_inbox}`\n"
                f"🔞 Adult Inbox: `{adult_inbox}`\n"
                f"Sources — Pending: {pending} | Processing: {processing} | Done: {done}"
                f"{queue_line}"
            )
        else:
            await event.reply(
                f"State: {status}\n"
                f"📥 Normal Inbox: `{normal_inbox}`\n"
                f"🔇 Archive Inbox: `{archive_inbox}`\n"
                f"🔞 Adult Inbox: `{adult_inbox}`\n"
                f"❌ DB unavailable"
            )

    log.info("  ✅ Owner commands registered")

# ── Core T2T Logic (Private Inbox / Storage Channel Pipeline) ──
async def t2t_forward_channel_files(conn, channel_data, budget):
    """
    Deliver video files from a single source channel directly into the configured
    Private Inbox / Storage Channel (`NORMAL_INBOX_CHANNEL_ID`, optional
    `NORMAL_ARCHIVE_INBOX_CHANNEL_ID`, or `ADULT_INBOX_CHANNEL_ID`).
    NO `/superbatch`, NO `/superdone`, NO bot PM coordination required.
    """
    ch_id = channel_data["id"]
    link = channel_data.get("link") or ""
    last_msg_id = channel_data["last_msg_id"] or 0

    if budget <= 0:
        return 0

    try:
        stored_id = channel_data.get("channel_id")
        if stored_id:
            try:
                entity = await inbox_router.resolve_telethon_channel_entity(client, stored_id, use_cache=False)
            except Exception:
                entity = await client.get_entity(link) if link else None
        else:
            entity = await client.get_entity(link)
        if not entity:
            raise ValueError("Source channel entity could not be resolved")
        title = getattr(entity, "title", link or str(stored_id))
        resolved_id = entity.id
        t2t_update_channel(
            conn,
            ch_id,
            channel_id=resolved_id,
            channel_title=title,
            status="processing",
            started_at=datetime.now(),
        )
        log.info(f"  ✅ Source channel resolved: {title} (ID: {resolved_id})")
    except Exception as e:
        log.error(f"  ❌ Cannot access source channel '{link}': {e}")
        t2t_update_channel(conn, ch_id, status="failed", notes=f"Access error: {str(e)[:200]}")
        return 0

    inbox_target = inbox_router.resolve_inbox_target(channel_data)
    if not inbox_target:
        mode = inbox_router.normalize_batch_mode(channel_data.get("batch_mode"))
        missing_var = "ADULT_INBOX_CHANNEL_ID" if mode == "adult" else "NORMAL_INBOX_CHANNEL_ID"
        log.error(f"  ❌ No Private Inbox channel configured for mode='{mode}'. Set {missing_var} in .env.")
        t2t_update_channel(conn, ch_id, status="pending", notes=f"Waiting for {missing_var} configuration")
        return None

    try:
        inbox_entity = await inbox_router.resolve_telethon_channel_entity(client, inbox_target.chat_ref)
    except Exception as e:
        log.error(f"  ❌ Cannot resolve {inbox_target.mode} inbox channel {inbox_target.chat_ref}: {e}")
        t2t_update_channel(
            conn,
            ch_id,
            status="pending",
            notes=f"Inbox resolve error ({inbox_target.chat_ref}): {str(e)[:180]}",
        )
        return None

    inbox_chat_id = inbox_router.canonical_inbox_chat_id(inbox_entity, inbox_target.chat_ref)
    inbox_title = getattr(inbox_entity, "title", str(inbox_target.chat_ref))
    log.info(
        f"  📥 Destination Private Inbox ({inbox_target.mode.upper()}/{inbox_target.publish_mode}): "
        f"{inbox_title} ({inbox_chat_id or inbox_target.chat_ref})"
    )

    log.info(f"  📡 Scanning channel messages (from msg_id > {last_msg_id}) | Budget: {budget} files...")
    run_forwarded = 0
    total_forwarded = channel_data["forwarded"] or 0
    batch_count = 0
    batch_size = random.randint(min(BATCH_MIN, BATCH_MAX), max(BATCH_MIN, BATCH_MAX))
    files_in_batch = 0
    hit_limit = False
    channel_exhausted = True
    channel_error = None
    channel_error_permanent = False
    had_retryable_failure = False

    try:
        async for message in client.iter_messages(entity, reverse=True, min_id=last_msg_id):
            if is_paused:
                log.info("  ⏸️ Paused mid-channel. Saving progress...")
                t2t_update_channel(
                    conn,
                    ch_id,
                    last_forwarded_msg_id=last_msg_id,
                    total_files_forwarded=total_forwarded,
                    status="pending",
                )
                await wait_for_resume()
                t2t_update_channel(conn, ch_id, status="processing")

            if not is_video_file(message):
                continue

            if t2t_is_already_forwarded(conn, ch_id, message.id):
                continue

            fname = get_filename(message)
            fsize = get_file_size(message)
            size_mb = round(fsize / (1024 * 1024), 2) if fsize else 0

            log.info(
                f"  📁 [ch:{run_forwarded+1} | budget left:{budget - run_forwarded}] "
                f"-> {inbox_target.mode} inbox: {fname} ({size_mb} MB)"
            )
            if run_forwarded > 0:
                await asyncio.sleep(random.uniform(FILE_DELAY_MIN, FILE_DELAY_MAX))

            if not t2t_log_forward(
                conn,
                ch_id,
                message.id,
                fname,
                fsize,
                status="sending",
                inbox_chat_id=inbox_chat_id,
                inbox_mode=inbox_target.mode,
            ):
                channel_error = "Shared database could not checkpoint the source file"
                channel_exhausted = False
                break

            result = await inbox_router.deliver_message_to_inbox(
                client,
                inbox_entity,
                message,
                on_flood_wait=safety_check,
            )

            if result.ok:
                run_forwarded += 1
                total_forwarded += 1
                files_in_batch += 1
                if not had_retryable_failure:
                    last_msg_id = message.id
                if not t2t_log_forward(
                    conn,
                    ch_id,
                    message.id,
                    fname,
                    fsize,
                    status="forwarded",
                    inbox_chat_id=inbox_chat_id,
                    inbox_message_id=result.message_id,
                    inbox_mode=inbox_target.mode,
                ):
                    channel_error = "Inbox received a file but its DB checkpoint could not be updated"
                    channel_exhausted = False
                    break
                log.info(f"  ✅ Delivered to {inbox_target.mode} inbox (msg_id={result.message_id}): {fname}")
            elif result.status == "permanent_error":
                err_lower = f"{result.error_type} {result.error_detail}".lower()
                if any(
                    tok in err_lower
                    for tok in ("writeforbidden", "adminrequired", "channelprivate", "banned", "not enough rights", "have no rights")
                ):
                    t2t_log_forward(
                        conn,
                        ch_id,
                        message.id,
                        fname,
                        fsize,
                        status="retryable",
                        inbox_chat_id=inbox_chat_id,
                        inbox_mode=inbox_target.mode,
                    )
                    channel_error = f"Inbox permission error ({result.error_type}): {result.error_detail[:140]}"
                    channel_exhausted = False
                    break
                t2t_log_forward(
                    conn,
                    ch_id,
                    message.id,
                    fname,
                    fsize,
                    status="unrecoverable",
                    inbox_chat_id=inbox_chat_id,
                    inbox_mode=inbox_target.mode,
                )
                log.warning(f"  ⚠️ Unrecoverable file skipped ({result.error_type}): {fname}")
            elif result.status == "needs_review":
                t2t_log_forward(
                    conn,
                    ch_id,
                    message.id,
                    fname,
                    fsize,
                    status="needs_review",
                    inbox_chat_id=inbox_chat_id,
                    inbox_mode=inbox_target.mode,
                )
                log.warning(f"  ⚠️ Ambiguous delivery outcome ({result.error_type}) marked needs_review: {fname}")
            else:
                had_retryable_failure = True
                if not t2t_log_forward(
                    conn,
                    ch_id,
                    message.id,
                    fname,
                    fsize,
                    status="retryable",
                    inbox_chat_id=inbox_chat_id,
                    inbox_mode=inbox_target.mode,
                ):
                    channel_error = "Shared database could not record a retryable send"
                    channel_exhausted = False
                    break
                log.warning(f"  🔁 Retryable send failure ({result.error_type}): {fname}")

            if run_forwarded > 0 and run_forwarded % 10 == 0:
                t2t_update_channel(
                    conn,
                    ch_id,
                    last_forwarded_msg_id=last_msg_id,
                    total_files_forwarded=total_forwarded,
                )

            if files_in_batch >= batch_size:
                pause_time = random.uniform(BATCH_PAUSE_MIN, BATCH_PAUSE_MAX)
                batch_count += 1
                log.info(f"  🔄 Batch #{batch_count} done ({files_in_batch} files). Cooling {pause_time:.0f}s...")
                await asyncio.sleep(pause_time)
                files_in_batch = 0
                batch_size = random.randint(min(BATCH_MIN, BATCH_MAX), max(BATCH_MIN, BATCH_MAX))

            if run_forwarded >= budget:
                log.info(f"  🛑 Hourly budget ({budget} files) used up for this channel.")
                hit_limit = True
                channel_exhausted = False
                break

        if not hit_limit and not channel_error and not had_retryable_failure:
            channel_exhausted = True

    except errors.ChannelPrivateError:
        channel_error = "Source channel is private or inaccessible"
        channel_error_permanent = True
        channel_exhausted = False
        log.error(f"  ❌ Channel is private/inaccessible: {link}")
    except Exception as e:
        channel_error = f"Source iteration failed ({type(e).__name__})"
        channel_exhausted = False
        log.error(f"  ❌ Channel iteration error: {type(e).__name__}")

    if channel_error:
        t2t_update_channel(
            conn,
            ch_id,
            status="failed" if channel_error_permanent else "pending",
            scan_exhausted=False,
            pending_batch_id=None,
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
            notes=channel_error,
        )
        log.error("  ❌ Source scan stopped; saved file checkpoints are retained.")
        return None

    if channel_exhausted:
        t2t_update_channel(
            conn,
            ch_id,
            status="done",
            completed_at=datetime.now(),
            scan_exhausted=False,
            pending_batch_id=None,
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
            notes=None,
        )
        log.info(
            f"  🎉 Channel '{title}' delivered to {inbox_target.mode.upper()} Private Inbox "
            f"(FlimfyBox-Bot DB queue auto-processes)."
        )
    else:
        t2t_update_channel(
            conn,
            ch_id,
            status="pending",
            completed_at=None,
            scan_exhausted=False,
            pending_batch_id=None,
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
            notes="Retryable send failure; will resume next cycle" if had_retryable_failure else None,
        )
        log.info(f"  ⏸️ Channel '{title}' paused; will resume next cycle.")

    log.info(f"  📊 Channel total: {run_forwarded} sent | Lifetime: {total_forwarded}")
    return run_forwarded

# ── Main Pipeline (STRICT Clock Sync Mode) ──
def _seconds_until_next_hour():
    """Calculate seconds remaining until the start of the next hour."""
    now = datetime.now()
    seconds_past = now.minute * 60 + now.second
    remaining = 3600 - seconds_past
    if remaining <= 0:
        remaining = 3600
    return remaining

async def t2t_run_pipeline():
    global is_paused
    inboxes = inbox_router.get_configured_inbox_channels()
    log.info(f"\n{'═'*58}")
    log.info("  🤖 T2T PIPELINE — Private Inbox / Storage Channel Mode")
    log.info(f"  📥 Normal Inbox : {inboxes.get('normal') or 'NOT SET'}")
    log.info(f"  🔇 Archive Inbox: {inboxes.get('normal_archive') or '(fallback to Normal Inbox)'}")
    log.info(f"  🔞 Adult Inbox  : {inboxes.get('adult') or 'NOT SET'}")
    log.info("  🛰️ Zero /superbatch or /superdone — FlimfyBox-Bot DB Queue auto-ingests")
    log.info("  ⏰ Runs at the top of EVERY hour (XX:00)")
    log.info(f"  📦 Hourly budget: {MAX_FILES_PER_RUN} files | Delay: {FILE_DELAY_MIN}-{FILE_DELAY_MAX}s")
    log.info(f"  📦 Batch: {BATCH_MIN}-{BATCH_MAX} files, then {BATCH_PAUSE_MIN}-{BATCH_PAUSE_MAX}s pause")
    log.info(f"{'═'*58}")

    # ── Initial Clock Sync: wait until the first XX:00 ──
    now = datetime.now()
    if now.minute != 0:
        wait_secs = _seconds_until_next_hour()
        next_hour = (now + timedelta(seconds=wait_secs)).strftime("%H:00:00")
        log.info(f"  ⏰ Initial Clock Sync: Sleeping {wait_secs}s until {next_hour}...")
        await asyncio.sleep(wait_secs)

    run = 0
    while True:
        run += 1
        if is_paused:
            await wait_for_resume()

        # Re-establish MTProto connection if it dropped during sleep
        if not client.is_connected():
            log.warning("  🔌 Telethon disconnected — reconnecting...")
            await client.connect()
            log.info("  ✅ Telethon reconnected.")

        now = datetime.now()
        log.info(f"\n  🚀 [CLOCK-WISE] Hourly T2T run #{run} starting at {now.strftime('%H:%M:%S')}...")

        conn = db_utils.get_db_connection()
        if not conn:
            log.error("  ❌ DB connection failed!")
            await asyncio.sleep(_seconds_until_next_hour())
            continue

        t2t_ensure_tables(conn)
        t2t_reconcile_pending_batches(conn)

        # ── Multi-channel loop: keep going until budget used or no more pending ──
        hourly_budget = MAX_FILES_PER_RUN
        total_this_run = 0
        channels_done = 0

        while hourly_budget > 0:
            if is_paused:
                await wait_for_resume()

            channel = t2t_fetch_next_channel(conn)
            if not channel:
                log.info(f"  📭 No more pending channels. Run complete.")
                break

            log.info(f"\n{'━'*55}")
            log.info(f"  🎯 Target: {channel['title'] or channel['link']}")
            log.info(f"  📊 Previously forwarded: {channel['forwarded']} | Resume from msg: {channel['last_msg_id']}")
            log.info(f"  🎫 Budget remaining this hour: {hourly_budget} files")
            log.info(f"{'━'*55}")

            try:
                forwarded = await t2t_forward_channel_files(conn, channel, budget=hourly_budget)
            except Exception as e:
                log.error(f"  💥 Pipeline error: {e}")
                import traceback
                traceback.print_exc()
                forwarded = 0

            if forwarded is None:
                log.warning("  ⏸️ Channel deferred; stopping this run to avoid retrying it in a loop.")
                channels_done += 1
                break

            hourly_budget -= forwarded
            total_this_run += forwarded
            channels_done += 1
            log.info(f"  ✅ Channel handled. Sent: {forwarded} | Hourly budget left: {hourly_budget}")

            if hourly_budget <= 0:
                log.info(f"  🛑 Hourly budget of {MAX_FILES_PER_RUN} files fully used. Sleeping until next hour.")
                break

        db_utils.close_db_connection(conn)
        log.info(f"\n  📊 Run #{run} summary: {total_this_run} files forwarded across {channels_done} channel(s).")

        # ── STRICT Clock Sync: sleep until the NEXT hour starts ──
        wait_secs = _seconds_until_next_hour()
        next_hour = (datetime.now() + timedelta(seconds=wait_secs)).strftime("%H:%M:%S")
        log.info(f"  ⏰ Clock Sync: Next run in {wait_secs}s (at ~{next_hour}). Sleeping...")

        # Sleep in chunks for pause responsiveness
        slept = 0
        while slept < wait_secs:
            if is_paused:
                await wait_for_resume()
                break
            chunk = min(30, wait_secs - slept)
            await asyncio.sleep(chunk)
            slept += chunk

# ── Safety Check (via @SpamBot) ──
_SPAMBOT_RESTRICT_KEYWORDS = [
    "limited", "spam", "restrictions", "reported", "banned",
    "unfortunately", "complaint", "cannot"
]
_SPAMBOT_SAFE_KEYWORDS = [
    "no limits", "good standing", "free", "not limited", "no complaints"
]

async def safety_check():
    """Message @SpamBot, read its reply, and auto-pause if account is restricted."""
    try:
        log.info("  🔍 SpamBot check: messaging @SpamBot...")
        spam_bot = await client.get_entity("SpamBot")
        await client.send_message(spam_bot, "/start")
        await asyncio.sleep(random.uniform(4, 7))
        msgs = await client.get_messages(spam_bot, limit=1)
        if not msgs or not msgs[0].text:
            log.warning("  ⚠️ SpamBot gave no reply — skipping health check")
            return True
        reply_text = msgs[0].text.lower()
        log.info(f"  📨 SpamBot says: {msgs[0].text[:120]}")
        is_restricted = any(kw in reply_text for kw in _SPAMBOT_RESTRICT_KEYWORDS)
        is_safe = any(kw in reply_text for kw in _SPAMBOT_SAFE_KEYWORDS)
        if is_restricted and not is_safe:
            log.error("  🚫 ACCOUNT RESTRICTED! Auto-pausing bot...")
            await trigger_pause(f"SpamBot restriction detected: {msgs[0].text[:200]}")
            return False
        else:
            log.info("  ✅ Account healthy (SpamBot confirmed)")
            return True
    except Exception as e:
        log.warning(f"  ⚠️ SpamBot check failed: {e} — continuing anyway")
        return True

# ── Entry Point ──
async def _verify_configured_inboxes():
    inboxes = inbox_router.get_configured_inbox_channels()
    if not inboxes.get("normal") and not inboxes.get("adult"):
        log.warning(
            "  ⚠️ Neither NORMAL_INBOX_CHANNEL_ID nor ADULT_INBOX_CHANNEL_ID is set! "
            "Configure them in .env so files can be delivered to FlimfyBox's Private Inbox channels."
        )
        return
    for mode, ref in inboxes.items():
        if ref is None:
            continue
        try:
            ent = await inbox_router.resolve_telethon_channel_entity(client, ref, use_cache=False)
            title = getattr(ent, "title", str(ref))
            log.info(f"  ✅ {mode.upper()} Private Inbox verified: {title} ({ref})")
        except Exception as exc:
            log.warning(f"  ⚠️ {mode.upper()} Private Inbox ({ref}) not yet accessible: {exc}")


async def start_t2t_worker():
    global client
    if not SESSION_STRING:
        print("\n❌ USERBOT_SESSION not found in .env!")
        print("   Pehle QR login karo: python qr_login.py\n")
        sys.exit(1)
    if client is None:
        client = _build_telethon_client()

    log.info("🤖 Starting T2T Userbot Worker (Private Inbox Pipeline)...")
    await client.connect()

    if not await client.is_user_authorized():
        log.error("❌ Session expired ya invalid! Run: python qr_login.py")
        await client.disconnect()
        return

    healthy = await safety_check()
    if not healthy:
        await client.disconnect()
        return

    await asyncio.sleep(10)
    register_commands()
    await _verify_configured_inboxes()

    conn = db_utils.get_db_connection()
    if conn:
        t2t_ensure_tables(conn)
        db_utils.close_db_connection(conn)

    await t2t_run_pipeline()
    await client.disconnect()

if __name__ == "__main__":
    try:
        asyncio.run(start_t2t_worker())
    except KeyboardInterrupt:
        print("\n👋 T2T Userbot stopped.")