#!/usr/bin/env python3
"""
GainOS v2 Flagship · 定制图标生成器
与 apps/web-next/public/favicon.svg 严格数学同源。

用法（任意目录）:
  python3 apps/web-next/scripts/make-icons.py

产出（全部落盘 apps/web-next/public/）:
  - favicon.ico           真实多尺寸二进制 ICO（独立光学渲染 16×16 / 32×32 / 48×48 三帧）
  - apple-touch-icon.png  180×180 高清圆角品牌图标
  - icon-192.png          192×192 PWA / Android 高清图标
  - icon-512.png          512×512 4K 高清品牌图标

设计基因 (v2 Flagship):
  - 深曜石炭黑微渐变底砖 (#141A21 → #0F141A → #0A0E13)
  - 右上极克制宝石祖母绿水晶径向辉光 (#10B981 / #0F7658) + 左下微反光
  - 0.95px 拉丝银铝→香槟钛金高光内描边 (#F3F5F8 → #D9B978 → #94A3B8)
  - 极锋利纯净雪白 (#FFFFFF → #F7F9FC → #EBF0F5) 无缝单一闭合几何 G
  - 16px / 32px 独立光学字怀优化与高倍超采样，确保浏览器标签页极致锐利
"""
from __future__ import annotations

import io
import math
import struct
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public"

# v2 旗舰三段色标 (RGBA)
TILE_STOPS = (
    (0.00, (20, 26, 33, 255)),     # #141A21 深曜石炭黑
    (0.54, (15, 20, 26, 255)),     # #0F141A
    (1.00, (10, 14, 19, 255)),     # #0A0E13
)

EMERALD_PRIMARY_STOPS = (
    (0.00, (16, 185, 129, 88)),    # #10B981 @ 34.5%
    (0.45, (15, 118, 88, 42)),     # #0F7658 @ 16.5%
    (1.00, (15, 118, 88, 0)),
)

EMERALD_SUB_STOPS = (
    (0.00, (15, 118, 88, 36)),     # #0F7658 @ 14%
    (1.00, (15, 118, 88, 0)),
)

RIM_STOPS = (
    (0.00, (243, 245, 248, 92)),   # #F3F5F8 拉丝银铝 @ 36%
    (0.48, (217, 185, 120, 97)),   # #D9B978 拉丝香槟钛金 @ 38%
    (1.00, (148, 163, 184, 36)),   # #94A3B8 @ 14%
)

GLYPH_STOPS = (
    (0.00, (255, 255, 255, 255)),  # #FFFFFF 纯净雪白
    (0.72, (247, 249, 252, 255)),  # #F7F9FC
    (1.00, (235, 240, 245, 255)),  # #EBF0F5
)

CX = CY = 32.0
CUT_FROM = -56.0


def _lerp_stops(stops: tuple[tuple[float, tuple[int, int, int, int]], ...], t: float) -> tuple[int, int, int, int]:
    t = max(0.0, min(1.0, t))
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            local = (t - t0) / (t1 - t0) if t1 > t0 else 0.0
            return (
                round(c0[0] + (c1[0] - c0[0]) * local),
                round(c0[1] + (c1[1] - c0[1]) * local),
                round(c0[2] + (c1[2] - c0[2]) * local),
                round(c0[3] + (c1[3] - c0[3]) * local),
            )
    return stops[-1][1]


def _linear_gradient(
    size: int,
    stops: tuple[tuple[float, tuple[int, int, int, int]], ...],
    angle_deg: float,
    samples: int = 128,
) -> Image.Image:
    """平滑多段对角线性渐变（低分辨率采样 + 双三次放大，细腻无色带）。"""
    g = Image.new("RGBA", (samples, samples))
    px = g.load()
    rad = math.radians(angle_deg)
    dx, dy = math.cos(rad), math.sin(rad)
    proj = [x * dx + y * dy for x in (0, samples - 1) for y in (0, samples - 1)]
    lo, hi = min(proj), max(proj)
    span = (hi - lo) or 1.0
    for y in range(samples):
        row = y * dy
        for x in range(samples):
            t = ((x * dx + row) - lo) / span
            px[x, y] = _lerp_stops(stops, t)
    return g.resize((size, size), Image.Resampling.BICUBIC)


def _radial_glow(
    size: int,
    cx_64: float,
    cy_64: float,
    r_64: float,
    stops: tuple[tuple[float, tuple[int, int, int, int]], ...],
    samples: int = 128,
) -> Image.Image:
    """宝石祖母绿水晶径向微辉光（与 favicon.svg 坐标同源）。"""
    g = Image.new("RGBA", (samples, samples))
    px = g.load()
    cx = cx_64 / 64.0 * samples
    cy = cy_64 / 64.0 * samples
    r = max(1.0, r_64 / 64.0 * samples)
    for y in range(samples):
        dy = y - cy
        for x in range(samples):
            dx = x - cx
            t = math.hypot(dx, dy) / r
            px[x, y] = _lerp_stops(stops, t)
    return g.resize((size, size), Image.Resampling.BICUBIC)


def _supersample_factor(size: int) -> int:
    if size <= 16:
        return 16
    if size <= 32:
        return 12
    if size <= 64:
        return 8
    if size <= 256:
        return 4
    return 3


def build_icon(size: int) -> Image.Image:
    """按目标像素尺寸执行光学微调与超采样抗锯齿渲染。"""
    if size <= 16:
        r_out, r_in = 21.2, 13.0
        bar_left = 34.4
        tile_pad = 0.6
        tile_rx = 16.0
        rim_width = 1.6
    elif size <= 32:
        r_out, r_in = 20.8, 12.7
        bar_left = 34.5
        tile_pad = 0.85
        tile_rx = 15.6
        rim_width = 1.25
    else:
        r_out, r_in = 20.4, 12.4
        bar_left = 34.6
        tile_pad = 1.0
        tile_rx = 15.5
        rim_width = 0.95

    bar_half = (r_out - r_in) / 2.0
    cut_to = -math.degrees(math.asin(bar_half / r_out))

    ss = _supersample_factor(size)
    s = size * ss
    k = s / 64.0

    # 1. 深曜石炭黑底砖 + 宝石祖母绿水晶径向内辉光（共同裁入圆角方砖）
    tile_surface = _linear_gradient(s, TILE_STOPS, angle_deg=47.0)
    glow_top = _radial_glow(s, 50.0, 12.0, 46.0, EMERALD_PRIMARY_STOPS)
    glow_bot = _radial_glow(s, 14.0, 54.0, 34.0, EMERALD_SUB_STOPS)
    tile_surface = Image.alpha_composite(tile_surface, glow_top)
    tile_surface = Image.alpha_composite(tile_surface, glow_bot)

    tile_mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(tile_mask).rounded_rectangle(
        [tile_pad * k, tile_pad * k, (64.0 - tile_pad) * k, (64.0 - tile_pad) * k],
        radius=tile_rx * k,
        fill=255,
    )
    canvas = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    canvas.paste(tile_surface, (0, 0), tile_mask)

    # 2. 0.95px 拉丝银铝→香槟钛金高光内描边
    rim_outer = Image.new("L", (s, s), 0)
    inset_o = tile_pad + 0.3
    ImageDraw.Draw(rim_outer).rounded_rectangle(
        [inset_o * k, inset_o * k, (64.0 - inset_o) * k, (64.0 - inset_o) * k],
        radius=max(1.0, (tile_rx - 0.3) * k),
        fill=255,
    )
    rim_inner = Image.new("L", (s, s), 0)
    inset_i = inset_o + rim_width
    ImageDraw.Draw(rim_inner).rounded_rectangle(
        [inset_i * k, inset_i * k, (64.0 - inset_i) * k, (64.0 - inset_i) * k],
        radius=max(1.0, (tile_rx - 0.3 - rim_width) * k),
        fill=255,
    )
    rim_mask = Image.eval(rim_outer, lambda v: v)
    rim_mask_px = rim_mask.load()
    inner_px = rim_inner.load()
    for y in range(s):
        for x in range(s):
            iv = inner_px[x, y]
            if iv:
                rim_mask_px[x, y] = max(0, rim_mask_px[x, y] - iv)

    rim_grad = _linear_gradient(s, RIM_STOPS, angle_deg=48.0)
    rim_layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    rim_layer.paste(rim_grad, (0, 0), rim_mask)
    rim_alpha = rim_grad.getchannel("A")
    combined_rim_a = Image.new("L", (s, s), 0)
    ra_px = rim_alpha.load()
    cm_px = combined_rim_a.load()
    for y in range(s):
        for x in range(s):
            m = rim_mask_px[x, y]
            if m:
                cm_px[x, y] = (ra_px[x, y] * m) // 255
    rim_layer.putalpha(combined_rim_a)
    canvas = Image.alpha_composite(canvas, rim_layer)

    # 3. 无缝单一闭合几何 G 实心轮廓
    glyph = Image.new("L", (s, s), 0)
    gd = ImageDraw.Draw(glyph)
    gd.ellipse(
        [(CX - r_out) * k, (CY - r_out) * k, (CX + r_out) * k, (CY + r_out) * k],
        fill=255,
    )
    gd.ellipse(
        [(CX - r_in) * k, (CY - r_in) * k, (CX + r_in) * k, (CY + r_in) * k],
        fill=0,
    )

    r_far = (r_out + 6.0) * k
    a0, a1 = math.radians(CUT_FROM), math.radians(cut_to)
    wedge = [
        (CX * k, CY * k),
        (CX * k + r_far * math.cos(a0), CY * k + r_far * math.sin(a0)),
        (CX * k + r_far * math.cos(a1), CY * k + r_far * math.sin(a1)),
    ]
    gd.polygon(wedge, fill=0)

    bar_layer = Image.new("L", (s, s), 0)
    bd = ImageDraw.Draw(bar_layer)
    cx_cap = bar_left + bar_half
    bd.ellipse(
        [(cx_cap - bar_half) * k, (CY - bar_half) * k, (cx_cap + bar_half) * k, (CY + bar_half) * k],
        fill=255,
    )
    bd.rectangle(
        [cx_cap * k, (CY - bar_half) * k, (CX + r_out + 4.0) * k, (CY + bar_half) * k],
        fill=255,
    )
    outer_clip = Image.new("L", (s, s), 0)
    ImageDraw.Draw(outer_clip).ellipse(
        [(CX - r_out) * k, (CY - r_out) * k, (CX + r_out) * k, (CY + r_out) * k],
        fill=255,
    )
    g_px = glyph.load()
    b_px = bar_layer.load()
    o_px = outer_clip.load()
    for y in range(s):
        for x in range(s):
            bv = b_px[x, y]
            if bv:
                clipped = bv if bv < o_px[x, y] else o_px[x, y]
                if clipped > g_px[x, y]:
                    g_px[x, y] = clipped

    # 4. 大尺寸 (≥64px) 叠加微压印底影
    if size >= 64:
        shadow_mask = Image.new("L", (s, s), 0)
        offset_y = max(1, round(0.9 * k))
        shadow_mask.paste(glyph, (0, offset_y))
        shadow_mask = shadow_mask.filter(ImageFilter.GaussianBlur(radius=1.15 * k))
        shadow_a = shadow_mask.point(lambda v: int(v * 0.36))
        shadow_layer = Image.new("RGBA", (s, s), (4, 8, 12, 255))
        shadow_layer.putalpha(shadow_a)
        canvas = Image.alpha_composite(canvas, shadow_layer)

    # 5. 极锋利纯净雪白字形合成
    glyph_grad = _linear_gradient(s, GLYPH_STOPS, angle_deg=52.0)
    glyph_layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    glyph_layer.paste(glyph_grad, (0, 0), glyph)
    canvas = Image.alpha_composite(canvas, glyph_layer)

    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def write_multi_size_ico(path: Path, frames: list[Image.Image]) -> None:
    """将独立光学微调的多帧 RGBA 图像打包为标准多帧二进制 .ico (PNG-in-ICO)。"""
    encoded: list[tuple[int, int, bytes]] = []
    for img in frames:
        buf = io.BytesIO()
        img.save(buf, format="PNG", optimize=True)
        w, h = img.size
        encoded.append((w, h, buf.getvalue()))

    count = len(encoded)
    header = struct.pack("<HHH", 0, 1, count)
    offset = 6 + 16 * count
    entries = bytearray()
    payload = bytearray()

    for w, h, png_bytes in encoded:
        bw = 0 if w >= 256 else w
        bh = 0 if h >= 256 else h
        entries += struct.pack(
            "<BBBBHHII",
            bw,
            bh,
            0,
            0,
            1,
            32,
            len(png_bytes),
            offset,
        )
        payload += png_bytes
        offset += len(png_bytes)

    path.write_bytes(header + entries + payload)


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)

    ico_frames = [build_icon(16), build_icon(32), build_icon(48)]
    write_multi_size_ico(OUT / "favicon.ico", ico_frames)

    for filename, sz in (
        ("apple-touch-icon.png", 180),
        ("icon-192.png", 192),
        ("icon-512.png", 512),
    ):
        build_icon(sz).save(OUT / filename, format="PNG", optimize=True)

    print("Generated GainOS v2 Flagship icons in:", OUT)
    for name in ("favicon.ico", "apple-touch-icon.png", "icon-192.png", "icon-512.png"):
        p = OUT / name
        with Image.open(p) as im:
            extra = f"sizes={sorted(im.info.get('sizes', []))}" if name.endswith(".ico") else f"mode={im.mode}"
            print(f"  - {name:22s} {im.format:4s} {im.size[0]}x{im.size[1]:<4d} {p.stat().st_size:>6d} B  {extra}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
