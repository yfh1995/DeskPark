#!/usr/bin/env bash
# 生成 dkg（崇州断卡钩）语音播报音频包。
#
# 词表：9 个动词 + 18 个牌名（条/筒各 1–9），共 27 条。播放时按「动词 + 牌名」
# 两条拼接（见 apps/web/src/games/dkg/speech.ts），不做 9×18 全组合，体积可控。
#
# 音源：百度翻译 gettts（zh，单一女声，spd=4），逐条拉取后本地后处理：
#   去首尾静音 → 轻微提速 → loudnorm 归一 → 60ms 淡入/淡出 → 尾部留 60ms 余量
#   编码 mono / 44.1kHz / 40kbps mp3。
# 语音来源变化时重跑本脚本即可整体重建，保证音色一致。
#
# 用法：scripts/gen-dkg-voice.sh [输出目录]
set -euo pipefail

OUT=${1:-apps/web/public/audio/dkg}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT"

# 词条 → 文件名（「出牌」不在拍板的 9 个动词里，只用于 speech=all 档，默认不播）
WORDS=(
  "碰:peng"
  "暗杠:angang"
  "直杠:zhigang"
  "补杠:bugang"
  "胡:hu"
  "自摸:zimo"
  "抢杠:qianggang"
  "请胡:qinghu"
  "报胡:baohu"
  "出牌:chupai"
  "一条:tiao1" "二条:tiao2" "三条:tiao3" "四条:tiao4" "五条:tiao5"
  "六条:tiao6" "七条:tiao7" "八条:tiao8" "九条:tiao9"
  "一筒:tong1" "二筒:tong2" "三筒:tong3" "四筒:tong4" "五筒:tong5"
  "六筒:tong6" "七筒:tong7" "八筒:tong8" "九筒:tong9"
)

encode() {
  local text=$1 out=$2 raw="$TMP/raw.mp3"
  local enc
  enc=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$text")
  local tries=0
  until [ -s "$raw" ] && ffprobe -v error -show_entries format=duration -of csv=p=0 "$raw" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -gt 4 ]; then
      echo "!! 拉取失败：$text" >&2
      return 1
    fi
    sleep 0.8
    curl -fsS --max-time 25 -o "$raw" \
      "https://fanyi.baidu.com/gettts?lan=zh&text=${enc}&spd=4&source=web" || true
  done

  ffmpeg -v error -y -i "$raw" -af "\
silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.03,\
areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.03,areverse,\
atempo=1.12,\
loudnorm=I=-17:TP=-2:LRA=7,\
afade=t=in:st=0:d=0.06,areverse,afade=t=in:st=0:d=0.06,areverse,\
apad=pad_dur=0.06" \
    -ac 1 -ar 44100 -codec:a libmp3lame -b:a 40k \
    -map_metadata -1 -write_xing 0 \
    "$OUT/$out.mp3"
  rm -f "$raw"
}

for pair in "${WORDS[@]}"; do
  text=${pair%:*}
  name=${pair##*:}
  encode "$text" "$name"
  printf '%s -> %s (%s bytes)\n' "$text" "$name" "$(stat -c%s "$OUT/$name.mp3")"
done

echo
echo "总数：$(find "$OUT" -name '*.mp3' | wc -l)  总体积：$(du -sh "$OUT" | cut -f1)"
