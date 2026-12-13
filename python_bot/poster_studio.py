"""Agent 2B: Zero-Cost Local Poster & News Card Studio (Python Pillow + TMDB HD Backdrops)."""
from __future__ import annotations

import io
import os
import textwrap
from pathlib import Path

import httpx
from PIL import Image, ImageDraw, ImageFilter, ImageFont


THEME_PALETTES = {
    "hype": ((14, 18, 28), (225, 29, 72)),
    "festival": ((48, 16, 20), (245, 158, 11)),
    "premiere": ((20, 12, 16), (220, 38, 38)),
    "ott": ((15, 23, 34), (14, 165, 233)),
}


def _load_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf" if bold else "/System/Library/Fonts/Supplemental/Arial.ttf",
    ]
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return ImageFont.load_default()


async def fetch_backdrop_image(backdrop_url: str | None) -> Image.Image | None:
    if not backdrop_url or not backdrop_url.startswith(("https://image.tmdb.org/", "https://i.ytimg.com/")):
        return None
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            resp = await client.get(backdrop_url)
            resp.raise_for_status()
            return Image.open(io.BytesIO(resp.content)).convert("RGBA")
    except Exception:
        return None


def _fit_cover(img: Image.Image, target_w: int, target_h: int) -> Image.Image:
    src_ratio = img.width / img.height
    dst_ratio = target_w / target_h
    if src_ratio > dst_ratio:
        new_h = target_h
        new_w = int(target_h * src_ratio)
    else:
        new_w = target_w
        new_h = int(target_w / src_ratio)
    resized = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
    left = (new_w - target_w) // 2
    top = (new_h - target_h) // 2
    return resized.crop((left, top, left + target_w, top + target_h))


async def render_flimfybox_poster(
    headline: str,
    kicker: str = "FLIMFYBOX UPDATE",
    subline: str = "Join @FlimfyBoxOfficial for trailers, memes & midnight movie adda",
    theme: str = "hype",
    backdrop_url: str | None = None,
    output_path: str | None = None,
) -> bytes:
    """Renders a 1080x1350 branded FlimfyBox poster PNG locally at ₹0 cost."""
    width, height = 1080, 1350
    base_rgb, accent_rgb = THEME_PALETTES.get(theme, THEME_PALETTES["hype"])

    canvas = Image.new("RGBA", (width, height), (*base_rgb, 255))
    backdrop = await fetch_backdrop_image(backdrop_url)
    if backdrop:
        fitted = _fit_cover(backdrop, width, height)
        canvas.paste(fitted, (0, 0))
    else:
        # Subtle radial cinematic glow when no backdrop is provided
        glow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        gdraw = ImageDraw.Draw(glow)
        gdraw.ellipse((-120, -100, 900, 820), fill=(*accent_rgb, 95))
        glow = glow.filter(ImageFilter.GaussianBlur(140))
        canvas = Image.alpha_composite(canvas, glow)

    # Bottom contrast scrim for clean WCAG typography legibility
    scrim = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    sdraw = ImageDraw.Draw(scrim)
    for y in range(height):
        progress = max(0.0, (y - height * 0.28) / (height * 0.72))
        alpha = int(min(242, (progress ** 1.45) * 245))
        sdraw.line([(0, y), (width, y)], fill=(8, 10, 14, alpha))
    # Subtle top bar scrim for brand mark
    for y in range(180):
        alpha = int((1 - y / 180) * 145)
        sdraw.line([(0, y), (width, y)], fill=(8, 10, 14, alpha))
    canvas = Image.alpha_composite(canvas, scrim)

    draw = ImageDraw.Draw(canvas)
    brand_name = os.getenv("BRAND_NAME", "FLIMFYBOX").upper()

    # Top brand wordmark + crisp accent rule
    brand_font = _load_font(34, bold=True)
    kicker_font = _load_font(28, bold=True)
    headline_font = _load_font(76, bold=True)
    sub_font = _load_font(30, bold=False)

    draw.rectangle([(64, 58), (82, 98)], fill=(*accent_rgb, 255))
    draw.text((98, 58), brand_name, font=brand_font, fill=(255, 255, 255, 245))

    # Kicker text (unboxed editorial typography)
    draw.text((64, 790), kicker.upper(), font=kicker_font, fill=(*accent_rgb, 255))

    # Wrapped headline
    lines = textwrap.wrap(headline.strip(), width=20)[:4]
    y_cursor = 842
    for line in lines:
        draw.text((64, y_cursor), line, font=headline_font, fill=(255, 255, 255, 255))
        y_cursor += 92

    # Divider line + footer subline
    draw.rectangle([(64, 1218), (width - 64, 1220)], fill=(255, 255, 255, 55))
    draw.text((64, 1244), subline[:72], font=sub_font, fill=(215, 220, 228, 220))

    final_rgb = canvas.convert("RGB")
    buf = io.BytesIO()
    final_rgb.save(buf, format="PNG", optimize=True)
    png_bytes = buf.getvalue()

    if output_path:
        Path(output_path).write_bytes(png_bytes)
    return png_bytes
