#!/usr/bin/env python3
"""Cuts the raw Sepolia recording from e2e/sepolia-duel.cjs into the demo video.

The spans where the app waits for Sepolia (block time, relayer, KMS) are marked on screen as "fast-forwarded" and
recorded in timeline.json; this script speeds those spans up so the demo stays under 3 minutes, keeps everything else
at real speed, and writes English subtitles (SRT) whose timing follows the edit.

  python3 scripts/edit-demo.py REC_DIR/raw.webm REC_DIR/timeline.json out.mp4 [max_seconds]
"""
import json
import math
import subprocess
import sys

raw, tl_path, out = sys.argv[1:4]
limit = float(sys.argv[4]) if len(sys.argv) > 4 else 170.0
tl = json.load(open(tl_path))
dur = float(
    subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", raw]
    ).strip()
)

# Normal / fast spans covering the whole recording.
spans, cur = [], 0.0
for w in sorted(tl["waits"], key=lambda w: w["start"]):
    s, e = max(w["start"], cur), min(w["end"], dur)
    if e - s < 1.0:
        continue
    if s - cur >= 0.5:
        spans.append((cur, s, False))
    elif spans:
        s = spans[-1][0] if spans[-1][2] else s
    if spans and spans[-1][2] and spans[-1][1] >= s - 0.5:
        s = spans.pop()[0]
    spans.append((s, e, True))
    cur = e
if cur < dur:
    spans.append((cur, dur, False))

normal = sum(e - s for s, e, f in spans if not f)
waits = sum(e - s for s, e, f in spans if f)
factor = max(4.0, math.ceil(waits / max(1.0, limit - normal)))
print(f"raw {dur:.1f}s, normal {normal:.1f}s, waiting {waits:.1f}s -> x{factor:g}, out {normal + waits / factor:.1f}s")


def remap(t):
    o = 0.0
    for s, e, f in spans:
        if t <= s:
            break
        k = factor if f else 1.0
        o += (min(t, e) - s) / k
    return o


# Encode each span on its own (a single filter graph with many trims of a 1080p stream needs a lot of memory),
# then join them with the concat demuxer.
import os
import tempfile

tmp = tempfile.mkdtemp(dir=os.path.dirname(os.path.abspath(out)))
files = []
for i, (s, e, f) in enumerate(spans):
    seg = os.path.join(tmp, f"seg{i:02d}.mp4")
    vf = (f"setpts=PTS/{factor}," if f else "") + "fps=30,format=yuv420p"
    subprocess.check_call(
        ["ffmpeg", "-y", "-v", "error", "-ss", f"{s:.3f}", "-to", f"{e:.3f}", "-i", raw, "-an", "-vf", vf,
         "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-threads", "2", seg]
    )
    files.append(seg)
lst = os.path.join(tmp, "list.txt")
open(lst, "w").write("".join(f"file '{x}'\n" for x in files))
subprocess.check_call(
    ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", "-movflags", "+faststart",
     out]
)
for x in files + [lst]:
    os.remove(x)
os.rmdir(tmp)

# Subtitles from the caption timeline.
def ts(x):
    ms = int(round(x * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


caps = [c for c in tl["captions"]]
total = remap(dur)
srt, n = [], 0
for i, c in enumerate(caps):
    if not c["text"]:
        continue
    a = remap(c["t"])
    b = remap(caps[i + 1]["t"]) if i + 1 < len(caps) else total
    if b - a < 0.3:
        continue
    n += 1
    srt.append(f"{n}\n{ts(a)} --> {ts(b)}\n{c['text']}\n")
open(out.rsplit(".", 1)[0] + ".srt", "w").write("\n".join(srt))
print("wrote", out, "and .srt with", n, "captions")
