#!/bin/sh
# Installs the Kettu daemon for this user, without root:
#
#   curl -fsSL https://kettu.sh/install | sh
#
# It downloads the package for this system from Kettu's download service, or from Kettu's GitHub
# releases when that fails, checks it against the checksums from the same place, unpacks it into
# ~/.local/share/kettu/versions/<version> (or ~/.local/share/kettu/versions/current on macOS so
# LaunchAgent permissions stay stable across upgrades), links ~/.local/bin/kettu to it and sets up
# the daemon's service. `kettu update` runs it again for a newer release. Pass options after `sh -s --`:
#
#   --version <version>       Install that release instead of the latest
#   --channel <stable|beta>   Release channel to install from (default: stable)
#   --beta                    Shorthand for --channel beta
#   --no-service              Do not set up the service, as in a container; run `kettu run` instead
#   --local-archive <path>    Install from a local package archive verified against KETTU_CHECKSUMS
#
# KETTU_RELEASES_URL names the one place to download releases from, laid out as GitHub's.
# KETTU_CHECKSUMS holds the text of kettu-daemon-sha256sums.txt that the caller has already
# verified; the checksums are then not downloaded, and the package must match them.
# KETTU_PACKAGE_FILE names a pre-downloaded package archive to verify against KETTU_CHECKSUMS and
# install locally without re-downloading; if missing or invalid, it falls back to remote download.
set -eu

downloads=https://download.kettu.sh
github=https://github.com/KettuAI/Kettu/releases
wanted=''
channel='stable'
service=1
local_archive=''

say() { printf '%s\n' "$*"; }
fail() {
  printf 'kettu install: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case $1 in
    --version)
      [ $# -ge 2 ] || fail '--version needs a version, such as 0.1.0'
      wanted=$2
      shift 2
      ;;
    --version=*)
      wanted=${1#--version=}
      shift
      ;;
    --beta)
      channel=beta
      shift
      ;;
    --channel)
      [ $# -ge 2 ] || fail '--channel needs stable or beta'
      channel=$2
      shift 2
      ;;
    --channel=*)
      channel=${1#--channel=}
      shift
      ;;
    --no-service)
      service=0
      shift
      ;;
    --local-archive)
      [ $# -ge 2 ] || fail '--local-archive needs a file path'
      local_archive=$2
      shift 2
      ;;
    --local-archive=*)
      local_archive=${1#--local-archive=}
      shift
      ;;
    -h | --help)
      sed -n '2,/^set -eu$/s/^# \{0,1\}//p' "$0" 2>/dev/null || say 'See https://kettu.sh/install'
      exit 0
      ;;
    *) fail "Unknown option $1" ;;
  esac
done
wanted=${wanted#v}
case $wanted in
  '' | [0-9]*.[0-9]*.[0-9]*) ;;
  *) fail "'$wanted' is not a version, such as 0.1.0" ;;
esac
case $channel in
  stable | beta) ;;
  *) fail "'$channel' is not a channel; use stable or beta" ;;
esac
[ -n "${HOME:-}" ] || fail 'HOME is not set'

case $(uname -s) in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail 'The Kettu daemon runs on Linux and macOS' ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "The Kettu daemon has no package for $(uname -m) processors" ;;
esac
if [ "$os" = darwin ] && [ "$arch" = x64 ]; then
  # A shell under Rosetta reports x86_64 on Apple silicon.
  if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  else
    fail 'The Kettu daemon runs on Macs with Apple silicon'
  fi
fi
if [ "$os" = linux ]; then
  case $(ldd --version 2>&1 || true) in
    *musl*) fail 'The Kettu daemon needs glibc; systems with musl, such as Alpine, are not supported' ;;
  esac
fi

# 不可达或持续低速的源尽快让位给下一候选源；最后一个源放宽低速门槛但限制重试次数防卡死。
# 仅在实际发起远端下载时要求存在 curl 或 wget，离线机器经 --local-archive / KETTU_PACKAGE_FILE 安装不依赖二者。
download_tool=''
if command -v curl > /dev/null 2>&1; then
  download_tool=curl
  download() {
    if [ "${3:-0}" = 1 ]; then
      curl -fsSL --retry 1 --connect-timeout 10 --speed-limit 16384 --speed-time 15 -o "$2" "$1"
    else
      curl -fsSL --retry 2 --connect-timeout 10 --speed-limit 1024 --speed-time 20 -o "$2" "$1"
    fi
  }
elif command -v wget > /dev/null 2>&1; then
  download_tool=wget
  download() {
    if [ "${3:-0}" = 1 ]; then
      wget -q -T 15 --tries=1 -O "$2" "$1"
    else
      wget -q -T 20 --tries=2 -O "$2" "$1"
    fi
  }
fi
if command -v sha256sum > /dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{ print $1 }'; }
elif command -v shasum > /dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{ print $1 }'; }
else
  fail 'Checking the download needs sha256sum or shasum'
fi

read_systemd_user_env() {
  command -v systemctl > /dev/null 2>&1 || return 1
  if env_out=$(systemctl --user show-environment < /dev/null 2> /dev/null); then
    printf '%s\n' "$env_out"
    return 0
  fi
  user_name=${USER:-${LOGNAME:-}}
  if [ -z "$user_name" ]; then
    user_name=$(id -un 2> /dev/null || true)
  fi
  case $user_name in
    '' | . | .. | -* | *' '* | *'	'* | */* | *\\* | *@*) return 1 ;;
  esac
  systemctl --machine="$user_name@.host" --user show-environment < /dev/null 2> /dev/null
}

systemd_env_value() {
  raw=$(printf '%s\n' "$1" | awk -v key="$2" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }')
  case $raw in
    \"*\")
      raw=${raw#\"}
      raw=${raw%\"}
      ;;
    \'*\')
      raw=${raw#\'}
      raw=${raw%\'}
      ;;
  esac
  printf '%s' "$raw"
}

share=${XDG_DATA_HOME:-}
case $share in
  /*) ;;
  *) share=$HOME/.local/share ;;
esac
if [ "$os" = linux ] && [ "$service" = 1 ]; then
  # Non-interactive SSH shells often omit the systemd user bus variables even when the user
  # manager is running under /run/user/<uid>.
  if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
    uid=$(id -u 2> /dev/null || true)
    if [ -n "$uid" ] && [ -d "/run/user/$uid" ]; then
      XDG_RUNTIME_DIR="/run/user/$uid"
      export XDG_RUNTIME_DIR
    fi
  fi
  if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "${XDG_RUNTIME_DIR%/}/bus" ]; then
    DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR%/}/bus"
    export DBUS_SESSION_BUS_ADDRESS
  fi
  # Match the systemd user manager's XDG_DATA_HOME when installing a service so binaries and
  # daemon data stay in the same folder even when the shell exports a different XDG_DATA_HOME.
  if mgr_env=$(read_systemd_user_env); then
    mgr_home=$(systemd_env_value "$mgr_env" HOME)
    if [ -z "$mgr_home" ] || [ "$mgr_home" = "$HOME" ]; then
      mgr_share=$(systemd_env_value "$mgr_env" XDG_DATA_HOME)
      case $mgr_share in
        /*) share=$mgr_share ;;
        *) share=$HOME/.local/share ;;
      esac
    fi
  fi
fi
versions=$share/kettu/versions
bin=$HOME/.local/bin
link=$bin/kettu

# A link of ours, or nothing: another program's kettu stays where it is.
previous=''
inspect_existing_link() {
  allow_versions_switch=$1
  previous=''
  if [ -L "$link" ]; then
    previous=$(readlink "$link")
    case $previous in
      */../* | */.. | */./* | */.)
        fail "$link links to $previous, not to a Kettu daemon; move it and run this again"
        ;;
      "$versions"/*/bin/kettu)
        previous=${previous%/bin/kettu}
        ;;
      /*/kettu/versions/[0-9]*.[0-9]*.[0-9]*/bin/kettu | /*/kettu/versions/current/bin/kettu)
        # Upgrade in place when an existing Kettu install lives under a different XDG_DATA_HOME.
        previous=${previous%/bin/kettu}
        if [ "$allow_versions_switch" = 1 ]; then
          versions=${previous%/*}
        elif [ "${previous%/*}" != "$versions" ]; then
          fail "$link was updated to $previous during install; run this again"
        fi
        ;;
      *) fail "$link links to $previous, not to a Kettu daemon; move it and run this again" ;;
    esac
  elif [ -e "$link" ]; then
    fail "$link is not the Kettu daemon's; move it and run this again"
  fi
}
inspect_existing_link 1

mkdir -p "$versions"
# Unpacked beside the versions, so the package moves into place with a rename.
work=$(mktemp -d "$versions/.install.XXXXXX")
target=''
staged=0
lock_dir=''
lock_held=0
reap_dir=''
reap_held=0
tmp_link=''
rollback() {
  staged=0
  if [ -n "$target" ]; then
    rm -rf "$target"
    if [ -e "$work/replaced" ] || [ -L "$work/replaced" ]; then mv "$work/replaced" "$target"; fi
  fi
}
release_lock() {
  if [ "$reap_held" = 1 ] && [ -n "$reap_dir" ]; then
    reap_held=0
    rm -rf "$reap_dir"
  fi
  if [ "$lock_held" = 1 ] && [ -n "$lock_dir" ]; then
    lock_held=0
    rm -rf "$lock_dir"
  fi
}
cleanup() {
  set +e
  if [ -n "$tmp_link" ]; then
    rm -f "$tmp_link"
    tmp_link=''
  fi
  if [ "$staged" = 1 ]; then rollback; fi
  if [ -n "$work" ]; then rm -rf "$work"; fi
  release_lock
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

read_lock_pid() {
  [ -f "$lock_dir/pid" ] || return 0
  pid_val=$(sed -n '1p' "$lock_dir/pid" 2>/dev/null || true)
  printf '%s' "$pid_val"
}

pid_alive() {
  [ -n "$1" ] || return 1
  case $1 in
    *[!0-9]*) return 1 ;;
  esac
  if kill -0 "$1" 2>/dev/null; then
    return 0
  fi
  kill_err=$(kill -0 "$1" 2>&1 || true)
  case $kill_err in
    *[Pp]ermission* | *[Oo]peration\ not\ permitted* | *EPERM*) return 0 ;;
  esac
  return 1
}

reap_stale_lock() {
  expected_pid=$1
  reap_dir=$versions/.install.lock.reap
  if mkdir "$reap_dir" 2>/dev/null; then
    reap_held=1
    current_pid=$(read_lock_pid)
    reap_ok=1
    if [ "$current_pid" = "$expected_pid" ]; then
      if [ -z "$current_pid" ] || ! pid_alive "$current_pid"; then
        rm -rf "$lock_dir" 2>/dev/null || reap_ok=0
      fi
    fi
    rm -rf "$reap_dir" 2>/dev/null || true
    reap_held=0
    [ "$reap_ok" = 1 ] || fail "Could not remove stale install lock $lock_dir; remove it manually and run this again (nothing was installed)"
    return 0
  fi
  return 1
}

acquire_lock() {
  lock_dir=$versions/.install.lock
  reap_dir=$versions/.install.lock.reap
  lock_timeout=${KETTU_INSTALL_LOCK_TIMEOUT:-60}
  case $lock_timeout in
    '' | *[!0-9]*) lock_timeout=60 ;;
  esac
  waited=0
  warned=0
  missing_pid_polls=0
  reap_stuck_polls=0
  while ! mkdir "$lock_dir" 2>/dev/null; do
    if [ ! -d "$lock_dir" ]; then
      if [ -e "$lock_dir" ] || [ -L "$lock_dir" ]; then
        fail "Install lock path $lock_dir is not a directory; remove it and run this again (nothing was installed)"
      fi
      fail "Could not create install lock in $versions; check permissions and run this again (nothing was installed)"
    fi
    holder=$(read_lock_pid)
    if [ -z "$holder" ]; then
      # Allow a newly created lock a moment to finish writing its PID before treating it as stale.
      missing_pid_polls=$((missing_pid_polls + 1))
      if [ "$missing_pid_polls" -ge 2 ]; then
        if reap_stale_lock ''; then
          missing_pid_polls=0
          reap_stuck_polls=0
          continue
        fi
        reap_stuck_polls=$((reap_stuck_polls + 1))
        if [ "$reap_stuck_polls" -ge 3 ]; then
          rm -rf "$reap_dir" 2>/dev/null || true
          reap_stuck_polls=0
        fi
      fi
    elif ! pid_alive "$holder"; then
      missing_pid_polls=0
      if reap_stale_lock "$holder"; then
        reap_stuck_polls=0
        continue
      fi
      reap_stuck_polls=$((reap_stuck_polls + 1))
      if [ "$reap_stuck_polls" -ge 3 ]; then
        rm -rf "$reap_dir" 2>/dev/null || true
        reap_stuck_polls=0
      fi
    else
      missing_pid_polls=0
      reap_stuck_polls=0
      if [ "$waited" -ge "$lock_timeout" ]; then
        fail "Another Kettu daemon install is already in progress (pid $holder); wait for it to finish and run this again (nothing was installed)"
      fi
      if [ "$warned" = 0 ]; then
        say "Waiting for another Kettu daemon install (pid $holder) to finish..."
        warned=1
      fi
    fi
    sleep 1
    waited=$((waited + 1))
  done
  lock_held=1
  if ! printf '%s\n' "$$" > "$lock_dir/pid.$$" || ! mv -f "$lock_dir/pid.$$" "$lock_dir/pid"; then
    fail "Could not record install lock PID in $lock_dir; nothing was installed"
  fi
}

file=kettu-daemon-$os-$arch.tar.gz
# Set, even to nothing, the checksums are the caller's, who verified them; an empty list names no
# package, so the install fails instead of falling back to downloaded ones.
given=0
if [ -n "${KETTU_CHECKSUMS+set}" ]; then
  given=1
  printf '%s\n' "$KETTU_CHECKSUMS" > "$work/sums"
fi
expected_checksum() {
  awk -v name="$file" '$2 == name || $2 == "*" name { print $1; exit }' "$work/sums"
}
# 若调用方显式指定 --local-archive 或预下载 KETTU_PACKAGE_FILE，且同时提供了已验签的 KETTU_CHECKSUMS，
# 则优先本地校验并零拷贝解压；显式 --local-archive 绝不回落网络下载，亦绝不跳过 SHA-256 校验。
archive=''
use_local_package() {
  if [ -n "$local_archive" ]; then
    case /$local_archive/ in
      */../*) fail "Unsafe local archive path '$local_archive'; nothing was installed" ;;
    esac
    if [ "$given" = 0 ]; then
      fail '--local-archive requires verified KETTU_CHECKSUMS; nothing was installed'
    fi
    expected=$(expected_checksum)
    if [ -z "$expected" ]; then
      fail "The checksums given list no $file; nothing was installed"
    fi
    if [ -L "$local_archive" ] || [ ! -f "$local_archive" ] || [ ! -r "$local_archive" ]; then
      fail "Local archive $local_archive is missing or not a regular file; nothing was installed"
    fi
    if [ "$(sha256 "$local_archive")" != "$expected" ]; then
      fail "Local archive $local_archive does not match its checksum; nothing was installed"
    fi
    archive=$local_archive
    say "Using verified local package $file"
    return 0
  fi
  [ -n "${KETTU_PACKAGE_FILE:-}" ] || return 1
  if [ "$given" = 0 ]; then
    say 'Ignoring KETTU_PACKAGE_FILE without verified KETTU_CHECKSUMS; falling back to download' >&2
    return 1
  fi
  expected=$(expected_checksum)
  if [ -z "$expected" ]; then
    fail "The checksums given list no $file; nothing was installed"
  fi
  if [ ! -f "$KETTU_PACKAGE_FILE" ] || [ ! -r "$KETTU_PACKAGE_FILE" ]; then
    say "Local package $KETTU_PACKAGE_FILE is missing; falling back to download" >&2
    return 1
  fi
  if [ "$(sha256 "$KETTU_PACKAGE_FILE")" != "$expected" ]; then
    say "Local package $KETTU_PACKAGE_FILE does not match its checksum; falling back to download" >&2
    return 1
  fi
  archive=$KETTU_PACKAGE_FILE
  say "Using verified local package $file"
}
# Downloads the package from one place, and the checksums too unless the caller gave them, and
# checks the package, or sets why not.
fetch() {
  has_fallback=${2:-0}
  if [ -n "$wanted" ]; then
    from=$1/download/v$wanted
  elif [ "$channel" = beta ]; then
    from=$1/beta/latest/download
  else
    from=$1/latest/download
  fi
  rm -f "$work/$file"
  say "Downloading $file from $1"
  if ! download "$from/$file" "$work/$file" "$has_fallback"; then
    rm -f "$work/$file"
    why="Could not download $from/$file"
    return 1
  fi
  if [ "$given" = 0 ] && ! download "$from/kettu-daemon-sha256sums.txt" "$work/sums" "$has_fallback"; then
    rm -f "$work/$file"
    why="Could not download $from/kettu-daemon-sha256sums.txt"
    return 1
  fi
  expected=$(expected_checksum)
  if [ -z "$expected" ]; then
    rm -f "$work/$file"
    if [ "$given" = 1 ]; then
      why="The checksums given list no $file"
    else
      why="The checksums at $from list no $file"
    fi
    return 1
  fi
  if [ "$(sha256 "$work/$file")" != "$expected" ]; then
    rm -f "$work/$file"
    why="$file from $from does not match its checksum"
    return 1
  fi
  archive=$work/$file
}
why=''
if ! use_local_package; then
  [ -n "$download_tool" ] || fail 'Downloading needs curl or wget'
  if [ -n "${KETTU_RELEASES_URL:-}" ]; then
    fetch "$KETTU_RELEASES_URL" 0 || fail "$why; nothing was installed"
  elif [ "$channel" = beta ] && [ -z "$wanted" ]; then
    fetch "$downloads" 0 || fail "$why; nothing was installed"
  elif ! fetch "$downloads" 1; then
    say "$why; trying GitHub" >&2
    fetch "$github" 0 || fail "$why; nothing was installed"
  fi
fi

# -o leaves the owner recorded in the package alone, which root may not set in a container; GNU, BSD
# and BusyBox tar all take it.
tar -xzof "$archive" -C "$work"
if [ "$archive" = "$work/$file" ]; then rm -f "$work/$file"; fi
package=$work/kettu-daemon-$os-$arch
[ -x "$package/bin/kettu" ] || fail "$file holds no bin/kettu; nothing was installed"
if ! version=$("$package/bin/kettu" --version 2>&1); then
  printf '%s\n' "$version" >&2
  if [ "$os" = linux ]; then say 'The Kettu daemon needs glibc 2.28 or later.' >&2; fi
  fail 'This computer cannot run the Kettu daemon; nothing was installed'
fi
case $version in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) fail "The package reports '$version' as its version; nothing was installed" ;;
esac
if [ -n "$wanted" ] && [ "$version" != "$wanted" ]; then
  fail "The package for $wanted reports $version; nothing was installed"
fi

precheck_bin() {
  if [ -e "$bin" ] && [ ! -d "$bin" ]; then
    fail "$bin exists and is not a directory; fix it and run this again (nothing was installed)"
  fi
  if [ -L "$bin" ] && [ ! -d "$bin" ]; then
    fail "$bin is a broken symlink; fix it and run this again (nothing was installed)"
  fi
  if ! mkdir -p "$bin" 2>/dev/null; then
    fail "Could not create $bin; check permissions and run this again (nothing was installed)"
  fi
  probe=$bin/.kettu.install.probe.$$
  rm -f "$probe" 2>/dev/null || true
  if ! ln -s "$target/bin/kettu" "$probe" 2>/dev/null; then
    fail "Cannot write to $bin to update $link; check permissions and run this again (nothing was installed)"
  fi
  rm -f "$probe" 2>/dev/null || true
}

preserve_previous() {
  keep_previous=''
  if [ -n "$previous" ] && [ "$previous" != "$target" ]; then
    keep_previous=$previous
  elif [ "$previous" = "$target" ] && [ -d "$work/replaced" ] && [ ! -L "$work/replaced" ]; then
    if [ -n "$previous_version" ] && [ "$previous_version" != "$version" ]; then
      keep_previous=$versions/$previous_version
      if [ "$keep_previous" != "$target" ]; then
        if rm -rf "$keep_previous" && mv "$work/replaced" "$keep_previous"; then
          :
        else
          say "Warning: could not keep previous version $previous_version in $keep_previous" >&2
          keep_previous=''
        fi
      else
        keep_previous=''
      fi
    fi
  fi
}

activate() {
  mkdir -p "$bin" || return 1
  if [ -d "$link" ] && [ ! -L "$link" ]; then
    say "$link is a directory and cannot be replaced by a symlink" >&2
    return 1
  fi
  tmp_link=$bin/.kettu.install.$$
  rm -f "$tmp_link" 2>/dev/null || true
  if ! ln -s "$target/bin/kettu" "$tmp_link"; then
    rm -f "$tmp_link" 2>/dev/null || true
    tmp_link=''
    return 1
  fi
  if ! mv -f "$tmp_link" "$link"; then
    rm -f "$tmp_link" 2>/dev/null || true
    tmp_link=''
    return 1
  fi
  tmp_link=''
  staged=0
  preserve_previous
  # The version before stays, to go back to; older ones go.
  if [ -n "$keep_previous" ]; then
    for dir in "$versions"/*; do
      case $dir in
        "$target" | "$keep_previous") ;;
        *) if [ -d "$dir" ]; then rm -rf "$dir" || true; fi ;;
      esac
    done
  fi
  return 0
}

say_installed() {
  say "Installed the Kettu daemon $version in $target"
  case :$PATH: in
    *:"$bin":*) ;;
    *)
      say "$bin is not on your PATH. Add it in your shell's profile, such as ~/.profile:"
      say "  export PATH=\"\$HOME/.local/bin:\$PATH\""
      ;;
  esac
}

# Serialize staging, service setup, and activation so concurrent installs cannot corrupt each other.
acquire_lock
inspect_existing_link 0

if [ "$os" = darwin ]; then
  # macOS TCC identifies standalone executables by their canonical realpath (resolving symlinks),
  # so keep the active macOS daemon in a real, versionless directory across upgrades.
  target=$versions/current
else
  target=$versions/$version
fi
precheck_bin
previous_version=''
if [ -n "$previous" ]; then
  if [ "$previous" = "$versions/current" ]; then
    if [ -x "$previous/bin/kettu" ]; then
      previous_version=$("$previous/bin/kettu" --version 2>/dev/null | sed -n '1p' || true)
    fi
    case $previous_version in
      */* | *..* | *' '* | *'	'*) previous_version='' ;;
      [0-9]*.[0-9]*.[0-9]*) ;;
      *) previous_version='' ;;
    esac
  else
    previous_version=$(basename "$previous")
  fi
fi
before_status=''
if [ "$service" = 1 ] && [ -n "$previous" ] && [ -x "$link" ]; then
  before_status=$("$link" status 2>/dev/null | sed -n '1p' || true)
fi
if [ -e "$target" ] || [ -L "$target" ]; then
  mv "$target" "$work/replaced"
  staged=1
fi
mv "$package" "$target"
staged=1

if [ "$service" = 1 ]; then
  # Set up the service before switching ~/.local/bin/kettu so a failed upgrade rolls back cleanly.
  if "$target/bin/kettu" service install; then
    if activate; then
      say_installed
      say 'Next steps:'
      say '  • Connect from your phone (Linux-only): run `kettu login`, then `kettu pair`.'
      say '  • Connect from Kettu Desktop: open Settings › Computers › Add computer › SSH.'
    else
      # The running service now points to $target; keep $target intact instead of rolling it back.
      staged=0
      preserve_previous
      say_installed
      fail "The daemon service was updated and started from $target, but $link could not be updated; fix permissions on $bin and run this again"
    fi
  else
    after_status=''
    if [ -n "$previous" ]; then
      after_status=$("$target/bin/kettu" status 2>/dev/null | sed -n '1p' || true)
    fi
    # service install may exit non-zero after starting the new service, e.g. when enable-linger fails.
    case $after_status in
      "Kettu daemon $version is running as a service"*)
        if [ "$after_status" != "$before_status" ]; then
          if activate; then
            say_installed
            fail 'The daemon is installed and running, but its service setup reported a warning; see the output above'
          else
            staged=0
            preserve_previous
            say_installed
            fail "The daemon is installed and running from $target (with a service setup warning), but $link could not be updated; fix permissions on $bin and run this again"
          fi
        fi
        ;;
    esac
    if [ -n "$previous" ]; then
      rollback
      case $before_status in
        *' is running as a service'*)
          case $after_status in
            *' is running as a service'*) ;;
            *)
              if [ -x "$previous/bin/kettu" ]; then
                "$previous/bin/kettu" service install >/dev/null 2>&1 || true
              fi
              ;;
          esac
          ;;
      esac
      fail "Could not set up the service for $version; kept ${previous_version:-$(basename "$previous")}"
    fi
    if activate; then
      say_installed
      fail 'The daemon is installed, but its service is not set up; run kettu service install again, or kettu run in the foreground'
    else
      fail "Could not update $link and service setup failed; nothing was installed"
    fi
  fi
else
  if activate; then
    say_installed
    say 'Start it with kettu run, or set up its service with kettu service install.'
  else
    fail "Could not update $link; nothing was installed"
  fi
fi
