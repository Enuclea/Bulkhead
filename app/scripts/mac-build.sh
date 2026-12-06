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

cleanup() {
  local rc=$?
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
    step "Notarizing the DMG (usually 1 to 5 minutes)"
    if [ -n "$IDENTITY" ]; then
      run dmgsign "couldn't sign the DMG" codesign --sign "$IDENTITY" --timestamp "$DMG"
    fi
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
