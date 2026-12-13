"""Indian Festival & Cinema Calendar for FlimfyBox (IST)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
import pytz


@dataclass(frozen=True)
class CalendarEvent:
    name: str
    date_str: str
    theme: str
    vibe: str
    post_angle: str


# Curated Indian festivals & major entertainment moments (2025-2027)
FESTIVAL_CALENDAR: list[CalendarEvent] = [
    CalendarEvent("New Year", "01-01", "festive", "Fresh watchlist energy", "2027 ki most awaited Bollywood & Hollywood movies list + poll"),
    CalendarEvent("Republic Day", "01-26", "patriotic", "Deshbhakti cinema tribute", "Top patriotic Indian movies to binge today + FlimfyBox tribute poster"),
    CalendarEvent("Valentine's Day", "02-14", "romance", "Rom-com & heartbreak jokes", "Singles vs Couples watchlist — funny Hinglish movie debate"),
    CalendarEvent("Holi", "03-04", "festive", "Colorful Bollywood banger", "Rang barse cinema special — iconic Holi movie scenes + wishes"),
    CalendarEvent("Eid-ul-Fitr", "03-20", "festive", "Eid blockbuster release buzz", "Eid Mubarak + iconic Eid box-office releases poll"),
    CalendarEvent("Independence Day", "08-15", "patriotic", "August 15 box office clash", "15 August release review + classic patriotic cinema shoutout"),
    CalendarEvent("Raksha Bandhan", "08-28", "festive", "Sibling banter & movies", "Best sibling duos in Bollywood/OTT + funny sibling watchlist"),
    CalendarEvent("Ganesh Chaturthi", "09-14", "festive", "Mumbai cinema festive energy", "Ganpati Bappa Morya — iconic Mumbai cinema moments"),
    CalendarEvent("Dussehra", "10-20", "festive", "Epic villain vs hero", "Greatest villains in Indian & Hollywood cinema poll"),
    CalendarEvent("Diwali", "11-08", "festive", "Mega Diwali crackers & cinema", "Happy Diwali FlimfyBox family — Diwali box-office dhamaka & family movie picks"),
    CalendarEvent("Christmas", "12-25", "festive", "Cozy winter binge & year-end", "Christmas + Year-End cinema special — best films of the year poll"),
]


def get_today_ist() -> datetime:
    return datetime.now(pytz.timezone("Asia/Kolkata"))


def check_today_events(target_date: date | None = None) -> list[CalendarEvent]:
    """Return matching festival or weekend watchlist event for the given IST date."""
    today = target_date or get_today_ist().date()
    mm_dd = today.strftime("%m-%d")
    matches = [ev for ev in FESTIVAL_CALENDAR if ev.date_str == mm_dd]

    if not matches and today.weekday() == 4:  # Friday release day
        matches.append(
            CalendarEvent(
                name="Friday Box Office & OTT Drop",
                date_str=mm_dd,
                theme="premiere",
                vibe="Weekend movie hype",
                post_angle="Aaj Friday hai! Theatre jaa rahe ho ya ghar pe OTT binge? Poll + fresh picks",
            )
        )
    elif not matches and today.weekday() in (5, 6):  # Saturday / Sunday
        matches.append(
            CalendarEvent(
                name="Weekend Watchlist Club",
                date_str=mm_dd,
                theme="ott",
                vibe="Relaxed midnight movie adda",
                post_angle="Weekend khatam hone se pehle ye underrated thriller/comedy miss mat karna",
            )
        )
    return matches
