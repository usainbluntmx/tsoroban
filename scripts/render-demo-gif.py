#!/usr/bin/env python3
"""Render docs/demo.gif from docs/demo-transcript.txt (a real terminal transcript).

Usage: python3 scripts/render-demo-gif.py [transcript] [out.gif]
Requires: PIL, ffmpeg, DejaVu Sans Mono.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
TRANSCRIPT = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "docs" / "demo-transcript.txt"
OUTPUT = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "docs" / "demo.gif"

FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONT_SIZE = 17
LINE_HEIGHT = 23
PADDING = 18
BAR_HEIGHT = 34
COLORS = {
    "bg": (13, 17, 23),
    "bar": (22, 27, 34),
    "text": (201, 209, 217),
    "dim": (110, 118, 129),
    "prompt": (126, 231, 135),
    "accent": (121, 192, 255),
    "ok": (126, 231, 135),
    "warn": (255, 166, 87),
}


def line_color(line: str) -> tuple[int, int, int]:
    if line.startswith("$ "):
        return COLORS["prompt"]
    if line.strip().startswith("done:"):
        return COLORS["ok"]
    if "balances before" in line or "balances after" in line or line.startswith("calling "):
        return COLORS["warn"]
    if line.strip().startswith("tx "):
        return COLORS["accent"]
    return COLORS["text"]


def canvas_size(lines: list[str], font: ImageFont.FreeTypeFont) -> tuple[int, int]:
    char_width = font.getlength("M")
    width = int(max(len(line) for line in lines) * char_width) + PADDING * 2 + 24
    width = max(width, 900)
    height = BAR_HEIGHT + PADDING * 2 + LINE_HEIGHT * len(lines)
    return width, height


def render(lines: list[str], font: ImageFont.FreeTypeFont, size: tuple[int, int]) -> Image.Image:
    width, height = size
    image = Image.new("RGB", (width, height), COLORS["bg"])
    draw = ImageDraw.Draw(image)

    draw.rectangle([0, 0, width, BAR_HEIGHT], fill=COLORS["bar"])
    for index, color in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        cx = 20 + index * 20
        draw.ellipse([cx - 6, BAR_HEIGHT // 2 - 6, cx + 6, BAR_HEIGHT // 2 + 6], fill=color)
    draw.text(
        (width - 220, 9),
        "tsoroban — demo",
        font=font,
        fill=COLORS["dim"],
    )

    y = BAR_HEIGHT + PADDING
    for line in lines:
        draw.text((PADDING + 12, y), line, font=font, fill=line_color(line))
        y += LINE_HEIGHT
    return image


def build_frames(lines: list[str], out_dir: Path) -> int:
    font = ImageFont.truetype(FONT_PATH, FONT_SIZE)
    size = canvas_size(lines, font)
    frames: list[Image.Image] = []

    command = lines[0]
    for end in range(3, len(command) + 1, 2):
        frames.append(render([command[:end]], font, size))
    frames.append(render([command], font, size))

    for count in range(2, len(lines) + 1):
        frames.append(render(lines[:count], font, size))
    final = render(lines, font, size)
    for _ in range(18):
        frames.append(final)

    for index, frame in enumerate(frames):
        frame.save(out_dir / f"frame-{index:04d}.png")
    return len(frames)


def main() -> None:
    if not TRANSCRIPT.exists():
        raise SystemExit(f"missing transcript: {TRANSCRIPT}")
    if shutil.which("ffmpeg") is None:
        raise SystemExit("ffmpeg is required")
    raw_lines = TRANSCRIPT.read_text(encoding="utf-8").splitlines()
    lines = [line for line in raw_lines if line.strip() != ""]
    if not lines:
        raise SystemExit("empty transcript")

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        count = build_frames(lines, tmp_dir)
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-framerate",
                "12",
                "-i",
                str(tmp_dir / "frame-%04d.png"),
                "-vf",
                "split[s0][s1];[s0]palettegen=max_colors=96[p];[s1][p]paletteuse=dither=bayer",
                "-loop",
                "0",
                str(OUTPUT),
            ],
            check=True,
        )
        print(f"wrote {OUTPUT} from {count} frames")


if __name__ == "__main__":
    main()
