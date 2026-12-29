#!/usr/bin/env bash
set -euo pipefail

# helloovo headless Linux daemon installer (self-hosted, zero sudo required)
BAKED_SERVER_URL=__BAKED_SERVER_URL__
NODE_VERSION="__NODE_VERSION__"
BASE_DIR="${HOME}/.local/share/helloovo-daemon"
RT_DIR="${BASE_DIR}/runtime"
APP_DIR="${BASE_DIR}/app"
BIN_DIR="${HOME}/.local/bin"
CONFIG_DIR="${HOME}/.helloovo"
PID_FILE="${CONFIG_DIR}/daemon.pid"
LOG_FILE="${CONFIG_DIR}/daemon.log"

SERVER_URL="${OVO_PUBLIC_BASE_URL:-$BAKED_SERVER_URL}"
SERVER_FLAG_SET=0
PAIRING_CODE=""
DEVICE_NAME=""
DEVICE_NAME_SET=0
ROOTS=()
ROOTS_SET=0
SERVICE_MODE="auto"   # auto | yes | no
START_MODE="auto"     # auto | yes | no
ASSUME_YES=0
SKIP_PAIR=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --server <url>      helloovo server URL (default: baked-in OVO_PUBLIC_BASE_URL)
  --code <code>       10-minute one-time pairing code from Web UI -> Devices
  --name <name>       Device name (default: hostname)
  --root <dir>        Authorized workspace root (repeatable or comma-separated; default: $HOME)
  --service           Install & enable background service without prompting
  --no-service        Do not install a background service
  --start             Start daemon after setup
  --no-start          Do not start daemon after setup
  -y, --yes           Non-interactive mode; accept defaults for unspecified prompts
  --skip-pair         Install daemon runtime/bundle without pairing now
  -h, --help          Show this help message and exit
EOF
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

info() {
  printf '%s\n' "$*" >&2
}

require_arg_value() {
  local flag="$1"
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    die "Option ${flag} requires a value."
  fi
}

append_roots() {
  local raw="$1"
  local IFS=','
  local part
  local parts=()
  read -r -a parts <<< "$raw"
  for part in "${parts[@]}"; do
    part="${part#"${part%%[![:space:]]*}"}"
    part="${part%"${part##*[![:space:]]}"}"
    if [ -n "$part" ]; then
      ROOTS+=("$part")
    fi
  done
}

expand_tilde() {
  local p="$1"
  case "$p" in
    "~") printf '%s\n' "$HOME" ;;
    "~/"*) printf '%s/%s\n' "$HOME" "${p#~/}" ;;
    *) printf '%s\n' "$p" ;;
  esac
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --server)
      require_arg_value "$1" "${2:-}"
      SERVER_URL="$2"
      SERVER_FLAG_SET=1
      shift 2
      ;;
    --server=*)
      SERVER_URL="${1#*=}"
      [ -n "$SERVER_URL" ] || die "Option --server requires a value."
      SERVER_FLAG_SET=1
      shift
      ;;
    --code)
      require_arg_value "$1" "${2:-}"
      PAIRING_CODE="$2"
      shift 2
      ;;
    --code=*)
      PAIRING_CODE="${1#*=}"
      [ -n "$PAIRING_CODE" ] || die "Option --code requires a value."
      shift
      ;;
    --name)
      require_arg_value "$1" "${2:-}"
      DEVICE_NAME="$2"
      DEVICE_NAME_SET=1
      shift 2
      ;;
    --name=*)
      DEVICE_NAME="${1#*=}"
      [ -n "$DEVICE_NAME" ] || die "Option --name requires a value."
      DEVICE_NAME_SET=1
      shift
      ;;
    --root)
      require_arg_value "$1" "${2:-}"
      append_roots "$2"
      ROOTS_SET=1
      shift 2
      ;;
    --root=*)
      val="${1#*=}"
      [ -n "$val" ] || die "Option --root requires a value."
      append_roots "$val"
      ROOTS_SET=1
      shift
      ;;
    --service)
      SERVICE_MODE="yes"
      shift
      ;;
    --no-service)
      SERVICE_MODE="no"
      shift
      ;;
    --start)
      START_MODE="yes"
      shift
      ;;
    --no-start)
      START_MODE="no"
      shift
      ;;
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    --skip-pair)
      SKIP_PAIR=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

HAS_TTY=0
if [ -t 0 ]; then
  HAS_TTY=1
elif ( : </dev/tty ) 2>/dev/null; then
  HAS_TTY=1
fi

INTERACTIVE=0
if [ "$HAS_TTY" -eq 1 ] && [ "$ASSUME_YES" -eq 0 ]; then
  INTERACTIVE=1
fi

prompt_input() {
  local prompt_text="$1"
  local default_value="${2:-}"
  local reply=""
  if [ "$INTERACTIVE" -ne 1 ]; then
    printf '%s\n' "$default_value"
    return 0
  fi
  if [ -t 0 ]; then
    printf '%s' "$prompt_text" >&2
    IFS= read -r reply || reply=""
  else
    printf '%s' "$prompt_text" >/dev/tty
    IFS= read -r reply </dev/tty || reply=""
  fi
  if [ -z "$reply" ]; then
    reply="$default_value"
  fi
  printf '%s\n' "$reply"
}

prompt_yes_no() {
  local prompt_text="$1"
  local default_ans="$2" # y or n
  local ans=""
  if [ "$INTERACTIVE" -ne 1 ]; then
    [ "$default_ans" = "y" ]
    return
  fi
  while true; do
    ans="$(prompt_input "$prompt_text" "$default_ans")"
    case "$(printf '%s' "$ans" | tr '[:upper:]' '[:lower:]')" in
      y|yes) return 0 ;;
      n|no) return 1 ;;
      *) info "Please answer y or n." ;;
    esac
  done
}

validate_server_url() {
  case "$1" in
    http://*|https://*)
      case "$1" in
        *[[:space:]]*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    die "Neither curl nor wget is installed. Please install curl or wget and retry."
  fi
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print tolower($1) }'
  elif [ -n "${NODE_BIN:-}" ]; then
    run_node -e 'const fs=require("node:fs"),c=require("node:crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$file"
  elif command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("node:fs"),c=require("node:crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$file"
  else
    die "Cannot verify SHA-256: install coreutils (sha256sum) or shasum."
  fi
}

verify_sha256() {
  local file="$1"
  local expected
  expected="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
  if ! printf '%s' "$expected" | grep -Eq '^[0-9a-f]{64}$'; then
    die "Invalid SHA-256 checksum format: ${expected}"
  fi
  local actual
  actual="$(compute_sha256 "$file")"
  if [ "$actual" != "$expected" ]; then
    die "SHA-256 mismatch for ${file}: expected ${expected}, got ${actual}"
  fi
}

OS_NAME="$(uname -s)"
if [ "$OS_NAME" != "Linux" ]; then
  die "Unsupported OS: ${OS_NAME}. This installer targets headless Linux."
fi

# Step 0: Confirm server URL FIRST so all downloads use the confirmed URL
SERVER_URL="${SERVER_URL%/}"
if [ "$SERVER_FLAG_SET" -eq 0 ] && [ "$INTERACTIVE" -eq 1 ]; then
  while true; do
    entered_url="$(prompt_input "Server URL [${SERVER_URL}]: " "$SERVER_URL")"
    entered_url="${entered_url%/}"
    if validate_server_url "$entered_url"; then
      SERVER_URL="$entered_url"
      break
    fi
    info "Please enter a valid http:// or https:// URL."
  done
fi
if [ -z "$SERVER_URL" ] || ! validate_server_url "$SERVER_URL"; then
  die "Invalid server URL '${SERVER_URL}'. Pass --server https://your-helloovo.example.com"
fi

# Fast fail in non-interactive mode if we definitely need a pairing code and none was provided
if [ "$INTERACTIVE" -eq 0 ] && [ "$SKIP_PAIR" -eq 0 ] && [ -z "$PAIRING_CODE" ]; then
  if [ ! -f "${CONFIG_DIR}/config.json" ]; then
    die "Non-interactive install requires --code <code> (or --skip-pair to install without pairing). Run with --help for all flags."
  fi
fi

info "helloovo headless daemon installer"
info "Server: ${SERVER_URL}"

NODE_BIN=""
NODE_MODE="direct" # direct | musl-arm64
LOW_MEM_FLAG=""
_INSTALL_TMP_DIR=""

run_node() {
  if [ "$NODE_MODE" = "musl-arm64" ]; then
    "${RT_DIR}/lib/lib/ld-musl-aarch64.so.1" --library-path "${RT_DIR}/lib/lib:${RT_DIR}/lib/usr/lib" "${RT_DIR}/node" "$@"
  else
    "$NODE_BIN" "$@"
  fi
}

node_major_of() {
  "$@" -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0\n'
}

detect_arch() {
  local raw
  raw="$(uname -m)"
  case "$raw" in
    x86_64|amd64) printf 'x64\n' ;;
    aarch64|arm64) printf 'arm64\n' ;;
    *) die "Unsupported CPU architecture: ${raw}" ;;
  esac
}

detect_libc() {
  local ver=""
  if command -v getconf >/dev/null 2>&1; then
    ver="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{ print $2 }' || true)"
    if printf '%s' "$ver" | grep -Eq '^[0-9]+\.[0-9]+'; then
      printf 'glibc %s\n' "$ver"
      return 0
    fi
  fi
  if command -v ldd >/dev/null 2>&1; then
    local ldd_out
    ldd_out="$(ldd --version 2>&1 | head -n 1 || true)"
    if printf '%s' "$ldd_out" | grep -qi musl; then
      printf 'musl 0.0\n'
      return 0
    fi
    ver="$(printf '%s' "$ldd_out" | grep -Eo '[0-9]+\.[0-9]+$' | head -n 1 || true)"
    if [ -n "$ver" ]; then
      printf 'glibc %s\n' "$ver"
      return 0
    fi
  fi
  local libc_so
  for libc_so in /lib/libc-*.so /lib64/libc-*.so /lib/*/libc-*.so; do
    [ -e "$libc_so" ] || continue
    ver="$(printf '%s' "$libc_so" | grep -Eo '[0-9]+\.[0-9]+' | tail -n 1 || true)"
    if [ -n "$ver" ]; then
      printf 'glibc %s\n' "$ver"
      return 0
    fi
  done
  if ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then
    printf 'musl 0.0\n'
    return 0
  fi
  printf 'glibc 0.0\n'
}

glibc_lt_228() {
  local ver="$1"
  local maj min
  maj="${ver%%.*}"
  min="${ver#*.}"
  min="${min%%.*}"
  [ -n "$maj" ] || maj=0
  [ -n "$min" ] || min=0
  if [ "$maj" -lt 2 ]; then
    return 0
  fi
  if [ "$maj" -eq 2 ] && [ "$min" -lt 28 ]; then
    return 0
  fi
  return 1
}

extract_apk_archive() {
  local archive="$1"
  local dest="$2"
  shift 2
  # Alpine APKINDEX.tar.gz and .apk files are concatenated gzip+tar streams;
  # GNU tar -xzf stops at the first EOF block unless fed through gzip -dc | tar -xif -.
  if command -v gzip >/dev/null 2>&1; then
    gzip -dc "$archive" | tar -xif - -C "$dest" "$@"
  elif command -v zcat >/dev/null 2>&1; then
    zcat "$archive" | tar -xif - -C "$dest" "$@"
  else
    die "gzip (or zcat) is required to unpack Alpine .apk runtime libraries."
  fi
}

install_alpine_musl_libs() {
  local tmp_dir="$1"
  local apk_base="https://dl-cdn.alpinelinux.org/alpine/v3.21/main/aarch64"
  info "Downloading Alpine v3.21 runtime libraries (musl, libgcc, libstdc++)..."
  download_file "${apk_base}/APKINDEX.tar.gz" "${tmp_dir}/APKINDEX.tar.gz"
  extract_apk_archive "${tmp_dir}/APKINDEX.tar.gz" "${tmp_dir}" APKINDEX
  mkdir -p "${RT_DIR}/lib"
  local pkg ver apk_file
  for pkg in musl libgcc libstdc++; do
    ver="$(awk -v p="$pkg" '
      $0 == "P:" p { found=1; next }
      found && /^V:/ { print substr($0, 3); exit }
      /^$/ { found=0 }
    ' "${tmp_dir}/APKINDEX")"
    [ -n "$ver" ] || die "Failed to locate Alpine v3.21 package '${pkg}' in APKINDEX."
    apk_file="${pkg}-${ver}.apk"
    download_file "${apk_base}/${apk_file}" "${tmp_dir}/${apk_file}"
    extract_apk_archive "${tmp_dir}/${apk_file}" "${RT_DIR}/lib"
  done
  rm -f "${RT_DIR}/lib/.PKGINFO" "${RT_DIR}/lib/.SIGN."* 2>/dev/null || true
  if [ ! -e "${RT_DIR}/lib/lib/ld-musl-aarch64.so.1" ]; then
    die "Alpine musl loader not found after unpacking into ${RT_DIR}/lib/lib/ld-musl-aarch64.so.1"
  fi
}

install_self_contained_node() {
  local arch libc_info libc_type libc_ver
  arch="$(detect_arch)"
  libc_info="$(detect_libc)"
  libc_type="${libc_info%% *}"
  libc_ver="${libc_info#* }"

  if [ "$INTERACTIVE" -eq 1 ]; then
    if ! prompt_yes_no "Node.js >= 24 not found. Install self-contained Node.js ${NODE_VERSION} to ${RT_DIR} (no sudo)? [Y/n]: " "y"; then
      die "Node.js >= 24 is required. Install it manually or re-run this script to install the self-contained runtime."
    fi
  else
    info "Node.js >= 24 not found; installing self-contained Node.js ${NODE_VERSION} into ${RT_DIR} (no sudo)."
  fi

  command -v tar >/dev/null 2>&1 || die "tar is required to unpack the Node.js runtime."

  local dist_base=""
  local tarball=""
  local needs_alpine_libs=0

  if [ "$arch" = "x64" ]; then
    if [ "$libc_type" = "musl" ]; then
      dist_base="https://unofficial-builds.nodejs.org/download/release/${NODE_VERSION}"
      tarball="node-${NODE_VERSION}-linux-x64-musl.tar.xz"
      NODE_MODE="direct"
    elif glibc_lt_228 "$libc_ver"; then
      dist_base="https://unofficial-builds.nodejs.org/download/release/${NODE_VERSION}"
      tarball="node-${NODE_VERSION}-linux-x64-glibc-217.tar.xz"
      NODE_MODE="direct"
    else
      dist_base="https://nodejs.org/dist/${NODE_VERSION}"
      tarball="node-${NODE_VERSION}-linux-x64.tar.xz"
      NODE_MODE="direct"
    fi
  else
    if [ "$libc_type" = "musl" ] || glibc_lt_228 "$libc_ver"; then
      dist_base="https://unofficial-builds.nodejs.org/download/release/${NODE_VERSION}"
      tarball="node-${NODE_VERSION}-linux-arm64-musl.tar.xz"
      NODE_MODE="musl-arm64"
      needs_alpine_libs=1
    else
      dist_base="https://nodejs.org/dist/${NODE_VERSION}"
      tarball="node-${NODE_VERSION}-linux-arm64.tar.xz"
      NODE_MODE="direct"
    fi
  fi

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  _INSTALL_TMP_DIR="$tmp_dir"
  trap 'if [ -n "${_INSTALL_TMP_DIR:-}" ]; then rm -rf "${_INSTALL_TMP_DIR}"; fi' EXIT

  info "Downloading ${tarball} (${arch}, ${libc_type} ${libc_ver})..."
  mkdir -p "${RT_DIR}"
  download_file "${dist_base}/SHASUMS256.txt" "${tmp_dir}/SHASUMS256.txt"
  local expected_sha
  expected_sha="$(awk -v f="$tarball" '$2 == f || $2 == "*" f { print $1; exit }' "${tmp_dir}/SHASUMS256.txt")"
  [ -n "$expected_sha" ] || die "Could not find checksum for ${tarball} in SHASUMS256.txt."

  download_file "${dist_base}/${tarball}" "${tmp_dir}/${tarball}"
  verify_sha256 "${tmp_dir}/${tarball}" "$expected_sha"

  local node_member="${tarball%.tar.xz}/bin/node"
  if tar -xJf "${tmp_dir}/${tarball}" -C "${tmp_dir}" "$node_member" 2>/dev/null; then
    :
  elif command -v xz >/dev/null 2>&1; then
    xz -dc "${tmp_dir}/${tarball}" | tar -xf - -C "${tmp_dir}" "$node_member"
  else
    die "Unable to extract .tar.xz archive. Please install xz-utils."
  fi

  mv -f "${tmp_dir}/${node_member}" "${RT_DIR}/node.tmp"
  chmod 755 "${RT_DIR}/node.tmp"
  mv -f "${RT_DIR}/node.tmp" "${RT_DIR}/node"
  NODE_BIN="${RT_DIR}/node"

  if [ "$needs_alpine_libs" -eq 1 ]; then
    install_alpine_musl_libs "$tmp_dir"
  fi

  local installed_major
  installed_major="$(node_major_of run_node)"
  if [ "$installed_major" -lt 24 ]; then
    die "Self-contained Node.js failed to run (detected major version: ${installed_major})."
  fi
  info "Installed self-contained Node.js $(run_node -v)"
  rm -rf "$tmp_dir"
  _INSTALL_TMP_DIR=""
}

# Step 1: Ensure Node.js >= 24
if command -v node >/dev/null 2>&1; then
  sys_node="$(command -v node)"
  sys_major="$(node_major_of "$sys_node")"
  if [ "$sys_major" -ge 24 ]; then
    NODE_BIN="$sys_node"
    NODE_MODE="direct"
    info "Using system Node.js $("$NODE_BIN" -v) (${NODE_BIN})"
  fi
fi

if [ -z "$NODE_BIN" ] && [ -x "${RT_DIR}/node" ]; then
  if [ -e "${RT_DIR}/lib/lib/ld-musl-aarch64.so.1" ]; then
    NODE_MODE="musl-arm64"
  else
    NODE_MODE="direct"
  fi
  NODE_BIN="${RT_DIR}/node"
  existing_major="$(node_major_of run_node)"
  if [ "$existing_major" -ge 24 ]; then
    info "Reusing self-contained Node.js $(run_node -v) (${RT_DIR}/node)"
  else
    NODE_BIN=""
    NODE_MODE="direct"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  install_self_contained_node
fi

# Detect low-memory host (< 1024 MB RAM) and cap V8 old-space size automatically
if [ -r /proc/meminfo ]; then
  mem_total_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || printf '0\n')"
  if printf '%s' "$mem_total_kb" | grep -Eq '^[0-9]+$' && [ "$mem_total_kb" -gt 0 ] && [ "$mem_total_kb" -lt 1048576 ]; then
    LOW_MEM_FLAG="--max-old-space-size=96"
    info "Low-memory host detected ($((mem_total_kb / 1024)) MB RAM); adding ${LOW_MEM_FLAG} to launcher."
  fi
fi

# Step 2: Download & SHA-256 verify daemon bundle, write launcher
mkdir -p "$APP_DIR" "$BIN_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

info "Downloading daemon bundle from ${SERVER_URL}/install/ovo.mjs..."
download_file "${SERVER_URL}/install/ovo.mjs" "${APP_DIR}/ovo.mjs.tmp"
download_file "${SERVER_URL}/install/ovo.mjs.sha256" "${APP_DIR}/ovo.mjs.sha256.tmp"
BUNDLE_SHA="$(awk 'NR==1 { print tolower($1) }' "${APP_DIR}/ovo.mjs.sha256.tmp")"
verify_sha256 "${APP_DIR}/ovo.mjs.tmp" "$BUNDLE_SHA"
mv -f "${APP_DIR}/ovo.mjs.tmp" "${APP_DIR}/ovo.mjs"
rm -f "${APP_DIR}/ovo.mjs.sha256.tmp"

# Write ~/.local/bin/ovo launcher
LAUNCHER_TMP="${BIN_DIR}/ovo.tmp"
{
  printf '#!/usr/bin/env bash\n'
  printf 'set -euo pipefail\n'
  if [ "$NODE_MODE" = "musl-arm64" ]; then
    printf 'exec %q --library-path %q %q' "${RT_DIR}/lib/lib/ld-musl-aarch64.so.1" "${RT_DIR}/lib/lib:${RT_DIR}/lib/usr/lib" "${RT_DIR}/node"
  else
    printf 'exec %q' "$NODE_BIN"
  fi
  if [ -n "$LOW_MEM_FLAG" ]; then
    printf ' %q' "$LOW_MEM_FLAG"
  fi
  printf ' %q "$@"\n' "${APP_DIR}/ovo.mjs"
} > "$LAUNCHER_TMP"
chmod 755 "$LAUNCHER_TMP"
mv -f "$LAUNCHER_TMP" "${BIN_DIR}/ovo"

# Ensure ~/.local/bin is in ~/.profile
PROFILE_FILE="${HOME}/.profile"
if ! grep -F '.local/bin' "$PROFILE_FILE" >/dev/null 2>&1; then
  cat >> "$PROFILE_FILE" <<'EOF'

# Added by helloovo daemon installer
if [ -d "$HOME/.local/bin" ]; then
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="$HOME/.local/bin:$PATH" ;;
  esac
fi
EOF
fi
export PATH="${BIN_DIR}:${PATH}"

# Step 3: Interactive Setup Wizard
ALREADY_PAIRED=0
CURRENT_DEVICE_NAME=""
CURRENT_SERVER_URL=""
CURRENT_ROOTS=""
STATUS_JSON="$("${BIN_DIR}/ovo" status 2>/dev/null || true)"
if [ -n "$STATUS_JSON" ]; then
  PARSED_STATUS="$(printf '%s' "$STATUS_JSON" | run_node -e '
    let s = "";
    process.stdin.on("data", (d) => s += d);
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        console.log(j.paired ? "1" : "0");
        console.log(j.deviceName || "");
        console.log(j.serverUrl || "");
        console.log(Array.isArray(j.workspaceRoots) ? j.workspaceRoots.join(", ") : "");
      } catch {
        console.log("0\n\n\n");
      }
    });
  ' 2>/dev/null || printf '0\n\n\n')"
  ALREADY_PAIRED="$(printf '%s\n' "$PARSED_STATUS" | sed -n '1p')"
  if [ "$ALREADY_PAIRED" = "1" ]; then
    CURRENT_DEVICE_NAME="$(printf '%s\n' "$PARSED_STATUS" | sed -n '2p')"
    CURRENT_SERVER_URL="$(printf '%s\n' "$PARSED_STATUS" | sed -n '3p')"
    CURRENT_ROOTS="$(printf '%s\n' "$PARSED_STATUS" | sed -n '4p')"
  fi
fi

DO_PAIR=0
if [ "$SKIP_PAIR" -eq 1 ]; then
  DO_PAIR=0
elif [ -n "$PAIRING_CODE" ]; then
  DO_PAIR=1
elif [ "$ALREADY_PAIRED" = "1" ]; then
  if [ "$INTERACTIVE" -eq 1 ]; then
    if prompt_yes_no "Already paired as \"${CURRENT_DEVICE_NAME}\". Re-pair? [y/N]: " "n"; then
      PAIRING_CODE="$(prompt_input "Pairing code (10-minute code from Web UI -> Devices -> Add Device; blank to cancel): " "")"
      [ -n "$PAIRING_CODE" ] && DO_PAIR=1
    fi
  fi
else
  if [ "$INTERACTIVE" -eq 1 ]; then
    PAIRING_CODE="$(prompt_input "Pairing code (10-minute code from Web UI -> Devices -> Add Device; blank to skip): " "")"
    [ -n "$PAIRING_CODE" ] && DO_PAIR=1
  else
    die "Device is not paired and no --code was provided in non-interactive mode. Pass --code <code> or --skip-pair (see --help)."
  fi
fi

FINAL_DEVICE_NAME="${CURRENT_DEVICE_NAME:-}"
FINAL_ROOTS_DISPLAY="${CURRENT_ROOTS:-}"

if [ "$DO_PAIR" -eq 1 ]; then
  default_name="$(hostname 2>/dev/null || uname -n 2>/dev/null || printf 'helloovo-device')"
  if [ "$DEVICE_NAME_SET" -eq 0 ]; then
    DEVICE_NAME="$(prompt_input "Device name [${default_name}]: " "$default_name")"
  fi
  [ -n "$DEVICE_NAME" ] || DEVICE_NAME="$default_name"

  if [ "$ROOTS_SET" -eq 0 ]; then
    while true; do
      roots_raw="$(prompt_input "Authorized workspace root(s), comma-separated [${HOME}]: " "$HOME")"
      ROOTS=()
      append_roots "$roots_raw"
      if [ "${#ROOTS[@]}" -eq 0 ]; then
        ROOTS=("$HOME")
      fi
      expanded_roots=()
      redo_roots=0
      for r in "${ROOTS[@]}"; do
        er="$(expand_tilde "$r")"
        if [ "$er" = "/" ]; then
          warn 'Authorizing "/" grants this device access to the entire filesystem.'
          if [ "$INTERACTIVE" -eq 1 ]; then
            if ! prompt_yes_no 'Are you sure you want to authorize "/"? [y/N]: ' "n"; then
              redo_roots=1
              break
            fi
          fi
        fi
        if [ ! -d "$er" ]; then
          if [ "$INTERACTIVE" -eq 1 ]; then
            if prompt_yes_no "Directory \"${er}\" does not exist. Create it? [Y/n]: " "y"; then
              mkdir -p "$er"
            else
              warn "Keeping non-existent directory \"${er}\" (create it before using workspace tools)."
            fi
          else
            warn "Workspace root \"${er}\" does not exist yet."
          fi
        fi
        expanded_roots+=("$er")
      done
      if [ "$redo_roots" -eq 0 ]; then
        ROOTS=("${expanded_roots[@]}")
        break
      fi
    done
  else
    expanded_roots=()
    for r in "${ROOTS[@]}"; do
      er="$(expand_tilde "$r")"
      if [ "$er" = "/" ]; then
        warn 'Authorizing "/" grants this device access to the entire filesystem.'
      fi
      if [ ! -d "$er" ]; then
        warn "Workspace root \"${er}\" does not exist yet."
      fi
      expanded_roots+=("$er")
    done
    ROOTS=("${expanded_roots[@]}")
  fi
fi

INSTALL_SERVICE=0
case "$SERVICE_MODE" in
  yes) INSTALL_SERVICE=1 ;;
  no) INSTALL_SERVICE=0 ;;
  auto)
    if [ "$INTERACTIVE" -eq 1 ]; then
      if prompt_yes_no "Enable background service & auto-start on boot? [Y/n]: " "y"; then
        INSTALL_SERVICE=1
      fi
    else
      INSTALL_SERVICE=1
    fi
    ;;
esac

START_NOW=1
if [ "$START_MODE" = "no" ]; then
  START_NOW=0
fi

# Step 4: Execute pairing
if [ "$DO_PAIR" -eq 1 ]; then
  PAIR_ARGS=(pair --server "$SERVER_URL" --code "$PAIRING_CODE" --name "$DEVICE_NAME")
  for r in "${ROOTS[@]}"; do
    PAIR_ARGS+=(--root "$r")
  done
  info "Pairing device \"${DEVICE_NAME}\" with ${SERVER_URL}..."
  "${BIN_DIR}/ovo" "${PAIR_ARGS[@]}"
  ALREADY_PAIRED=1
  FINAL_DEVICE_NAME="$DEVICE_NAME"
  FINAL_ROOTS_DISPLAY="$(IFS=', '; printf '%s' "${ROOTS[*]}")"
  CURRENT_SERVER_URL="$SERVER_URL"
fi

stop_existing_pid() {
  if [ -f "$PID_FILE" ]; then
    local old_pid
    old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if printf '%s' "$old_pid" | grep -Eq '^[0-9]+$' && kill -0 "$old_pid" 2>/dev/null; then
      local cmdline=""
      if [ -r "/proc/${old_pid}/cmdline" ]; then
        cmdline="$(tr '\0' ' ' < "/proc/${old_pid}/cmdline" 2>/dev/null || true)"
      fi
      case "$cmdline" in
        *ovo.mjs*|*"/ovo "*|*helloovo*)
          kill "$old_pid" 2>/dev/null || true
          local i
          for i in 1 2 3 4 5 6; do
            kill -0 "$old_pid" 2>/dev/null || break
            sleep 0.5
          done
          if kill -0 "$old_pid" 2>/dev/null; then
            kill -9 "$old_pid" 2>/dev/null || true
          fi
          ;;
      esac
    fi
    rm -f "$PID_FILE"
  fi
}

start_detached() {
  stop_existing_pid
  mkdir -p "$CONFIG_DIR"
  nohup "${BIN_DIR}/ovo" start >> "$LOG_FILE" 2>&1 < /dev/null &
  printf '%s\n' "$!" > "$PID_FILE"
  info "Started daemon in background (PID $(cat "$PID_FILE"))."
}

LOG_CMD="tail -f ~/.helloovo/daemon.log"
SERVICE_SUMMARY="manual (ovo start)"

# Step 5: Install / start service
if [ "$ALREADY_PAIRED" != "1" ]; then
  if [ "$INSTALL_SERVICE" -eq 1 ]; then
    info "Skipping service start because this device is not paired yet."
  fi
  SERVICE_SUMMARY="not started (unpaired)"
elif [ "$INSTALL_SERVICE" -eq 1 ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
    UNIT_DIR="${HOME}/.config/systemd/user"
    UNIT_FILE="${UNIT_DIR}/helloovo-daemon.service"
    mkdir -p "$UNIT_DIR"
    cat > "$UNIT_FILE" <<'EOF'
[Unit]
Description=helloovo headless device daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%h/.local/bin/ovo start
Restart=always
RestartSec=5
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
EOF
    stop_existing_pid
    systemctl --user daemon-reload
    if [ "$START_NOW" -eq 1 ]; then
      if systemctl --user is-active --quiet helloovo-daemon.service; then
        systemctl --user enable helloovo-daemon.service
        systemctl --user restart helloovo-daemon.service
      else
        systemctl --user enable --now helloovo-daemon.service
      fi
    else
      systemctl --user enable helloovo-daemon.service
    fi
    if command -v loginctl >/dev/null 2>&1; then
      linger_user="${USER:-$(id -un)}"
      if ! loginctl enable-linger "$linger_user" >/dev/null 2>&1; then
        warn "Could not enable lingering automatically. Run 'sudo loginctl enable-linger ${linger_user}' to keep the daemon running after logout."
      fi
    fi
    LOG_CMD="journalctl --user -u helloovo-daemon -f"
    SERVICE_SUMMARY="systemd user service (${UNIT_FILE})"
  elif [ "$(id -u)" -eq 0 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    UNIT_FILE="/etc/systemd/system/helloovo-daemon.service"
    cat > "$UNIT_FILE" <<EOF
[Unit]
Description=helloovo headless device daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${BIN_DIR}/ovo" start
Restart=always
RestartSec=5
Environment="HOME=${HOME}"
Environment="PATH=${BIN_DIR}:/usr/local/bin:/usr/bin:/bin"

[Install]
WantedBy=multi-user.target
EOF
    stop_existing_pid
    systemctl daemon-reload
    if [ "$START_NOW" -eq 1 ]; then
      if systemctl is-active --quiet helloovo-daemon.service; then
        systemctl enable helloovo-daemon.service
        systemctl restart helloovo-daemon.service
      else
        systemctl enable --now helloovo-daemon.service
      fi
    else
      systemctl enable helloovo-daemon.service
    fi
    LOG_CMD="journalctl -u helloovo-daemon -f"
    SERVICE_SUMMARY="systemd system service (${UNIT_FILE})"
  else
    if [ "$START_NOW" -eq 1 ]; then
      start_detached
      SERVICE_SUMMARY="detached process (PID $(cat "$PID_FILE" 2>/dev/null || printf 'unknown'))"
    else
      SERVICE_SUMMARY="not started (--no-start)"
    fi
    info "Boot autostart hint: add a Synology Task Scheduler boot-up task or cron entry: @reboot ${BIN_DIR}/ovo start >> ${LOG_FILE} 2>&1"
  fi
else
  if [ "$START_MODE" = "yes" ]; then
    start_detached
    SERVICE_SUMMARY="detached process (--start)"
  else
    info "Run 'ovo start' anytime to connect."
  fi
fi

# Step 6: Summary
info ""
info "=== helloovo daemon install complete ==="
info "Server:     ${CURRENT_SERVER_URL:-$SERVER_URL}"
info "Device:     ${FINAL_DEVICE_NAME:-(not paired yet)}"
info "Roots:      ${FINAL_ROOTS_DISPLAY:-(not paired yet)}"
info "Service:    ${SERVICE_SUMMARY}"
info "Binary:     ${BIN_DIR}/ovo"
info "MCP config: ~/.helloovo/mcp.json"
info ""
info "Management commands:"
info "  ovo status"
info "  ovo unpair"
if [ "$ALREADY_PAIRED" = "1" ] && [ "$INSTALL_SERVICE" -eq 1 ]; then
  info "  ${LOG_CMD}"
elif [ "$ALREADY_PAIRED" != "1" ]; then
  info "  ovo pair --server ${SERVER_URL} --code <code>"
  info "  ovo start"
fi
