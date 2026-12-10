#!/usr/bin/env python3
"""生成闲亭 DeskPark 的图标 PNG（64 / 256 / 180），只用 Python 标准库。

为什么手写 PNG：本机（fnOS 设备）没有 Pillow、ImageMagick、rsvg-convert、inkscape，
只有 python3 与 ffmpeg。zlib + struct 就能读写标准 RGBA PNG，零外部依赖、可重复构建。

两种尺寸策略，**同一个美术来源**：

1. **fnOS 应用图标 —— 整数倍派生**（用户提供的美术稿，脚本不再「画」它）：
       源图 fnos/deskpark/icon-source.png（128x128 RGBA，圆角方底 + 米白亭子剪影）
       → 256x256  2x 双线性放大（预乘 alpha，边缘 2px 平滑过渡，无阶梯）
       → 64x64    2x2 面积平均（直接从 128 降采样，不从 256 再缩）
   产物：
       fnos/deskpark/ICON.PNG                  64x64
       fnos/deskpark/ICON_256.PNG              256x256
       fnos/deskpark/app/ui/images/icon-64.png 64x64
       fnos/deskpark/app/ui/images/icon-256.png 256x256

2. **iOS 主屏幕图标 —— 同一源图的满幅不透明版**：
       apps/web/public/apple-touch-icon.png    180x180  不透明、无圆角、alpha 恒 255
   做法：源图按 s=180/128=1.40625 **均匀**重采样（预乘空间双线性），合成到整幅
   #1F5C4F 底色上。源图自带圆角与透明角，作为图标素材必须丢掉：iOS 会用自己的
   圆角遮罩裁切，自带圆角会被二次裁切、透明角会被填成黑角。
   因为缩放是等比且不裁剪、不偏移，亭子在 180 画布上的占比与源图在 128 画布上
   完全同比例（宽 59.4% / 高 60.9%，纵向光学中心 47.3%）。

源图缺失、不是正方形、尺寸不是 128 时**硬失败**，绝不退回旧的手绘设计。

用法（仓库根目录执行）：
    python3 scripts/gen-icons.py
"""

from __future__ import annotations

import math
import os
import struct
import sys
import zlib

# apple-touch-icon 的满铺底色：与 manifest 的 theme_color、favicon.svg 底板一致。
# iOS 会把透明像素填成黑/白角，所以主屏幕图标必须整幅不透明、且不带自带圆角。
BG_OPAQUE = (0x1F, 0x5C, 0x4F)
# 源图的前景/底色（美术稿里只有这两个颜色，边缘是二者之间的线性混合）。
# 用它把边缘像素还原成「前景覆盖率」，从而在同一把尺子下量亭子 bbox。
FG_COLOR = (0xF4, 0xEC, 0xDC)
TOUCH_ICON_SIZE = 180  # iOS 主屏幕图标的标准尺寸（index.html 的 sizes="180x180"）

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


# ---------------------------------------------------------------- 重采样（预乘空间）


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


def _resample_premultiplied(planes, sw: int, sh: int, dw: int, dh: int):
    """任意比例双线性重采样（预乘空间，像素中心对齐，边缘钳制）。

    128 -> 180 不是整数倍（s=1.40625），现有 `_bilinear_upsample` 只支持整数倍，
    所以这里做通用版：把**整幅**源图映射到**整幅**目标画布——等比、无裁剪、无偏移，
    因此图内任何元素的相对位置与占比都与源图逐点一致（这是 apple-touch-icon 能与
    源图保持 59.4%/60.9% 占比、47.3% 光学中心的根据）。
    """
    pr, pg, pb, pa = planes
    opr = [0.0] * (dw * dh)
    opg = [0.0] * (dw * dh)
    opb = [0.0] * (dw * dh)
    opa = [0.0] * (dw * dh)

    def taps(d: int, s: int, dn: int):
        pos = (d + 0.5) * s / dn - 0.5
        i0 = math.floor(pos)
        frac = pos - i0
        a = i0 if i0 < 0 else (s - 1 if i0 > s - 1 else i0)
        b = i0 + 1
        b = 0 if b < 0 else (s - 1 if b > s - 1 else b)
        return a, b, frac

    xs = [taps(x, sw, dw) for x in range(dw)]
    for y in range(dh):
        y0, y1, fy = taps(y, sh, dh)
        row0 = y0 * sw
        row1 = y1 * sw
        for x in range(dw):
            x0, x1, fx = xs[x]
            w00 = (1 - fx) * (1 - fy)
            w10 = fx * (1 - fy)
            w01 = (1 - fx) * fy
            w11 = fx * fy
            i00 = row0 + x0
            i10 = row0 + x1
            i01 = row1 + x0
            i11 = row1 + x1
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
                         "（64 走 2:1 面积平均、256 走 2x 放大、180 走 1.40625x 重采样的前提）")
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


def render_opaque(source, size: int = TOUCH_ICON_SIZE, base: tuple[int, int, int] = BG_OPAQUE) -> bytes:
    """渲染给 iOS 主屏幕用的不透明图标：底色满铺、无圆角、alpha 恒 255。

    与 `derive_icon()` 的唯一区别是合成方式：这里把**均匀**重采样后的源图层
    合成到整幅 `base` 底色上（`c = 预乘前景 + base * (1 - a)`），于是
    - 源图的圆角/透明角被底色填平 → iOS 不会填黑角、不会二次圆角；
    - 亭子按 s = size/128 等比放大、不裁剪不偏移 → 占比与光学中心跟源图一致。
    """
    sw, sh, planes = source
    dw, dh, (pr, pg, pb, pa) = _resample_premultiplied(planes, sw, sh, size, size)
    assert (dw, dh) == (size, size)
    br = base[0] / 255.0
    bg_ = base[1] / 255.0
    bb = base[2] / 255.0
    out = bytearray(size * size * 4)
    for i in range(size * size):
        a = pa[i]
        if a > 1.0:
            a = 1.0
        o = i * 4
        r = int(max(0.0, min(1.0, pr[i] + br * (1.0 - a))) * 255 + 0.5)
        g = int(max(0.0, min(1.0, pg[i] + bg_ * (1.0 - a))) * 255 + 0.5)
        b = int(max(0.0, min(1.0, pb[i] + bb * (1.0 - a))) * 255 + 0.5)
        # 美术稿自带圆角，它的抗锯齿边缘在透明黑上合成时带了 ±2/255 的取整偏色
        # （实测 772 个半透明边缘像素里有 #205C50 / #206050 这类值）。铺满后这些像素会
        # 留在画布最外圈，肉眼看不出来，但会让「最外一圈 == 纯底色」这条自证失败、
        # 也让 iOS 遮罩边缘多一丝色差。属于底色的像素一律吸附回 base。
        if abs(r - base[0]) <= 2 and abs(g - base[1]) <= 2 and abs(b - base[2]) <= 2:
            r, g, b = base
        out[o] = r
        out[o + 1] = g
        out[o + 2] = b
        out[o + 3] = 255
    return bytes(out)


# ---------------------------------------------------------------- 自证（量图，不靠肉眼）


def measure_pavilion(rgba: bytes, w: int, h: int) -> dict[float, dict[str, float]]:
    """量「亭子」的包围盒：按阈值给结果，方便与源图在同一把尺子下比较。

    覆盖率 = 像素颜色在 底色→前景色 连线上的投影（0..1）；源图与产物都只有这两种
    颜色，边缘像素正好是两者的线性混合，因此这个覆盖率就是该像素的「前景占比」。
    返回 {阈值: {x0,y0,x1,y1,w,h,cx,cy,pct_w,pct_h,pct_cy}}（坐标为像素索引，
    与报告里的「源图 76x78、中心 63.5/60.5」同一口径）。
    """
    vr = FG_COLOR[0] - BG_OPAQUE[0]
    vg = FG_COLOR[1] - BG_OPAQUE[1]
    vb = FG_COLOR[2] - BG_OPAQUE[2]
    vv = vr * vr + vg * vg + vb * vb
    cov = [0.0] * (w * h)
    for i in range(w * h):
        o = i * 4
        if rgba[o + 3] == 0:
            continue
        dr = rgba[o] - BG_OPAQUE[0]
        dg = rgba[o + 1] - BG_OPAQUE[1]
        db = rgba[o + 2] - BG_OPAQUE[2]
        t = (dr * vr + dg * vg + db * vb) / vv
        cov[i] = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)

    out: dict[float, dict[str, float]] = {}
    for th in (0.5, 0.9):
        xs = []
        ys = []
        for y in range(h):
            for x in range(w):
                if cov[y * w + x] >= th:
                    xs.append(x)
                    ys.append(y)
        x0, x1 = min(xs), max(xs)
        y0, y1 = min(ys), max(ys)
        bw, bh = x1 - x0 + 1, y1 - y0 + 1
        out[th] = {
            "x0": x0, "y0": y0, "x1": x1, "y1": y1,
            "w": bw, "h": bh,
            "cx": (x0 + x1) / 2.0, "cy": (y0 + y1) / 2.0,
            "pct_w": 100.0 * bw / w, "pct_h": 100.0 * bh / h,
            "pct_cy": 100.0 * ((y0 + y1) / 2.0) / h,
        }
    return out


def count_red(rgba: bytes, w: int, h: int) -> int:
    """统计朱红像素（r>120 且 r-g>60 且 r-b>60）：旧设计的「中」字口径。"""
    n = 0
    for i in range(w * h):
        o = i * 4
        r, g, b = rgba[o], rgba[o + 1], rgba[o + 2]
        if rgba[o + 3] and r > 120 and r - g > 60 and r - b > 60:
            n += 1
    return n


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


def verify_touch_icon(path: str, source_path: str, size: int = TOUCH_ICON_SIZE) -> None:
    """自证 apple-touch-icon：iOS 规格 + 与源图同比例的几何 + 无旧设计朱红。

    量图不用肉眼、也不依赖外部工具：解码回像素，四角/alpha/主色/亭子 bbox 全部断言。
    """
    w, h, rgba = read_png_rgba(path)
    assert (w, h) == (size, size), f"尺寸 {w}x{h} != {size}x{size}"

    def px(x: int, y: int) -> tuple[int, ...]:
        o = (y * w + x) * 4
        return tuple(rgba[o:o + 4])

    corners = [px(0, 0), px(w - 1, 0), px(0, h - 1), px(w - 1, h - 1)]
    for c in corners:
        assert c[3] == 255, f"角像素透明：{c}"
        assert c[:3] == BG_OPAQUE, f"角像素底色不对：{c[:3]} != {BG_OPAQUE}"
    # 最外一圈整行/整列都必须是纯底色：只有这一条能证明「没有自带圆角、没有内边距」。
    frame = ([px(x, 0) for x in range(w)] + [px(x, h - 1) for x in range(w)]
             + [px(0, y) for y in range(h)] + [px(w - 1, y) for y in range(h)])
    bad = {c for c in frame if c != (*BG_OPAQUE, 255)}
    assert not bad, f"最外一圈不是纯底色（自带圆角或留了内边距）：{list(bad)[:4]}"
    min_alpha = min(rgba[3::4])
    assert min_alpha == 255, f"存在半透明像素：min(alpha)={min_alpha}"
    for x, y in ((w // 2, h // 2), (w // 4, h // 4), (3 * w // 4, 3 * h // 4)):
        assert px(x, y)[:3] in (BG_OPAQUE, FG_COLOR), f"核心区主色异常 ({x},{y}): {px(x, y)}"

    reds = count_red(rgba, w, h)
    assert reds == 0, f"仍有朱红像素 {reds} 个（旧设计的「中」字）"

    sw, sh, srgba = read_png_rgba(source_path)
    src_m = measure_pavilion(srgba, sw, sh)
    out_m = measure_pavilion(rgba, w, h)
    for th in (0.5, 0.9):
        s = src_m[th]
        o = out_m[th]
        dw = abs(o["pct_w"] - s["pct_w"])
        dh = abs(o["pct_h"] - s["pct_h"])
        dcy = abs(o["pct_cy"] - s["pct_cy"])
        assert dw <= 1.0 and dh <= 1.0 and dcy <= 1.0, (
            f"阈值 {th}: 与源图占比不一致 w {o['pct_w']:.2f} vs {s['pct_w']:.2f}、"
            f"h {o['pct_h']:.2f} vs {s['pct_h']:.2f}、cy {o['pct_cy']:.2f} vs {s['pct_cy']:.2f}")
        print(f"    bbox@{th}: {size}px 图 {o['w']}x{o['h']} px "
              f"(宽 {o['pct_w']:.2f}% 高 {o['pct_h']:.2f}% 中心 y {o['pct_cy']:.2f}%)"
              f"  |  源图 {s['w']}x{s['h']} ({s['pct_w']:.2f}% / {s['pct_h']:.2f}% / {s['pct_cy']:.2f}%)")

    colors = {}
    for i in range(w * h):
        o = i * 4
        key = (rgba[o], rgba[o + 1], rgba[o + 2])
        colors[key] = colors.get(key, 0) + 1
    top = sorted(colors.items(), key=lambda kv: -kv[1])[:3]
    print(f"    corners {corners[0]} ×4   min alpha {min_alpha}   size {w}x{h} colortype 6")
    print(f"    主色 Top3: " + "  ".join(
        f"#{c[0]:02X}{c[1]:02X}{c[2]:02X}×{n}" for c, n in top))
    print(f"    朱红像素 (r>120 且 r-g>60 且 r-b>60): {reds}")


def main() -> int:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    proj = os.path.join(root, "fnos", "deskpark")
    source_path = os.path.join(root, SOURCE_REL)

    # 源图先校验、先失败：绝不能在本脚本里悄悄退回旧的手绘图标。
    try:
        source = load_source(source_path)
    except (OSError, ValueError) as exc:
        print(f"错误：无法使用图标源图 {SOURCE_REL}：{exc}", file=sys.stderr)
        print("所有图标以该位图为唯一事实来源（本脚本不再程序化绘制它）。"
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

    # iOS「添加到主屏幕」图标：同一源图的满幅不透明版（等比放大 + 铺底色）。
    # 引用它的地方是 apps/web/index.html 的 <link rel="apple-touch-icon" sizes="180x180">。
    touch_icon = os.path.join(root, "apps", "web", "public", "apple-touch-icon.png")
    print("生成 apple-touch-icon（不透明，无圆角）：")
    write_png(touch_icon, TOUCH_ICON_SIZE, render_opaque(source))
    verify_touch_icon(touch_icon, source_path)
    print("完成。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
