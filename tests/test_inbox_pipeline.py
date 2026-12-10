"""
Unit & end-to-end regression tests for the FlimfyBoxUserBot Private Inbox /
Storage Channel pipeline (`inbox_router.py`, `t2t_userbot.py`, `userbot.py`).

Runs without live Telegram credentials or PostgreSQL by stubbing `telethon`
and `db_utils` cleanly.
"""

from __future__ import annotations

import asyncio
import importlib
import os
import sys
import types
import unittest
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


# ── Lightweight Stubs for `telethon` and `db_utils` ──

class FakeDocumentAttributeFilename:
    def __init__(self, file_name: str):
        self.file_name = file_name


class FakeDocumentAttributeVideo:
    def __init__(self, duration: int = 3600):
        self.duration = duration


class FakeDocument:
    def __init__(
        self,
        doc_id: int,
        file_name: str,
        size: int = 250 * 1024 * 1024,
        mime_type: str = "video/x-matroska",
    ):
        self.id = doc_id
        self.size = size
        self.mime_type = mime_type
        self.attributes = [
            FakeDocumentAttributeFilename(file_name),
            FakeDocumentAttributeVideo(),
        ]


class FakeMessageMediaDocument:
    def __init__(self, document: FakeDocument):
        self.document = document


class FakeMessage:
    def __init__(self, msg_id: int, document: Optional[FakeDocument] = None, text: str = ""):
        self.id = msg_id
        self.media = FakeMessageMediaDocument(document) if document is not None else None
        self.text = text
        self.message = text


class FakeFloodWaitError(Exception):
    def __init__(self, seconds: int = 5):
        super().__init__(f"A wait of {seconds} seconds is required")
        self.seconds = seconds


class FakeChatWriteForbiddenError(Exception):
    pass


class FakeChatForwardsRestrictedError(Exception):
    pass


class FakeMessageNotModifiedError(Exception):
    pass


class FakeAuthKeyDuplicatedError(Exception):
    pass


def _install_stubs() -> None:
    if "telethon" not in sys.modules:
        telethon_mod = types.ModuleType("telethon")
        tl_mod = types.ModuleType("telethon.tl")
        tl_types_mod = types.ModuleType("telethon.tl.types")
        sessions_mod = types.ModuleType("telethon.sessions")
        errors_mod = types.ModuleType("telethon.errors")
        rpc_errors_mod = types.ModuleType("telethon.errors.rpcerrorlist")

        class _DummyClient:
            def __init__(self, *args, **kwargs):
                pass

            def on(self, *args, **kwargs):
                def decorator(fn):
                    return fn
                return decorator

        class _DummyEvents:
            class NewMessage:
                def __init__(self, *args, **kwargs):
                    pass

        class _DummyStringSession:
            def __init__(self, s=""):
                self.value = s

        errors_mod.FloodWaitError = FakeFloodWaitError
        errors_mod.MessageNotModifiedError = FakeMessageNotModifiedError
        rpc_errors_mod.AuthKeyDuplicatedError = FakeAuthKeyDuplicatedError

        tl_types_mod.DocumentAttributeFilename = FakeDocumentAttributeFilename
        tl_types_mod.DocumentAttributeVideo = FakeDocumentAttributeVideo
        tl_types_mod.MessageMediaDocument = FakeMessageMediaDocument

        sessions_mod.StringSession = _DummyStringSession

        telethon_mod.TelegramClient = _DummyClient
        telethon_mod.events = _DummyEvents
        telethon_mod.errors = errors_mod

        sys.modules["telethon"] = telethon_mod
        sys.modules["telethon.tl"] = tl_mod
        sys.modules["telethon.tl.types"] = tl_types_mod
        sys.modules["telethon.sessions"] = sessions_mod
        sys.modules["telethon.errors"] = errors_mod
        sys.modules["telethon.errors.rpcerrorlist"] = rpc_errors_mod

    if "db_utils" not in sys.modules:
        db_mod = types.ModuleType("db_utils")
        db_mod.get_db_connection = lambda: None
        db_mod.close_db_connection = lambda conn: None
        sys.modules["db_utils"] = db_mod


_install_stubs()

import inbox_router  # noqa: E402


@dataclass
class FakeEntity:
    id: int
    title: str = "Fake Channel"
    username: Optional[str] = None


@dataclass
class FakeDialog:
    id: int
    entity: FakeEntity


class FakeTelethonClient:
    """In-memory Telethon client stub recording all API calls."""

    def __init__(
        self,
        entities: Optional[Dict[Any, FakeEntity]] = None,
        dialogs: Optional[List[FakeDialog]] = None,
        messages_by_chat: Optional[Dict[int, List[FakeMessage]]] = None,
        send_file_side_effects: Optional[List[Any]] = None,
        forward_side_effects: Optional[List[Any]] = None,
        fail_first_get_entity: bool = False,
    ):
        self.entities = dict(entities or {})
        self.dialogs = list(dialogs or [])
        self.messages_by_chat = dict(messages_by_chat or {})
        self.send_file_side_effects = list(send_file_side_effects or [])
        self.forward_side_effects = list(forward_side_effects or [])
        self.fail_first_get_entity = fail_first_get_entity
        self._get_entity_calls = 0

        self.sent_files: List[Dict[str, Any]] = []
        self.forwarded_messages: List[Dict[str, Any]] = []
        self.sent_messages: List[Dict[str, Any]] = []
        self._next_msg_id = 9000

    async def get_entity(self, ref: Any) -> FakeEntity:
        self._get_entity_calls += 1
        if self.fail_first_get_entity and self._get_entity_calls == 1:
            raise ValueError(f"Could not find input entity for {ref}")
        if ref in self.entities:
            return self.entities[ref]
        raise ValueError(f"Entity not found: {ref}")

    async def iter_dialogs(self):
        for dialog in self.dialogs:
            yield dialog

    async def iter_messages(self, entity: Any, min_id: int = 0, reverse: bool = True, limit: Optional[int] = None):
        msgs = list(self.messages_by_chat.get(getattr(entity, "id", entity), []))
        msgs = [m for m in msgs if m.id > min_id]
        msgs.sort(key=lambda m: m.id, reverse=not reverse)
        if limit is not None:
            msgs = msgs[:limit]
        for m in msgs:
            yield m

    async def send_file(self, entity: Any, file: Any = None, caption: str = "", force_document: bool = False):
        self.sent_files.append(
            {
                "entity": entity,
                "file": file,
                "caption": caption,
                "force_document": force_document,
            }
        )
        if self.send_file_side_effects:
            effect = self.send_file_side_effects.pop(0)
            if isinstance(effect, BaseException):
                raise effect
            return effect
        self._next_msg_id += 1
        return FakeMessage(msg_id=self._next_msg_id, document=file, text=caption)

    async def forward_messages(self, entity: Any, message: Any):
        self.forwarded_messages.append({"entity": entity, "message": message})
        if self.forward_side_effects:
            effect = self.forward_side_effects.pop(0)
            if isinstance(effect, BaseException):
                raise effect
            return effect
        self._next_msg_id += 1
        return FakeMessage(msg_id=self._next_msg_id, text=getattr(message, "text", ""))

    async def send_message(self, entity: Any, message: str, **kwargs):
        self.sent_messages.append({"entity": entity, "message": message, "kwargs": kwargs})
        self._next_msg_id += 1
        return FakeMessage(msg_id=self._next_msg_id, text=message)


class FakeCursor:
    def __init__(self, conn: "FakeDBConnection"):
        self.conn = conn
        self._rows: List[Any] = []
        self.rowcount = 0

    def execute(self, sql: str, params: Any = None) -> None:
        normalized = " ".join(sql.split())
        self.conn.executed.append((normalized, params))
        self._rows = []
        self.rowcount = 0

        if "FROM t2t_forward_log" in normalized and "SELECT original_msg_id" in normalized:
            ch_id = params[0]
            self._rows = [
                (msg_id,)
                for (cid, msg_id), row in self.conn.forward_log.items()
                if cid == ch_id and row["status"] in ("forwarded", "needs_review", "awaiting_inbox")
            ]
        elif normalized.startswith("INSERT INTO t2t_forward_log"):
            # Supports both 8-param (with inbox fields) and simpler inserts
            ch_id = params[0]
            orig_msg_id = params[1]
            filename = params[2]
            file_size = params[3]
            status = params[4]
            inbox_chat_id = params[5] if len(params) > 5 else None
            inbox_message_id = params[6] if len(params) > 6 else None
            inbox_mode = params[7] if len(params) > 7 else None
            self.conn.forward_log[(ch_id, orig_msg_id)] = {
                "filename": filename,
                "file_size": file_size,
                "status": status,
                "inbox_chat_id": inbox_chat_id,
                "inbox_message_id": inbox_message_id,
                "inbox_mode": inbox_mode,
            }
            self.rowcount = 1
        elif "JOIN channel_ingest_queue" in normalized:
            matched = []
            for (ch_id, orig_msg_id), frow in self.conn.forward_log.items():
                if frow.get("status") != "awaiting_inbox":
                    continue
                key = (frow.get("inbox_chat_id"), frow.get("inbox_message_id"))
                if key in self.conn.ingest_queue:
                    matched.append((ch_id, orig_msg_id, self.conn.ingest_queue[key]))
            self._rows = matched
        elif normalized.startswith("UPDATE t2t_forward_log SET status ="):
            if "forwarded" in normalized:
                new_status = "forwarded"
            elif "needs_review" in normalized:
                new_status = "needs_review"
            else:
                new_status = "unknown"
            ch_id, orig_msg_id = params
            if (ch_id, orig_msg_id) in self.conn.forward_log:
                self.conn.forward_log[(ch_id, orig_msg_id)]["status"] = new_status
                self.rowcount = 1
        elif "FROM channel_ingest_queue GROUP BY state" in normalized:
            counts: Dict[str, int] = {}
            for state in self.conn.ingest_queue.values():
                counts[state] = counts.get(state, 0) + 1
            self._rows = list(counts.items())

    def fetchall(self) -> List[Any]:
        return list(self._rows)

    def fetchone(self) -> Any:
        return self._rows[0] if self._rows else None

    def close(self) -> None:
        pass


class FakeDBConnection:
    def __init__(self):
        self.executed: List[Any] = []
        self.forward_log: Dict[Any, Dict[str, Any]] = {}
        self.ingest_queue: Dict[Any, str] = {}
        self.commits = 0
        self.rollbacks = 0

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1


# ── Tests ──

class TestInboxRouter(unittest.TestCase):
    def setUp(self) -> None:
        inbox_router.clear_entity_cache()

    def test_normalize_channel_ref(self) -> None:
        self.assertEqual(inbox_router.normalize_channel_ref("-1006007836184"), -1006007836184)
        self.assertEqual(inbox_router.normalize_channel_ref(3132694424), -1003132694424)
        self.assertEqual(inbox_router.normalize_channel_ref("inbox:-1005766359869"), -1005766359869)
        self.assertEqual(inbox_router.normalize_channel_ref("@private_storage"), "@private_storage")
        self.assertEqual(inbox_router.normalize_channel_ref("https://t.me/my_inbox_chan"), "@my_inbox_chan")
        self.assertIsNone(inbox_router.normalize_channel_ref(""))
        self.assertIsNone(inbox_router.normalize_channel_ref(0))

    def test_channel_id_matches_bare_and_prefixed(self) -> None:
        self.assertTrue(inbox_router.channel_id_matches(3132694424, -1003132694424))
        self.assertTrue(inbox_router.channel_id_matches(-1003132694424, 3132694424))
        self.assertTrue(inbox_router.channel_id_matches(FakeEntity(id=6007836184), -1006007836184))
        self.assertFalse(inbox_router.channel_id_matches(1111111111, -1002222222222))

    def test_resolve_inbox_target_routes_legacy_bot_usernames(self) -> None:
        env = {
            "NORMAL_INBOX_CHANNEL_ID": "-1006007836184",
            "NORMAL_ARCHIVE_INBOX_CHANNEL_ID": "-1006999999999",
            "ADULT_INBOX_CHANNEL_ID": "-1005766359869",
        }

        # Legacy PM bot destination in DB -> automatically routes to NORMAL_INBOX_CHANNEL_ID
        t_normal = inbox_router.resolve_inbox_target(
            {"batch_mode": "normal", "publish_mode": "post", "forward_to": "FlimfyBoxMoviesBot"},
            env=env,
        )
        self.assertIsNotNone(t_normal)
        self.assertEqual(t_normal.chat_ref, -1006007836184)
        self.assertEqual(t_normal.mode, "normal")
        self.assertEqual(t_normal.publish_mode, "post")
        self.assertEqual(t_normal.source, "env_normal")

        # Silent/archive channel -> NORMAL_ARCHIVE_INBOX_CHANNEL_ID
        t_silent = inbox_router.resolve_inbox_target(
            {"batch_mode": "normal", "publish_mode": "silent", "forward_to": "@FlimfyBoxBot"},
            env=env,
        )
        self.assertIsNotNone(t_silent)
        self.assertEqual(t_silent.chat_ref, -1006999999999)
        self.assertEqual(t_silent.source, "env_normal_archive")

        # Silent fallback to normal when archive inbox unset
        t_silent_fallback = inbox_router.resolve_inbox_target(
            {"batch_mode": "normal", "publish_mode": "silent", "forward_to": "FlimfyBoxMoviesBot"},
            env={"NORMAL_INBOX_CHANNEL_ID": "-1006007836184"},
        )
        self.assertIsNotNone(t_silent_fallback)
        self.assertEqual(t_silent_fallback.chat_ref, -1006007836184)
        self.assertEqual(t_silent_fallback.source, "env_normal")

        # Adult / batch18 -> ADULT_INBOX_CHANNEL_ID even if forward_to still says @FlimfyBoxMoviesBot
        t_adult = inbox_router.resolve_inbox_target(
            {"batch_mode": "batch18", "forward_to": "@FlimfyBoxMoviesBot"},
            env=env,
        )
        self.assertIsNotNone(t_adult)
        self.assertEqual(t_adult.chat_ref, -1005766359869)
        self.assertEqual(t_adult.mode, "adult")
        self.assertEqual(t_adult.source, "env_adult")

        # Explicit numeric channel override in forward_to
        t_override = inbox_router.resolve_inbox_target(
            {"batch_mode": "normal", "forward_to": "-1007777777777"},
            env=env,
        )
        self.assertIsNotNone(t_override)
        self.assertEqual(t_override.chat_ref, -1007777777777)
        self.assertEqual(t_override.source, "channel_override")

    def test_resolve_telethon_channel_entity_dialog_warmup(self) -> None:
        inbox_entity = FakeEntity(id=6007836184, title="Normal Inbox")
        fake_client = FakeTelethonClient(
            entities={},
            dialogs=[FakeDialog(id=-1006007836184, entity=inbox_entity)],
            fail_first_get_entity=True,
        )
        resolved = asyncio.run(
            inbox_router.resolve_telethon_channel_entity(fake_client, -1006007836184)
        )
        self.assertIs(resolved, inbox_entity)

    def test_deliver_message_floodwait_retry_then_success(self) -> None:
        inbox_entity = FakeEntity(id=6007836184, title="Normal Inbox")
        doc = FakeDocument(101, "Dune.Part.Two.2024.1080p.mkv")
        src_msg = FakeMessage(55, document=doc, text="Dune Part Two 2024 1080p")
        fake_client = FakeTelethonClient(
            send_file_side_effects=[FakeFloodWaitError(2), FakeMessage(777, document=doc)]
        )
        sleeps: List[float] = []
        flood_callbacks: List[bool] = []

        async def fake_sleep(secs: float):
            sleeps.append(secs)

        async def on_flood():
            flood_callbacks.append(True)

        res = asyncio.run(
            inbox_router.deliver_message_to_inbox(
                fake_client,
                inbox_entity,
                src_msg,
                sleep_fn=fake_sleep,
                on_flood_wait=on_flood,
            )
        )
        self.assertTrue(res.ok)
        self.assertEqual(res.status, "forwarded")
        self.assertEqual(res.message_id, 777)
        self.assertEqual(len(fake_client.sent_files), 2)
        self.assertEqual(len(sleeps), 1)
        self.assertEqual(len(flood_callbacks), 1)

    def test_deliver_message_timeout_does_not_duplicate(self) -> None:
        inbox_entity = FakeEntity(id=6007836184, title="Normal Inbox")
        doc = FakeDocument(102, "Ambiguous.2025.1080p.mkv")
        src_msg = FakeMessage(56, document=doc, text="Ambiguous")
        fake_client = FakeTelethonClient(send_file_side_effects=[asyncio.TimeoutError("rpc timeout")])

        res = asyncio.run(
            inbox_router.deliver_message_to_inbox(fake_client, inbox_entity, src_msg)
        )
        self.assertFalse(res.ok)
        self.assertEqual(res.status, "needs_review")
        self.assertEqual(len(fake_client.sent_files), 1)

    def test_deliver_message_permission_error_is_permanent(self) -> None:
        inbox_entity = FakeEntity(id=6007836184, title="Normal Inbox")
        doc = FakeDocument(103, "Blocked.2025.1080p.mkv")
        src_msg = FakeMessage(57, document=doc, text="Blocked")
        fake_client = FakeTelethonClient(
            send_file_side_effects=[FakeChatWriteForbiddenError("CHAT_WRITE_FORBIDDEN")]
        )

        res = asyncio.run(
            inbox_router.deliver_message_to_inbox(fake_client, inbox_entity, src_msg)
        )
        self.assertFalse(res.ok)
        self.assertEqual(res.status, "permanent_error")
        self.assertEqual(len(fake_client.sent_files), 1)

    def test_deliver_message_forward_fallback_on_protected_content(self) -> None:
        inbox_entity = FakeEntity(id=6007836184, title="Normal Inbox")
        doc = FakeDocument(104, "Protected.2025.1080p.mkv")
        src_msg = FakeMessage(58, document=doc, text="Protected caption")
        fake_client = FakeTelethonClient(
            forward_side_effects=[FakeChatForwardsRestrictedError("Chat forwards restricted")]
        )

        res = asyncio.run(
            inbox_router.deliver_message_to_inbox(
                fake_client,
                inbox_entity,
                src_msg,
                delivery_method="forward",
            )
        )
        self.assertTrue(res.ok)
        self.assertEqual(res.status, "forwarded")
        self.assertEqual(len(fake_client.forwarded_messages), 1)
        self.assertEqual(len(fake_client.sent_files), 1)
        self.assertEqual(fake_client.sent_files[0]["caption"], "Protected caption")

    def test_reconcile_inbox_forward_log(self) -> None:
        conn = FakeDBConnection()
        conn.forward_log[(1, 10)] = {
            "status": "awaiting_inbox",
            "inbox_chat_id": -1006007836184,
            "inbox_message_id": 9001,
        }
        conn.forward_log[(1, 11)] = {
            "status": "awaiting_inbox",
            "inbox_chat_id": -1006007836184,
            "inbox_message_id": 9002,
        }
        conn.ingest_queue[(-1006007836184, 9001)] = "completed"
        conn.ingest_queue[(-1006007836184, 9002)] = "dead_letter"

        stats = inbox_router.reconcile_inbox_forward_log(conn)
        self.assertEqual(stats, {"checked": 2, "confirmed": 1, "dead_letter": 1})
        self.assertEqual(conn.forward_log[(1, 10)]["status"], "forwarded")
        self.assertEqual(conn.forward_log[(1, 11)]["status"], "needs_review")


class TestEndToEndUserbotWorkers(unittest.TestCase):
    def setUp(self) -> None:
        inbox_router.clear_entity_cache()
        self._old_env = dict(os.environ)
        os.environ["NORMAL_INBOX_CHANNEL_ID"] = "-1006007836184"
        os.environ["NORMAL_ARCHIVE_INBOX_CHANNEL_ID"] = "-1006999999999"
        os.environ["ADULT_INBOX_CHANNEL_ID"] = "-1005766359869"
        os.environ["INBOX_FILE_DELAY_MIN"] = "0"
        os.environ["INBOX_FILE_DELAY_MAX"] = "0"
        os.environ["INBOX_BATCH_PAUSE_MIN"] = "0"
        os.environ["INBOX_BATCH_PAUSE_MAX"] = "0"
        os.environ["USERBOT_SESSION"] = ""

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._old_env)

    def _build_fixture(self):
        source_entity = FakeEntity(id=3132694424, title="Shizuka Movies MRK")
        normal_inbox = FakeEntity(id=6007836184, title="Normal Inbox")
        archive_inbox = FakeEntity(id=6999999999, title="Archive Inbox")
        adult_inbox = FakeEntity(id=5766359869, title="Adult Inbox")

        msg1 = FakeMessage(
            5311,
            document=FakeDocument(1, "Kalki.2898.AD.2024.1080p.WEB-DL.mkv", 1_500_000_000),
            text="Kalki 2898 AD (2024) 1080p Hindi",
        )
        msg2 = FakeMessage(
            5312,
            document=FakeDocument(2, "Promo.Trailer.2024.mp4", 30_000_000),
            text="Official Trailer",
        )
        msg3 = FakeMessage(
            5313,
            document=FakeDocument(3, "Stree.2.2024.720p.mkv", 900_000_000),
            text="Stree 2 (2024) 720p",
        )

        fake_client = FakeTelethonClient(
            entities={
                -1003132694424: source_entity,
                3132694424: source_entity,
                -1006007836184: normal_inbox,
                -1006999999999: archive_inbox,
                -1005766359869: adult_inbox,
            },
            dialogs=[
                FakeDialog(id=-1003132694424, entity=source_entity),
                FakeDialog(id=-1006007836184, entity=normal_inbox),
                FakeDialog(id=-1006999999999, entity=archive_inbox),
                FakeDialog(id=-1005766359869, entity=adult_inbox),
            ],
            messages_by_chat={3132694424: [msg1, msg2, msg3]},
        )
        return fake_client, normal_inbox, archive_inbox, adult_inbox

    def test_t2t_userbot_delivers_directly_to_private_inbox_without_superbatch(self) -> None:
        import t2t_userbot
        importlib.reload(t2t_userbot)

        fake_client, normal_inbox, archive_inbox, adult_inbox = self._build_fixture()
        t2t_userbot.client = fake_client
        t2t_userbot.FILE_DELAY_MIN = 0
        t2t_userbot.FILE_DELAY_MAX = 0
        t2t_userbot.BATCH_PAUSE_MIN = 0
        t2t_userbot.BATCH_PAUSE_MAX = 0

        conn = FakeDBConnection()
        channel_data = {
            "id": 42,
            "link": "https://t.me/+fakeinvite",
            "channel_id": 3132694424,
            "title": "Shizuka Movies MRK",
            "last_msg_id": 5310,
            "forwarded": 1232,
            "forward_to": "FlimfyBoxMoviesBot",  # Legacy bot username in DB
            "batch_mode": "normal",
            "publish_mode": "post",
        }

        ok, forwarded = asyncio.run(
            t2t_userbot.t2t_forward_channel_files(conn, channel_data, remaining_limit=50)
        )

        self.assertTrue(ok)
        self.assertEqual(forwarded, 2)  # Promo trailer skipped; 2 real movies delivered
        self.assertEqual(len(fake_client.sent_messages), 0)  # ZERO /superbatch, /superdone, /batch18, /done18
        self.assertEqual(len(fake_client.sent_files), 2)
        self.assertTrue(all(call["entity"] is normal_inbox for call in fake_client.sent_files))
        self.assertEqual(fake_client.sent_files[0]["caption"], "Kalki 2898 AD (2024) 1080p Hindi")
        self.assertEqual(conn.forward_log[(42, 5311)]["inbox_chat_id"], -1006007836184)
        self.assertEqual(conn.forward_log[(42, 5311)]["inbox_mode"], "normal")
        self.assertEqual(conn.forward_log[(42, 5311)]["status"], "forwarded")

        # Verify silent channel routes to archive inbox
        fake_client.sent_files.clear()
        conn2 = FakeDBConnection()
        silent_channel = dict(channel_data, id=43, publish_mode="silent")
        ok_silent, forwarded_silent = asyncio.run(
            t2t_userbot.t2t_forward_channel_files(conn2, silent_channel, remaining_limit=50)
        )
        self.assertTrue(ok_silent)
        self.assertEqual(forwarded_silent, 2)
        self.assertEqual(len(fake_client.sent_messages), 0)
        self.assertTrue(all(call["entity"] is archive_inbox for call in fake_client.sent_files))

        # Verify batch18 routes to adult inbox with zero PM commands
        fake_client.sent_files.clear()
        conn3 = FakeDBConnection()
        adult_channel = dict(channel_data, id=44, batch_mode="batch18")
        ok_adult, forwarded_adult = asyncio.run(
            t2t_userbot.t2t_forward_channel_files(conn3, adult_channel, remaining_limit=50)
        )
        self.assertTrue(ok_adult)
        self.assertEqual(forwarded_adult, 2)
        self.assertEqual(len(fake_client.sent_messages), 0)
        self.assertTrue(all(call["entity"] is adult_inbox for call in fake_client.sent_files))
        self.assertEqual(conn3.forward_log[(44, 5311)]["inbox_chat_id"], -1005766359869)
        self.assertEqual(conn3.forward_log[(44, 5311)]["inbox_mode"], "adult")

    def test_userbot_py_delivers_directly_to_private_inbox_without_superbatch(self) -> None:
        import userbot
        importlib.reload(userbot)

        fake_client, normal_inbox, _, _ = self._build_fixture()
        userbot.client = fake_client
        userbot.FILE_DELAY_MIN = 0
        userbot.FILE_DELAY_MAX = 0
        userbot.BATCH_PAUSE_MIN = 0
        userbot.BATCH_PAUSE_MAX = 0

        conn = FakeDBConnection()
        channel_data = {
            "id": 99,
            "link": "https://t.me/+fakeinvite",
            "channel_id": 3132694424,
            "title": "Shizuka Movies MRK",
            "last_msg_id": 5310,
            "forwarded": 0,
            "forward_to": "@FlimfyBoxMoviesBot",
            "batch_mode": "normal",
            "publish_mode": "post",
        }

        fake_client.messages_by_chat[3132694424].append(FakeMessage(5314, document=None, text="Just a channel announcement"))

        forwarded = asyncio.run(
            userbot.t2t_forward_channel_files(conn, channel_data, budget=50)
        )

        self.assertEqual(forwarded, 3)
        self.assertEqual(len(fake_client.sent_messages), 0)
        self.assertEqual(len(fake_client.sent_files), 3)
        self.assertTrue(all(call["entity"] is normal_inbox for call in fake_client.sent_files))
        self.assertEqual(conn.forward_log[(99, 5311)]["inbox_chat_id"], -1006007836184)
        self.assertEqual(conn.forward_log[(99, 5311)]["status"], "forwarded")


if __name__ == "__main__":
    unittest.main()
