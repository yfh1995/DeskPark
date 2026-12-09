#!/usr/bin/env bash
# =============================================================
# build-fpk.sh — 闲亭 DeskPark 飞牛 fnOS 安装包一键构建
#
# 每一步失败即中止：
#   0. 预检      fnpack / npm / node / manifest / 工程目录 / 依赖
#   1. 清舞台    fnos/deskpark/app/{server,web} 旧产物
#   2. 构建      npm run build（web 用 Vite，server 用 esbuild 打单文件）
#   3. 铺产物    apps/web/dist -> app/web/dist，apps/server/dist -> app/server/dist
#   4. 权限      cmd/* 全部 0755（Linux 上权限直接进包）
#   5. 打包      cd fnos/deskpark && fnpack build --nosign
#   6. 校验+出包 外层 cmd 权限 / app.tgz 双产物命中 / manifest checksum == app.tgz md5
#                / 4 个图标尺寸；然后复制到 dist/ 并尝试复制到 /vol1/1000/fpk/
#
# 为什么必须校验：fnpack 报 "Packing successfully" 只说明它打完了，
# 它不检查关键产物是否进包（缺前端、缺入口照样成功），四步核对是唯一可靠门槛。
#
# 用法：bash scripts/build-fpk.sh
# 参数：SKIP_BUILD=1        跳过 npm run build（复用现有 dist/ 产物，调试用）
#       SKIP_DEPS_INSTALL=1 缺少 node_modules 时不要自动 npm ci
#       FPK_UPLOAD_DIR=...  覆盖第二份归档目录（默认 /vol1/1000/fpk）
# =============================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJ="$ROOT/fnos/deskpark"
STAGE_APP="$PROJ/app"
STAGE_SERVER="$STAGE_APP/server"
STAGE_WEB="$STAGE_APP/web"
DIST_DIR="$ROOT/dist"
UPLOAD_DIR="${FPK_UPLOAD_DIR:-/vol1/1000/fpk}"
APP_NAME="deskpark"
ARCH="x64"
TMP=""

step() { echo ""; echo "==> [$1] $2"; }
die()  { echo ""; echo "构建失败: $*" >&2; exit 1; }
cleanup() { [ -n "$TMP" ] && [ -d "$TMP" ] && rm -rf "$TMP"; return 0; }
trap cleanup EXIT

# ---------- 0. 预检 ----------
step "0/6" "预检"
command -v fnpack >/dev/null || die "fnpack 不在 PATH"
command -v npm    >/dev/null || die "npm 不在 PATH"
command -v node   >/dev/null || die "node 不在 PATH"
command -v python3 >/dev/null || die "python3 不在 PATH（用于校验图标尺寸）"
[ -f "$PROJ/manifest" ] || die "manifest 缺失: $PROJ/manifest"
[ -d "$STAGE_APP" ]     || die "工程 app/ 目录缺失: $STAGE_APP"

VERSION="$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$PROJ/manifest" | head -1 | tr -d '[:space:]')"
[ -n "$VERSION" ] || die "无法从 manifest 解析 version"
echo "  版本: $VERSION / $ARCH"
echo "  工程: $PROJ"

# 依赖：没有 node_modules 就装（NODE_ENV=production 会挡住 devDependencies，必须显式 --include=dev）
if [ ! -d "$ROOT/node_modules/vite" ] || [ ! -d "$ROOT/node_modules/esbuild" ]; then
  if [ "${SKIP_DEPS_INSTALL:-0}" = "1" ]; then
    die "缺少构建依赖（vite/esbuild），且 SKIP_DEPS_INSTALL=1"
  fi
  step "0/6" "安装依赖（npm ci --include=dev）"
  ( cd "$ROOT" && env -u NODE_ENV npm ci --include=dev --no-audit --no-fund )
fi

# 图标：缺失就从脚本重新生成（纯标准库，本机无 Pillow/ImageMagick/rsvg）
ICONS=(
  "$PROJ/ICON.PNG"
  "$PROJ/ICON_256.PNG"
  "$PROJ/app/ui/images/icon-64.png"
  "$PROJ/app/ui/images/icon-256.png"
)
MISSING_ICON=0
for f in "${ICONS[@]}"; do [ -f "$f" ] || MISSING_ICON=1; done
if [ "$MISSING_ICON" = "1" ]; then
  step "0/6" "生成图标（python3 scripts/gen-icons.py）"
  python3 "$ROOT/scripts/gen-icons.py"
fi

# ---------- 1. 清舞台 ----------
step "1/6" "清空舞台 app/{server,web}"
rm -rf "$STAGE_SERVER" "$STAGE_WEB"
mkdir -p "$STAGE_SERVER/dist" "$STAGE_WEB/dist"

# ---------- 2. 构建 ----------
if [ "${SKIP_BUILD:-0}" = "1" ]; then
  step "2/6" "跳过构建（SKIP_BUILD=1），复用 apps/*/dist 现有产物"
else
  step "2/6" "构建 web 与 server（npm run build）"
  ( cd "$ROOT" && npm run build )
fi
[ -f "$ROOT/apps/web/dist/index.html" ]      || die "apps/web/dist/index.html 不存在"
[ -f "$ROOT/apps/server/dist/main.js" ]       || die "apps/server/dist/main.js 不存在"
[ -f "$ROOT/apps/server/dist/auth-cli.js" ]   || die "apps/server/dist/auth-cli.js 不存在"

# ---------- 3. 铺产物 ----------
step "3/6" "铺产物到舞台"
cp -a "$ROOT/apps/web/dist/." "$STAGE_WEB/dist/"
cp -a "$ROOT/apps/server/dist/." "$STAGE_SERVER/dist/"
[ -f "$STAGE_WEB/dist/index.html" ]    || die "铺入舞台后缺少 app/web/dist/index.html"
[ -f "$STAGE_SERVER/dist/main.js" ]    || die "铺入舞台后缺少 app/server/dist/main.js"
echo "  web/dist   : $(find "$STAGE_WEB/dist" -type f | wc -l) 个文件"
echo "  server/dist: $(find "$STAGE_SERVER/dist" -type f | wc -l) 个文件（$(du -sh "$STAGE_SERVER/dist" | cut -f1)）"

# 统一权限：构建产物的 umask 不可控（可能出 0700），装到设备后由 run-as=package
# 以 deskpark 用户读取，目录必须 0755、文件必须 0644。
find "$STAGE_APP" -type d -exec chmod 0755 {} +
find "$STAGE_APP" -type f -exec chmod 0644 {} +

# ---------- 4. 权限 ----------
step "4/6" "权限归一（cmd/* 0755，其余 0644/0755）"
# 仓库文件的 umask 不可控（可能出 0700），而 fnpack 会把源文件权限原样写进外层包；
# 装到设备后由 run-as=package 以 deskpark 用户读取，所以在这里统一归一。
find "$PROJ" -type d -exec chmod 0755 {} +
find "$PROJ" -type f ! -path "$PROJ/cmd/*" -exec chmod 0644 {} +
chmod 0755 "$PROJ"/cmd/*
ls -l "$PROJ"/cmd | awk 'NR>1 {print "  " $1, $NF}'

# ---------- 5. 打包 ----------
step "5/6" "fnpack build --nosign"
rm -f "$PROJ/${APP_NAME}.fpk"
( cd "$PROJ" && fnpack build --nosign )
FPK_SRC="$PROJ/${APP_NAME}.fpk"
[ -f "$FPK_SRC" ] || die "fnpack 未产出 $FPK_SRC"

# ---------- 6. 校验 + 出包 ----------
step "6/6" "校验产物（4 项）"
TMP="$(mktemp -d)"

echo ""
echo "[校验 1/4] 外层 tar 清单里的 cmd/* 权限（必须 -rwxr-xr-x）"
CMD_LINES="$(tar -tzvf "$FPK_SRC" | grep -E ' cmd/[A-Za-z_]+$' || true)"
[ -n "$CMD_LINES" ] || die "外层包内没有 cmd/* 条目"
echo "$CMD_LINES" | sed 's/^/  /'
BAD_PERM="$(echo "$CMD_LINES" | awk '$1 != "-rwxr-xr-x" {print}' || true)"
[ -z "$BAD_PERM" ] || die "cmd/* 权限不是 0755: $BAD_PERM"
echo "  OK：$(echo "$CMD_LINES" | wc -l) 个 cmd 脚本全部 0755"

echo ""
echo "[校验 2/4] app.tgz 内关键产物命中"
tar -xzf "$FPK_SRC" -C "$TMP" app.tgz || die "外层包内没有 app.tgz"
tar -tzf "$TMP/app.tgz" > "$TMP/app.list"
grep -qx 'server/dist/main.js'      "$TMP/app.list" || die "app.tgz 内缺少 server/dist/main.js"
grep -qx 'web/dist/index.html'      "$TMP/app.list" || die "app.tgz 内缺少 web/dist/index.html"
grep -qx 'server/dist/auth-cli.js'  "$TMP/app.list" || die "app.tgz 内缺少 server/dist/auth-cli.js"
for hit in 'server/dist/main.js' 'server/dist/auth-cli.js' 'web/dist/index.html' 'ui/config'; do
  echo "  $(grep -qx "$hit" "$TMP/app.list" && echo '命中')  $hit"
done
[ -z "$(grep -E '^app/(server|web)/node_modules/' "$TMP/app.list" || true)" ] || die "app.tgz 内不应包含 node_modules"

echo ""
echo "[校验 3/4] manifest checksum 与 app.tgz 的 md5"
tar -xzf "$FPK_SRC" -C "$TMP" manifest 2>/dev/null || true
[ -f "$TMP/manifest" ] || die "外层包内没有 manifest"
SUM_MANIFEST="$(sed -n 's/^checksum[[:space:]]*=[[:space:]]*//p' "$TMP/manifest" | head -1 | tr -d '[:space:]')"
SUM_ACTUAL="$(md5sum "$TMP/app.tgz" | awk '{print $1}')"
echo "  manifest checksum: ${SUM_MANIFEST:-<空>}"
echo "  app.tgz md5     : $SUM_ACTUAL"
[ -n "$SUM_MANIFEST" ] || die "manifest 缺少 checksum 字段"
[ "$SUM_MANIFEST" = "$SUM_ACTUAL" ] || die "checksum 不一致：manifest=$SUM_MANIFEST app.tgz=$SUM_ACTUAL"
echo "  OK：checksum 一致"

echo ""
echo "[校验 4/4] 图标尺寸（必须是 64x64 / 256x256 PNG）"
python3 - "$PROJ" <<'PY'
import struct, sys, os
proj = sys.argv[1]
targets = [
    ("ICON.PNG", 64), ("ICON_256.PNG", 256),
    ("app/ui/images/icon-64.png", 64), ("app/ui/images/icon-256.png", 256),
]
bad = 0
for rel, want in targets:
    path = os.path.join(proj, rel)
    with open(path, "rb") as fh:
        head = fh.read(33)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        print(f"  FAIL  {rel} 不是 PNG"); bad += 1; continue
    w, h = struct.unpack(">II", head[16:24])
    ok = (w == want and h == want)
    print(f"  {'OK  ' if ok else 'FAIL'}  {rel:32s} {w}x{h}（期望 {want}x{want}）")
    bad += 0 if ok else 1
sys.exit(1 if bad else 0)
PY

# ---------- 出包 ----------
echo ""
mkdir -p "$DIST_DIR"
OUT="$DIST_DIR/${APP_NAME}-${VERSION}-${ARCH}.fpk"
rm -f "$DIST_DIR/${APP_NAME}-"*.fpk
cp -f "$FPK_SRC" "$OUT"
SIZE="$(stat -c%s "$OUT")"
SHA="$(sha256sum "$OUT" | awk '{print $1}')"

if mkdir -p "$UPLOAD_DIR" 2>/dev/null && cp -f "$OUT" "$UPLOAD_DIR/" 2>/dev/null; then
  UPLOAD_NOTE="$UPLOAD_DIR/${APP_NAME}-${VERSION}-${ARCH}.fpk"
else
  UPLOAD_NOTE="(无写权限，跳过；请用 fnos-cli 上传：fnos file upload $UPLOAD_DIR $OUT)"
fi

echo ""
echo "BUILD OK"
echo "  fpk     : $OUT"
echo "  字节数  : $SIZE"
echo "  sha256  : $SHA"
echo "  归档    : $UPLOAD_NOTE"
echo "  版本    : $VERSION / $ARCH"
echo ""
echo "  外层清单:"
tar -tzvf "$OUT" | sed 's/^/    /'
