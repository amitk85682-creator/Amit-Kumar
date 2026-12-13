"""FlimfyBox 24/7 Zero-Cost Proactive AI Media Team — Entrypoint."""
from __future__ import annotations

import datetime
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytz
from dotenv import load_dotenv
from telegram.ext import Application, CallbackQueryHandler, CommandHandler, MessageHandler, filters

from boss_studio import (
    cmd_raw_post,
    handle_boss_pm_media,
    handle_boss_pm_text,
    handle_boss_studio_callback,
)
from telegram_boss import (
    cmd_brief,
    cmd_mode,
    cmd_report,
    cmd_scout,
    cmd_status,
    cmd_watch,
    daily_boss_brief_job,
    handle_boss_callback,
    handle_group_message,
    scout_and_dispatch_job,
)


def start_health_server() -> None:
    """Tiny HTTP health check so Render/Koyeb free tiers keep the 24/7 worker alive."""
    port = int(os.getenv("PORT", "8080"))

    class HealthHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"FlimfyBox AI Media Team OK")

        def log_message(self, format, *args):
            return

    server = HTTPServer(("0.0.0.0", port), HealthHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


def main() -> None:
    load_dotenv()
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("Set TELEGRAM_BOT_TOKEN in your .env file (from @BotFather).")

    start_health_server()
    app = Application.builder().token(token).build()

    # 1. Boss Admin Commands (PM only, verified against TELEGRAM_ADMIN_ID)
    app.add_handler(CommandHandler("status", cmd_status))
    app.add_handler(CommandHandler("report", cmd_report))
    app.add_handler(CommandHandler("watch", cmd_watch))
    app.add_handler(CommandHandler("mode", cmd_mode))
    app.add_handler(CommandHandler("brief", cmd_brief))
    app.add_handler(CommandHandler("scout", cmd_scout))
    app.add_handler(CommandHandler("raw", cmd_raw_post))

    # 2. Inline Button Callbacks (Boss PM Studio + Live Scout 1-Tap Approval)
    app.add_handler(CallbackQueryHandler(handle_boss_studio_callback, pattern=r"^boss_post:"))
    app.add_handler(CallbackQueryHandler(handle_boss_callback, pattern=r"^(approve|regen|skip):"))

    # 3. Boss PM Instant Post Studio (Free-form text prompts + Photo/Video/GIF/Document preservation)
    app.add_handler(
        MessageHandler(
            filters.ChatType.PRIVATE & (filters.PHOTO | filters.VIDEO | filters.ANIMATION | filters.Document.ALL),
            handle_boss_pm_media,
        )
    )
    app.add_handler(
        MessageHandler(
            filters.ChatType.PRIVATE & filters.TEXT & ~filters.COMMAND,
            handle_boss_pm_text,
        )
    )

    # 4. 24/7 Group Movie-Dost & Zero-Cost Spam Filter (TELEGRAM_GROUP_ID)
    # NOTE: Turn Group Privacy OFF in @BotFather (/setprivacy -> Disable) so the bot sees all group messages!
    app.add_handler(
        MessageHandler(filters.TEXT & ~filters.COMMAND & filters.ChatType.GROUPS, handle_group_message)
    )

    # 5. 24/7 Proactive Background Jobs (Public t.me/s/ Channels + RSS + YouTube + TMDB + IST Calendar)
    interval_hours = max(1, int(os.getenv("SCOUT_INTERVAL_HOURS", "2")))
    app.job_queue.run_repeating(scout_and_dispatch_job, interval=interval_hours * 3600, first=20)

    ist = pytz.timezone(os.getenv("TIMEZONE", "Asia/Kolkata"))
    app.job_queue.run_daily(daily_boss_brief_job, time=datetime.time(hour=9, minute=0, tzinfo=ist))

    print(
        f"FlimfyBox 24/7 AI Media Team online!\n"
        f"  - Admin PM Studio: TELEGRAM_ADMIN_ID={os.getenv('TELEGRAM_ADMIN_ID', 'unset')}\n"
        f"  - Target Channel:  TELEGRAM_CHANNEL_ID={os.getenv('TELEGRAM_CHANNEL_ID', 'unset')}\n"
        f"  - Group Monitor:   TELEGRAM_GROUP_ID={os.getenv('TELEGRAM_GROUP_ID', 'unset')} (ensure @BotFather Group Privacy is OFF)\n"
        f"  - 24/7 Scout Job:  Every {interval_hours}h (RSS + YouTube + TMDB + t.me/s/ + IST Calendar)\n"
        f"  - Daily Boss Brief: 09:00 IST"
    )
    app.run_polling(drop_pending_updates=True)


if __name__ == "__main__":
    main()
