#!/bin/sh
# Installs the Kettu daemon for this user, without root:
#
#   curl -fsSL https://kettu.sh/install | sh
#
# It downloads the package for this system from Kettu's download service, or from Kettu's GitHub
# releases when that fails, checks it against the checksums from the same place, unpacks it into
# ~/.local/share/kettu/versions/<version>, links ~/.local/bin/kettu to it and sets up the daemon's
# service. `kettu update` runs it again for a newer release. Pass options after `sh -s --`:
#
#   --version <version>  Install that release instead of the latest
#   --no-service         Do not set up the service, as in a container; run `kettu run` instead
#
# KETTU_RELEASES_URL names the one place to download releases from, laid out as GitHub's.
# KETTU_CHECKSUMS holds the text of kettu-daemon-sha256sums.txt that the caller has already
# verified; the checksums are then not downloaded, and the package must match them.
set -eu

downloads=https://download.kettu.sh
github=https://github.com/KettuAI/Kettu/releases
wanted=''
service=1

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
    --no-service)
      service=0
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

# A place that cannot be reached, or stops sending, gives way to the next one soon.
if command -v curl > /dev/null 2>&1; then
  download() {
    curl -fsSL --retry 3 --connect-timeout 10 --speed-limit 1 --speed-time 15 -o "$2" "$1"
  }
elif command -v wget > /dev/null 2>&1; then
  download() { wget -q -T 15 -O "$2" "$1"; }
else
  fail 'Downloading needs curl or wget'
fi
if command -v sha256sum > /dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{ print $1 }'; }
elif command -v shasum > /dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{ print $1 }'; }
else
  fail 'Checking the download needs sha256sum or shasum'
fi

share=${XDG_DATA_HOME:-}
case $share in
  /*) ;;
  *) share=$HOME/.local/share ;;
esac
versions=$share/kettu/versions
bin=$HOME/.local/bin
link=$bin/kettu

# A link of ours, or nothing: another program's kettu stays where it is.
previous=''
if [ -L "$link" ]; then
  previous=$(readlink "$link")
  case $previous in
    "$versions"/*/bin/kettu) previous=${previous%/bin/kettu} ;;
    *) fail "$link links to $previous, not to a Kettu daemon; move it and run this again" ;;
  esac
elif [ -e "$link" ]; then
  fail "$link is not the Kettu daemon's; move it and run this again"
fi

mkdir -p "$versions"
# Unpacked beside the versions, so the package moves into place with a rename.
work=$(mktemp -d "$versions/.install.XXXXXX")
target=''
staged=0
rollback() {
  staged=0
  if [ -n "$target" ]; then
    rm -rf "$target"
    if [ -e "$work/replaced" ]; then mv "$work/replaced" "$target"; fi
  fi
}
cleanup() {
  if [ "$staged" = 1 ]; then rollback; fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

file=kettu-daemon-$os-$arch.tar.gz
# Set, even to nothing, the checksums are the caller's, who verified them; an empty list names no
# package, so the install fails instead of falling back to downloaded ones.
given=0
if [ -n "${KETTU_CHECKSUMS+set}" ]; then
  given=1
  printf '%s\n' "$KETTU_CHECKSUMS" > "$work/sums"
fi
# Downloads the package from one place, and the checksums too unless the caller gave them, and
# checks the package, or sets why not.
fetch() {
  if [ -n "$wanted" ]; then
    from=$1/download/v$wanted
  else
    from=$1/latest/download
  fi
  say "Downloading $file from $1"
  if ! download "$from/$file" "$work/$file"; then
    why="Could not download $from/$file"
    return 1
  fi
  if [ "$given" = 0 ] && ! download "$from/kettu-daemon-sha256sums.txt" "$work/sums"; then
    why="Could not download $from/kettu-daemon-sha256sums.txt"
    return 1
  fi
  expected=$(awk -v name="$file" '$2 == name || $2 == "*" name { print $1; exit }' "$work/sums")
  if [ -z "$expected" ]; then
    if [ "$given" = 1 ]; then
      why="The checksums given list no $file"
    else
      why="The checksums at $from list no $file"
    fi
    return 1
  fi
  if [ "$(sha256 "$work/$file")" != "$expected" ]; then
    why="$file from $from does not match its checksum"
    return 1
  fi
}
why=''
if [ -n "${KETTU_RELEASES_URL:-}" ]; then
  fetch "$KETTU_RELEASES_URL" || fail "$why; nothing was installed"
elif ! fetch "$downloads"; then
  say "$why; trying GitHub" >&2
  fetch "$github" || fail "$why; nothing was installed"
fi

tar -xzf "$work/$file" -C "$work"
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

activate() {
  mkdir -p "$bin"
  ln -s "$target/bin/kettu" "$work/link"
  mv -f "$work/link" "$link"
  staged=0
  # The version before stays, to go back to; older ones go.
  if [ -n "$previous" ] && [ "$previous" != "$target" ]; then
    for dir in "$versions"/*; do
      case $dir in
        "$target" | "$previous") ;;
        *) if [ -d "$dir" ]; then rm -rf "$dir"; fi ;;
      esac
    done
  fi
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

target=$versions/$version
before_status=''
if [ "$service" = 1 ] && [ -n "$previous" ] && [ -x "$link" ]; then
  before_status=$("$link" status 2>/dev/null | sed -n '1p' || true)
fi
if [ -e "$target" ]; then mv "$target" "$work/replaced"; fi
mv "$package" "$target"
staged=1

if [ "$service" = 1 ]; then
  if [ "$os" = linux ]; then
    # Non-interactive SSH shells often omit the systemd user bus variables even when the user
    # manager is running under /run/user/<uid>.
    if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
      uid=$(id -u 2>/dev/null || true)
      if [ -n "$uid" ] && [ -d "/run/user/$uid" ]; then
        XDG_RUNTIME_DIR="/run/user/$uid"
        export XDG_RUNTIME_DIR
      fi
    fi
    if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "${XDG_RUNTIME_DIR%/}/bus" ]; then
      DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR%/}/bus"
      export DBUS_SESSION_BUS_ADDRESS
    fi
  fi
  # Set up the service before switching ~/.local/bin/kettu so a failed upgrade rolls back cleanly.
  if "$target/bin/kettu" service install; then
    activate
    say_installed
    say 'Next steps:'
    say '  • Connect from your phone (Linux-only): run `kettu login`, then `kettu pair`.'
    say '  • Connect from Kettu Desktop: open Settings › Computers › Add computer › SSH.'
  else
    after_status=''
    if [ -n "$previous" ]; then
      after_status=$("$target/bin/kettu" status 2>/dev/null | sed -n '1p' || true)
    fi
    # service install may exit non-zero after starting the new service, e.g. when enable-linger fails.
    case $after_status in
      "Kettu daemon $version is running as a service"*)
        if [ "$after_status" != "$before_status" ]; then
          activate
          say_installed
          fail 'The daemon is installed and running, but its service setup reported a warning; see the output above'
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
      fail "Could not set up the service for $version; kept $(basename "$previous")"
    fi
    activate
    say_installed
    fail 'The daemon is installed, but its service is not set up; run kettu service install again, or kettu run in the foreground'
  fi
else
  activate
  say_installed
  say 'Start it with kettu run, or set up its service with kettu service install.'
fi
