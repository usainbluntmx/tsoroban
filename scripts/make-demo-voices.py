#!/usr/bin/env python3
"""Generate the eight narration clips for docs/demo.mp4 with edge-tts (en-US-AndrewNeural).

Usage:
  python3 scripts/make-demo-voices.py --out /path/to/voices [--voice ...] [--rate=-8%]

Requires: edge-tts (pip install edge-tts, or set EDGE_TTS=/path/to/edge-tts), ffmpeg, ffprobe.
Writes vo1.ogg .. vo8.ogg: 48 kHz mono Ogg/Vorbis, trailing silence trimmed, peak-limited.
The texts match the narration in docs/DEMO_SCRIPT.md; the -8% rate is the pace used in the
published video (the previous cut was +5% and felt rushed).
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

CLIPS = [
    "Soroban smart contracts are Rust only. TypeScript is the largest developer pool, and the "
    "language AI agents write best. tsoroban compiles a small, explicitly typed TypeScript subset "
    "into auditable Rust for Stellar Soroban.",
    "A contract is one TypeScript file: explicit types, explicit storage, explicit authorization, "
    "explicit errors. No floating point, no hidden runtime. This token compiles to a normal soroban "
    "SDK contract.",
    "The CLI checks the subset rules with stable diagnostics, then emits Rust and builds the wasm "
    "with the official Stellar toolchain: rustc, soroban-sdk 30.1.0, wasm target v1-none. The result "
    "is a regular Soroban contract.",
    "The generated Rust is deterministic and tracked by golden files. A line map links every "
    "generated line back to its TypeScript origin, so a Rust reviewer can audit the output line by "
    "line. Cross-contract clients, payload enums, vectors and typed results all map to plain soroban "
    "SDK code.",
    "Try it in the browser. The compiler runs in the page: edit the contract and the Rust on the "
    "right regenerates; an unsupported type reports TSB001 on its line; hover a mapped Rust line and "
    "its TypeScript source lights up. The same compiler as the CLI, no install.",
    "tsoroban test writes host unit tests next to the generated contract, behind cfg test so the "
    "wasm is untouched, and runs cargo test on them. One hundred eighty-eight tests pass across the "
    "ten examples.",
    "Ten examples are deployed to Stellar testnet, including a complete SEP-41 token with expiring "
    "allowances, burn and muxed addresses, and the hash reported on chain matches the local wasm "
    "every time. The notes contract switches over a typed result: insufficient balance, bad amount "
    "and abort each map to its own error code instead of trapping.",
    "A typed TypeScript client generated from the contract spec releases a funded escrow on chain. "
    "For agents, an MCP server with eight tools writes, checks, builds, tests and deploys contracts, "
    "and a minimal LSP server publishes diagnostics to editors. Everything is public: compiler, "
    "examples, tests and CI. Thanks for watching, and go build.",
]


def run(cmd: list[str]) -> str:
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, help="directory for vo1.ogg .. vo8.ogg")
    parser.add_argument("--voice", default="en-US-AndrewNeural")
    parser.add_argument("--rate", default="-8%", help="edge-tts rate, e.g. -8%% or +5%%")
    args = parser.parse_args()

    edge = os.environ.get("EDGE_TTS") or shutil.which("edge-tts")
    if not edge:
        print("edge-tts not found: pip install edge-tts or set EDGE_TTS", file=sys.stderr)
        return 2
    out = Path(args.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    for index, text in enumerate(CLIPS, start=1):
        raw = out / f"vo{index}.mp3"
        clean = out / f"vo{index}.ogg"
        for attempt in range(4):
            subprocess.run(
                [edge, "--voice", args.voice, f"--rate={args.rate}", "--text", text, "--write-media", str(raw)],
                check=False,
                capture_output=True,
            )
            if raw.exists() and raw.stat().st_size > 1000:
                break
            time.sleep(2 + attempt * 2)
        else:
            print(f"edge-tts failed for clip {index}", file=sys.stderr)
            return 1
        # Trim the trailing silence edge-tts leaves and normalise to 48 kHz mono Ogg/Vorbis.
        run([
            "ffmpeg", "-y", "-loglevel", "error", "-i", str(raw),
            "-af", "silenceremove=start_periods=1:start_silence=0.1:start_threshold=-45dB:"
                   "stop_periods=-1:stop_duration=0.12:stop_threshold=-45dB,volume=5dB,"
                   "alimiter=limit=0.95:level=false",
            "-ar", "48000", "-ac", "1", "-c:a", "libvorbis", "-q:a", "5", str(clean),
        ])
        raw.unlink(missing_ok=True)
        dur = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(clean)]).strip()
        print(f"vo{index}.ogg: {dur}s ({clean.stat().st_size} B)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
