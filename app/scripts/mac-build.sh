#!/usr/bin/env bash
# Builds Bulkhead on macOS (Apple Silicon): checks, tests, bundles, signs with a Developer ID,
# notarizes, and packages a DMG. By default it leaves /Applications untouched unless --install
# (or mode "install") is passed.
#
#   ./scripts/mac-build.sh                 build, sign, notarize, and make DMG (does NOT install)
#   ./scripts/mac-build.sh install         build, sign, notarize, install to /Applications, and verify
#   ./scripts/mac-build.sh quick           sign without notarizing (about 1 minute; local use only)
#   ./scripts/mac-build.sh dmg             build, sign, and notarize both app and DMG for distribution
#   ./scripts/mac-build.sh verify          start the installed app once and check its log
#
# Options: --skip-tests   don't run the unit and end-to-end tests first
#          --install      install the built app into /Applications (and verify)
#          --no-install   leave /Applications untouched (default except for mode "install")
#          --unsigned     build an unsigned local DMG (*-unsigned.dmg); skips notarization
#          --ci           CI mode: preserves CSC_LINK/CSC_KEY_PASSWORD, uses App Store Connect
#                         API key env vars for notarytool when set, and skips /Applications install
#
# Signing identity:
#   Set CSC_NAME to choose a specific "Developer ID Application: ..." identity. If unset and more
#   than one Developer ID Application identity is installed, this script stops rather than guessing.
#
# Notarization:
#   - Local: store credentials once in Keychain:
#       xcrun notarytool store-credentials bulkhead-notary --apple-id <you> --team-id <team>
#   - CI: provide APPLE_API_KEY_PATH (path to AuthKey.p8), APPLE_API_KEY_ID, and APPLE_API_ISSUER.
# Nothing secret is written to a file in this repository.
#
# Written for the bash that ships with macOS (3.2).

set -euo pipefail

MODE="dmg"
SKIP_TESTS=0
INSTALL=0
INSTALL_EXPLICIT=0
UNSIGNED=0
CI_MODE=0
for a in "$@"; do
  case "$a" in
    install)
      MODE="install"
      if [ "$INSTALL_EXPLICIT" = 0 ]; then INSTALL=1; fi
      ;;
    quick | dmg | verify) MODE="$a" ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --install)
      INSTALL=1
      INSTALL_EXPLICIT=1
      ;;
    --no-install)
      INSTALL=0
      INSTALL_EXPLICIT=1
      ;;
    --unsigned) UNSIGNED=1 ;;
    --ci)
      CI_MODE=1
      INSTALL=0
      INSTALL_EXPLICIT=1
      ;;
    *)
      echo "Usage: $0 [dmg|quick|install|verify] [--skip-tests] [--install|--no-install] [--unsigned] [--ci]" >&2
      exit 2
      ;;
  esac
done

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Bulkhead"
INSTALLED="${BULKHEAD_INSTALL_DIR:-/Applications}/$APP_NAME.app"
BUILT="$APP_DIR/release/mac-arm64/$APP_NAME.app"
PROFILE="${NOTARY_PROFILE:-bulkhead-notary}"
TMP_ROOT="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMP_ROOT%/}/bulkhead-build.XXXXXX")"
IDENTITY=""
VERSION=""
DMG=""
USE_API_KEY_NOTARY=0
CI_KEYCHAIN=""
CI_P12=""
CI_KEYCHAINS_SAVED=0
CI_PREV_KEYCHAINS_FILE="$WORK/ci-prev-keychains.txt"

cleanup_ci_keychain() {
  if [ -n "${CI_P12:-}" ] && [ -f "$CI_P12" ]; then
    rm -f "$CI_P12"
    CI_P12=""
  fi
  if [ -n "${CI_KEYCHAIN:-}" ]; then
    /usr/bin/security delete-keychain "$CI_KEYCHAIN" >/dev/null 2>&1 || rm -f "$CI_KEYCHAIN"
    CI_KEYCHAIN=""
  fi
  if [ "${CI_KEYCHAINS_SAVED:-0}" = 1 ] && [ -f "$CI_PREV_KEYCHAINS_FILE" ]; then
    local restored=() line=""
    while IFS= read -r line; do
      [ -n "$line" ] && restored+=("$line")
    done < "$CI_PREV_KEYCHAINS_FILE"
    if [ "${#restored[@]}" -gt 0 ]; then
      /usr/bin/security list-keychains -d user -s "${restored[@]}" >/dev/null 2>&1 || true
    fi
    rm -f "$CI_PREV_KEYCHAINS_FILE"
    CI_KEYCHAINS_SAVED=0
  fi
}

cleanup() {
  local rc=$?
  cleanup_ci_keychain || true
  if [ "$rc" -eq 0 ]; then
    if [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then
      rm -rf "$WORK"
    fi
  else
    if [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then
      printf 'Build logs kept in: %s\n' "$WORK" >&2
    fi
  fi
  return "$rc"
}
trap cleanup EXIT

say() { printf '%s\n' "$*"; }
step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok() { printf '    \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '    \033[33m!\033[0m %s\n' "$*"; }
die() {
  printf '\n\033[31mStopped: %s\033[0m\n' "$*" >&2
  exit 1
}

# run <log name> <what failed> <command…>: quiet unless it fails.
run() {
  local log="$WORK/$1.log" what="$2"
  shift 2
  "$@" >"$log" 2>&1 || {
    tail -n 40 "$log"
    printf '\nFull log saved at: %s\n' "$log" >&2
    die "$what"
  }
}

resolve_identity() {
  if [ "$UNSIGNED" = 1 ]; then
    warn "Unsigned build requested (--unsigned): skipping Developer ID signing and notarization"
    return 0
  fi
  if [ "$CI_MODE" = 1 ] && [ -n "${CSC_LINK:-}" ]; then
    [ -n "${CSC_KEY_PASSWORD:-}" ] || die "CI mode with CSC_LINK requires CSC_KEY_PASSWORD."
    IDENTITY="${CSC_NAME:-}"
    ok "Using CI signing certificate from CSC_LINK${IDENTITY:+ ($IDENTITY)}"
    return 0
  fi
  if [ -n "${CSC_NAME:-}" ]; then
    case "$CSC_NAME" in
      "Developer ID Application:"*) IDENTITY="$CSC_NAME" ;;
      *) IDENTITY="Developer ID Application: $CSC_NAME" ;;
    esac
    ok "Signing as $IDENTITY (from CSC_NAME)"
    return 0
  fi
  local matches count
  matches="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p' || true)"
  count="$(printf '%s\n' "$matches" | sed '/^$/d' | wc -l | tr -d ' ')"
  if [ "$count" -eq 0 ]; then
    die "there's no Developer ID Application certificate in your keychain.
  Create one in Xcode (Settings → Accounts → Manage Certificates → Developer ID Application),
  or pass --unsigned for an unsigned local contributor build."
  fi
  if [ "$count" -gt 1 ]; then
    printf 'Multiple Developer ID Application certificates found:\n%s\n' "$matches" >&2
    die "set CSC_NAME to choose which signing identity to use."
  fi
  IDENTITY="$matches"
  ok "Signing as $IDENTITY"
}

preflight() {
  step "Checking this Mac"
  [ "$(uname -s)" = Darwin ] || die "this script runs on macOS."
  [ "$(uname -m)" = arm64 ] || die "Bulkhead is built for Apple Silicon Macs."
  command -v node >/dev/null 2>&1 || die "Node.js 24 or newer is needed: https://nodejs.org"
  [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || die "Node.js 24 or newer is needed (this Mac has $(node --version))."
  ok "macOS $(sw_vers -productVersion), Node $(node --version)"
  if [ "$MODE" = verify ]; then
    return 0
  fi
  resolve_identity
  if [ "$UNSIGNED" = 0 ] && [ "$MODE" != quick ]; then
    xcrun --find notarytool >/dev/null 2>&1 || die "Apple's command line tools are needed. Run: xcode-select --install"
    if [ -n "${APPLE_API_KEY_PATH:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
      [ -f "$APPLE_API_KEY_PATH" ] || die "APPLE_API_KEY_PATH does not exist: $APPLE_API_KEY_PATH"
      USE_API_KEY_NOTARY=1
      ok "Notarization configured via App Store Connect API key ($APPLE_API_KEY_ID)"
    else
      xcrun notarytool history --keychain-profile "$PROFILE" >/dev/null 2>&1 || die "no notarization credentials under the Keychain profile \"$PROFILE\".
  Store them once with:  xcrun notarytool store-credentials $PROFILE --apple-id <you> --team-id <team>
  or build without notarizing:  $0 quick"
      ok "Notarization credentials are in your Keychain (profile \"$PROFILE\")"
    fi
  fi
}

check_and_test() {
  cd "$APP_DIR"
  if [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    step "Installing dependencies"
    run npm "npm ci failed" npm ci --no-audit --no-fund
    ok "Installed"
  fi
  step "Checking and testing"
  run typecheck "the type check failed" npm run --silent typecheck
  ok "Types check"
  if [ "$SKIP_TESTS" = 1 ]; then
    warn "Tests skipped (--skip-tests)"
    return
  fi
  run unit "the unit tests failed" npm test
  ok "Unit tests pass ($(grep -E '^ℹ pass' "$WORK/unit.log" | awk '{print $3}'))"
  run e2e "the end-to-end test failed" npm run --silent e2e
  ok "End-to-end test: $(grep -E '^All [0-9]+ checks passed' "$WORK/e2e.log" | sed 's/ (work folder.*//')"
  if grep -q '^SKIP' "$WORK/e2e.log"; then
    warn "Skipped: $(grep -m 1 '^SKIP' "$WORK/e2e.log" | sed 's/.*  (\(.*\))$/\1/'). Run the tests again when that's no longer so."
  fi
}

# Decision D13: on castlabs' Electron, Widevine's VMP signature goes on here, after the
# app is assembled and before Apple's code signature. Stock Electron needs nothing.
vmp_sign() {
  if grep -q 'castlabs' "$APP_DIR/package.json"; then
    die "this build uses castlabs' Electron, and its VMP signing step isn't written yet (decision D13)."
  fi
}

run_builder() {
  local log_name="$1" fail_msg="$2"
  shift 2
  if [ "$UNSIGNED" = 1 ]; then
    run "$log_name" "$fail_msg" env -u CSC_LINK -u CSC_KEY_PASSWORD -u CSC_NAME CSC_IDENTITY_AUTO_DISCOVERY=false \
      npx --no-install electron-builder "$@"
  elif [ "$CI_MODE" = 1 ] && [ -n "${CSC_LINK:-}" ]; then
    if [ -n "$IDENTITY" ]; then
      run "$log_name" "$fail_msg" env CSC_NAME="${IDENTITY#Developer ID Application: }" \
        npx --no-install electron-builder "$@"
    else
      run "$log_name" "$fail_msg" npx --no-install electron-builder "$@"
    fi
  else
    run "$log_name" "$fail_msg" env -u CSC_LINK -u CSC_KEY_PASSWORD CSC_NAME="${IDENTITY#Developer ID Application: }" \
      npx --no-install electron-builder "$@"
  fi
}

build_app() {
  step "Building and signing"
  cd "$APP_DIR"
  rm -rf "$APP_DIR/release"
  run bundle "the bundle failed to build" node scripts/build.mjs
  VERSION="$(node -p 'require("./dist/build.json").version')"
  ok "$(tail -n 1 "$WORK/bundle.log")"
  vmp_sign
  run_builder build "the build failed" --mac dir --arm64 -c.mac.notarize=false
  [ -d "$BUILT" ] || die "the build didn't produce $BUILT (see $WORK/build.log)"
  local size
  size="$(du -sm "$BUILT" | awk '{print $1}')"
  [ "$size" -le 300 ] || die "the app is $size MB, over the 300 MB budget (decision D6)."
  if [ "$UNSIGNED" = 1 ]; then
    ok "Built unsigned $APP_NAME $VERSION: $size MB (budget 300)"
    return 0
  fi
  codesign --verify --deep --strict "$BUILT" 2>"$WORK/verify.log" || {
    cat "$WORK/verify.log"
    die "the app's signature doesn't verify."
  }
  local info
  info="$(codesign -dv --verbose=2 "$BUILT" 2>&1)"
  printf '%s\n' "$info" | grep -q "Authority=Developer ID Application" || die "the app isn't signed with a Developer ID."
  printf '%s\n' "$info" | grep -q "flags=.*runtime" || die "the app isn't signed with the hardened runtime, which notarization needs."
  ok "Built $APP_NAME $VERSION, signed with the hardened runtime: $size MB (budget 300)"
}

# notarize <file to submit> <thing to staple> <label>
notarize() {
  local submit="$1" staple="$2" label="$3" status id
  if [ "$USE_API_KEY_NOTARY" = 1 ]; then
    xcrun notarytool submit "$submit" \
      --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" \
      --wait --output-format json >"$WORK/notary.json" 2>"$WORK/notary.err" || true
  else
    xcrun notarytool submit "$submit" --keychain-profile "$PROFILE" --wait --output-format json >"$WORK/notary.json" 2>"$WORK/notary.err" || true
  fi
  status="$(node -e 'try { console.log(require(process.argv[1]).status || "") } catch { console.log("") }' "$WORK/notary.json")"
  id="$(node -e 'try { console.log(require(process.argv[1]).id || "") } catch { console.log("") }' "$WORK/notary.json")"
  if [ "$status" != "Accepted" ]; then
    cat "$WORK/notary.err" >&2 || true
    if [ -n "$id" ]; then
      if [ "$USE_API_KEY_NOTARY" = 1 ]; then
        xcrun notarytool log "$id" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" >&2 || true
      else
        xcrun notarytool log "$id" --keychain-profile "$PROFILE" >&2 || true
      fi
    fi
    die "Apple's notarization result for the $label was: ${status:-no result}."
  fi
  run staple "couldn't attach the notarization ticket to the $label." xcrun stapler staple "$staple"
  run validate "couldn't validate the notarization ticket on the $label." xcrun stapler validate "$staple"
  ok "The $label is notarized (submission $id), stapled, and validated"
}

notarize_app() {
  step "Notarizing the app (usually 1 to 5 minutes)"
  ditto -c -k --keepParent "$BUILT" "$WORK/$APP_NAME.zip"
  notarize "$WORK/$APP_NAME.zip" "$BUILT" "app"
  local assess
  assess="$(spctl --assess --type execute -vv "$BUILT" 2>&1 || true)"
  printf '%s\n' "$assess" | grep -q "source=Notarized Developer ID" || {
    printf '%s\n' "$assess"
    die "Gatekeeper doesn't accept the notarized app."
  }
  ok "Gatekeeper accepted the notarized app"
}

# Sign the DMG in CI using an ephemeral keychain imported from CSC_LINK/CSC_KEY_PASSWORD.
# electron-builder's built-in dmg.sign omits --timestamp and silently skips if no identity matches,
# and deletes its temp keychain after build_app, so mac-build.sh signs with --timestamp directly.
sign_dmg_ci() {
  local dmg="$1" kc_pass prev_line ci_hash
  CI_P12="$WORK/ci-csc.p12"
  CI_KEYCHAIN="$WORK/ci-dmg.keychain-db"

  # Decode CSC_LINK (file path, raw base64, or data: URI) without exposing it on argv.
  (
    umask 077
    node -e '
      const fs = require("fs");
      const raw = (process.env.CSC_LINK || "").trim();
      const out = process.argv[1];
      if (!raw) process.exit(2);
      if (fs.existsSync(raw) && fs.statSync(raw).isFile()) {
        fs.copyFileSync(raw, out);
      } else {
        const b64 = raw.replace(/^data:[^;]*;base64,/i, "").replace(/\s+/g, "");
        const buf = Buffer.from(b64, "base64");
        if (buf.length === 0) process.exit(3);
        fs.writeFileSync(out, buf, { mode: 0o600 });
      }
    ' "$CI_P12"
  ) || die "couldn't decode CSC_LINK for CI DMG signing."

  kc_pass="$(openssl rand -base64 32)"
  /usr/bin/security list-keychains -d user | sed -n 's/^[[:space:]]*"\(.*\)"$/\1/p' > "$CI_PREV_KEYCHAINS_FILE"
  CI_KEYCHAINS_SAVED=1

  local existing=()
  while IFS= read -r prev_line; do
    [ -n "$prev_line" ] && existing+=("$prev_line")
  done < "$CI_PREV_KEYCHAINS_FILE"

  /usr/bin/security create-keychain -p "$kc_pass" "$CI_KEYCHAIN" >/dev/null 2>&1 || die "couldn't create temporary CI keychain for DMG signing."
  /usr/bin/security set-keychain-settings "$CI_KEYCHAIN" >/dev/null 2>&1 || die "couldn't configure temporary CI keychain."
  /usr/bin/security unlock-keychain -p "$kc_pass" "$CI_KEYCHAIN" >/dev/null 2>&1 || die "couldn't unlock temporary CI keychain."
  if [ "${#existing[@]}" -gt 0 ]; then
    /usr/bin/security list-keychains -d user -s "$CI_KEYCHAIN" "${existing[@]}" >/dev/null 2>&1 || die "couldn't add temporary CI keychain to search list."
  else
    /usr/bin/security list-keychains -d user -s "$CI_KEYCHAIN" >/dev/null 2>&1 || die "couldn't set temporary CI keychain search list."
  fi

  /usr/bin/security import "$CI_P12" -k "$CI_KEYCHAIN" -T /usr/bin/codesign -T /usr/bin/security -P "$CSC_KEY_PASSWORD" >/dev/null 2>&1 || die "couldn't import CSC_LINK certificate for DMG signing."
  /usr/bin/security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kc_pass" "$CI_KEYCHAIN" >/dev/null 2>&1 || die "couldn't set key partition list on temporary CI keychain."

  ci_hash="$(/usr/bin/security find-identity -v -p codesigning "$CI_KEYCHAIN" 2>/dev/null | TARGET_IDENTITY="$IDENTITY" node -e '
    const fs = require("fs");
    const out = fs.readFileSync(0, "utf8");
    const wantRaw = (process.env.TARGET_IDENTITY || "").trim();
    const want = wantRaw.replace(/^Developer ID Application:\s*/, "");
    const ids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(Developer ID Application: [^"]+)"/.exec(line);
      if (m) ids.push({ hash: m[1], name: m[2] });
    }
    let matches = ids;
    if (want) {
      const exact = ids.filter((x) => x.name === wantRaw || x.name === "Developer ID Application: " + want);
      matches = exact.length ? exact : ids.filter((x) => x.name.includes(want));
    }
    if (matches.length !== 1) {
      console.error("Expected 1 Developer ID Application identity in CI keychain, found " + matches.length);
      process.exit(1);
    }
    process.stdout.write(matches[0].hash);
  ')" || die "couldn't resolve a unique Developer ID Application identity in the CI keychain."

  run dmgsign "couldn't sign the DMG in CI" codesign --force --sign "$ci_hash" --keychain "$CI_KEYCHAIN" --timestamp "$dmg"
  cleanup_ci_keychain
}

verify_dmg_signature() {
  local dmg="$1" info
  codesign --verify --strict "$dmg" 2>"$WORK/dmg-verify.log" || {
    cat "$WORK/dmg-verify.log"
    die "the DMG's signature doesn't verify."
  }
  info="$(codesign -dv --verbose=2 "$dmg" 2>&1)"
  printf '%s\n' "$info" | grep -q "Authority=Developer ID Application" || die "the DMG isn't signed with a Developer ID."
  printf '%s\n' "$info" | grep -q "Timestamp=" || die "the DMG signature doesn't include a secure timestamp."
  ok "Signed DMG verified (Developer ID + secure timestamp)"
}

# The DMG is built from the finished app, so what it holds is what was notarized.
build_dmg() {
  step "Making the DMG"
  cd "$APP_DIR"
  run_builder dmg "the DMG failed to build" --mac dmg --arm64 --prepackaged "$BUILT" -c.mac.notarize=false
  DMG="$(ls "$APP_DIR"/release/*.dmg 2>/dev/null | head -n 1)"
  [ -n "$DMG" ] || die "the build didn't produce a DMG (see $WORK/dmg.log)"
  if [ "$UNSIGNED" = 1 ]; then
    local unsigned_dmg="${DMG%.dmg}-unsigned.dmg"
    mv "$DMG" "$unsigned_dmg"
    DMG="$unsigned_dmg"
  fi
  local bytes mb
  bytes="$(stat -f %z "$DMG" 2>/dev/null || true)"
  case "$bytes" in
    ''|*[!0-9]*) die "couldn't read the DMG size for $DMG." ;;
  esac
  # Ceiling MiB from exact logical file bytes (du -m counts APFS allocated blocks and can transiently over-report).
  mb=$(( (10#$bytes + 1048575) / 1048576 ))
  # The footprint budgets are limits, not targets (decision D6): a build over one doesn't ship.
  [ "$mb" -le 120 ] || die "the DMG is $mb MB, over the 120 MB budget (decision D6)."
  ok "$(basename "$DMG"): $mb MB (budget 120)"
  if [ "$UNSIGNED" = 0 ] && [ "$MODE" = dmg ]; then
    step "Signing and notarizing the DMG (usually 1 to 5 minutes)"
    if [ "$CI_MODE" = 1 ] && [ -n "${CSC_LINK:-}" ]; then
      sign_dmg_ci "$DMG"
    elif [ -n "$IDENTITY" ]; then
      run dmgsign "couldn't sign the DMG" codesign --force --sign "$IDENTITY" --timestamp "$DMG"
    else
      die "no signing identity available to sign the DMG."
    fi
    verify_dmg_signature "$DMG"
    notarize "$DMG" "$DMG" "DMG"
  fi
}

quit_app() {
  pgrep -x "$APP_NAME" >/dev/null 2>&1 || return 0
  say "    $APP_NAME is running: asking it to quit (it saves what's open first)"
  pkill -TERM -x "$APP_NAME" || true
  local i=0
  while pgrep -x "$APP_NAME" >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -ge 40 ]; then
      pkill -KILL -x "$APP_NAME" || true
      sleep 1
      break
    fi
    sleep 0.5
  done
}

install_app() {
  step "Installing to $(dirname "$INSTALLED")"
  quit_app
  rm -rf "$INSTALLED"
  ditto "$BUILT" "$INSTALLED"
  if [ "$UNSIGNED" = 1 ]; then
    ok "Installed (unsigned local build)"
  elif [ "$MODE" = quick ]; then
    ok "Installed (signed, not notarized)"
  else
    local assess
    assess="$(spctl --assess --type execute -vv "$INSTALLED" 2>&1 || true)"
    printf '%s\n' "$assess" | grep -q "source=Notarized Developer ID" || {
      printf '%s\n' "$assess"
      die "Gatekeeper doesn't accept the installed app as notarized."
    }
    ok "Installed. Gatekeeper: accepted, Notarized Developer ID"
  fi
}

# Starts the installed app once on a throwaway data folder, so nothing of yours is touched, and
# reads its log: did it start, load 1Password, and reach the 1Password app? It is started with a
# debugging port, as something trying to drive it would start it, and must open none.
verify_app() {
  step "Starting the installed app once (about 30 seconds)"
  [ -d "$INSTALLED" ] || die "$INSTALLED isn't installed."
  local data="$WORK/verify-data" log="$WORK/verify-data/logs/bulkhead.log" pid t=0 port
  mkdir -p "$data"
  port="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
  # Reuse the copy of 1Password's extension a real profile already downloaded, if there is one.
  local real="$HOME/Library/Application Support/$APP_NAME"
  if [ -d "$real/extensions" ] && [ -f "$real/state.json" ]; then
    cp -R "$real/extensions" "$data/extensions"
    node -e 'const fs=require("fs");const [from,to,a,b]=process.argv.slice(1);const s=JSON.parse(fs.readFileSync(from,"utf8"));const ext={};for(const [k,v] of Object.entries(s.extensions||{}))ext[k]={...v,dir:v.dir.replace(a,b)};fs.writeFileSync(to,JSON.stringify({version:1,railMode:"list",spaces:{},closed:[],permissions:{},purge:[],extensions:ext}))' \
      "$real/state.json" "$data/state.json" "$real" "$data" 2>/dev/null || true
  fi
  "$INSTALLED/Contents/MacOS/$APP_NAME" --user-data-dir="$data" --remote-debugging-port="$port" >/dev/null 2>&1 &
  pid=$!
  while [ "$t" -lt 60 ]; do
    if grep -q "native messaging ready" "$log" 2>/dev/null; then break; fi
    kill -0 "$pid" 2>/dev/null || break
    t=$((t + 1))
    sleep 1
  done
  # Time for 1Password's helper to answer, or to refuse: it has taken up to seven seconds.
  t=0
  while [ "$t" -lt 15 ]; do
    if grep -q "1Password.* shows \(LOCKED\|UNLOCKED\)\|Native host has exited" "$log" 2>/dev/null; then break; fi
    kill -0 "$pid" 2>/dev/null || break
    t=$((t + 1))
    sleep 1
  done
  sleep 1
  local driven=0
  if nc -z 127.0.0.1 "$port" 2>/dev/null; then driven=1; fi
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  [ -f "$log" ] || die "the installed app wrote no log: it didn't start."
  grep -q "\[app\] ready" "$log" || {
    tail -n 20 "$log"
    die "the installed app didn't finish starting."
  }
  ok "$(grep -m 1 '\[app\] Bulkhead' "$log" | sed 's/^[^]]*\] //')"
  if grep -q "\[error\]" "$log"; then
    grep "\[error\]" "$log" | head -n 5
    die "the installed app logged errors."
  fi
  local loaded=1
  if grep -q "1Password.*loaded in" "$log"; then
    ok "$(grep -m 1 '1Password.*loaded in' "$log" | sed 's/^[^]]*\] //')"
  else
    loaded=0
    warn "1Password's extension didn't load: $(grep -m 1 -o "1Password couldn't be loaded.*" "$log" || echo 'no network, or the Chrome Web Store did not answer')"
  fi
  if [ "$loaded" = 0 ]; then
    :
  elif grep -q "1Password.* shows \(LOCKED\|UNLOCKED\)" "$log"; then
    ok "1Password's app answered: the extension $(grep -m 1 -o 'shows [A-Z]*' "$log" | tr 'A-Z' 'a-z')"
  elif grep -q "Native host has exited" "$log"; then
    warn "1Password's helper started and then closed the connection: the 1Password app doesn't trust this browser yet."
    say "      In 1Password: Settings → Browser → add \"$APP_NAME\" from /Applications as an additional browser."
  elif grep -q "native messaging host not found" "$log"; then
    warn "1Password's helper wasn't found: is 1Password 8 installed, with its browser integration on?"
  else
    warn "1Password's extension loaded but hasn't shown a lock state yet. Open $APP_NAME and look at its 1Password button."
  fi
  [ "$driven" = 0 ] || die "the installed app opened the debugging port it was started with: anything on this Mac could drive it."
  grep -q "remote-debugging-port: refused" "$log" || die "the installed app didn't log that it refused the debugging port."
  ok "Refused the debugging port it was started with"
  if grep -q "\[app\] quit" "$log"; then ok "Quit cleanly"; else warn "the app didn't log a clean quit"; fi
  cp "$log" "$APP_DIR/release/verify.log" 2>/dev/null || true
}

preflight
if [ "$MODE" = verify ]; then
  verify_app
  exit 0
fi
check_and_test
build_app
if [ "$UNSIGNED" = 0 ] && [ "$MODE" != quick ]; then notarize_app; fi
build_dmg
if [ "$INSTALL" = 1 ]; then
  install_app
  verify_app
fi
step "Done"
COMMIT="$(node -p 'require("'"$APP_DIR"'/dist/build.json").commit')"
if [ "$INSTALL" = 1 ]; then
  say "    $APP_NAME $VERSION ($COMMIT) is in $(dirname "$INSTALLED")."
  say "    The window shows the same version, commit and build time at the bottom of the rail."
else
  say "    $APP_NAME $VERSION ($COMMIT) is built in $DMG (not installed)."
fi
