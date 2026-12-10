"""
T2T Userbot — Telegram-to-Telegram Private Inbox Channel Forwarder
Delivers MKV/MP4 video files from source channels directly into FlimfyBox's
Private Inbox / Storage Channels (`NORMAL_INBOX_CHANNEL_ID`, optional
`NORMAL_ARCHIVE_INBOX_CHANNEL_ID`, and `ADULT_INBOX_CHANNEL_ID`), where
FlimfyBox-Bot's distributed PostgreSQL queue (`channel_ingest_queue`)
automatically deduplicates, resolves metadata, replicates to backup storage,
and publishes.
"""
import os, re, sys, random, asyncio, logging, json
import socket, signal, traceback
from datetime import datetime, timedelta, timezone
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

try:
    from telethon import TelegramClient, events, errors
    from telethon.tl.types import DocumentAttributeFilename, DocumentAttributeVideo, MessageMediaDocument
    from telethon.sessions import StringSession
    from telethon.errors import MessageNotModifiedError
    from telethon.errors.rpcerrorlist import AuthKeyDuplicatedError
except ImportError:
    print("pip install telethon")
    sys.exit(1)


import db_utils
import inbox_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", datefmt="%H:%M:%S")
log = logging.getLogger("T2T")


def _utc_now_naive():
    """Return timezone-naive UTC datetime without triggering Python 3.12+ utcnow deprecation."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


# Config
API_ID = int(os.environ.get("API_ID", 2040))
API_HASH = os.environ.get("API_HASH", "b18441a1ff607e10a989891a5462e627")
OWNER_ID = int(os.environ.get("OWNER_ID", 0))
SESSION_STRING = os.environ.get("USERBOT_SESSION", "")
FLIMFYBOX_BOT = os.environ.get("FLIMFYBOX_BOT", "FlimfyBoxBot")
CHANNEL_COOLDOWN = 3600
FILE_DELAY_MIN = float(os.environ.get("INBOX_FILE_DELAY_MIN", "1.5"))
FILE_DELAY_MAX = float(os.environ.get("INBOX_FILE_DELAY_MAX", "2.5"))
BATCH_MIN = int(os.environ.get("INBOX_BATCH_SIZE", "20"))
BATCH_MAX = BATCH_MIN
BATCH_PAUSE_MIN = float(os.environ.get("INBOX_BATCH_PAUSE_MIN", "8"))
BATCH_PAUSE_MAX = float(os.environ.get("INBOX_BATCH_PAUSE_MAX", "15"))
MAX_FILES_PER_RUN = int(os.environ.get("MAX_FILES_PER_RUN", "400"))  # Hard cap for the hourly run across all channels
MIN_FILE_SIZE = int(os.environ.get("MIN_FILE_SIZE_MB", "10")) * 1024 * 1024  # 10 MB default
EXCLUDED_KEYWORDS = ["promo", "trailer", "sample", "1xbet", "sponsor"]
ALLOWED_MIME_TYPES = {"video/mp4", "video/x-matroska", "video/webm", "video/avi",
                     "video/quicktime", "application/octet-stream",
                     "application/x-matroska", "video/x-msvideo"}
ALLOWED_EXTENSIONS = {".mkv", ".mp4", ".avi", ".webm", ".mov", ".wmv", ".flv"}
MIN_MSG_GAP = 5                              # Min gap for text commands only
_last_msg_time = 0.0
is_paused = False
_resume_event = None
_shutdown_requested = False  # Graceful shutdown flag for SIGTERM

# ── Monitor Mode Config ──
TARGET_BOT = os.environ.get("MONITOR_TARGET_BOT", "Searchmovie4u_bot")
_findbatch_running = False       # Guard against concurrent runs
_monitor_active = False          # Is monitor mode ON?
_monitor_handler = None          # Reference to the event handler (for removal)
_monitor_forwarded = 0           # Count of files forwarded in this session
_monitor_mode = "batchid"        # "batchid" (explicit IMDb override) | "inbox"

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
            channel_link TEXT UNIQUE,
            channel_id BIGINT,
            channel_title TEXT,
            forward_to TEXT,
            status TEXT DEFAULT 'pending',
            priority INTEGER DEFAULT 0,
            last_forwarded_msg_id INTEGER DEFAULT 0,
            total_files_found INTEGER DEFAULT 0,
            total_files_forwarded INTEGER DEFAULT 0,
            added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            started_at TIMESTAMP,
            completed_at TIMESTAMP,
            notes TEXT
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
            UNIQUE(channel_id, original_msg_id)
        );
    """)
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS batch_mode TEXT DEFAULT 'normal'")
    cur.execute("ALTER TABLE t2t_channels ADD COLUMN IF NOT EXISTS publish_mode TEXT DEFAULT 'post'")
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
    cur = conn.cursor()
    # 1. First try to find a channel with status='pending'
    cur.execute("""
        SELECT id, channel_link, channel_id, channel_title, last_forwarded_msg_id,
               total_files_found, total_files_forwarded, forward_to,
               COALESCE(batch_mode, 'normal'), COALESCE(publish_mode, 'post')
        FROM t2t_channels WHERE status = 'pending'
        ORDER BY priority DESC, id ASC LIMIT 1
    """)
    row = cur.fetchone()
    if row:
        cur.close()
        return {
            "id": row[0], "link": row[1], "channel_id": row[2], "title": row[3],
            "last_msg_id": row[4], "found": row[5], "forwarded": row[6],
            "forward_to": row[7],
            "batch_mode": inbox_router.normalize_batch_mode(row[8]),
            "publish_mode": inbox_router.normalize_publish_mode(row[9]),
        }

    # 2. No pending channels — look for 'done' channels completed > 50 mins ago
    fifty_mins_ago = _utc_now_naive() - timedelta(minutes=50)
    cur.execute("""
        SELECT id, channel_link, channel_id, channel_title, last_forwarded_msg_id,
               total_files_found, total_files_forwarded, forward_to,
               COALESCE(batch_mode, 'normal'), COALESCE(publish_mode, 'post')
        FROM t2t_channels
        WHERE status = 'done'
          AND completed_at IS NOT NULL
          AND completed_at < %s
        ORDER BY completed_at ASC LIMIT 1
    """, (fifty_mins_ago,))
    row = cur.fetchone()
    cur.close()
    if not row:
        return None

    # 3. Reset this stale 'done' channel back to 'pending' for reprocessing.
    #    Preserve last_forwarded_msg_id so it resumes from where it left off.
    ch_id = row[0]
    log.info(f"  🔄 Auto-Recheck: Channel '{row[3] or row[1]}' (ID: {ch_id}) was done >50min ago. Resetting to pending.")
    t2t_update_channel(conn, ch_id, status="pending", completed_at=None)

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
        log.error(f"Log forward error: {e}")
        return False
    finally:
        cur.close()

def t2t_is_already_forwarded(conn, ch_id, msg_id):
    cur = conn.cursor()
    cur.execute(
        """
        SELECT 1 FROM t2t_forward_log
        WHERE channel_id = %s
          AND original_msg_id = %s
          AND status IN ('forwarded', 'awaiting_inbox', 'sending', 'needs_review', 'unrecoverable')
        """,
        (ch_id, msg_id),
    )
    r = cur.fetchone()
    cur.close()
    return r is not None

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
    """Check: is this a video document with an allowed mime type or extension?"""
    if not message.media or not isinstance(message.media, MessageMediaDocument):
        return False
    doc = message.media.document
    if not doc:
        return False
    mime = (doc.mime_type or "").lower()
    
    # Check mime type first
    if mime in ALLOWED_MIME_TYPES:
        return True
    
    # Check if mime starts with 'video/'
    if mime.startswith("video/"):
        return True
        
    # If mime type is weird (e.g. application/octet-stream), check filename extension
    for attr in doc.attributes:
        if isinstance(attr, DocumentAttributeFilename):
            name = attr.file_name.lower()
            if any(name.endswith(ext) for ext in ALLOWED_EXTENSIONS):
                return True
    
    # Also check if it has VideoAttribute (Telegram marks some videos this way)
    for attr in doc.attributes:
        if isinstance(attr, DocumentAttributeVideo):
            return True
                
    return False

def _contains_excluded_keyword(text):
    """Check if any excluded keyword appears in the text (case-insensitive)."""
    if not text:
        return False
    text_lower = text.lower()
    return any(kw in text_lower for kw in EXCLUDED_KEYWORDS)

def is_full_movie(message):
    """
    STRICT full-movie filter. Returns True ONLY if ALL conditions pass:
      1. Valid video mime type or extension
      2. File size >= MIN_FILE_SIZE
      3. Filename and caption do NOT contain excluded keywords
    """
    # Rule 1: MIME type / extension check
    if not is_video_file(message):
        # Only log if it's actually a document (ignore plain text messages to avoid spam)
        if message.media and isinstance(message.media, MessageMediaDocument):
            fname = get_filename(message)
            fsize = get_file_size(message)
            mime = ""
            if message.media.document:
                mime = message.media.document.mime_type or ""
            log.info(f"  ⏭️ SKIP (not video format): {fname} | mime: {mime} | size: {round(fsize/(1024*1024), 1)}MB")
        return False

    # Rule 2: Minimum file size
    fsize = get_file_size(message)
    if fsize < MIN_FILE_SIZE:
        fname = get_filename(message)
        size_mb = round(fsize / (1024*1024), 2) if fsize else 0
        log.info(f"  ⏭️ SKIP (too small): {fname} | {size_mb}MB < {MIN_FILE_SIZE//(1024*1024)}MB")
        return False

    # Rule 2.5: Duration check for files under 100MB
    if fsize < 100 * 1024 * 1024:
        duration = None
        if message.media and isinstance(message.media, MessageMediaDocument) and message.media.document:
            for attr in message.media.document.attributes:
                if isinstance(attr, DocumentAttributeVideo):
                    duration = attr.duration
                    break
        
        if duration is None or duration < 300:
            fname = get_filename(message)
            log.info(f"  ⏭️ Skipped: File under 100MB and duration < 5m (or unknown): {fname}")
            return False

    # Rule 3: Exclude junk keywords from filename and caption
    fname = get_filename(message)
    caption = message.text or message.message or ""
    if _contains_excluded_keyword(fname) or _contains_excluded_keyword(caption):
        log.info(f"  ⏭️ SKIP (excluded keyword in name/caption): {fname}")
        return False

    return True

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
            log.warning(f"  ⚠️ FLOOD WAIT: {w}s")
            await asyncio.sleep(w)
        except Exception as e:
            log.error(f"  ❌ Send error ({attempt+1}/3): {e}")
            if attempt < 2:
                await asyncio.sleep(random.uniform(10, 20))
            else:
                raise
    return None

async def safe_send_file(entity, file, **kwargs):
    """Send file WITHOUT the heavy MIN_MSG_GAP — burst-friendly."""
    for attempt in range(3):
        try:
            result = await client.send_file(entity, file, **kwargs)
            return result
        except errors.FloodWaitError as e:
            w = e.seconds + random.randint(5, 15)
            log.warning(f"  ⚠️ FLOOD WAIT on send_file: {w}s")
            await asyncio.sleep(w)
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

# ══════════════════════════════════════════════════════════════════════════════
# 👁️ FindBatchID — Semi-Automatic Monitor Mode
# User manually interacts with @Searchmovie4u_bot, userbot catches & forwards files
# ══════════════════════════════════════════════════════════════════════════════

async def findbatch_start_monitor(imdb_id: str, event):
    """
    Start monitor mode:
    1. Send /batchid <imdb_id> to FlimfyBoxBot
    2. Register a NewMessage handler on @Searchmovie4u_bot
    3. Any media file from that bot → forward to FlimfyBoxBot
    """
    global _monitor_active, _monitor_handler, _monitor_forwarded, _findbatch_running, _monitor_mode

    if _monitor_active:
        await event.reply("⚠️ Monitor already active! Use /stopfindbatch or /stopmonitor first.")
        return

    _findbatch_running = True
    _monitor_active = True
    _monitor_forwarded = 0
    _monitor_mode = "batchid"

    # Resolve bots
    try:
        flimfy_bot = await client.get_entity(FLIMFYBOX_BOT)
        target_bot = await client.get_entity(TARGET_BOT)
    except Exception as e:
        await event.reply(f"❌ Bot resolve failed: {e}")
        _monitor_active = False
        _findbatch_running = False
        return

    # Send /batchid to FlimfyBoxBot
    await safe_send_message(flimfy_bot, f"/batchid {imdb_id}")
    log.info(f"  📤 Sent /batchid {imdb_id} to @{FLIMFYBOX_BOT}")

    # Register monitor handler — catches all new messages from target bot
    @client.on(events.NewMessage(from_users=target_bot.id))
    async def _monitor_file_handler(evt):
        global _monitor_forwarded

        if not _monitor_active:
            return

        msg = evt.message

        # Only forward media documents (skip text, promos, menus)
        if not msg.media or not isinstance(msg.media, MessageMediaDocument):
            return

        # Only forward video files
        if not is_video_file(msg):
            return

        fname = get_filename(msg)
        fsize = get_file_size(msg)

        # Skip tiny files (promos, samples)
        if fsize < MIN_FILE_SIZE:
            log.info(f"  ⏭️ Skip (too small): {fname} ({round(fsize/(1024*1024),1)}MB)")
            return

        # Forward to FlimfyBoxBot
        try:
            doc = msg.media.document
            caption = msg.text or msg.message or ""
            await asyncio.sleep(random.uniform(FILE_DELAY_MIN, FILE_DELAY_MAX))
            sent = await safe_send_file(flimfy_bot, file=doc, caption=caption, force_document=False)
            if sent:
                _monitor_forwarded += 1
                size_mb = round(fsize / (1024 * 1024), 1)
                log.info(f"  ✅ [{_monitor_forwarded}] Forwarded: {fname} ({size_mb}MB)")
            else:
                log.warning(f"  ❌ Forward failed: {fname}")
        except Exception as e:
            log.error(f"  ❌ Forward error: {fname}: {e}")

    _monitor_handler = _monitor_file_handler

    await event.reply(
        f"✅ **Monitor Mode ON (Explicit IMDb Override)!**\n\n"
        f"📤 `/batchid {imdb_id}` sent to @{FLIMFYBOX_BOT}\n"
        f"👁️ Now watching @{TARGET_BOT} for files\n\n"
        f"📌 **Ab tum manually @{TARGET_BOT} mein jao, movie search karo, buttons click karo.**\n"
        f"Jaise hi files aayengi, main unhe auto forward kar dunga!\n\n"
        f"🛑 Jab sab ho jaye: `/stopfindbatch`"
    )
    log.info(f"  👁️ Monitor Mode ACTIVE — watching @{TARGET_BOT}")


async def monitor_inbox_start(mode_arg: str, event):
    """
    Start direct Private Inbox Monitor Mode (ZERO /superbatch or /done commands):
    Watches @Searchmovie4u_bot and delivers incoming video files directly into
    NORMAL_INBOX_CHANNEL_ID or ADULT_INBOX_CHANNEL_ID.
    """
    global _monitor_active, _monitor_handler, _monitor_forwarded, _findbatch_running, _monitor_mode

    if _monitor_active:
        await event.reply("⚠️ Monitor already active! Use /stopmonitor first.")
        return

    mode = inbox_router.normalize_batch_mode(mode_arg)
    inbox_target = inbox_router.resolve_inbox_target({"batch_mode": mode})
    if not inbox_target:
        env_var = "ADULT_INBOX_CHANNEL_ID" if mode == "adult" else "NORMAL_INBOX_CHANNEL_ID"
        await event.reply(f"❌ `{env_var}` is not configured in `.env`.")
        return

    try:
        inbox_entity = await inbox_router.resolve_telethon_channel_entity(client, inbox_target.chat_ref)
        target_bot = await client.get_entity(TARGET_BOT)
    except Exception as e:
        await event.reply(f"❌ Resolve failed: {e}")
        return

    _findbatch_running = True
    _monitor_active = True
    _monitor_forwarded = 0
    _monitor_mode = "inbox"

    @client.on(events.NewMessage(from_users=target_bot.id))
    async def _inbox_monitor_handler(evt):
        global _monitor_forwarded
        if not _monitor_active:
            return
        msg = evt.message
        if not msg.media or not isinstance(msg.media, MessageMediaDocument):
            return
        if not is_video_file(msg):
            return
        fname = get_filename(msg)
        fsize = get_file_size(msg)
        if fsize < MIN_FILE_SIZE:
            log.info(f"  ⏭️ Skip (too small): {fname} ({round(fsize/(1024*1024),1)}MB)")
            return
        await asyncio.sleep(random.uniform(FILE_DELAY_MIN, FILE_DELAY_MAX))
        res = await inbox_router.deliver_message_to_inbox(client, inbox_entity, msg)
        if res.ok:
            _monitor_forwarded += 1
            size_mb = round(fsize / (1024 * 1024), 1)
            log.info(f"  ✅ [{_monitor_forwarded}] Sent to {mode} inbox ({inbox_target.chat_ref}): {fname} ({size_mb}MB)")
        else:
            log.warning(f"  ❌ Inbox send failed ({res.status}): {fname} ({res.error_type})")

    _monitor_handler = _inbox_monitor_handler
    inbox_title = getattr(inbox_entity, "title", str(inbox_target.chat_ref))
    await event.reply(
        f"✅ **Direct Inbox Monitor ON ({mode.upper()})!**\n\n"
        f"📥 Target Inbox: **{inbox_title}** (`{inbox_target.chat_ref}`)\n"
        f"👁️ Watching: @{TARGET_BOT}\n"
        f"⚙️ Zero `/superbatch` or `/done` commands needed — FlimfyBox-Bot DB queue auto-processes every file.\n\n"
        f"🛑 Stop with: `/stopmonitor`"
    )
    log.info(f"  👁️ Direct Inbox Monitor ACTIVE ({mode}) -> {inbox_target.chat_ref}")


async def findbatch_stop_monitor(event):
    """Stop active monitor mode (sends /done only for explicit /findbatchid mode)."""
    global _monitor_active, _monitor_handler, _findbatch_running, _monitor_mode

    if not _monitor_active:
        await event.reply("ℹ️ Monitor mode is not active.")
        return

    prev_mode = _monitor_mode
    _monitor_active = False
    _findbatch_running = False

    if _monitor_handler:
        client.remove_event_handler(_monitor_handler)
        _monitor_handler = None

    if prev_mode == "batchid":
        try:
            flimfy_bot = await client.get_entity(FLIMFYBOX_BOT)
            await safe_send_message(flimfy_bot, "/done")
            log.info(f"  📤 Sent /done to @{FLIMFYBOX_BOT}")
        except Exception as e:
            log.error(f"  ❌ Failed to send /done: {e}")
        await event.reply(
            f"🛑 **Monitor Mode OFF!**\n\n"
            f"📁 **Files Forwarded:** {_monitor_forwarded}\n"
            f"✅ `/done` sent to @{FLIMFYBOX_BOT}"
        )
    else:
        await event.reply(
            f"🛑 **Direct Inbox Monitor OFF!**\n\n"
            f"📁 **Files Delivered to Private Inbox:** {_monitor_forwarded}\n"
            f"🛰️ FlimfyBox-Bot DB queue will automatically group, store & post them."
        )
    log.info(f"  🛑 Monitor stopped ({prev_mode}). {_monitor_forwarded} files forwarded.")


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

    @client.on(events.NewMessage(pattern=r'^/monitorinbox(?:\s+(\S+))?$', outgoing=True))
    async def handle_monitorinbox(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        mode_arg = event.pattern_match.group(1) or "normal"
        await monitor_inbox_start(mode_arg, event)

    @client.on(events.NewMessage(pattern=r'^/stopmonitor$', outgoing=True))
    async def handle_stopmonitor(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        await findbatch_stop_monitor(event)

    @client.on(events.NewMessage(pattern=r'^/findbatchid\s+(tt\d+)', outgoing=True))
    async def handle_findbatchid(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        imdb_id = event.pattern_match.group(1).strip()
        log.info(f"  🎯 /findbatchid triggered: {imdb_id}")
        await findbatch_start_monitor(imdb_id, event)

    @client.on(events.NewMessage(pattern=r'^/stopfindbatch$', outgoing=True))
    async def handle_stopfindbatch(event):
        if OWNER_ID and event.sender_id != OWNER_ID:
            return
        await findbatch_stop_monitor(event)

    log.info("  ✅ Owner commands registered")

# ── Core T2T Logic ──
async def resolve_t2t_channel(channel_data):
    """Resolve source channel entity using stored channel_id (matching -100/bare IDs) or link fallback."""
    stored_id = channel_data.get("channel_id")
    link = (channel_data.get("link") or "").strip()

    if stored_id:
        try:
            async for dialog in client.iter_dialogs():
                if inbox_router.channel_id_matches(dialog.entity, stored_id) or inbox_router.channel_id_matches(
                    getattr(dialog, "id", None), stored_id
                ):
                    log.info("  ✅ Source channel resolved from joined dialogs using stored Telegram ID")
                    return dialog.entity
        except Exception as e:
            log.warning(f"  ⚠️ Dialog search error for ID {stored_id}: {e}")

        try:
            entity = await client.get_entity(stored_id)
            if entity is not None:
                return entity
        except Exception as e:
            log.warning(f"  ⚠️ Direct get_entity failed for stored ID {stored_id}: {e}")

    if link:
        try:
            entity = await client.get_entity(link)
            if entity is not None:
                log.info(f"  ✅ Source channel resolved via link: {link}")
                return entity
        except Exception as e:
            log.warning(f"  ⚠️ Could not resolve source link '{link}': {e}")

    log.warning("  ⚠️ Source channel not found via stored channel_id or link")
    return None

async def t2t_forward_channel_files(conn, channel_data, remaining_limit):
    ch_id = channel_data["id"]
    link = channel_data.get("link")
    last_msg_id = channel_data["last_msg_id"] or 0
    title_display = channel_data.get("title") or link or str(channel_data.get("channel_id"))

    log.info(f"  🔎 Resolving source channel: {title_display}")
    if channel_data.get("channel_id"):
        log.info(f"  🆔 Stored Telegram channel ID: {channel_data['channel_id']}")

    entity = await resolve_t2t_channel(channel_data)
    if not entity:
        log.error("  ❌ Unable to access source channel using stored channel_id/link")
        t2t_update_channel(conn, ch_id, status="failed", notes="Source channel inaccessible")
        return False, 0

    try:
        title = getattr(entity, "title", title_display)
        resolved_id = entity.id
        t2t_update_channel(
            conn,
            ch_id,
            channel_id=resolved_id,
            channel_title=title,
            status="processing",
            started_at=_utc_now_naive(),
        )
    except Exception as e:
        log.error(f"  ❌ Error updating channel state: {e}")
        t2t_update_channel(conn, ch_id, status="failed", notes=f"State update error: {str(e)[:200]}")
        return False, 0

    # Resolve target Private Inbox / Storage Channel (NO PM-to-bot, NO /superbatch)
    inbox_target = inbox_router.resolve_inbox_target(channel_data)
    if not inbox_target:
        mode = inbox_router.normalize_batch_mode(channel_data.get("batch_mode"))
        missing_var = "ADULT_INBOX_CHANNEL_ID" if mode == "adult" else "NORMAL_INBOX_CHANNEL_ID"
        log.error(f"  ❌ No Private Inbox channel configured for mode='{mode}'. Set {missing_var} in .env.")
        t2t_update_channel(
            conn,
            ch_id,
            status="pending",
            notes=f"Waiting for {missing_var} configuration",
        )
        return False, 0

    try:
        inbox_entity = await inbox_router.resolve_telethon_channel_entity(client, inbox_target.chat_ref)
    except Exception as e:
        log.error(f"  ❌ Cannot resolve {inbox_target.mode} inbox channel {inbox_target.chat_ref}: {e}")
        t2t_update_channel(
            conn,
            ch_id,
            status="pending",
            notes=f"Inbox channel resolve error ({inbox_target.chat_ref}): {str(e)[:180]}",
        )
        return False, 0

    inbox_chat_id = inbox_router.canonical_inbox_chat_id(inbox_entity, inbox_target.chat_ref)
    inbox_title = getattr(inbox_entity, "title", str(inbox_target.chat_ref))
    log.info(
        f"  📥 Destination Private Inbox ({inbox_target.mode.upper()}/{inbox_target.publish_mode}): "
        f"{inbox_title} ({inbox_chat_id or inbox_target.chat_ref})"
    )

    # ── STEP 1: PRE-SCAN — check if channel has any valid files ──
    log.info(f"  📡 Pre-scanning channel for valid files (from msg_id > {last_msg_id})...")

    scan_count = 0
    msg_scanned = 0
    already_forwarded_count = 0
    skip_not_video = 0
    skip_too_small = 0
    skip_excluded = 0

    raw_msg_count = 0
    raw_doc_count = 0
    sample_files = []
    try:
        async for message in client.iter_messages(entity, reverse=True, min_id=last_msg_id, limit=50):
            raw_msg_count += 1
            if message.media and isinstance(message.media, MessageMediaDocument):
                raw_doc_count += 1
                fname = get_filename(message)
                fsize = get_file_size(message)
                mime = message.media.document.mime_type if message.media.document else "?"
                size_mb = round(fsize / (1024 * 1024), 1) if fsize else 0
                if len(sample_files) < 5:
                    sample_files.append(f"{fname} | {mime} | {size_mb}MB | msg_id:{message.id}")
    except Exception as e:
        log.error(f"  ❌ Raw diagnostic error: {e}")

    log.info(f"  🔬 RAW DIAGNOSTIC: {raw_msg_count} messages found after msg_id>{last_msg_id}, of which {raw_doc_count} are documents")
    for sf in sample_files:
        log.info(f"     📄 {sf}")

    effective_min_id = last_msg_id

    try:
        async for message in client.iter_messages(entity, reverse=True, min_id=effective_min_id, limit=2000):
            msg_scanned += 1
            if message.media and isinstance(message.media, MessageMediaDocument) and msg_scanned <= 20:
                fname = get_filename(message)
                fsize = get_file_size(message)
                size_mb = round(fsize / (1024 * 1024), 1) if fsize else 0
                is_vid = is_video_file(message)
                log.info(f"  🔎 MSG#{message.id}: {fname} | {size_mb}MB | is_video={is_vid}")

            if is_full_movie(message):
                if t2t_is_already_forwarded(conn, ch_id, message.id):
                    already_forwarded_count += 1
                else:
                    scan_count += 1
                    if scan_count >= 3:
                        break
            else:
                if message.media and isinstance(message.media, MessageMediaDocument):
                    if not is_video_file(message):
                        skip_not_video += 1
                    elif get_file_size(message) < MIN_FILE_SIZE:
                        skip_too_small += 1
                    else:
                        skip_excluded += 1
    except Exception as e:
        log.error(f"  ❌ Pre-scan error: {e}")

    log.info(f"  🔍 Pre-scan result: {msg_scanned} msgs checked | {scan_count} NEW valid | {already_forwarded_count} already done")
    log.info(f"  📊 Skip reasons: not_video={skip_not_video} | too_small(<{MIN_FILE_SIZE//(1024*1024)}MB)={skip_too_small} | excluded_keyword={skip_excluded}")

    if scan_count == 0:
        log.info("  📭 No valid movie files found in channel. Skipping inbox delivery.")
        t2t_update_channel(
            conn,
            ch_id,
            status="done",
            completed_at=_utc_now_naive(),
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=(channel_data["forwarded"] or 0),
            notes=f"No valid files. scanned={msg_scanned} skip_vid={skip_not_video} skip_size={skip_too_small} skip_kw={skip_excluded}",
        )
        return True, 0

    log.info(
        f"  ✅ Pre-scan found {scan_count}+ valid files. "
        f"Delivering directly to {inbox_target.mode.upper()} Private Inbox (no /superbatch)..."
    )

    # ── STEP 2: Stream valid video files directly into Private Inbox Channel ──
    run_forwarded = 0
    total_forwarded = channel_data["forwarded"] or 0
    batch_count = 0
    batch_size = random.randint(BATCH_MIN, BATCH_MAX)
    files_in_batch = 0
    hit_limit = False
    channel_exhausted = True
    had_retryable_failure = False
    inbox_permission_error = None

    try:
        async for message in client.iter_messages(entity, reverse=True, min_id=effective_min_id):
            if _shutdown_requested:
                log.info("  🛑 Shutdown requested mid-channel. Saving progress...")
                t2t_update_channel(
                    conn,
                    ch_id,
                    last_forwarded_msg_id=last_msg_id,
                    total_files_forwarded=total_forwarded,
                    status="pending",
                )
                return True, run_forwarded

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

            if not is_full_movie(message):
                continue

            if t2t_is_already_forwarded(conn, ch_id, message.id):
                continue

            fname = get_filename(message)
            fsize = get_file_size(message)
            size_mb = round(fsize / (1024 * 1024), 2) if fsize else 0

            if run_forwarded > 0:
                await asyncio.sleep(random.uniform(FILE_DELAY_MIN, FILE_DELAY_MAX))

            log.info(f"  📁 [run:{run_forwarded+1}/{remaining_limit}] -> {inbox_target.mode} inbox: {fname} ({size_mb} MB)")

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
                log.error("  ❌ DB checkpoint failed before inbox send; stopping channel safely.")
                channel_exhausted = False
                had_retryable_failure = True
                break

            result = await inbox_router.deliver_message_to_inbox(client, inbox_entity, message)

            if result.ok:
                run_forwarded += 1
                total_forwarded += 1
                files_in_batch += 1
                if not had_retryable_failure:
                    last_msg_id = message.id
                t2t_log_forward(
                    conn,
                    ch_id,
                    message.id,
                    fname,
                    fsize,
                    status="forwarded",
                    inbox_chat_id=inbox_chat_id,
                    inbox_message_id=result.message_id,
                    inbox_mode=inbox_target.mode,
                )
                log.info(f"  ✅ Delivered to inbox (msg_id={result.message_id}): {fname}")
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
                    inbox_permission_error = f"Inbox permission error ({result.error_type}): {result.error_detail[:140]}"
                    channel_exhausted = False
                    log.error(f"  🚫 {inbox_permission_error}")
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
                log.warning(
                    f"  ⚠️ Ambiguous delivery outcome ({result.error_type}) marked needs_review "
                    f"(not retried blindly): {fname}"
                )
            else:
                had_retryable_failure = True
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
                log.warning(f"  🔁 Retryable failure ({result.error_type}): {fname}")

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
                batch_size = random.randint(BATCH_MIN, BATCH_MAX)

            if run_forwarded >= remaining_limit:
                log.info(f"  🛑 Hit limit for this channel (remaining global allowance: {remaining_limit}).")
                hit_limit = True
                channel_exhausted = False
                break

        if not hit_limit and not inbox_permission_error and not had_retryable_failure:
            channel_exhausted = True

    except errors.ChannelPrivateError:
        log.error(f"  ❌ Source channel is private/inaccessible: {link}")
        t2t_update_channel(
            conn,
            ch_id,
            status="failed",
            notes="Source channel private/inaccessible",
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
        )
        return False, run_forwarded
    except Exception as e:
        log.error(f"  ❌ Channel iteration error: {e}")
        t2t_update_channel(
            conn,
            ch_id,
            status="failed",
            notes=f"Iteration error: {str(e)[:200]}",
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
        )
        return False, run_forwarded

    if inbox_permission_error:
        t2t_update_channel(
            conn,
            ch_id,
            status="pending",
            notes=inbox_permission_error,
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
        )
        return False, run_forwarded

    if channel_exhausted:
        t2t_update_channel(
            conn,
            ch_id,
            status="done",
            completed_at=_utc_now_naive(),
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
            notes=None,
        )
        log.info(
            f"  🎉 Channel '{title}' FULLY DONE! {total_forwarded} total files delivered "
            f"to {inbox_target.mode.upper()} inbox."
        )
    else:
        t2t_update_channel(
            conn,
            ch_id,
            status="pending",
            last_forwarded_msg_id=last_msg_id,
            total_files_forwarded=total_forwarded,
            notes="Retryable send failure; will resume next cycle" if had_retryable_failure else None,
        )
        log.info(f"  ⏸️ Channel '{title}' paused at {total_forwarded} files. Will resume next cycle.")

    log.info(f"  📊 This run: {run_forwarded} files | Lifetime: {total_forwarded} files")
    return True, run_forwarded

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
    log.info(f"  📦 Max {MAX_FILES_PER_RUN} files TOTAL per run | Delay: {FILE_DELAY_MIN}-{FILE_DELAY_MAX}s")
    log.info(f"  📦 Batch: {BATCH_MIN}-{BATCH_MAX} files, then {BATCH_PAUSE_MIN}-{BATCH_PAUSE_MAX}s pause")
    log.info(f"  📦 Min file size: {MIN_FILE_SIZE//(1024*1024)}MB")
    log.info(f"{'═'*58}")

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

        if _shutdown_requested:
            log.info("  🛑 Shutdown requested. Exiting pipeline gracefully...")
            return

        if not client.is_connected():
            log.warning("  🔌 Telethon disconnected — reconnecting...")
            try:
                await client.connect()
                log.info("  ✅ Telethon reconnected.")
            except AuthKeyDuplicatedError:
                log.critical("  🔑 Session DEAD during pipeline! AuthKeyDuplicatedError.")
                log.critical("  💀 Cannot continue. Run: python qr_login.py to create new session.")
                return
            except Exception as e:
                log.error(f"  ❌ Reconnect failed: {e}")
                await asyncio.sleep(30)
                continue

        now = datetime.now()
        log.info(f"\n  🚀 [CLOCK-WISE] Hourly T2T run #{run} starting at {now.strftime('%H:%M:%S')}...")

        conn = db_utils.get_db_connection()
        if not conn:
            log.error("  ❌ DB connection failed!")
            await asyncio.sleep(_seconds_until_next_hour())
            continue

        t2t_ensure_tables(conn)
        inbox_router.reconcile_inbox_forward_log(conn)

        hourly_total_forwarded = 0

        while hourly_total_forwarded < MAX_FILES_PER_RUN:
            channel = t2t_fetch_next_channel(conn)
            if not channel:
                log.info("  📭 No more eligible files/channels")
                break

            log.info(f"\n{'━'*55}")
            log.info(
                f"  🎯 Source: {channel['title'] or channel['link']} "
                f"(mode={channel['batch_mode']}, publish={channel['publish_mode']})"
            )
            log.info(f"  📊 Hourly progress: {hourly_total_forwarded}/{MAX_FILES_PER_RUN} files")
            log.info(f"  📊 Previously forwarded: {channel['forwarded']} | Resume from msg: {channel['last_msg_id']}")

            remaining_limit = MAX_FILES_PER_RUN - hourly_total_forwarded
            log.info(f"  📦 Remaining global allowance: {remaining_limit}")
            log.info(f"{'━'*55}")

            try:
                success, channel_forwarded = await t2t_forward_channel_files(conn, channel, remaining_limit)
            except Exception as e:
                log.error(f"  💥 Pipeline error: {e}")
                traceback.print_exc()
                success = False
                channel_forwarded = 0

            hourly_total_forwarded += channel_forwarded

            if success:
                log.info(f"  ✅ Channel {channel['title'] or channel['link']}: {channel_forwarded} files delivered to inbox")
            else:
                log.info("  ⏩ Channel deferred/failed.")

            log.info(f"  📊 Hourly total: {hourly_total_forwarded}/{MAX_FILES_PER_RUN}")

            if hourly_total_forwarded >= MAX_FILES_PER_RUN:
                log.info(f"  🛑 Global hourly limit reached: {MAX_FILES_PER_RUN}/{MAX_FILES_PER_RUN}")
                break

        log.info(
            f"  📊 Hourly run finished: {hourly_total_forwarded}/{MAX_FILES_PER_RUN} files "
            f"delivered to Private Inbox channels (auto-processed by FlimfyBox-Bot DB Queue)."
        )

        db_utils.close_db_connection(conn)

        wait_secs = _seconds_until_next_hour()
        next_hour = (datetime.now() + timedelta(seconds=wait_secs)).strftime("%H:%M:%S")
        log.info(f"  ⏰ Clock Sync: Next run in {wait_secs}s (at ~{next_hour}). Sleeping...")

        slept = 0
        while slept < wait_secs:
            if _shutdown_requested:
                log.info("  🛑 Shutdown during sleep. Exiting pipeline...")
                return
            if is_paused:
                await wait_for_resume()
                break
            chunk = min(30, wait_secs - slept)
            await asyncio.sleep(chunk)
            slept += chunk

# ── Safety Check ──
async def safety_check():
    me = await client.get_me()
    log.info(f"  📱 Account: {me.first_name} (@{me.username or 'N/A'})")
    log.info(f"  🆔 ID: {me.id}")
    if hasattr(me, 'restricted') and me.restricted:
        log.error("  🚫 ACCOUNT RESTRICTED!")
        return False
    log.info("  ✅ Account healthy")
    return True

# ── Promo Bot Logic — ⛔ COMPLETELY DISABLED ──
# Competitor channels report karke account restrict karwa rahe the.
# Promo system permanently band kar diya gaya hai.
# Agar future mein chahiye toh Git history se restore karo.


_lock_socket = None

def enforce_single_instance():
    global _lock_socket
    _lock_socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        _lock_socket.bind(("127.0.0.1", 45678))
        log.info("✅ Single instance lock acquired on port 45678.")
    except socket.error:
        log.error("🛑 Another instance of T2T Userbot is already running. Exiting...")
        sys.exit(0)

# ── Graceful Shutdown Handler (SIGTERM from Render redeploy) ──
def _setup_signal_handlers():
    """Register SIGTERM/SIGINT handlers for graceful shutdown on Render."""
    global _shutdown_requested
    def _handle_signal(signum, frame):
        global _shutdown_requested
        sig_name = signal.Signals(signum).name if hasattr(signal, 'Signals') else str(signum)
        log.info(f"🛑 Received {sig_name}. Requesting graceful shutdown...")
        _shutdown_requested = True
    
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    log.info("✅ Signal handlers registered (SIGTERM/SIGINT → graceful shutdown)")

# ── Entry Point ──
async def _verify_configured_inboxes():
    """Warm up Telethon entity cache and verify access to configured Private Inbox channels."""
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
    global client, _shutdown_requested
    if not SESSION_STRING:
        print("\n❌ USERBOT_SESSION not found in .env!")
        print("   Pehle QR login karo: python qr_login.py\n")
        sys.exit(1)
    if client is None:
        client = _build_telethon_client()

    enforce_single_instance()
    _setup_signal_handlers()
    log.info("🤖 Starting T2T Userbot Worker (Private Inbox Pipeline)...")

    log.info("⏳ Waiting 15s for old instance to shut down (Render redeploy safety)...")
    await asyncio.sleep(15)

    MAX_RETRIES = 5
    for attempt in range(1, MAX_RETRIES + 1):
        if _shutdown_requested:
            log.info("🛑 Shutdown requested before connect. Exiting...")
            return

        try:
            log.info(f"🔌 Connecting to Telegram... (Attempt {attempt}/{MAX_RETRIES})")
            await client.connect()

            if not await client.is_user_authorized():
                log.error("❌ Session expired ya invalid! Run: python qr_login.py")
                await client.disconnect()
                return

            healthy = await safety_check()
            if not healthy:
                await client.disconnect()
                return

            log.info("✅ Connected & authorized! Waiting 10s before starting pipeline...")
            await asyncio.sleep(10)
            register_commands()
            await _verify_configured_inboxes()

            conn = db_utils.get_db_connection()
            if conn:
                t2t_ensure_tables(conn)
                db_utils.close_db_connection(conn)

            log.info("  ⛔ Promo system is DISABLED. Only Private Inbox forwarding will run.")

            await t2t_run_pipeline()
            await client.disconnect()
            return  # Clean exit

        except AuthKeyDuplicatedError:
            log.error(f"🔑 AuthKeyDuplicatedError! Session used from 2 different IPs. (Attempt {attempt}/{MAX_RETRIES})")
            log.error("   This happens when old & new Render instances overlap.")
            try:
                await client.disconnect()
            except Exception:
                pass

            if attempt < MAX_RETRIES:
                wait_time = min(30 * (2 ** (attempt - 1)), 300)  # 30s, 60s, 120s, 240s, max 300s
                log.info(f"⏳ Waiting {wait_time}s before retry (old instance should be dead by then)...")
                await asyncio.sleep(wait_time)

                # Recreate client with fresh StringSession from same session string
                log.info("🔄 Recreating Telethon client with fresh session...")
                fresh_session = StringSession(SESSION_STRING)
                client = TelegramClient(fresh_session, API_ID, API_HASH,
                    device_model="Desktop", system_version="Windows 11", app_version="4.14.9")
            else:
                log.critical("💀 All retries exhausted! Session is permanently DEAD.")
                log.critical("💀 You MUST create a new session: python qr_login.py")
                log.critical("💀 Then update USERBOT_SESSION in Render environment variables.")
                return

        except ConnectionError as e:
            log.error(f"🔌 Connection error: {e} (Attempt {attempt}/{MAX_RETRIES})")
            try:
                await client.disconnect()
            except Exception:
                pass
            if attempt < MAX_RETRIES:
                wait_time = 30 * attempt
                log.info(f"⏳ Retrying in {wait_time}s...")
                await asyncio.sleep(wait_time)
            else:
                log.critical("💀 All connection retries exhausted!")
                return

        except Exception as e:
            log.error(f"💥 Unexpected error during startup: {e}")
            traceback.print_exc()
            try:
                await client.disconnect()
            except Exception:
                pass
            if attempt < MAX_RETRIES:
                wait_time = 30 * attempt
                log.info(f"⏳ Retrying in {wait_time}s...")
                await asyncio.sleep(wait_time)
            else:
                log.critical("💀 All retries exhausted due to unexpected errors!")
                return

if __name__ == "__main__":
    try:
        asyncio.run(start_t2t_worker())
    except KeyboardInterrupt:
        print("\n👋 T2T Userbot stopped.")
    except Exception as e:
        print(f"\n💀 T2T Userbot FATAL: {e}")
        traceback.print_exc()
