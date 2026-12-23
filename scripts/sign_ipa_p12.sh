#!/usr/bin/env bash
set -euo pipefail

# 浩子搞钱助手 iOS P12 一键签名脚本（支持 macOS 本地 & GitHub Actions macos-15）
# 自动解析 .mobileprovision（通配符 * / 显式单 AppID / 双描述文件 / App Groups）
# 使用临时独立钥匙串，签完自动清理，不污染系统钥匙串。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_INPUT=""
IPA_INPUT=""
P12_PATH=""
P12_PASS="${P12_PASSWORD:-}"
PROFILE_PATH=""
WIDGET_PROFILE_PATH=""
CUSTOM_BUNDLE_ID=""
WIDGET_MODE="auto"
OUTPUT_IPA=""
SIGN_IDENTITY=""

usage() {
  cat << 'EOF'
用法:
  bash scripts/sign_ipa_p12.sh \
    (--app <HaoziMoneyHelper.app> | --ipa <unsigned.ipa>) \
    --p12 <cert.p12> \
    --password <p12密码> \
    --profile <main.mobileprovision> \
    [--widget-profile <widget.mobileprovision>] \
    [--bundle-id <通配符证书自定义BundleID>] \
    [--widget-mode auto|keep|strip] \
    --output <HaoziMoneyHelper_P12_Signed.ipa>
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) APP_INPUT="$2"; shift 2 ;;
    --ipa) IPA_INPUT="$2"; shift 2 ;;
    --p12) P12_PATH="$2"; shift 2 ;;
    --password) P12_PASS="$2"; shift 2 ;;
    --profile) PROFILE_PATH="$2"; shift 2 ;;
    --widget-profile) WIDGET_PROFILE_PATH="$2"; shift 2 ;;
    --bundle-id) CUSTOM_BUNDLE_ID="$2"; shift 2 ;;
    --widget-mode) WIDGET_MODE="$2"; shift 2 ;;
    --output) OUTPUT_IPA="$2"; shift 2 ;;
    --identity) SIGN_IDENTITY="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$P12_PATH" || -z "$PROFILE_PATH" || -z "$OUTPUT_IPA" ]]; then
  echo "ERROR: --p12, --profile, --output 为必填参数" >&2
  usage
  exit 1
fi
if [[ -z "$APP_INPUT" && -z "$IPA_INPUT" ]]; then
  echo "ERROR: 必须提供 --app 或 --ipa 之一" >&2
  exit 1
fi
if [[ ! -f "$P12_PATH" ]]; then
  echo "ERROR: 找不到 P12 文件: $P12_PATH" >&2
  exit 1
fi
if [[ ! -f "$PROFILE_PATH" ]]; then
  echo "ERROR: 找不到描述文件: $PROFILE_PATH" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/haozi_p12_sign.XXXXXX")"
KEYCHAIN_PATH="$WORK_DIR/haozi_tmp.keychain-db"
ORIG_KEYCHAINS=()
while IFS= read -r line; do
  clean="$(echo "$line" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
  [[ -n "$clean" ]] && ORIG_KEYCHAINS+=("$clean")
done < <(security list-keychains -d user)

cleanup() {
  if [[ -f "$KEYCHAIN_PATH" ]]; then
    security delete-keychain "$KEYCHAIN_PATH" >/dev/null 2>&1 || true
  fi
  if [[ ${#ORIG_KEYCHAINS[@]} -gt 0 ]]; then
    security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

mkdir -p "$WORK_DIR/Payload"
if [[ -n "$APP_INPUT" ]]; then
  APP_BASENAME="$(basename "$APP_INPUT")"
  ditto "$APP_INPUT" "$WORK_DIR/Payload/$APP_BASENAME"
else
  unzip -q "$IPA_INPUT" -d "$WORK_DIR/unzipped"
  FOUND_APP="$(find "$WORK_DIR/unzipped/Payload" -maxdepth 1 -name '*.app' | head -n 1)"
  if [[ -z "$FOUND_APP" ]]; then
    echo "ERROR: IPA 中未找到 Payload/*.app" >&2
    exit 1
  fi
  APP_BASENAME="$(basename "$FOUND_APP")"
  ditto "$FOUND_APP" "$WORK_DIR/Payload/$APP_BASENAME"
fi

APP_DIR="$WORK_DIR/Payload/$APP_BASENAME"
WIDGET_DIR="$APP_DIR/PlugIns/HaoziWidgetExtension.appex"

# 1. 解码 .mobileprovision
security cms -D -i "$PROFILE_PATH" > "$WORK_DIR/main_profile.plist"
WIDGET_PROFILE_PLIST=""
if [[ -n "$WIDGET_PROFILE_PATH" && -f "$WIDGET_PROFILE_PATH" ]]; then
  security cms -D -i "$WIDGET_PROFILE_PATH" > "$WORK_DIR/widget_profile.plist"
  WIDGET_PROFILE_PLIST="$WORK_DIR/widget_profile.plist"
fi

# 2. 解析描述文件并生成严格匹配的 Entitlements + 更新 Info.plist
WIDGET_INFO_ARG=""
WIDGET_ENT_ARG=""
if [[ -d "$WIDGET_DIR" ]]; then
  WIDGET_INFO_ARG="$WIDGET_DIR/Info.plist"
  WIDGET_ENT_ARG="$WORK_DIR/widget_entitlements.plist"
fi

SUMMARY_JSON="$WORK_DIR/summary.json"
python3 "$SCRIPT_DIR/p12_profile_tool.py" \
  --main-profile-plist "$WORK_DIR/main_profile.plist" \
  --widget-profile-plist "$WIDGET_PROFILE_PLIST" \
  --main-info-plist "$APP_DIR/Info.plist" \
  --widget-info-plist "$WIDGET_INFO_ARG" \
  --main-entitlements-out "$WORK_DIR/main_entitlements.plist" \
  --widget-entitlements-out "$WIDGET_ENT_ARG" \
  --custom-bundle-id "$CUSTOM_BUNDLE_ID" \
  --widget-mode "$WIDGET_MODE" \
  --summary-json "$SUMMARY_JSON"

KEEP_WIDGET="$(python3 -c 'import json,sys; print("1" if json.load(open(sys.argv[1]))["keep_widget"] else "0")' "$SUMMARY_JSON")"

if [[ -d "$WIDGET_DIR" ]]; then
  if [[ "$KEEP_WIDGET" == "1" ]]; then
    if [[ -n "$WIDGET_PROFILE_PATH" && -f "$WIDGET_PROFILE_PATH" ]]; then
      cp "$WIDGET_PROFILE_PATH" "$WIDGET_DIR/embedded.mobileprovision"
    else
      cp "$PROFILE_PATH" "$WIDGET_DIR/embedded.mobileprovision"
    fi
  else
    echo ">>> 正在剥离 PlugIns/HaoziWidgetExtension.appex 以兼容单 AppID 描述文件..."
    rm -rf "$APP_DIR/PlugIns"
  fi
fi

cp "$PROFILE_PATH" "$APP_DIR/embedded.mobileprovision"

# 3. 导入 P12 到临时独立钥匙串
KC_PASS="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24 || echo 'HaoziTempKeychainPass2026')"
security create-keychain -p "$KC_PASS" "$KEYCHAIN_PATH"
security set-keychain-settings -lut 1800 "$KEYCHAIN_PATH"
security unlock-keychain -p "$KC_PASS" "$KEYCHAIN_PATH"
security list-keychains -d user -s "$KEYCHAIN_PATH" "${ORIG_KEYCHAINS[@]}"

security import "$P12_PATH" \
  -k "$KEYCHAIN_PATH" \
  -P "$P12_PASS" \
  -f pkcs12 \
  -A \
  -T /usr/bin/codesign \
  -T /usr/bin/security

security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KEYCHAIN_PATH" >/dev/null

if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning "$KEYCHAIN_PATH" | awk '/1\)/{print $2; exit}')"
fi
if [[ -z "$SIGN_IDENTITY" ]]; then
  echo "ERROR: 未在 P12 证书中找到可用的代码签名身份（请检查密码或证书是否已过期/缺少私钥）" >&2
  security find-identity -v -p codesigning "$KEYCHAIN_PATH" >&2 || true
  exit 1
fi
echo ">>> 使用签名身份 SHA-1: $SIGN_IDENTITY"

# 4. 由内而外严格签名（Frameworks -> PlugIns -> Main App）
if [[ -d "$APP_DIR/Frameworks" ]]; then
  while IFS= read -r -d '' fw; do
    codesign --force --sign "$SIGN_IDENTITY" --keychain "$KEYCHAIN_PATH" --timestamp=none "$fw"
  done < <(find "$APP_DIR/Frameworks" -maxdepth 1 \( -name '*.dylib' -o -name '*.framework' \) -print0)
fi

if [[ "$KEEP_WIDGET" == "1" && -d "$WIDGET_DIR" ]]; then
  codesign --force \
    --sign "$SIGN_IDENTITY" \
    --keychain "$KEYCHAIN_PATH" \
    --entitlements "$WORK_DIR/widget_entitlements.plist" \
    --timestamp=none \
    "$WIDGET_DIR"
fi

codesign --force \
  --sign "$SIGN_IDENTITY" \
  --keychain "$KEYCHAIN_PATH" \
  --entitlements "$WORK_DIR/main_entitlements.plist" \
  --timestamp=none \
  "$APP_DIR"

# 5. 深度校验签名
codesign --verify --deep --strict --verbose=2 "$APP_DIR"

# 6. 打包 .ipa
OUT_ABS="$(cd "$(dirname "$OUTPUT_IPA")" 2>/dev/null && pwd)/$(basename "$OUTPUT_IPA")"
mkdir -p "$(dirname "$OUT_ABS")"
rm -f "$OUT_ABS"
find "$WORK_DIR/Payload" -name '.DS_Store' -delete
(cd "$WORK_DIR" && zip -qry "$OUT_ABS" Payload)

echo ">>> P12 签名完成: $OUT_ABS"
cat "$SUMMARY_JSON"
