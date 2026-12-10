#!/usr/bin/env python3
"""生成闲亭 DeskPark 的图标 PNG（64 / 256 / 180），只用 Python 标准库。

为什么手写 PNG：本机（fnOS 设备）没有 Pillow、ImageMagick、rsvg-convert、inkscape，
只有 python3 与 ffmpeg。zlib + struct 就能读写标准 RGBA PNG，零外部依赖、可重复构建。

两条渲染路径（同一入口，一次跑完重建全部产物）：

1. **fnOS 应用图标 —— 以位图源图为准**（用户提供的美术稿，脚本不再「画」它）：
       源图 fnos/deskpark/icon-source.png（128x128 RGBA，圆角方底 + 米白亭子剪影）
       → 256x256  2x 双线性放大（预乘 alpha，边缘 2px 平滑过渡，无阶梯）
       → 64x64    2x2 面积平均（直接从 128 降采样，不从 256 再缩）
   源图缺失 / 不是正方形 / 尺寸不是 128 时**硬失败**，绝不退回旧的手绘设计。
   产物：
       fnos/deskpark/ICON.PNG                  64x64
       fnos/deskpark/ICON_256.PNG              256x256
       fnos/deskpark/app/ui/images/icon-64.png 64x64
       fnos/deskpark/app/ui/images/icon-256.png 256x256

2. **iOS 主屏幕图标 —— 仍是程序化绘制**（`sample_color()` / `render()` 那条旧路径）：
       apps/web/public/apple-touch-icon.png    180x180  不透明、无圆角、alpha 恒 255
   画法：深墨绿圆角底 + 米白麻将牌 + 牌顶亭台屋檐折线 + 牌面朱红「中」。
   iOS 会把透明像素填成黑角、还会用自带圆角二次裁切，所以这一张必须满铺不透明；
   它跟飞牛图标是两件事，视觉上不联动。

用法（仓库根目录执行）：
    python3 scripts/gen-icons.py
"""

from __future__ import annotations

import math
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
# apple-touch-icon 的满铺底色：与 manifest 的 theme_color（牌桌主色）一致。
# iOS 会把透明像素填成黑/白角，所以主屏幕图标必须整幅不透明、且不带自带圆角。
BG_OPAQUE = (0x1F, 0x5C, 0x4F)
TOUCH_ICON_SIZE = 180  # iOS 主屏幕图标的标准尺寸（index.html 的 sizes="180x180"）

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


def sample_color(
    u: float, v: float, base: tuple[int, int, int] | None = None
) -> tuple[float, float, float, float]:
    """返回 (r,g,b,a)，已按图层合成，通道 0..1。

    `base=None`（favicon 路径）：画圆角底板，四角自然透明。
    `base=(r,g,b)`（apple-touch-icon 路径）：底色铺满整块画布、不画圆角底板，
    alpha 恒为 1 —— iOS 会用自己的圆角遮罩裁切，图标自带圆角会被二次裁切，
    透明角还会被填成黑色。图层 2..5 的视觉与 favicon 完全一致。
    """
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

    if base is None:
        # 1. 圆角底板（几乎满幅，留一点内边距让图标在桌面上不顶边）
        blend(BG, coverage(sd_round_rect(u, v, 0.5, 0.5, 0.478, 0.478, 0.205), 0.012))
    else:
        # 1'. 满铺不透明底色：没有圆角、没有内边距，整块画布都是它
        blend(base, 1.0)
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


def render(size: int, base: tuple[int, int, int] | None = None) -> bytes:
    """渲染 size 的 RGBA 像素（4x 超采样后按块平均）。

    `base` 透传给 `sample_color`：None = favicon 的圆角透明图；
    给定底色 = apple-touch-icon 的满铺不透明图（alpha 全 255）。
    """
    n = size * SS
    acc = [0.0] * (n * n * 4)  # 预乘累积：r,g,b,a
    inv = 1.0 / n
    for y in range(n):
        v = (y + 0.5) * inv
        row = y * n * 4
        for x in range(n):
            u = (x + 0.5) * inv
            # 主体粗略预筛：底板之外直接跳过（省掉大量距离场计算）。
            # 不透明导出必须整幅铺底，不能跳过——跳过就是透明黑角。
            if base is None and (u < 0.010 or u > 0.990 or v < 0.010 or v > 0.990):
                continue
            r, g, b, a = sample_color(u, v, base)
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
                start = ((y * SS + sy) * n + x * SS) * 4
                for sx in range(SS):
                    i = start + sx * 4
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


def render_opaque(size: int, base: tuple[int, int, int] = BG_OPAQUE) -> bytes:
    """渲染给 iOS 主屏幕用的不透明图标：底色满铺、无圆角、alpha 恒 255。

    与 `render()` 的区别只有底座：不画圆角底板，改成整块画布铺 `base`，
    牌面/亭檐/「中」的视觉完全一致（favicon 继续用 `render()`）。
    """
    return render(size, base)


def verify_opaque_png(path: str, size: int, base: tuple[int, int, int] = BG_OPAQUE) -> None:
    """解析刚写出的 PNG，断言「四角不透明且等于底色、全图 alpha 恒 255、尺寸正确」。

    自证用：iOS 对透明像素填黑角，这一条不成立主屏幕图标就是坏的。
    只支持本脚本自己写的 filter type 0（无滤波），够用且无需 Pillow。
    """
    with open(path, "rb") as fh:
        data = fh.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "不是 PNG"
    pos = 8
    idat = bytearray()
    width = height = depth = ctype = -1
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            width, height, depth, ctype = struct.unpack(">IIBB", body[:10])
            assert depth == 8, f"位深 {depth} != 8"
            assert ctype in (2, 6), f"colortype {ctype} 不支持（需要 2 或 6）"
        elif kind == b"IDAT":
            idat += body
        elif kind == b"IEND":
            break
        pos += 12 + length

    channels = 4 if ctype == 6 else 3
    stride = width * channels
    raw = zlib.decompress(bytes(idat))
    pixels = bytearray(width * height * channels)
    for y in range(height):
        start = y * (stride + 1)
        assert raw[start] == 0, f"第 {y} 行 filter type {raw[start]} != 0"
        pixels[y * stride:(y + 1) * stride] = raw[start + 1:start + 1 + stride]

    def rgba(x: int, y: int) -> tuple[int, ...]:
        o = (y * width + x) * channels
        px = tuple(pixels[o:o + channels])
        return px + (255,) if channels == 3 else px

    assert (width, height) == (size, size), f"尺寸 {width}x{height} != {size}x{size}"
    corners = [rgba(0, 0), rgba(width - 1, 0), rgba(0, width - 1), rgba(width - 1, height - 1)]
    for c in corners:
        assert c[3] == 255, f"角像素透明：{c}"
        assert c[:3] == base, f"角像素底色不对：{c[:3]} != {base}"
    if channels == 4:
        min_alpha = min(pixels[3::4])
        assert min_alpha == 255, f"存在半透明像素：min(alpha)={min_alpha}"
    else:
        min_alpha = 255
    print(f"    corners: {tuple(corners[0])} ×4  ({width}x{height})")
    print(f"    min alpha over all pixels: {min_alpha}")
    print(f"    size: {width}x{height} colortype: {ctype}")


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


# ---------------------------------------------------------------- 位图源图 → fnOS 图标
#
# 飞牛的四个应用图标以用户提供的美术稿为唯一事实来源，脚本不再「画」它们。
# 为什么不用 ffmpeg 做缩放：本脚本必须在没有 ffmpeg 的机器上也能跑（纯标准库
# 是设计前提），ffmpeg 只能当本地对照工具，不能进依赖。

SOURCE_REL = os.path.join("fnos", "deskpark", "icon-source.png")
SOURCE_SIZE = 128  # 源图必须是 128x128：64 正好 2:1 面积平均、256 正好 2x 放大


def read_png_rgba(path: str) -> tuple[int, int, bytes]:
    """读 8bit、非隔行的 PNG，返回 (宽, 高, 直通 RGBA 字节)。

    支持 colortype 6（RGBA）与 2（RGB），滤波类型 0-4 全部实现——用户给的美术稿
    不一定像本脚本自己写出的 PNG 那样「无滤波」。这不是通用 PNG 解码器：
    调色板/灰度/16bit/隔行都会明确报错，绝不猜。
    """
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"{path} 不是 PNG")
    pos = 8
    idat = bytearray()
    width = height = depth = ctype = interlace = -1
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            width, height, depth, ctype, _comp, _filt, interlace = struct.unpack(">IIBBBBB", body[:13])
        elif kind == b"IDAT":
            idat += body
        elif kind == b"IEND":
            break
        pos += 12 + length
    if depth != 8:
        raise ValueError(f"{path}: 只支持 8bit，实际 {depth}")
    if interlace != 0:
        raise ValueError(f"{path}: 不支持隔行 PNG")
    if ctype not in (2, 6):
        raise ValueError(f"{path}: 只支持 colortype 2/6，实际 {ctype}")

    ch = 4 if ctype == 6 else 3
    stride = width * ch
    raw = zlib.decompress(bytes(idat))
    lines = bytearray(width * height * ch)
    prev = bytearray(stride)
    for y in range(height):
        ft = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        if ft == 1:  # Sub
            for i in range(ch, stride):
                line[i] = (line[i] + line[i - ch]) & 0xFF
        elif ft == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ft == 3:  # Average
            for i in range(stride):
                left = line[i - ch] if i >= ch else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ft == 4:  # Paeth
            for i in range(stride):
                a = line[i - ch] if i >= ch else 0
                b = prev[i]
                c = prev[i - ch] if i >= ch else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        elif ft != 0:
            raise ValueError(f"{path}: 第 {y} 行滤波类型 {ft} 非法")
        lines[y * stride:(y + 1) * stride] = line
        prev = line

    if ch == 4:
        return width, height, bytes(lines)
    rgba = bytearray(width * height * 4)
    for i in range(width * height):
        rgba[i * 4:i * 4 + 3] = lines[i * 3:i * 3 + 3]
        rgba[i * 4 + 3] = 255
    return width, height, bytes(rgba)


def _premultiply(w: int, h: int, rgba: bytes):
    """直通 RGBA -> 预乘浮点平面（0..1）。

    重采样必须在预乘空间做：源图全透明像素的 RGB 是 (0,0,0)，直接对 RGB 通道求
    平均会把黑边混进边缘（64px 下肉眼可见的「脏边」）。
    """
    n = w * h
    pr = [0.0] * n
    pg = [0.0] * n
    pb = [0.0] * n
    pa = [0.0] * n
    for i in range(n):
        a = rgba[i * 4 + 3] / 255.0
        pr[i] = rgba[i * 4] / 255.0 * a
        pg[i] = rgba[i * 4 + 1] / 255.0 * a
        pb[i] = rgba[i * 4 + 2] / 255.0 * a
        pa[i] = a
    return pr, pg, pb, pa


def _unpremultiply(n: int, pr, pg, pb, pa) -> bytes:
    """预乘浮点平面 -> 直通 RGBA 字节（四舍五入，alpha=0 时 RGB 写 0）。"""
    out = bytearray(n * 4)
    for i in range(n):
        a = pa[i]
        if a > 0.0:
            out[i * 4] = int(max(0.0, min(1.0, pr[i] / a)) * 255 + 0.5)
            out[i * 4 + 1] = int(max(0.0, min(1.0, pg[i] / a)) * 255 + 0.5)
            out[i * 4 + 2] = int(max(0.0, min(1.0, pb[i] / a)) * 255 + 0.5)
            out[i * 4 + 3] = int(min(1.0, a) * 255 + 0.5)
    return bytes(out)


def _box_downsample(planes, sw: int, sh: int, factor: int):
    """整数倍面积平均降采样（factor:2 => 每个目标像素取 2x2 个源像素的均值）。"""
    pr, pg, pb, pa = planes
    dw, dh = sw // factor, sh // factor
    opr = [0.0] * (dw * dh)
    opg = [0.0] * (dw * dh)
    opb = [0.0] * (dw * dh)
    opa = [0.0] * (dw * dh)
    inv = 1.0 / (factor * factor)
    for y in range(dh):
        for x in range(dw):
            sr = sg = sb = sa = 0.0
            for sy in range(factor):
                row = (y * factor + sy) * sw + x * factor
                for sx in range(factor):
                    i = row + sx
                    sr += pr[i]
                    sg += pg[i]
                    sb += pb[i]
                    sa += pa[i]
            o = y * dw + x
            opr[o] = sr * inv
            opg[o] = sg * inv
            opb[o] = sb * inv
            opa[o] = sa * inv
    return dw, dh, (opr, opg, opb, opa)


def _bilinear_upsample(planes, sw: int, sh: int, factor: int):
    """整数倍双线性放大（像素中心对齐，边缘复制）。

    为什么是双线性而不是最近邻：最近邻在 2x 下把源图的 1px 抗锯齿台阶原样放大成
    2px 硬块，飞檐斜边会出现明显锯齿；双线性在预乘空间插值，斜边过渡保持 2px 线性
    渐变，既不糊过头也没有阶梯。
    """
    pr, pg, pb, pa = planes
    dw, dh = sw * factor, sh * factor
    opr = [0.0] * (dw * dh)
    opg = [0.0] * (dw * dh)
    opb = [0.0] * (dw * dh)
    opa = [0.0] * (dw * dh)

    def taps(d: int, s: int):
        """目标坐标 d 的源坐标（像素中心对齐）与两个整数索引 + 权重。"""
        pos = (d + 0.5) * s / (s * factor) - 0.5
        i0 = math.floor(pos)
        frac = pos - i0
        a = i0 if i0 < 0 else (s - 1 if i0 > s - 1 else i0)
        b = i0 + 1
        b = 0 if b < 0 else (s - 1 if b > s - 1 else b)
        return a, b, frac

    for y in range(dh):
        y0, y1, fy = taps(y, sh)
        for x in range(dw):
            x0, x1, fx = taps(x, sw)
            w00 = (1 - fx) * (1 - fy)
            w10 = fx * (1 - fy)
            w01 = (1 - fx) * fy
            w11 = fx * fy
            i00 = y0 * sw + x0
            i10 = y0 * sw + x1
            i01 = y1 * sw + x0
            i11 = y1 * sw + x1
            o = y * dw + x
            opr[o] = pr[i00] * w00 + pr[i10] * w10 + pr[i01] * w01 + pr[i11] * w11
            opg[o] = pg[i00] * w00 + pg[i10] * w10 + pg[i01] * w01 + pg[i11] * w11
            opb[o] = pb[i00] * w00 + pb[i10] * w10 + pb[i01] * w01 + pb[i11] * w11
            opa[o] = pa[i00] * w00 + pa[i10] * w10 + pa[i01] * w01 + pa[i11] * w11
    return dw, dh, (opr, opg, opb, opa)


def load_source(path: str):
    """读入并校验源图，返回 (宽, 高, 预乘平面)。任何不合规都抛异常（调用方打印后退出）。"""
    w, h, rgba = read_png_rgba(path)
    if w != h:
        raise ValueError(f"{path}: 源图必须是正方形，实际 {w}x{h}")
    if w != SOURCE_SIZE:
        raise ValueError(f"{path}: 源图必须是 {SOURCE_SIZE}x{SOURCE_SIZE}，实际 {w}x{h}"
                         "（64 走 2:1 面积平均、256 走 2x 放大的前提）")
    return w, h, _premultiply(w, h, rgba)


def derive_icon(source, size: int) -> bytes:
    """从源图派生 size x size 的 RGBA 像素。

    size < 源：整数倍面积平均（2:1 时正好是 2x2 均值，最干净，不从中间尺寸再缩）；
    size > 源：整数倍双线性放大。
    """
    sw, sh, planes = source
    if sw % size == 0:
        f = sw // size
        dw, dh, out = _box_downsample(planes, sw, sh, f)
    elif size % sw == 0:
        f = size // sw
        dw, dh, out = _bilinear_upsample(planes, sw, sh, f)
    else:
        raise ValueError(f"源图 {sw} 与目标 {size} 不是整数倍关系，本脚本不做任意比例缩放")
    assert (dw, dh) == (size, size)
    return _unpremultiply(size * size, *out)


def verify_translucent_png(path: str, size: int) -> None:
    """自证：尺寸正确、四角 alpha 近 0（保留圆角）、不是直角满铺方图、有过渡带。"""
    w, h, rgba = read_png_rgba(path)
    assert (w, h) == (size, size), f"{path}: 尺寸 {w}x{h} != {size}x{size}"

    def alpha(x: int, y: int) -> int:
        return rgba[(y * w + x) * 4 + 3]

    corners = [alpha(0, 0), alpha(w - 1, 0), alpha(0, h - 1), alpha(w - 1, h - 1)]
    assert max(corners) <= 8, f"{path}: 四角 alpha {corners} 应接近 0（圆角透明）"
    # 顶部中间列必然不透明：证明四角透明是圆角裁出来的，不是整图缩小/留白
    assert alpha(w // 2, 0) >= 250, f"{path}: 顶边中点 alpha={alpha(w // 2, 0)} < 250"
    # 沿对角方向从 (0,0) 走到顶边中点，必须出现「透明 -> 半透明 -> 不透明」过渡带
    ramp = [alpha(i, 0) for i in range(0, w // 2 + 1)]
    assert any(0 < a < 250 for a in ramp), f"{path}: 缺 alpha 过渡带（像是硬边方图）"
    print(f"    corners alpha {corners}  top-mid alpha {alpha(w // 2, 0)}  "
          f"ramp {[a for a in ramp if a > 0][:6]}…")


def main() -> int:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    proj = os.path.join(root, "fnos", "deskpark")
    source_path = os.path.join(root, SOURCE_REL)

    # 源图先校验、先失败：绝不能在本脚本里悄悄退回旧的手绘 fnOS 图标。
    try:
        source = load_source(source_path)
    except (OSError, ValueError) as exc:
        print(f"错误：无法使用图标源图 {SOURCE_REL}：{exc}", file=sys.stderr)
        print("飞牛图标以该位图为唯一事实来源（本脚本不再程序化绘制它）。"
              "请把用户提供的 128x128 RGBA 美术稿放到该路径后重跑。", file=sys.stderr)
        return 2
    print(f"图标源图：{SOURCE_REL}  {source[0]}x{source[1]} RGBA")

    targets = [
        (os.path.join(proj, "ICON.PNG"), 64),
        (os.path.join(proj, "ICON_256.PNG"), 256),
        (os.path.join(proj, "app", "ui", "images", "icon-64.png"), 64),
        (os.path.join(proj, "app", "ui", "images", "icon-256.png"), 256),
    ]
    print("生成飞牛图标（源图派生）：")
    cache: dict[int, bytes] = {}
    for path, size in targets:
        if size not in cache:
            cache[size] = derive_icon(source, size)
        write_png(path, size, cache[size])
    verify_translucent_png(targets[0][0], 64)
    verify_translucent_png(targets[1][0], 256)

    # iOS「添加到主屏幕」图标：必须不透明、不带圆角（圆角由 iOS 遮罩负责）。
    # 引用它的地方是 apps/web/index.html 的 <link rel="apple-touch-icon" sizes="180x180">。
    touch_icon = os.path.join(root, "apps", "web", "public", "apple-touch-icon.png")
    print("生成 apple-touch-icon（不透明，无圆角）：")
    write_png(touch_icon, TOUCH_ICON_SIZE, render_opaque(TOUCH_ICON_SIZE))
    verify_opaque_png(touch_icon, TOUCH_ICON_SIZE)
    print("完成。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
