"""Agent 2A: Creative Director (Groq Free Tier Llama 3.3 70B + Gemini Free Tier Fallback)."""
from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass

import httpx
from google import genai
from google.genai import types

from scout import ScoutSignal


EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]")

SYSTEM_PROMPT = """You are the real Indian admin running the FlimfyBox Telegram movie channel on your phone.
Your audience scrolls FAST on Telegram and hates reading long paragraphs. Keep everything super simple, easy Hinglish.

STRICT CAPTION RULES (ZERO AI SLOP):
- Write ONLY 1 to 2 ultra-short lines (HARD CAP: 12 to 22 words total).
- Simple everyday Hinglish anyone can read in 2 seconds.
- STRICTLY FORBIDDEN:
  * NO essays or 3+ line paragraphs
  * NO cheesy AI intros like "Bhai log,", "Dosto,", "Marvel fans ke liye...", "asli festival", "goosebumps pakke hain", "next level"
  * NO em-dashes (—), NO markdown (*bold*, **bold**, bullets), NO forced "Tumhari wild theory kya hai?"
  * Max 1 emoji in the whole caption (or 0)

STRICT REAL HUMAN POLL RULES (KILL AI POLLS):
- poll_question MUST be super short & blunt (3 to 8 simple words):
  * Good: "Theatre jaoge ya OTT?", "Trailer kaisa laga?", "Hit hogi ya flop?", "First day dekhoge?"
  * Bad: "Avengers: Doomsday mein sabse zyada kis cheez ka wait hai?"
- poll_options MUST be ONLY 2 or 3 ultra-short plain-text choices (1 to 4 words each, ZERO emojis on options):
  * Good: ["First day theatre", "OTT pe dekhunga", "Skip"] or ["Bawaal tha", "Average hai", "Nahi dekha"]
  * FORBIDDEN: Putting emojis at the end of every option or writing generic AI lines like "Russo Brothers ka magic".

When the source is another public Telegram channel, NEVER copy-paste or mention their handle — rewrite the core news cleanly in 1-2 short original lines.
Always return valid JSON matching this schema:
{
  "headline": "Short punchy 3-6 word poster headline",
  "kicker": "1-2 word label like TRAILER DROP, NEW UPDATE, OTT DROP",
  "caption": "Ultra-short 1-2 line simple Hinglish caption (12-22 words max)",
  "poll_question": "Short blunt 3-8 word Hinglish question or empty string",
  "poll_options": ["Plain option 1", "Plain option 2", "Plain option 3"],
  "poster_theme": "hype | festival | premiere | ott"
}"""


@dataclass
class ContentDraft:
    headline: str
    kicker: str
    caption: str
    poll_question: str
    poll_options: list[str]
    poster_theme: str
    engine_used: str


def _humanize_channel_caption(raw: str) -> str:
    text = str(raw or "").strip().strip('"\'“”').strip()
    if not text:
        return ""
    text = re.sub(r"\*\*(.*?)\*\*", r"\1", text)
    text = re.sub(r"\*(.*?)\*", r"\1", text)
    text = re.sub(r"__(.*?)__", r"\1", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"^#+\s*", "", text, flags=re.M)
    text = re.sub(r"^\s*[-•*]\s+", "", text, flags=re.M)
    text = re.sub(r"\s*[—–]\s*", ", ", text)
    text = re.sub(r"^(?:bhai\s+log|dosto|friends|guys|hello\s+friends|hey\s+guys)\s*[,!:-]\s*", "", text, flags=re.I)

    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()][:2]
    text = "\n".join(lines)

    seen_emojis = 0

    def _keep_one(match: re.Match[str]) -> str:
        nonlocal seen_emojis
        seen_emojis += 1
        return match.group(0) if seen_emojis <= 1 else ""

    text = EMOJI_RE.sub(_keep_one, text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"\s+([,!?])", r"\1", text).strip()

    words = text.split()
    if len(words) > 24:
        sliced = " ".join(words[:22])
        last_stop = max(sliced.rfind("."), sliced.rfind("!"), sliced.rfind("?"))
        text = sliced[: last_stop + 1].strip() if last_stop >= 35 else sliced.rstrip(",;: ").strip()
    return text


def _humanize_poll_question(raw: str) -> str:
    q = str(raw or "").strip().strip('"\'“”')
    q = re.sub(r"\*\*(.*?)\*\*", r"\1", q)
    q = re.sub(r"\*(.*?)\*", r"\1", q)
    q = re.sub(r"\s*[—–]\s*", ", ", q)
    q = EMOJI_RE.sub("", q)
    q = re.sub(r"\s+", " ", q).strip()
    if len(q) > 68:
        q = q[:64].rstrip("?,;: ").strip() + "?"
    return q


def _humanize_poll_options(raw_options: object) -> list[str]:
    if not isinstance(raw_options, list):
        return []
    cleaned: list[str] = []
    for opt in raw_options:
        s = EMOJI_RE.sub("", str(opt or ""))
        s = re.sub(r"[*_`~]", "", s)
        s = re.sub(r"\s*[—–]\s*", " ", s)
        s = re.sub(r"\s+", " ", s).strip()[:28]
        if len(s) >= 2 and s not in cleaned:
            cleaned.append(s)
        if len(cleaned) >= 3:
            break
    return cleaned


GROQ_MODEL_CANDIDATES = [
    "openai/gpt-oss-120b",
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-20b",
    "llama-3.3-70b-versatile",
]


async def _call_groq(prompt: str, system_prompt: str = SYSTEM_PROMPT, json_mode: bool = True) -> tuple[str, str]:
    api_key = os.getenv("GROQ_API_KEY", "").strip().strip("'\"")
    if not api_key:
        raise RuntimeError("GROQ_API_KEY not configured")
    custom_model = os.getenv("GROQ_MODEL", "").strip()
    models = [m for m in dict.fromkeys([custom_model, *GROQ_MODEL_CANDIDATES]) if m]
    last_err: Exception | None = None

    async with httpx.AsyncClient(timeout=25.0) as client:
        for model in models:
            try:
                payload: dict[str, Any] = {
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": prompt},
                    ],
                    "temperature": 0.75,
                    "max_tokens": 900 if json_mode else 320,
                }
                if model.startswith("openai/gpt-oss"):
                    payload["reasoning_effort"] = "low"
                if json_mode:
                    payload["response_format"] = {"type": "json_object"}
                resp = await client.post(
                    "https://api.groq.com/openai/v1/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                    json=payload,
                )
                resp.raise_for_status()
                raw = resp.json()["choices"][0]["message"].get("content") or ""
                cleaned = re.sub(r"<think>[\s\S]*?</think>", "", raw, flags=re.I).strip()
                if cleaned:
                    return cleaned, model
            except Exception as err:
                last_err = err
                continue
    raise RuntimeError(f"Groq models failed: {last_err}")


async def _call_gemini(prompt: str, system_prompt: str = SYSTEM_PROMPT, json_mode: bool = True) -> str:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY not configured")
    client = genai.Client(api_key=api_key)
    config = types.GenerateContentConfig(
        system_instruction=system_prompt,
        response_mime_type="application/json" if json_mode else "text/plain",
    )
    resp = client.models.generate_content(
        model="gemini-2.5-flash",
        contents=prompt,
        config=config,
    )
    return resp.text or ""


async def generate_with_fallback(
    prompt: str, system_prompt: str = SYSTEM_PROMPT, json_mode: bool = True
) -> tuple[str, str]:
    """Tries Groq Free Tier first, then seamlessly falls back to Gemini Free Tier."""
    try:
        text, model = await _call_groq(prompt, system_prompt=system_prompt, json_mode=json_mode)
        return text, f"Groq ({model})"
    except Exception:
        text = await _call_gemini(prompt, system_prompt=system_prompt, json_mode=json_mode)
        return text, "Gemini Free Tier"


def _parse_draft_json(raw_json: str, fallback_title: str, engine: str) -> ContentDraft:
    data = json.loads(raw_json)
    options = _humanize_poll_options(data.get("poll_options"))
    theme = str(data.get("poster_theme", "hype")).strip().lower()
    if theme not in ("hype", "festival", "premiere", "ott"):
        theme = "hype"
    headline = re.sub(r"\s*[—–]\s*", " ", str(data.get("headline", fallback_title))).strip()[:56]
    kicker = EMOJI_RE.sub("", str(data.get("kicker", "NEW UPDATE"))).strip()[:24]
    return ContentDraft(
        headline=headline,
        kicker=kicker or "NEW UPDATE",
        caption=_humanize_channel_caption(str(data.get("caption", ""))),
        poll_question=_humanize_poll_question(str(data.get("poll_question", ""))),
        poll_options=options,
        poster_theme=theme,
        engine_used=engine,
    )


async def create_draft_from_signal(signal: ScoutSignal, post_angle: str = "") -> ContentDraft:
    stage_note = {
        "pre_hype": "HYPE: 1-2 ultra-short simple lines about this upcoming drop + blunt 2-3 option poll (e.g. Theatre jaoge ya OTT?).",
        "post_release": "FRESH DROP: 1-2 ultra-short simple lines on what just dropped + blunt 2-3 option poll (e.g. Kaisa laga?).",
        "festival": "FESTIVAL: 1-2 warm simple lines wishing everyone + quick 2-3 option movie poll.",
        "standard": "QUICK UPDATE: 1-2 crisp simple Hinglish lines (max 20 words) + blunt 2-3 option plain poll.",
    }.get(signal.hype_stage, "Write an ultra-short 1-2 line simple Hinglish post.")

    user_prompt = (
        f"Brand: {os.getenv('BRAND_NAME', 'FlimfyBox')}\n"
        f"Source: {signal.source} ({signal.category})\n"
        f"Title: {signal.title}\n"
        f"Context: {signal.summary}\n"
        f"Direction: {stage_note}\n"
        f"{f'Extra Boss Note: {post_angle}' if post_angle else ''}"
    )

    raw_json, engine = await generate_with_fallback(user_prompt, json_mode=True)
    return _parse_draft_json(raw_json, signal.title, engine)


async def create_draft_from_boss_prompt(
    boss_prompt: str,
    funnier: bool = False,
    previous_caption: str = "",
) -> ContentDraft:
    """Turns ANY free-form Boss PM prompt into an ultra-short human Hinglish post + blunt poll."""
    tone_boost = (
        "REWRITE FUNNIER & SHORTER: 1-2 punchy casual desi lines max (under 20 words). "
        f"Do NOT repeat: {previous_caption[:160]}"
        if funnier
        else "Keep it ultra-short (1-2 simple lines, max 20 words), real desi Telegram admin tone, zero fluff."
    )
    user_prompt = (
        f"Brand: {os.getenv('BRAND_NAME', 'FlimfyBox')}\n"
        f"Direct Boss Request in PM: {boss_prompt}\n"
        f"Creative Direction: {tone_boost}\n"
        "Include a blunt 3-8 word poll_question and 2-3 short plain-text poll_options (ZERO emojis in options)."
    )
    raw_json, engine = await generate_with_fallback(user_prompt, json_mode=True)
    return _parse_draft_json(raw_json, boss_prompt[:56], engine)


async def create_caption_for_boss_media(
    instruction: str,
    media_type: str,
    filename: str = "",
    funnier: bool = False,
    previous_caption: str = "",
) -> ContentDraft:
    """Generates a short 1-2 line Hinglish caption (+ optional blunt poll) for Boss-forwarded media."""
    tone_boost = (
        "REWRITE FUNNIER & SHORTER: 1-2 crisp funny lines max (under 20 words). "
        f"Avoid repeating: {previous_caption[:160]}"
        if funnier
        else "Write an ultra-short 1-2 line simple Hinglish caption (max 20 words) that Telegram users read instantly."
    )
    user_prompt = (
        f"Brand: {os.getenv('BRAND_NAME', 'FlimfyBox')}\n"
        f"Attached Media Type: {media_type}"
        f"{f' (File: {filename})' if filename else ''}\n"
        f"Boss Caption / Instruction: {instruction or 'Write a short punchy 1-2 line Hinglish caption for this media.'}\n"
        f"Creative Direction: {tone_boost}\n"
        "Include a short 2-3 option plain-text poll (no emojis) only if the Boss asked for a poll or debate."
    )
    raw_json, engine = await generate_with_fallback(user_prompt, json_mode=True)
    return _parse_draft_json(raw_json, instruction[:56] or "FlimfyBox Drop", engine)


async def create_caption_for_db_movie(
    movie: dict[str, str],
    boss_instruction: str = "",
    funnier: bool = False,
    previous_caption: str = "",
) -> ContentDraft:
    """Writes a punchy, raw human Hinglish hype caption for a verified FlimfyBox DB movie/series."""
    meta_parts = [
        f"Title: {movie.get('title', '')}",
        f"Year: {movie.get('year')}" if movie.get("year") else "",
        f"Rating: {movie.get('rating')}" if movie.get("rating") else "",
        f"Genre: {movie.get('genre')}" if movie.get("genre") else "",
        f"Language: {movie.get('language')}" if movie.get("language") else "",
        f"Plot hint: {movie.get('overview')}" if movie.get("overview") else "",
    ]
    meta_text = "\n".join(p for p in meta_parts if p)
    tone = (
        f"REWRITE FRESHER & PUNCHIER (do NOT repeat: {previous_caption[:160]})."
        if funnier
        else "Write a punchy, real-human Hinglish hype post so fans immediately tap the Download button below."
    )
    user_prompt = (
        f"Brand: {os.getenv('BRAND_NAME', 'FlimfyBox')}\n"
        f"VERIFIED AVAILABLE IN FLIMFYBOX DB:\n{meta_text}\n"
        f"Boss Instruction: {boss_instruction or 'Is movie ki mast post bana do.'}\n"
        f"Direction: {tone}\n"
        "Caption MUST be ultra-short (1-2 crisp simple Hinglish lines, max 22 words, max 1 emoji, zero AI fluff, NO raw URLs — the Download button attaches right below).\n"
        "Leave poll_question empty string and poll_options empty list unless Boss explicitly asked for a poll."
    )
    raw_json, engine = await generate_with_fallback(user_prompt, json_mode=True)
    draft = _parse_draft_json(raw_json, movie.get("title", "FlimfyBox Drop"), engine)
    if "poll" not in (boss_instruction or "").lower():
        draft.poll_question = ""
        draft.poll_options = []
    return draft


async def create_daily_boss_brief(signals: list[ScoutSignal], queued_count: int, mode: str) -> str:
    top_titles = "\n".join(f"- [{s.category}] {s.title}" for s in signals[:8])
    prompt = (
        f"Write a short, punchy 5-bullet Morning Boss Brief in casual Hinglish for the FlimfyBox founder.\n"
        f"Current Mode: {mode}. Pending drafts in queue: {queued_count}.\n"
        f"Top live signals scouted today:\n{top_titles}\n"
        "Include: today's biggest hype opportunity, recommended posting times (IST), and 1 fun group engagement idea."
    )
    text, _ = await generate_with_fallback(
        prompt,
        system_prompt="You are the Chief Editor of FlimfyBox reporting concisely to the channel Boss in Hinglish.",
        json_mode=False,
    )
    return text.strip()
