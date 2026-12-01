"""Live capture session -> live board + transcript stream.

Follows a session directory written by `capture/` (replicator-capture, macOS
ScreenCaptureKit) while it is being recorded, runs the same board loop as
video.py on its frames, and merges what was said into the event stream:

    @00:12 SAY them "Let's ship the release on Friday."
    @00:14 Δ
    ~ "Pending" -> "Shipped" (row "#1041", col "Status")

Usage:  uv run python -m replicator.live [SESSION_DIR] [--interval 1]
(default: the newest session in samples/live/). Writes, into the session dir:
frames/, boards/, state.board, events.log, steps.json, updated every step,
so the viewer can follow along.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from difflib import SequenceMatcher
from pathlib import Path

import cv2

from .diff import norm
from .video import run_frames, stamp

LIVE = Path(__file__).resolve().parents[2] / "samples" / "live"


def _alive(pid) -> bool:
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


class Session:
    """A capture session, possibly still being recorded."""

    def __init__(self, path: Path, poll: float = 0.1):
        self.path = path
        self.poll = poll
        self.frames: list[tuple[float, str]] = []  # (t, file), in time order
        self._read = 0  # bytes of frames.jsonl already parsed
        self._img: tuple[str, object] | None = None
        t0 = time.time()
        while not (path / "session.json").exists():
            if time.time() - t0 > 120:  # the capture never started (bad option, permission denied)
                raise SystemExit(f"{path}: no session started")
            time.sleep(poll)
        self.start = self.info()["start_epoch"]

    def info(self) -> dict:
        for _ in range(20):  # it's rewritten atomically, but be tolerant
            try:
                return json.loads((self.path / "session.json").read_text())
            except (json.JSONDecodeError, FileNotFoundError):
                time.sleep(0.05)
        return {}

    def ended(self) -> float | None:
        info = self.info()
        if info.get("ended") is not None:
            return info["ended"]
        pid = info.get("pid")
        if pid is not None and not _alive(pid):  # the capture died (crash, killed, Mac shut down): stop following
            self._refresh()
            return self.frames[-1][0] if self.frames else 0.0
        return None

    def now(self) -> float:
        return time.time() - self.start

    def duration(self) -> float:
        e = self.ended()
        return float("inf") if e is None else e

    def _refresh(self):
        p = self.path / "frames.jsonl"
        if not p.exists():
            return
        with p.open("rb") as f:
            f.seek(self._read)
            data = f.read()
        complete = data[:data.rfind(b"\n") + 1]  # a half-written last line waits for the next read
        self._read += len(complete)
        for line in complete.decode().splitlines():
            if line.strip():
                d = json.loads(line)
                self.frames.append((float(d["t"]), d["file"]))

    def grab(self, t: float):
        """The frame on screen at session time t; waits for t to arrive."""
        while self.ended() is None and self.now() < t:
            time.sleep(self.poll)
        while True:
            self._refresh()
            shown = [f for ft, f in self.frames if ft <= t + 1e-3]
            if shown or self.frames:
                file = shown[-1] if shown else self.frames[0][1]
                break
            if self.ended() is not None:
                return None
            time.sleep(self.poll)  # no frame yet: the screen hasn't been delivered
        if self._img is None or self._img[0] != file:
            img = cv2.imread(str(self.path / file))
            if img is None:
                return self._img[1] if self._img else None
            self._img = (file, img)
        return self._img[1]

    def transcript(self) -> list[dict]:
        p = self.path / "transcript.jsonl"
        if not p.exists():
            return []
        out = []
        for line in p.read_text().splitlines():
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                pass  # being written
        return out


def drop_echoes(utterances: list[dict], window: float = 2.0, similar: float = 0.75,
                overlap: float = 0.8, loosely: float = 0.45) -> list[dict]:
    """On speakers the mic hears the call too: a "me" line that repeats a
    "them" line is that echo, not something I said. An echo can be misheard
    ("Their rate is off." for "Error rate is up."), but it then still covers
    the same stretch of time: nearly the same text, or the same time span
    and loosely similar text."""
    them = [u for u in utterances if u["speaker"] != "me"]

    def covered(u, v) -> float:
        span = max(u["t1"] - u["t0"], 1e-3)
        return max(0.0, min(u["t1"], v["t1"]) - max(u["t0"], v["t0"])) / span

    def echo(u):
        a = norm(u["text"])
        for v in them:
            sim = SequenceMatcher(None, a, norm(v["text"])).ratio()
            if (abs(u["t0"] - v["t0"]) <= window and sim >= similar) or (covered(u, v) >= overlap and sim >= loosely):
                return True
        # the call's audio often splits a sentence the mic hears as one: compare with
        # everything said on the call around then, and check most of the mic line is in it
        near = " ".join(v["text"] for v in them if v["t1"] >= u["t0"] - window and v["t0"] <= u["t1"] + window)
        if near and len(a) >= 12:
            m = SequenceMatcher(None, a, norm(near), autojunk=False)
            if sum(b.size for b in m.get_matching_blocks()) >= 0.7 * len(a):
                return True
        return False
    return [u for u in utterances if u["speaker"] != "me" or not echo(u)]


def say_events(utterances: list[dict]) -> list[tuple[float, str]]:
    def q(s):
        return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ") + '"'
    return [(u["t0"], f"{stamp(round(u['t0']))} SAY {u['speaker']} {q(u['text'])}") for u in drop_echoes(utterances)]


STAMP = re.compile(r"@(\d+):(\d+(?:\.\d+)?)")


def merge(board_events: list[str], said: list[tuple[float, str]]) -> str:
    """Board events and speech, in time order (board first on a tie)."""
    timed = []
    for i, e in enumerate(board_events):
        m = STAMP.match(e)
        t = int(m.group(1)) * 60 + float(m.group(2)) if m else 0.0
        timed.append((t, 0, i, e.rstrip("\n") + "\n"))
    timed += [(t, 1, i, s + "\n") for i, (t, s) in enumerate(said)]
    return "\n".join(e for *_, e in sorted(timed))


def follow(path: Path, interval: float, gate: float, width: int, confirm: float, verbose=True) -> dict:
    s = Session(path)
    board_events: list[str] = []

    def write(events, steps):
        board_events[:] = events
        (path / "events.log").write_text(merge(events, say_events(s.transcript())))
        (path / "steps.json").write_text(json.dumps(steps, indent=1))

    def advance(t):
        # never fall behind the live screen: if processing took longer than the
        # interval, jump to the latest step that has already happened
        nxt = t + interval
        if s.ended() is None:
            lag = s.now() - nxt
            if lag > interval:
                nxt += int(lag / interval) * interval
        return nxt

    res = run_frames(s.grab, s.duration, path, interval, gate, width, confirm, verbose,
                     on_step=write, advance=advance)
    # the last utterances finish after the screen stops: write them in too
    (path / "events.log").write_text(merge(board_events, say_events(s.transcript())))
    return res


def latest_session() -> Path:
    sessions = sorted(p for p in LIVE.glob("*") if (p / "session.json").exists())
    if not sessions:
        raise SystemExit(f"no capture sessions in {LIVE} (start one with capture/: replicator-capture)")
    return sessions[-1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session", nargs="?", type=Path, help="session dir (default: newest in samples/live/)")
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--gate", type=float, default=0.0003)
    ap.add_argument("--width", type=int, default=1000)
    ap.add_argument("--confirm", type=float, default=0.5)
    args = ap.parse_args()
    path = args.session or latest_session()
    print(f"following {path}")
    follow(path, args.interval, args.gate, args.width, args.confirm)
    print(f"wrote {path}/events.log")


if __name__ == "__main__":
    main()
