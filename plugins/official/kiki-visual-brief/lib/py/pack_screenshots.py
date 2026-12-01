#!/usr/bin/env python3
"""
Pack local real screenshots into offline WebP Data URIs for visual-brief (#poster-card and #deep-dive).

Why this exists:
- visual-brief enforces 100% offline single-file HTML (external http/https images are blocked).
- Raw 2K/4K PNG screenshots bloat HTML past several megabytes, whereas WebP at width <= 1120px
  preserves crisp UI typography at ~35-110 KB per shot.

Usage:
  python scripts/pack_screenshots.py shot1.png shot2.png --out packed_shots.json
  python scripts/pack_screenshots.py kaneo=shot1.png vikunja=shot2.webp --max-width 1120 --max-kb 120 --out shots.json
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import pathlib
import sys
from typing import Any, Dict, List, Tuple

from PIL import Image


def parse_spec(raw: str, index: int) -> Tuple[str, pathlib.Path]:
    if "=" in raw:
        candidate_id, candidate_path = raw.split("=", 1)
        cid = candidate_id.strip()
        if cid and not any(ch in cid for ch in ("/", "\\", ":")):
            return cid, pathlib.Path(candidate_path)
    p = pathlib.Path(raw)
    return p.stem or f"shot_{index}", p


def encode_webp_under_budget(
    img: Image.Image,
    max_width: int,
    max_height: int,
    initial_quality: int,
    max_kb: int,
) -> Tuple[bytes, int, int, int]:
    work = img.convert("RGBA") if img.mode in ("RGBA", "LA", "P") else img.convert("RGB")
    if work.mode == "RGBA":
        # Composite onto crisp white surface if alpha is mostly opaque, or keep RGBA if transparent UI card
        extrema = work.getchannel("A").getextrema()
        if extrema == (255, 255):
            work = work.convert("RGB")

    w, h = work.size
    scale = min(1.0, max_width / float(w), max_height / float(h))
    if scale < 1.0:
        new_w = max(1, int(round(w * scale)))
        new_h = max(1, int(round(h * scale)))
        work = work.resize((new_w, new_h), Image.Resampling.LANCZOS)

    target_bytes = max_kb * 1024
    quality = initial_quality
    best_buf = b""

    for q in (quality, 76, 70, 64, 58):
        if q > quality and best_buf:
            continue
        buf = io.BytesIO()
        work.save(buf, format="WEBP", quality=q, method=6)
        data = buf.getvalue()
        best_buf = data
        quality = q
        if len(data) <= target_bytes:
            break

    return best_buf, work.size[0], work.size[1], quality


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Resize and encode real product/live screenshots into offline WebP data URIs for visual-brief."
    )
    parser.add_argument(
        "inputs",
        nargs="+",
        help="Input screenshot paths, optionally prefixed as id=path/to/shot.png",
    )
    parser.add_argument("--max-width", type=int, default=1120, help="Max output width in px (default: 1120)")
    parser.add_argument("--max-height", type=int, default=900, help="Max output height in px (default: 900)")
    parser.add_argument("--quality", type=int, default=82, help="Initial WebP quality 1-100 (default: 82)")
    parser.add_argument("--max-kb", type=int, default=130, help="Target max KB per screenshot before stepping quality down (default: 130)")
    parser.add_argument("--out", default="", help="Write full JSON output (including data_uri) to this file; stdout prints compact summary")
    args = parser.parse_args()

    items: List[Dict[str, Any]] = []
    errors: List[str] = []
    total_webp_bytes = 0

    for idx, raw_spec in enumerate(args.inputs, start=1):
        shot_id, shot_path = parse_spec(raw_spec, idx)
        resolved = shot_path.resolve()
        if not resolved.exists():
            errors.append(f"Missing input file for '{shot_id}': {resolved}")
            continue
        try:
            with Image.open(resolved) as src_img:
                orig_w, orig_h = src_img.size
                if orig_w < 120 or orig_h < 80:
                    errors.append(
                        f"Image '{shot_id}' ({orig_w}x{orig_h}) is too small to be a legible UI/product screenshot."
                    )
                    continue
                webp_bytes, out_w, out_h, used_q = encode_webp_under_budget(
                    src_img,
                    max_width=args.max_width,
                    max_height=args.max_height,
                    initial_quality=args.quality,
                    max_kb=args.max_kb,
                )
        except Exception as exc:
            errors.append(f"Failed to decode '{shot_id}' ({resolved}): {exc}")
            continue

        b64 = base64.b64encode(webp_bytes).decode("ascii")
        total_webp_bytes += len(webp_bytes)
        items.append({
            "id": shot_id,
            "source_path": str(resolved),
            "orig_width": orig_w,
            "orig_height": orig_h,
            "width": out_w,
            "height": out_h,
            "quality": used_q,
            "webp_bytes": len(webp_bytes),
            "webp_kb": round(len(webp_bytes) / 1024.0, 1),
            "data_uri": f"data:image/webp;base64,{b64}",
        })

    ok = len(errors) == 0 and len(items) > 0
    payload = {
        "ok": ok,
        "count": len(items),
        "total_webp_bytes": total_webp_bytes,
        "total_webp_kb": round(total_webp_bytes / 1024.0, 1),
        "errors": errors,
        "items": items,
    }

    if args.out:
        out_path = pathlib.Path(args.out).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        summary = {
            "ok": ok,
            "out": str(out_path),
            "count": len(items),
            "total_webp_kb": payload["total_webp_kb"],
            "errors": errors,
            "items": [
                {k: v for k, v in it.items() if k != "data_uri"}
                for it in items
            ],
        }
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
