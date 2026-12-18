#!/usr/bin/env bash
# EOL 分支的旧构建依赖：OpenSSL 1.0.2u / 1.1.1w 与 PCRE1 8.45。
# 仅在 EOL 分支按需构建并缓存到 $HOME/.servon-legacy；校验源码 sha256。
set -euo pipefail

ROOT="${1:?用法：eol-deps.sh <缓存根> [openssl11|openssl10|pcre1|all]...}"
shift
KINDS=("$@")
if [ ${#KINDS[@]} -eq 0 ] || [ "${KINDS[0]}" = "all" ]; then
  KINDS=(openssl11 openssl10 pcre1)
fi
JOBS="${JOBS:-$( (command -v nproc >/dev/null && nproc) || sysctl -n hw.ncpu 2>/dev/null || echo 2 )}"
mkdir -p "$ROOT/src"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

download() {
  local url="$1" out="$2" sha="$3"
  if [ -f "$out" ] && [ "$(sha256_of "$out")" = "$sha" ]; then return 0; fi
  rm -f "$out"
  curl -fsSL --retry 3 --max-time 300 "$url" -o "$out.tmp"
  local actual
  actual="$(sha256_of "$out.tmp")"
  if [ "$actual" != "$sha" ]; then
    echo "::error::sha256 不匹配：$url（期望 $sha，实际 $actual）" >&2
    rm -f "$out.tmp"
    return 1
  fi
  mv "$out.tmp" "$out"
}

build_openssl() {
  local kind="$1" version="$2" url="$3" sha="$4"
  local dest="$ROOT/$kind"
  if [ -x "$dest/bin/openssl" ]; then return 0; fi
  local archive="$ROOT/src/openssl-$version.tar.gz"
  download "$url" "$archive" "$sha"
  local tree="$ROOT/src/openssl-$version"
  rm -rf "$tree"
  tar -xzf "$archive" -C "$ROOT/src"
  (
    cd "$tree"
    case "$(uname -s)/$(uname -m)" in
      Darwin/arm64)
        if [ "$version" = "1.0.2u" ]; then
          # OpenSSL 1.0.2 早于 Apple Silicon：补一个 no-asm 的通用 arm64 target
          if ! grep -q 'darwin64-arm64-cc' Configure; then
            # Perl 按字节读写，避免旧源码版权字符在严格 UTF-8 locale 下被 awk 拒绝
            perl -i.bak -pe 'BEGIN { $target = q{"darwin64-arm64-cc","cc:-arch arm64 -O3 -DL_ENDIAN -Wall::-D_REENTRANT:MACOSX:-Wl,-search_paths_first%:SIXTY_FOUR_BIT_LONG RC4_CHUNK DES_INT DES_UNROLL:${no_asm}:dlfcn:darwin-shared:-fPIC -fno-common:-arch arm64 -dynamiclib:.\$(SHLIB_MAJOR).\$(SHLIB_MINOR).dylib",}; } $_ .= "$target\n" if /^"darwin64-x86_64-cc"/;' Configure
            rm -f Configure.bak
          fi
          ./Configure darwin64-arm64-cc no-asm --prefix="$dest" --openssldir="$dest/ssl" shared
        else
          ./Configure darwin64-arm64-cc --prefix="$dest" --openssldir="$dest/ssl" shared no-tests
        fi
        ;;
      Darwin/x86_64)
        if [ "$version" = "1.0.2u" ]; then
          ./Configure darwin64-x86_64-cc --prefix="$dest" --openssldir="$dest/ssl" shared
        else
          ./Configure darwin64-x86_64-cc --prefix="$dest" --openssldir="$dest/ssl" shared no-tests
        fi
        ;;
      *)
        if [ "$version" = "1.0.2u" ]; then
          ./config --prefix="$dest" --openssldir="$dest/ssl" shared
        else
          ./config --prefix="$dest" --openssldir="$dest/ssl" shared no-tests
        fi
        ;;
    esac
    make -j"$JOBS"
    make install_sw
  )
}

build_pcre1() {
  local dest="$ROOT/pcre1"
  if [ -x "$dest/bin/pcre-config" ]; then return 0; fi
  local archive="$ROOT/src/pcre-8.45.tar.gz"
  download "https://downloads.sourceforge.net/project/pcre/pcre/8.45/pcre-8.45.tar.gz" \
    "$archive" "4e6ce03e0336e8b4a3d6c2b70b1c5e18590a5673a98186da90d4f33c23defc09"
  local tree="$ROOT/src/pcre-8.45"
  rm -rf "$tree"
  tar -xzf "$archive" -C "$ROOT/src"
  (
    cd "$tree"
    ./configure --prefix="$dest" --disable-shared --enable-static
    make -j"$JOBS"
    make install
  )
}

for kind in "${KINDS[@]}"; do
  case "$kind" in
    openssl11)
      build_openssl openssl11 1.1.1w \
        "https://github.com/openssl/openssl/releases/download/OpenSSL_1_1_1w/openssl-1.1.1w.tar.gz" \
        "cf3098950cb4d853ad95c0841f1f9c6d3dc102dccfcacd521d93925208b76ac8"
      ;;
    openssl10)
      build_openssl openssl10 1.0.2u \
        "https://github.com/openssl/openssl/releases/download/OpenSSL_1_0_2u/openssl-1.0.2u.tar.gz" \
        "ecd0c6ffb493dd06707d38b14bb4d8c2288bb7033735606569d8f90f89669d16"
      ;;
    pcre1) build_pcre1 ;;
    *) echo "::warning::未知 EOL 依赖：$kind" >&2 ;;
  esac
done
