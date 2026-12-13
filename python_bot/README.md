# FlimfyBox 24/7 Proactive AI Media Team (₹0/Month Python Bot)

A zero-cost, multi-agent AI media team built strictly on the official Telegram Bot API (zero userbot/ban risk).

## Core Architecture
1. **Trend & News Scout (`scout.py` + `festivals.py`)**: Runs 24/7 every 2–3 hours scanning Google News RSS (Bollywood, Hollywood, OTT, Anime), YouTube official trailer RSS, TMDB free API, real today's IST festival calendar, and public Telegram channel previews (`t.me/s/<handle>`). Never queues fake or hardcoded news.
2. **Creative Director (`creative_director.py`)**: Uses Groq Free Tier (`llama-3.3-70b-versatile`) with automatic Gemini Free Tier fallback for natural Hinglish captions, movie debates, polls, and Boss PM ideas.
3. **Local Poster Studio (`poster_studio.py`)**: Builds 1080×1350 branded FlimfyBox posters locally using Python Pillow + TMDB/YouTube HD backdrops (no paid image API needed). Always sends via `sendPhoto` (never text-only), with polls attached right after as a reply.
4. **Boss PM Command & Instant Post Studio (`boss_studio.py`)**: Private command desk strictly for `TELEGRAM_ADMIN_ID`:
   - **Free-form text / funny / movie prompts**: Send anything like `"aaj Sunday pe koi mast funny Bollywood poll bana de"` or `"Pushpa 2 ka hype post likh"` -> bot crafts Hinglish post + FlimfyBox poster + poll preview.
   - **Exact Media / File Preservation**: Forward or send ANY photo, video, GIF, or file with a short instruction caption (e.g. `"ispe funny caption daal ke post kar"`) -> preserves your exact Telegram media `file_id` and generates a fresh Hinglish caption.
   - **Raw Pass-Through (`/raw`)**: Send `/raw <exact text>` or any media with `/raw` in the caption to post untouched without AI rewriting.
   - **1-Tap Preview & Target Buttons**: Every PM draft previews back to you first with `[📢 Post to Channel] [💬 Post to Group] [🔄 Rewrite Funnier] [❌ Cancel]`.
5. **24/7 Group Movie-Dost & Spam Shield (`community_dost.py` + `telegram_boss.py`)**: Listens to `TELEGRAM_GROUP_ID` for casual Hinglish cinema banter and deletes spam links locally at zero AI token cost.

## Important BotFather Setup (Required for 24/7 Group Monitoring)
1. Open `@BotFather` on Telegram and create your bot to get `TELEGRAM_BOT_TOKEN`.
2. **CRITICAL — Turn Group Privacy OFF** so Movie-Dost and the Spam Shield can read all messages in `TELEGRAM_GROUP_ID`:
   - Send `/setprivacy` to `@BotFather`
   - Select your FlimfyBox bot
   - Choose **`Disable`**
3. Add your bot as **Admin** in both your FlimfyBox Channel (`TELEGRAM_CHANNEL_ID`, with Post Messages permission) and FlimfyBox Group (`TELEGRAM_GROUP_ID`, with Delete Messages permission for spam removal).

## Quick Deploy (₹0/Month)
1. Copy `.env.example` to `.env` and fill in `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHANNEL_ID`, `TELEGRAM_GROUP_ID`, `TELEGRAM_ADMIN_ID`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `TMDB_API_KEY`, and `COMPETITOR_CHANNELS`.
2. Install & run locally or on Render / Koyeb / Oracle Cloud Free Tier:
   ```bash
   pip install -r requirements.txt
   python main.py
   ```

## Boss PM Commands (`TELEGRAM_ADMIN_ID` only)
- **Any text / idea** — Instant Hinglish post + Poster + Poll preview
- **Any photo / video / GIF / file + caption** — Preserve exact media + fresh Hinglish caption preview
- `/raw <text>` (or media with `/raw`) — Preview & post untouched without AI rewriting
- `/report` — Run full real live audit of your Channel, Group, Bot Account, Group Privacy & watched public channels
- `/status` — Verify 24/7 group monitor, watched `t.me/s/` channels, mode & pending count
- `/scout` — Run live RSS/YouTube/TMDB/`t.me/s/` scan and send poster draft to Admin PM
- `/brief` — Generate your Daily Boss Brief immediately
- `/mode` — View mode (default: **1-Tap Admin PM Approval**) or `/mode autopilot` to opt into Full Autopilot
