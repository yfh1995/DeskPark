#!/usr/bin/env python3
"""生成闲亭 DeskPark 的图标 PNG（64 / 256），只用 Python 标准库。

为什么手写 PNG：本机（fnOS 设备）没有 Pillow、ImageMagick、rsvg-convert、inkscape，
只有 python3 与 ffmpeg。zlib + struct 就能写出标准 RGBA PNG，4x 超采样后按块平均
降采样即可得到平滑边缘，零外部依赖、可重复构建。

画法：深墨绿圆角底 + 米白麻将牌 + 牌顶亭台屋檐折线 + 牌面朱红「中」（环 + 竖笔）
——「闲亭」+「崇州断卡钩（麻将）」两个意象压在一张牌上。

用法（仓库根目录执行）：
    python3 scripts/gen-icons.py

产物（固定 4 个，尺寸不对就是失败）：
    fnos/deskpark/ICON.PNG                  64x64
    fnos/deskpark/ICON_256.PNG              256x256
    fnos/deskpark/app/ui/images/icon-64.png 64x64
    fnos/deskpark/app/ui/images/icon-256.png 256x256
"""

from __future__ import annotations

import os
import struct
import sys
import zlib

SS = 4  # 超采样倍数（每个目标像素 SS x SS 个采样点）

BG = (0x0F, 0x3B, 0x30)  # 深墨绿底
TILE_EDGE = (0xC9, 0xBC, 0xA0)  # 牌面描边（压暗的米色）
TILE = (0xF5, 0xEF, 0xE1)  # 米白牌面
ROOF = (0x24, 0x63, 0x50)  # 亭檐青墨（比底色亮一档，小尺寸下不与底板糊在一起）
RED = (0xC0, 0x39, 0x2B)  # 朱红「中」

# ---------------------------------------------------------------- 距离场（归一化坐标）


def sd_round_rect(px: float, py: float, cx: float, cy: float, hw: float, hh: float, r: float) -> float:
    """圆角矩形有符号距离（单位：归一化坐标）。"""
    dx = abs(px - cx) - (hw - r)
    dy = abs(py - cy) - (hh - r)
    ax = dx if dx > 0 else 0.0
    ay = dy if dy > 0 else 0.0
    return (ax * ax + ay * ay) ** 0.5 + min(max(dx, dy), 0.0) - r


def sd_box_ring(px: float, py: float, cx: float, cy: float, hw: float, hh: float, r: float, t: float) -> float:
    """圆角方环：麻将「中」字的方框口（不是圆环，圆环会被读成 Φ）。"""
    return abs(sd_round_rect(px, py, cx, cy, hw, hh, r)) - t / 2.0


def sd_segment(px: float, py: float, x1: float, y1: float, x2: float, y2: float, t: float) -> float:
    """线段（厚度 t，两端方头）有符号距离。"""
    vx = x2 - x1
    vy = y2 - y1
    wx = px - x1
    wy = py - y1
    length2 = vx * vx + vy * vy
    h = 0.0 if length2 == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / length2))
    dx = wx - vx * h
    dy = wy - vy * h
    return (dx * dx + dy * dy) ** 0.5 - t / 2.0


def polyline_sd(px: float, py: float, points, t: float) -> float:
    best = 1e9
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        d = sd_segment(px, py, x1, y1, x2, y2, t)
        if d < best:
            best = d
    return best


# ---------------------------------------------------------------- 构图

PLATE = (0.225, 0.200, 0.775, 0.885)  # 麻将牌外框 x1,y1,x2,y2
PLATE_R = 0.100
# 屋檐整段压在牌面（米白）之内：既不与深绿底板抢边界，又保证 64px 下仍是
# 「米白上的深色折线」，对比足够。翘角同样收在牌面里。
ROOF_T = 0.066
ROOF_PTS = [(0.247, 0.342), (0.500, 0.252), (0.753, 0.342)]
ROOF_TIP_T = 0.046
ROOF_TIPS = [
    (0.247, 0.342, 0.238, 0.312),  # 左翘角
    (0.753, 0.342, 0.762, 0.312),  # 右翘角
]
RING_C = (0.500, 0.638)
RING_HW = 0.112  # 「中」方框半宽（半高）
RING_R = 0.038  # 方框圆角
RING_T = 0.042  # 方框笔画粗细
BAR_T = 0.042
BAR_Y = (0.474, 0.826)


def coverage(sd: float, aa: float) -> float:
    """有符号距离 -> 覆盖率（aa 为抗锯齿带宽，单位归一化坐标）。"""
    if sd <= -aa:
        return 1.0
    if sd >= aa:
        return 0.0
    return 0.5 - sd / (2.0 * aa)


def sample_color(u: float, v: float) -> tuple[float, float, float, float]:
    """返回 (r,g,b,a)，已按图层合成，通道 0..1。"""
    r = g = b = a = 0.0

    def blend(color, alpha):
        nonlocal r, g, b, a
        if alpha <= 0.0:
            return
        if alpha > 1.0:
            alpha = 1.0
        cr, cg, cb = color
        r = r * (1 - alpha) + (cr / 255.0) * alpha
        g = g * (1 - alpha) + (cg / 255.0) * alpha
        b = b * (1 - alpha) + (cb / 255.0) * alpha
        a = a * (1 - alpha) + alpha

    # 1. 圆角底板（几乎满幅，留一点内边距让图标在桌面上不顶边）
    blend(BG, coverage(sd_round_rect(u, v, 0.5, 0.5, 0.478, 0.478, 0.205), 0.012))
    # 2. 牌面描边（比牌面大一圈）
    blend(TILE_EDGE, coverage(sd_round_rect(u, v, 0.5, 0.5, (PLATE[2] - PLATE[0]) / 2 + 0.010,
                                         (PLATE[3] - PLATE[1]) / 2 + 0.010, PLATE_R + 0.008), 0.010))
    # 3. 牌面
    blend(TILE, coverage(sd_round_rect(u, v, 0.5, 0.5, (PLATE[2] - PLATE[0]) / 2,
                                       (PLATE[3] - PLATE[1]) / 2, PLATE_R), 0.010))
    # 4. 亭檐（折线屋檐 + 两侧翘角）
    blend(ROOF, coverage(polyline_sd(u, v, ROOF_PTS, ROOF_T), 0.008))
    for tx1, ty1, tx2, ty2 in ROOF_TIPS:
        blend(ROOF, coverage(sd_segment(u, v, tx1, ty1, tx2, ty2, ROOF_TIP_T), 0.008))
    # 5. 朱红「中」：方框口 + 中竖（竖笔上下穿出方框）
    blend(RED, coverage(sd_box_ring(u, v, RING_C[0], RING_C[1], RING_HW, RING_HW, RING_R, RING_T), 0.008))
    blend(RED, coverage(sd_segment(u, v, RING_C[0], BAR_Y[0], RING_C[0], BAR_Y[1], BAR_T), 0.008))
    return r, g, b, a


def render(size: int) -> bytes:
    """渲染 size 的 RGBA 像素（4x 超采样后按块平均）。"""
    n = size * SS
    acc = [0.0] * (n * n * 4)  # 预乘累积：r,g,b,a
    inv = 1.0 / n
    for y in range(n):
        v = (y + 0.5) * inv
        row = y * n * 4
        for x in range(n):
            u = (x + 0.5) * inv
            # 主体粗略预筛：底板之外直接跳过（省掉大量距离场计算）
            if u < 0.010 or u > 0.990 or v < 0.010 or v > 0.990:
                continue
            r, g, b, a = sample_color(u, v)
            i = row + x * 4
            acc[i] = r * a
            acc[i + 1] = g * a
            acc[i + 2] = b * a
            acc[i + 3] = a

    out = bytearray(size * size * 4)
    block = SS * SS
    for y in range(size):
        for x in range(size):
            ar = ag = ab = aa = 0.0
            for sy in range(SS):
                base = ((y * SS + sy) * n + x * SS) * 4
                for sx in range(SS):
                    i = base + sx * 4
                    ar += acc[i]
                    ag += acc[i + 1]
                    ab += acc[i + 2]
                    aa += acc[i + 3]
            if aa > 0.0:
                rr = ar / aa
                gg = ag / aa
                bb = ab / aa
            else:
                rr = gg = bb = 0.0
            alpha = aa / block
            o = (y * size + x) * 4
            out[o] = int(max(0.0, min(1.0, rr)) * 255 + 0.5)
            out[o + 1] = int(max(0.0, min(1.0, gg)) * 255 + 0.5)
            out[o + 2] = int(max(0.0, min(1.0, bb)) * 255 + 0.5)
            out[o + 3] = int(max(0.0, min(1.0, alpha)) * 255 + 0.5)
    return bytes(out)


def write_png(path: str, size: int, rgba: bytes) -> None:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        )

    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)  # filter type 0 (None)
        raw += rgba[y * stride:(y + 1) * stride]
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8bit RGBA
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(png)
    print(f"  {path}  {size}x{size}  {len(png)} bytes")


def main() -> int:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    proj = os.path.join(root, "fnos", "deskpark")
    targets = [
        (os.path.join(proj, "ICON.PNG"), 64),
        (os.path.join(proj, "ICON_256.PNG"), 256),
        (os.path.join(proj, "app", "ui", "images", "icon-64.png"), 64),
        (os.path.join(proj, "app", "ui", "images", "icon-256.png"), 256),
    ]
    print("生成图标：")
    cache: dict[int, bytes] = {}
    for path, size in targets:
        if size not in cache:
            cache[size] = render(size)
        write_png(path, size, cache[size])
    print("完成。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
