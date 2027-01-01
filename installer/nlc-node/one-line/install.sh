#!/bin/sh
# NLC Node installer for Mac and Linux. Run it with:  curl -fsSL __NLC_ORIGIN__/downloads/nlc-node/install.sh | sh
# It installs for your user only (no password, no administrator rights), starts NLC Node and opens its window.
# Remove it again with:  curl -fsSL __NLC_ORIGIN__/downloads/nlc-node/install.sh | sh -s -- --uninstall
# Your own folders and the NLC Trash folder are never touched.

ORIGIN='__NLC_ORIGIN__'
LINK_DEFAULT='__NLC_LINK__'
LABEL='com.nlc.node'

say() { printf '%s\n' "$*"; }
fail() { printf '\nNLC Node could not be installed: %s\n' "$*" >&2; exit 1; }

validate_download_base() {
  (
    LC_ALL=C
    export LC_ALL
    _raw="$1"
    [ -n "$_raw" ] || exit 1
    case "$_raw" in
      *[!A-Za-z0-9:._~/-]*) exit 1 ;;
    esac
    case "$_raw" in
      https://*)
        _rest="${_raw#https://}"
        case "$_rest" in
          */*) _hostport="${_rest%%/*}"; _path="/${_rest#*/}" ;;
          *) _hostport="$_rest"; _path="" ;;
        esac
        case "$_hostport" in
          *:*)
            _host="${_hostport%%:*}"
            _port="${_hostport#*:}"
            case "$_port" in ''|*[!0-9]*|??????*) exit 1 ;; esac ;;
          *)
            _host="$_hostport" ;;
        esac
        [ -n "$_host" ] || exit 1
        case "$_host" in .*|*.|*..*|*[!A-Za-z0-9.-]*) exit 1 ;; esac
        _rem="$_host"
        while [ -n "$_rem" ]; do
          case "$_rem" in
            *.*) _lbl="${_rem%%.*}"; _rem="${_rem#*.}" ;;
            *) _lbl="$_rem"; _rem="" ;;
          esac
          [ -n "$_lbl" ] || exit 1
          [ "${#_lbl}" -le 63 ] || exit 1
          case "$_lbl" in -*|*-|*[!A-Za-z0-9-]*) exit 1 ;; esac
        done ;;
      http://127.0.0.1/*|http://127.0.0.1:*/*|http://localhost/*|http://localhost:*/*)
        _rest="${_raw#http://}"
        _hostport="${_rest%%/*}"
        _path="/${_rest#*/}"
        case "$_hostport" in
          *:*)
            _port="${_hostport#*:}"
            case "$_port" in ''|*[!0-9]*|??????*) exit 1 ;; esac ;;
        esac ;;
      *)
        exit 1 ;;
    esac
    case "$_path" in
      *:*|*/..|*/../*) exit 1 ;;
    esac
    exit 0
  )
}

main() {
  UNINSTALL=0
  for arg in "$@"; do
    case "$arg" in --uninstall) UNINSTALL=1 ;; esac
  done
  [ "${NLC_NODE_UNINSTALL:-}" = "1" ] && UNINSTALL=1

  # A Linux computer has its own steps (a systemd user service instead of a launchd job, no window program).
  if [ "${NLC_NODE_FORCE_MAC:-}" != "1" ] && [ "$(uname -s)" = "Linux" ]; then
    linux_main "$@"
    return $?
  fi
  # NLC_NODE_FORCE_MAC / NLC_NODE_FORCE_ARCH exist only so the Mac steps can be rehearsed on a Linux test machine.
  if [ "${NLC_NODE_FORCE_MAC:-}" != "1" ] && [ "$(uname -s)" != "Darwin" ]; then
    fail "this installer is for a Mac or a Linux computer. On Windows, open PowerShell and use the Windows line from your NLC dashboard."
  fi
  ARCH_RAW="${NLC_NODE_FORCE_ARCH:-$(uname -m)}"
  case "$ARCH_RAW" in
    arm64|aarch64) KIND='mac-arm64' ;;
    x86_64|amd64)
      KIND='mac-x64'
      # A Terminal running under Rosetta reports Intel on an Apple-chip Mac; trust the hardware.
      if [ -z "${NLC_NODE_FORCE_ARCH:-}" ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = "1" ]; then KIND='mac-arm64'; fi ;;
    *) fail "this Mac's chip ($ARCH_RAW) is not supported." ;;
  esac

  [ -n "${HOME:-}" ] || fail "no home folder was found."
  BASE="$HOME/Library/Application Support/NLC Node"
  APP_DIR="$BASE/app"
  APP="$APP_DIR/NLC Node.app"
  HOST_BIN="$APP/Contents/MacOS/NLC Node Host"
  LAUNCHER="$APP/Contents/MacOS/NLC Node"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  UID_NUM="$(id -u)"

  if [ "$UNINSTALL" = "1" ]; then
    say "Removing NLC Node from this Mac..."
    # Remove wired agent hooks and local OpenSky MCP registrations before stopping and removing the host.
    [ -x "$HOST_BIN" ] && "$HOST_BIN" --cleanup-hooks >/dev/null 2>&1
    # Take the restart supervisor away first, or it would start NLC Node again right after it is stopped.
    [ -x "$HOST_BIN" ] && "$HOST_BIN" --remove-supervision >/dev/null 2>&1
    [ -x "$HOST_BIN" ] && "$HOST_BIN" --stop >/dev/null 2>&1
    if command -v launchctl >/dev/null 2>&1; then
      launchctl bootout "gui/$UID_NUM/$LABEL" >/dev/null 2>&1
      launchctl unload "$PLIST" >/dev/null 2>&1
    fi
    rm -f "$PLIST"
    case "$BASE" in */"Application Support/NLC Node") rm -rf "$BASE" ;; esac
    say "NLC Node is removed. Your folders and the NLC Trash folder were left exactly as they were."
    return 0
  fi

  say "Installing NLC Node for this Mac (no password needed)..."
  DL_TMP=""
  TMP=""
  trap '[ -n "$DL_TMP" ] && rm -rf "$DL_TMP"; [ -n "$TMP" ] && rm -rf "$TMP"' EXIT

  if [ -n "${NLC_NODE_PREUNPACKED_DIR:-}" ] && [ -d "$NLC_NODE_PREUNPACKED_DIR/NLC Node.app" ] && [ -n "${NLC_NODE_PREUNPACKED_SHA:-}" ]; then
    WANT="$NLC_NODE_PREUNPACKED_SHA"
    [ -z "${NLC_NODE_EXPECT_SHA:-}" ] || [ "$NLC_NODE_EXPECT_SHA" = "$WANT" ] || fail "the published build is not the one that was announced. Nothing was installed."
    UNPACKED_APP="$NLC_NODE_PREUNPACKED_DIR/NLC Node.app"
  else
    DL_TMP="$(mktemp -d "${TMPDIR:-/tmp}/nlc-node.XXXXXX")" || fail "could not make a temporary folder."
    say "1/5  Downloading NLC Node..."
    case "$KIND" in
      mac-arm64) CANONICAL_FILE='payload-macos-arm64.tar.gz' ;;
      mac-x64) CANONICAL_FILE='payload-macos-x64.tar.gz' ;;
      *) CANONICAL_FILE="payload-$KIND.tar.gz" ;;
    esac
    PAYLOAD_URL="$ORIGIN/downloads/nlc-node/payload/$KIND.tar.gz"
    SHA_URL="$ORIGIN/downloads/nlc-node/payload/$KIND.tar.gz.sha256"
    if [ -n "${NLC_NODE_DOWNLOAD_BASE:-}" ]; then
      validate_download_base "$NLC_NODE_DOWNLOAD_BASE" || fail "the download address is not allowed. Nothing was installed."
      DL_BASE="$NLC_NODE_DOWNLOAD_BASE"
      while :; do case "$DL_BASE" in */) DL_BASE="${DL_BASE%/}" ;; *) break ;; esac; done
      PAYLOAD_URL="$DL_BASE/$CANONICAL_FILE"
      SHA_URL="$DL_BASE/$CANONICAL_FILE.sha256"
    fi
    curl -fsSL "$PAYLOAD_URL" -o "$DL_TMP/payload.tar.gz" || fail "the download did not work. NLC may still be preparing it; please try again in a few minutes."
    curl -fsSL "$SHA_URL" -o "$DL_TMP/payload.sha256" || fail "the download check file did not arrive. Please try again."
    WANT="$(awk '{print $1; exit}' "$DL_TMP/payload.sha256")"
    if command -v shasum >/dev/null 2>&1; then GOT="$(shasum -a 256 "$DL_TMP/payload.tar.gz" | awk '{print $1}')"; else GOT="$(sha256sum "$DL_TMP/payload.tar.gz" | awk '{print $1}')"; fi
    [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || fail "the download is damaged (its check did not match). Nothing was installed. Please try again."
    # A self-update names the build the server announced; anything else is refused.
    [ -z "${NLC_NODE_EXPECT_SHA:-}" ] || [ "$NLC_NODE_EXPECT_SHA" = "$WANT" ] || fail "the published build is not the one that was announced. Nothing was installed."

    say "2/5  Putting it in place..."
    # Not in the temporary folder: a move keeps the permissions a file was made with there. This is unpacked where it will stay.
    mkdir -p "$APP_DIR" || fail "could not make the NLC Node folder."
    TMP="$(mktemp -d "$APP_DIR/.new.XXXXXX")" || fail "could not make a folder to unpack in."
    mkdir -p "$TMP/unpacked" && tar -xzf "$DL_TMP/payload.tar.gz" -C "$TMP/unpacked" || fail "the download could not be unpacked."
    [ -d "$TMP/unpacked/NLC Node.app" ] || fail "the download did not hold NLC Node."
    UNPACKED_APP="$TMP/unpacked/NLC Node.app"
    # Hand off to the installer bundled inside the release payload so self-updates never depend on a stale server copy.
    PAYLOAD_INSTALLER="$UNPACKED_APP/Contents/Resources/node-install/install.sh"
    if [ "${NLC_NODE_HANDOFF:-0}" != "1" ] && [ -f "$PAYLOAD_INSTALLER" ]; then
      _tok_o='__NL''C_ORIGIN__'
      _tok_l='__NL''C_LINK__'
      _esc_o="$(printf '%s' "$ORIGIN" | sed 's/[&|\\]/\\&/g')"
      _esc_l="$(printf '%s' "$LINK_DEFAULT" | sed 's/[&|\\]/\\&/g')"
      sed -e "s|$_tok_o|$_esc_o|g" -e "s|$_tok_l|$_esc_l|g" "$PAYLOAD_INSTALLER" > "$TMP/handoff-install.sh"
      NLC_NODE_HANDOFF=1 NLC_NODE_PREUNPACKED_DIR="$TMP/unpacked" NLC_NODE_PREUNPACKED_SHA="$WANT" /bin/sh "$TMP/handoff-install.sh" "$@"
      return $?
    fi
  fi
  # An older copy stops first, so this is also how NLC Node is updated. --for-update avoids writing user-stopped.json.
  [ -x "$HOST_BIN" ] && "$HOST_BIN" --stop --for-update >/dev/null 2>&1
  if command -v launchctl >/dev/null 2>&1; then
    launchctl bootout "gui/$UID_NUM/$LABEL" >/dev/null 2>&1
  fi
  # A launcher that was opened by hand is not stopped by that, and would keep showing the old window. This is the Node's own script for it
  # (STOP_MAC in window-open.cjs). Asking the system may hang, so it gets 20 seconds; the shell ends only the one it started itself.
  if command -v osascript >/dev/null 2>&1; then
    osascript -l JavaScript -e 'ObjC.import("AppKit");
function run(args) {
  var shell = Application.currentApplication(), order = ["none", "ended", "unsure", "left"], said = 0;
  shell.includeStandardAdditions = true;
  function note(word) { said = Math.max(said, order.indexOf(word)); }
  function gone(app, times) {
    for (var n = 0; n < times && !app.terminated; n++) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
    return app.terminated;
  }
  var me = shell.doShellScript("/usr/bin/id -u").trim(), all = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (var i = 0; i < all.count; i++) {
    var app = all.objectAtIndex(i), url = app.executableURL;
    if (url.isNil()) { if (ObjC.unwrap(app.bundleIdentifier) === "com.nlc.node") note("unsure"); continue; }
    if (ObjC.unwrap(url.path) !== args[0]) continue;
    try {
      var owner = shell.doShellScript("/bin/ps -o uid= -p " + app.processIdentifier).trim();
      if (gone(app, 1)) continue;
      if (owner !== me) continue;
      app.terminate;
      if (!gone(app, 30)) { app.forceTerminate; gone(app, 30); }
      note(app.terminated ? "ended" : "left");
    } catch (error) { note("unsure"); }
  }
  return order[said];
}' "$LAUNCHER" >/dev/null 2>&1 &
    ASKING=$!
    WAITED=0
    while [ "$WAITED" -lt 20 ] && kill -0 "$ASKING" 2>/dev/null; do sleep 1; WAITED=$((WAITED + 1)); done
    kill "$ASKING" 2>/dev/null
    wait "$ASKING" 2>/dev/null
  fi
  mkdir -p "$APP_DIR" || fail "could not make the NLC Node folder."
  chmod 700 "$BASE" 2>/dev/null
  rm -rf "$APP"
  mv "$UNPACKED_APP" "$APP" || fail "could not place NLC Node."
  # Persist static media tools into $BASE/tools so future core-only updates keep them intact.
  if [ -d "$APP/Contents/MacOS/ffmpeg" ] || [ -d "$APP/Contents/MacOS/whisper" ]; then
    mkdir -p "$BASE/tools"
    for _t in ffmpeg whisper; do
      if [ -d "$APP/Contents/MacOS/$_t" ]; then
        rm -rf "$BASE/tools/$_t.new" && cp -R "$APP/Contents/MacOS/$_t" "$BASE/tools/$_t.new" && rm -rf "$BASE/tools/$_t" && mv "$BASE/tools/$_t.new" "$BASE/tools/$_t"
      fi
    done
  fi
  chmod +x "$HOST_BIN" "$LAUNCHER" 2>/dev/null
  # Files fetched with curl carry no download flag; remove one anyway if something added it.
  command -v xattr >/dev/null 2>&1 && xattr -dr com.apple.quarantine "$APP" >/dev/null 2>&1
  if command -v codesign >/dev/null 2>&1; then
    if ! codesign --verify --deep --strict "$APP" >/dev/null 2>&1; then
      codesign --force --sign - "$HOST_BIN" >/dev/null 2>&1
      codesign --force --sign - "$LAUNCHER" >/dev/null 2>&1
      codesign --force --sign - "$APP" >/dev/null 2>&1
    fi
  fi
  [ -f "$BASE/origin.txt" ] || printf '%s\n' "$ORIGIN" > "$BASE/origin.txt"
  # The build now in place (the payload's checksum): the Node reports it, and the server only announces a build that differs.
  printf '%s\n' "$WANT" > "$BASE/installed-build.txt"
  # Installing is a deliberate start: an earlier Quit (or the Stop just above) must not keep the new copy off.
  rm -f "$BASE/user-stopped.json"

  say "3/5  Setting it to start when you log in..."
  if command -v launchctl >/dev/null 2>&1; then
    mkdir -p "$HOME/Library/LaunchAgents"
    LAUNCHER_XML="$(printf '%s' "$LAUNCHER" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g')"
    cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>$LAUNCHER_XML</string><string>--background</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>5</integer>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>
PLISTEOF
  fi
  say "     Setting it to start again by itself if it ever stops..."
  "$HOST_BIN" --install-supervision >/dev/null 2>&1 || say "     (It will still start when you log in.)"

  say "4/5  Starting NLC Node..."
  STARTED=0
  if command -v launchctl >/dev/null 2>&1; then
    if launchctl bootstrap "gui/$UID_NUM" "$PLIST" >/dev/null 2>&1 || launchctl load -w "$PLIST" >/dev/null 2>&1; then STARTED=1; fi
  fi
  if [ "$STARTED" = "1" ] && wait_ready 20; then
    :
  else
    # No desktop session to start it in (for example over a remote login): start it directly.
    nohup "$HOST_BIN" --launch-id "install-$$" >/dev/null 2>&1 &
    wait_ready 25 || fail "NLC Node did not start. Please run the same line again; if it still fails, tell your assistant."
  fi
  PORT="$(sed -n 's/.*"port"[ ]*:[ ]*\([0-9][0-9]*\).*/\1/p' "$BASE/endpoint.json" 2>/dev/null | head -n 1)"
  [ -n "$PORT" ] || fail "NLC Node started but did not say where its window is."

  LINK="${NLC_NODE_LINK:-$LINK_DEFAULT}"
  PAIRED_NOW=0
  if [ -n "$LINK" ] && [ ! -f "$BASE/node-token.bin" ] && [ -f "$BASE/token" ]; then
    case "$LINK" in *[!A-Za-z0-9:/._-]*) LINK="" ;; esac
  fi
  if [ -n "$LINK" ] && [ ! -f "$BASE/node-token.bin" ] && [ -f "$BASE/token" ]; then
    say "     Connecting this Mac to your assistant..."
    ANSWER="$(printf 'Authorization: Bearer %s\n' "$(cat "$BASE/token")" | curl -fsS -X POST -H @- -H 'Content-Type: application/json' -d "{\"code\":\"$LINK\"}" "http://127.0.0.1:$PORT/v1/window/pair" 2>/dev/null)"
    case "$ANSWER" in *'"ok":true'*) PAIRED_NOW=1; say "     Connected." ;; *) say "     The link did not work (it may have expired). Press Allow in NLC Central under Installations, on your NLC card, or enter a fresh code in the NLC Node window." ;; esac
  fi

  say "5/5  Done."
  if [ "${NLC_NODE_NO_OPEN:-}" != "1" ] && [ "$PAIRED_NOW" = "0" ]; then
    "$LAUNCHER" >/dev/null 2>&1 &
    say ""
    say "The NLC Node window is open. To finish, open NLC Central, go to Installations, and press Allow on your NLC card, where this computer shows wants to connect."
    say "Only if you were given a code or link, type it in the window and click Connect instead."
  fi
  say ""
  say "NLC Node is installed and running. It starts by itself when you log in."
  say "If your Mac asks whether NLC Node may run, choose Allow or Open. To remove it later, run the same line again with  | sh -s -- --uninstall"
}

# ---- Linux: user service, no password, no administrator rights ----
linux_main() {
  case "${NLC_NODE_FORCE_ARCH:-$(uname -m)}" in
    x86_64|amd64) KIND='linux-x64' ;;
    aarch64|arm64) KIND='linux-arm64' ;;
    *) fail "this computer's chip ($(uname -m)) is not supported. NLC Node for Linux runs on 64-bit Intel/AMD (x86_64) and ARM (aarch64)." ;;
  esac
  [ -n "${HOME:-}" ] || fail "no home folder was found."
  BASE="${XDG_DATA_HOME:-$HOME/.local/share}/nlc-node"
  APP_DIR="$BASE/app"
  APP="$APP_DIR/NLC Node"
  HOST_BIN="$APP/NLC Node Host"
  CRON_MARK='# nlc-node-start'
  # A remote login (ssh) has no desktop session; the user's systemd manager still has a runtime folder and bus.
  if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then XDG_RUNTIME_DIR="/run/user/$(id -u)"; export XDG_RUNTIME_DIR; fi
  if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"; export DBUS_SESSION_BUS_ADDRESS; fi

  UNINSTALL=0
  for arg in "$@"; do
    case "$arg" in --uninstall) UNINSTALL=1 ;; esac
  done
  [ "${NLC_NODE_UNINSTALL:-}" = "1" ] && UNINSTALL=1

  if [ "$UNINSTALL" = "1" ]; then
    say "Removing NLC Node from this computer..."
    # Remove wired agent hooks and local OpenSky MCP registrations before stopping and removing the host.
    [ -x "$HOST_BIN" ] && "$HOST_BIN" --cleanup-hooks >/dev/null 2>&1
    # Take the restart supervisor away first, or it would start NLC Node again right after it is stopped.
    [ -x "$HOST_BIN" ] && "$HOST_BIN" --remove-supervision >/dev/null 2>&1
    [ -x "$HOST_BIN" ] && "$HOST_BIN" --stop >/dev/null 2>&1
    linux_cron_remove
    rm -f "$HOME/.config/systemd/user/nlc-node.service"
    command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1
    case "$BASE" in */nlc-node) rm -rf "$BASE" ;; esac
    say "NLC Node is removed. Your folders and the NLC Trash folder were left exactly as they were."
    return 0
  fi

  command -v curl >/dev/null 2>&1 || fail "curl is needed and was not found. Install curl and run the same line again."
  command -v tar >/dev/null 2>&1 || fail "tar is needed and was not found. Install tar and run the same line again."
  say "Installing NLC Node for this Linux computer (no password needed)..."
  DL_TMP=""
  TMP=""
  trap '[ -n "$DL_TMP" ] && rm -rf "$DL_TMP"; [ -n "$TMP" ] && rm -rf "$TMP"' EXIT

  if [ -n "${NLC_NODE_PREUNPACKED_DIR:-}" ] && [ -f "$NLC_NODE_PREUNPACKED_DIR/NLC Node/NLC Node Host" ] && [ -n "${NLC_NODE_PREUNPACKED_SHA:-}" ]; then
    WANT="$NLC_NODE_PREUNPACKED_SHA"
    [ -z "${NLC_NODE_EXPECT_SHA:-}" ] || [ "$NLC_NODE_EXPECT_SHA" = "$WANT" ] || fail "the published build is not the one that was announced. Nothing was installed."
    UNPACKED_LINUX="$NLC_NODE_PREUNPACKED_DIR/NLC Node"
  else
    DL_TMP="$(mktemp -d "${TMPDIR:-/tmp}/nlc-node.XXXXXX")" || fail "could not make a temporary folder."
    say "1/5  Downloading NLC Node..."
    CANONICAL_FILE="payload-$KIND.tar.gz"
    PAYLOAD_URL="$ORIGIN/downloads/nlc-node/payload/$KIND.tar.gz"
    SHA_URL="$ORIGIN/downloads/nlc-node/payload/$KIND.tar.gz.sha256"
    if [ -n "${NLC_NODE_DOWNLOAD_BASE:-}" ]; then
      validate_download_base "$NLC_NODE_DOWNLOAD_BASE" || fail "the download address is not allowed. Nothing was installed."
      DL_BASE="$NLC_NODE_DOWNLOAD_BASE"
      while :; do case "$DL_BASE" in */) DL_BASE="${DL_BASE%/}" ;; *) break ;; esac; done
      PAYLOAD_URL="$DL_BASE/$CANONICAL_FILE"
      SHA_URL="$DL_BASE/$CANONICAL_FILE.sha256"
    fi
    curl -fsSL "$PAYLOAD_URL" -o "$DL_TMP/payload.tar.gz" || fail "the download did not work. NLC may still be preparing it; please try again in a few minutes."
    curl -fsSL "$SHA_URL" -o "$DL_TMP/payload.sha256" || fail "the download check file did not arrive. Please try again."
    WANT="$(awk '{print $1; exit}' "$DL_TMP/payload.sha256")"
    if command -v sha256sum >/dev/null 2>&1; then GOT="$(sha256sum "$DL_TMP/payload.tar.gz" | awk '{print $1}')"
    elif command -v shasum >/dev/null 2>&1; then GOT="$(shasum -a 256 "$DL_TMP/payload.tar.gz" | awk '{print $1}')"
    else fail "sha256sum is needed to check the download and was not found."; fi
    [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || fail "the download is damaged (its check did not match). Nothing was installed. Please try again."
    # A self-update names the build the server announced; anything else is refused.
    [ -z "${NLC_NODE_EXPECT_SHA:-}" ] || [ "$NLC_NODE_EXPECT_SHA" = "$WANT" ] || fail "the published build is not the one that was announced. Nothing was installed."

    say "2/5  Putting it in place..."
    # Not in the temporary folder: a move keeps the permissions a file was made with there. This is unpacked where it will stay.
    mkdir -p "$APP_DIR" || fail "could not make the NLC Node folder."
    TMP="$(mktemp -d "$APP_DIR/.new.XXXXXX")" || fail "could not make a folder to unpack in."
    mkdir -p "$TMP/unpacked" && tar -xzf "$DL_TMP/payload.tar.gz" -C "$TMP/unpacked" || fail "the download could not be unpacked."
    [ -f "$TMP/unpacked/NLC Node/NLC Node Host" ] || fail "the download did not hold NLC Node."
    UNPACKED_LINUX="$TMP/unpacked/NLC Node"
    PAYLOAD_INSTALLER="$UNPACKED_LINUX/node-install/install.sh"
    if [ "${NLC_NODE_HANDOFF:-0}" != "1" ] && [ -f "$PAYLOAD_INSTALLER" ]; then
      _tok_o='__NL''C_ORIGIN__'
      _tok_l='__NL''C_LINK__'
      _esc_o="$(printf '%s' "$ORIGIN" | sed 's/[&|\\]/\\&/g')"
      _esc_l="$(printf '%s' "$LINK_DEFAULT" | sed 's/[&|\\]/\\&/g')"
      sed -e "s|$_tok_o|$_esc_o|g" -e "s|$_tok_l|$_esc_l|g" "$PAYLOAD_INSTALLER" > "$TMP/handoff-install.sh"
      NLC_NODE_HANDOFF=1 NLC_NODE_PREUNPACKED_DIR="$TMP/unpacked" NLC_NODE_PREUNPACKED_SHA="$WANT" /bin/sh "$TMP/handoff-install.sh" "$@"
      return $?
    fi
  fi
  # An older copy stops first, so this is also how NLC Node is updated. --for-update avoids writing user-stopped.json.
  [ -x "$HOST_BIN" ] && "$HOST_BIN" --stop --for-update >/dev/null 2>&1
  mkdir -p "$APP_DIR" || fail "could not make the NLC Node folder."
  chmod 700 "$BASE" 2>/dev/null
  rm -rf "$APP"
  mv "$UNPACKED_LINUX" "$APP" || fail "could not place NLC Node."
  chmod +x "$HOST_BIN" "$APP/central-runtime/node" 2>/dev/null
  [ -f "$BASE/origin.txt" ] || printf '%s\n' "$ORIGIN" > "$BASE/origin.txt"
  # The build now in place (the payload's checksum): the Node reports it, and the server only announces a build that differs.
  printf '%s\n' "$WANT" > "$BASE/installed-build.txt"
  # Installing is a deliberate start: an earlier Quit (or the Stop just above) must not keep the new copy off.
  rm -f "$BASE/user-stopped.json"

  say "3/5  Setting it to start by itself and to start again if it ever stops..."
  # Lets the user's service run without anyone logged in (a server): needs no password for your own account on most systems.
  command -v loginctl >/dev/null 2>&1 && loginctl enable-linger "$(id -un)" >/dev/null 2>&1
  SUPERVISED=0
  if command -v systemctl >/dev/null 2>&1 && "$HOST_BIN" --install-supervision >/dev/null 2>&1; then SUPERVISED=1; linux_cron_remove; fi
  if [ "$SUPERVISED" = "0" ]; then
    say "     This computer has no systemd user service to use, so NLC Node is started now and again at each restart instead."
    linux_cron_add
  fi

  say "4/5  Starting NLC Node..."
  if [ "$SUPERVISED" = "1" ] && wait_ready 25; then
    :
  else
    # No user service came up: start it directly, in its own session so it outlives this terminal.
    if command -v setsid >/dev/null 2>&1; then setsid nohup "$HOST_BIN" --launch-id "install-$$" >/dev/null 2>&1 < /dev/null &
    else nohup "$HOST_BIN" --launch-id "install-$$" >/dev/null 2>&1 < /dev/null & fi
    wait_ready 25 || fail "NLC Node did not start. Please run the same line again; if it still fails, tell your assistant."
  fi
  PORT="$(sed -n 's/.*"port"[ ]*:[ ]*\([0-9][0-9]*\).*/\1/p' "$BASE/endpoint.json" 2>/dev/null | head -n 1)"
  [ -n "$PORT" ] || fail "NLC Node started but did not say where its window is."

  LINK="${NLC_NODE_LINK:-$LINK_DEFAULT}"
  PAIRED_NOW=0
  case "$LINK" in *[!A-Za-z0-9:/._-]*) LINK="" ;; esac
  if [ -n "$LINK" ] && [ ! -f "$BASE/node-credential.bin" ] && [ -f "$BASE/token" ]; then
    say "     Connecting this computer to your assistant..."
    ANSWER="$(printf 'Authorization: Bearer %s\n' "$(cat "$BASE/token")" | curl -fsS -X POST -H @- -H 'Content-Type: application/json' -d "{\"code\":\"$LINK\"}" "http://127.0.0.1:$PORT/v1/window/pair" 2>/dev/null)"
    case "$ANSWER" in *'"ok":true'*) PAIRED_NOW=1; say "     Connected." ;; *) say "     The link did not work (it may have expired). Press Allow in NLC Central under Installations, on your NLC card, or ask your assistant for a fresh link." ;; esac
  fi

  say "5/5  Done."
  if [ "$PAIRED_NOW" = "0" ]; then
    say ""
    say "To finish, open NLC Central, go to Installations, and press Allow on your NLC card, where this computer shows wants to connect."
  fi
  say ""
  say "NLC Node is installed and running. It starts by itself when this computer starts."
  say "To open its window, run:  \"$HOST_BIN\" --open-window"
  say "To remove it later, run the same line again with  | sh -s -- --uninstall"
}

# A computer without a systemd user service: the Node is started at each restart by the user's own crontab.
linux_cron_add() {
  command -v crontab >/dev/null 2>&1 || return 0
  _tab="$(crontab -l 2>/dev/null | grep -v -F "$CRON_MARK")"
  printf '%s\n@reboot "%s" --launch-id cron >/dev/null 2>&1 %s\n' "$_tab" "$HOST_BIN" "$CRON_MARK" | sed '/^$/d' | crontab - 2>/dev/null
}
linux_cron_remove() {
  command -v crontab >/dev/null 2>&1 || return 0
  crontab -l 2>/dev/null | grep -q -F "$CRON_MARK" || return 0
  crontab -l 2>/dev/null | grep -v -F "$CRON_MARK" | crontab - 2>/dev/null
}

# Waits until NLC Node says it is ready and its process is alive.
wait_ready() {
  _n=0
  while [ "$_n" -lt "$1" ]; do
    if [ -f "$BASE/ready.json" ] && grep -q '"state":"ready"' "$BASE/ready.json" 2>/dev/null; then
      _pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$BASE/ready.json" | head -n 1)"
      if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null; then return 0; fi
    fi
    sleep 1
    _n=$((_n + 1))
  done
  return 1
}

# Everything runs from one function, with nothing on its input, so a child program can never swallow the rest of a piped script.
main "$@" </dev/null
