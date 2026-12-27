#!/usr/bin/env python3
"""Record the live site for the demo video: edit the contract, trigger TSB001, hover the line map.

Produces a 1280x720 silent clip (docs/demo-site.mp4) that scripts/render-demo-video.py plays as its
"in the browser" section. The timeline is driven over the DevTools protocol against a headless
Chromium; frames come from Page.startScreencast and keep their real timestamps, so pauses stay
pauses and typing stays typing. The timings line up with vo5.ogg (scripts/make-demo-voices.py,
16.4 s): the scroll starts with "The compiler runs in the page", the edit with "edit the contract
and the Rust on the right regenerates", the error with "an unsupported type reports TSB001 on its
line", and the hover with "hover a mapped Rust line and its TypeScript source lights up".

Usage:
  python3 scripts/record-demo-site.py --out docs/demo-site.mp4
  python3 scripts/record-demo-site.py --url http://127.0.0.1:8899/index.html --out /tmp/clip.mp4

Requires: a Chromium/Chrome binary (--chrome or $CHROME, default the Playwright cache), python
`websockets`, ffmpeg. No audio is recorded here; the narration is muxed by render-demo-video.py.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

from websockets.asyncio.client import connect

WIDTH, HEIGHT = 1280, 720
PORT = 9333


def find_chrome(explicit: str | None) -> str:
    if explicit:
        return explicit
    env = os.environ.get("CHROME")
    if env:
        return env
    cache = Path.home() / ".cache/ms-playwright"
    for candidate in sorted(cache.glob("chromium-*/chrome-linux*/chrome"), reverse=True):
        if candidate.exists():
            return str(candidate)
    found = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
    if found:
        return found
    raise SystemExit("no Chromium found: pass --chrome or set CHROME")


class CDP:
    def __init__(self, ws) -> None:
        self.ws = ws
        self.next_id = 0
        self.pending: dict[int, asyncio.Future] = {}
        self.frames: list[tuple[float, bytes]] = []
        self.reader_task: asyncio.Task | None = None

    async def send(self, method: str, **params):
        self.next_id += 1
        msg_id = self.next_id
        fut = asyncio.get_running_loop().create_future()
        self.pending[msg_id] = fut
        await self.ws.send(json.dumps({"id": msg_id, "method": method, "params": params}))
        reply = await fut
        if "error" in reply:
            raise RuntimeError(f"{method}: {reply['error']}")
        return reply.get("result", {})

    async def read(self) -> None:
        async for raw in self.ws:
            msg = json.loads(raw)
            if "id" in msg:
                fut = self.pending.pop(msg["id"], None)
                if fut and not fut.done():
                    fut.set_result(msg)
            elif msg.get("method") == "Page.screencastFrame":
                params = msg["params"]
                data = params["data"]
                ts = float(params["metadata"]["timestamp"])
                self.frames.append((ts, base64.b64decode(data)))
                # Ack without waiting for the reply: the reader must keep reading or it deadlocks.
                self.next_id += 1
                await self.ws.send(
                    json.dumps(
                        {
                            "id": self.next_id,
                            "method": "Page.screencastFrameAck",
                            "params": {"sessionId": params["sessionId"]},
                        }
                    )
                )

    async def evaluate(self, expression: str, await_promise: bool = False):
        result = await self.send(
            "Runtime.evaluate",
            expression=expression,
            returnByValue=True,
            awaitPromise=await_promise,
        )
        if "exceptionDetails" in result:
            raise RuntimeError(f"JS error: {result['exceptionDetails']}")
        return result.get("result", {}).get("value")


async def run(args, chrome: str, workdir: Path) -> float:
    profile = workdir / "profile"
    proc = subprocess.Popen(
        [
            chrome,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--force-device-scale-factor=1",
            f"--window-size={WIDTH},{HEIGHT}",
            f"--remote-debugging-port={PORT}",
            f"--user-data-dir={profile}",
            "--autoplay-policy=no-user-gesture-required",
            "--mute-audio",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        import requests

        version = None
        for _ in range(80):
            try:
                version = requests.get(f"http://127.0.0.1:{PORT}/json/version", timeout=1).json()
                break
            except Exception:
                await asyncio.sleep(0.25)
        if not version:
            raise SystemExit("chrome did not open its debugging port")
        target = requests.put(
            f"http://127.0.0.1:{PORT}/json/new?{urllib.parse.quote(args.url, safe='')}", timeout=5
        ).json()
        ws_url = target["webSocketDebuggerUrl"]
        frames_dir = workdir / "frames"
        frames_dir.mkdir(parents=True, exist_ok=True)
        async with connect(ws_url, max_size=64 * 1024 * 1024) as ws:
            cdp = CDP(ws)
            cdp.reader_task = asyncio.create_task(cdp.read())
            await cdp.send("Page.enable")
            await cdp.send("Runtime.enable")
            await cdp.send(
                "Emulation.setDeviceMetricsOverride",
                width=WIDTH,
                height=HEIGHT,
                deviceScaleFactor=1,
                mobile=False,
            )
            # Reload so the layout is computed at exactly 1280x720 from the first paint.
            await cdp.send("Page.navigate", url=args.url)
            ready = False
            for _ in range(120):
                ready = await cdp.evaluate(
                    "(() => { const t = document.querySelector('#ts'); const r = document.querySelector('#rust');"
                    " const s = document.querySelector('#ide-state-text');"
                    " return !!t && t.value.length > 100 && !!r && r.children.length > 0 && !!s && s.textContent.trim() === 'ok'; })()"
                )
                if ready:
                    break
                await asyncio.sleep(0.25)
            if not ready:
                raise SystemExit("the site did not finish precompiling")
            print("site ready", flush=True)
            await asyncio.sleep(0.6)
            geometry = json.loads(
                await cdp.evaluate(
                    """(() => {
                        const r = (sel) => document.querySelector(sel).getBoundingClientRect();
                        const ide = r('#ide'), rust = r('#rust'), ed = r('#ts-editor'), ta = r('#ts');
                        return JSON.stringify({
                            docTop: ide.top + window.scrollY,
                            scrollY: ide.top + window.scrollY - 60,
                            rust: {left: rust.left, top: rust.top, width: rust.width, height: rust.height},
                            editor: {left: ed.left, top: ed.top},
                            ta: {left: ta.left, top: ta.top, width: ta.width},
                        });
                    })()"""
                )
            )
            await cdp.evaluate("window.scrollTo({top: 0, behavior: 'instant'})")
            await asyncio.sleep(0.3)

            await cdp.send(
                "Page.startScreencast", format="jpeg", quality=90, maxWidth=WIDTH, maxHeight=HEIGHT, everyNthFrame=1
            )

            async def wait_until(t0: float, t: float) -> None:
                delay = t0 + t - time.time()
                if delay > 0:
                    await asyncio.sleep(delay)

            async def select_text(needle: str, shift: int, length: int) -> None:
                ok = await cdp.evaluate(
                    f"""(() => {{
                        const t = document.querySelector('#ts');
                        const i = t.value.indexOf({json.dumps(needle)});
                        if (i < 0) return false;
                        t.focus();
                        t.setSelectionRange(i + {shift}, i + {shift + length});
                        return true;
                    }})()"""
                )
                if not ok:
                    raise RuntimeError(f"text not found: {needle}")

            async def type_text(text: str, interval: float) -> None:
                for ch in text:
                    await cdp.send("Input.insertText", text=ch)
                    await asyncio.sleep(interval)

            async def rust_line_center(ts_line: int):
                value = await cdp.evaluate(
                    f"""(() => {{
                        const el = document.querySelector('#rust .rl.has-map[data-ts="{ts_line}"]');
                        if (!el) return null;
                        const r = el.getBoundingClientRect();
                        const pane = document.querySelector('#rust').getBoundingClientRect();
                        if (r.top < pane.top + 20 || r.bottom > pane.bottom - 10) return null;
                        return JSON.stringify([Math.round(r.left + 140), Math.round(r.top + r.height / 2)]);
                    }})()"""
                )
                return json.loads(value) if value else None

            async def move_mouse(x: int, y: int) -> None:
                await cdp.send("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y)

            # Warm the first frame so the clip opens on the hero, then anchor t0.
            await asyncio.sleep(0.35)
            print("recording", flush=True)
            t0 = time.time()

            await wait_until(t0, 0.95)
            await cdp.evaluate(
                f"window.scrollTo({{top: {geometry['scrollY']}, behavior: 'smooth'}})"
            )

            await wait_until(t0, 1.95)
            await select_text("amount < 0n", 9, 1)

            await wait_until(t0, 2.95)
            await cdp.send("Input.insertText", text="1")

            await wait_until(t0, 6.05)
            await select_text("amount < 1n", 9, 1)
            await cdp.send("Input.insertText", text="0")

            await wait_until(t0, 6.85)
            await select_text("): i128 {", 3, 4)

            await wait_until(t0, 7.10)
            await type_text("any", 0.16)

            await wait_until(t0, 11.30)
            await select_text("): any {", 3, 3)
            await type_text("i128", 0.15)

            # Let the ok compile land, then bring the transfer() line map into the Rust pane.
            await wait_until(t0, 12.65)
            await move_mouse(900, 430)
            for when in (12.65, 12.95):
                await wait_until(t0, when)
                await cdp.send("Input.dispatchMouseEvent", type="mouseWheel", x=900, y=430, deltaX=0, deltaY=260)
            await asyncio.sleep(0.55)

            first = await rust_line_center(50)
            if first is None:
                raise RuntimeError("mapped Rust line for TS 50 is not in view after the wheel")
            await wait_until(t0, 13.35)
            await move_mouse(*first)
            await asyncio.sleep(0.5)
            map_info = await cdp.evaluate("document.querySelector('#map-info').textContent")
            hit = await cdp.evaluate("document.querySelectorAll('#ts-hl .tl.hit').length")
            if "TypeScript 50" not in map_info or hit != 1:
                raise RuntimeError(f"hover did not land: map-info={map_info!r} hit={hit}")

            second = None
            for candidate in (51, 52, 53):
                second = await rust_line_center(candidate)
                if second:
                    break
            if second is None:
                raise RuntimeError("no second mapped Rust line in view")
            await wait_until(t0, 15.05)
            await move_mouse(*second)

            await wait_until(t0, args.duration)
            t_end = time.time()
            await cdp.send("Page.stopScreencast")
            cdp.reader_task.cancel()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    frames = [(ts, data) for ts, data in cdp.frames if ts >= t0 - 0.05]
    if not frames:
        raise SystemExit("no frames were captured")
    start_ts = t0
    print(f"frames: {len(frames)} in {t_end - t0:.2f}s ({len(frames) / (t_end - t0):.1f} fps)")
    lines: list[str] = []
    for index, (ts, data) in enumerate(frames):
        name = f"f{index:05d}.jpg"
        (frames_dir / name).write_bytes(data)
        nxt = frames[index + 1][0] if index + 1 < len(frames) else max(ts + 0.2, t_end)
        begin = start_ts if index == 0 else ts
        dur = max(0.02, nxt - begin)
        lines.append(f"file '{name}'")
        lines.append(f"duration {dur:.5f}")
    lines.append(f"file 'f{len(frames) - 1:05d}.jpg'")
    (frames_dir / "frames.txt").write_text("\n".join(lines) + "\n", encoding="utf8")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0",
            "-i", str(frames_dir / "frames.txt"),
            "-vf", "fps=30,format=yuv420p",
            "-c:v", "libx264", "-preset", "medium", "-crf", "19",
            "-movflags", "+faststart", str(out),
        ],
        check=True,
    )
    return t_end - t0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", default="https://tsoroban.zerotwolabs.xyz/")
    parser.add_argument("--out", default="docs/demo-site.mp4")
    parser.add_argument("--chrome", default=None)
    parser.add_argument("--duration", type=float, default=17.4, help="seconds of timeline after t0")
    parser.add_argument("--workdir", default=None, help="keep frames here instead of a temp dir")
    args = parser.parse_args()
    chrome = find_chrome(args.chrome)
    if args.workdir:
        workdir = Path(args.workdir)
        workdir.mkdir(parents=True, exist_ok=True)
        seconds = asyncio.run(run(args, chrome, workdir))
    else:
        with tempfile.TemporaryDirectory(prefix="tsoroban-site-rec-") as tmp:
            seconds = asyncio.run(run(args, chrome, Path(tmp)))
    print(f"wrote {args.out} ({seconds:.1f}s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
