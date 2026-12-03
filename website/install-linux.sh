#!/bin/sh
set -eu

# Keep these in sync with the published Linux AppImage.
version=v0.0.3
checksum=26ae5548aa1548ca5fcd6aff42279cfbdbe2e6bb4e9c9c7c6c91291c856c989d
release_url="https://github.com/willpiam/even-better-privacy/releases/download/$version/EBP.AppImage"

fail() {
  printf 'EBP installer: %s\n' "$1" >&2
  exit 1
}

[ "$(uname -s):$(uname -m)" = Linux:x86_64 ] || fail 'This release requires x86-64 Linux.'
[ "$(id -u)" -ne 0 ] || fail 'Run this as your desktop user without sudo.'
command -v curl >/dev/null 2>&1 || fail 'curl is required to download EBP.'
command -v sha256sum >/dev/null 2>&1 || fail 'sha256sum is required to verify the download.'

data_dir=${XDG_DATA_HOME:-}
case "$data_dir" in
  /*) ;;
  *) data_dir=${HOME:?}/.local/share ;;
esac
install_dir="$data_dir/ebp-desktop"
release_dir="$install_dir/$version"
apps_dir="$data_dir/applications"
mkdir -p -- "$install_dir" "$apps_dir"

stage_dir=$(mktemp -d "$install_dir/.install.XXXXXX")
launcher_tmp=
cleanup() {
  rm -rf -- "$stage_dir"
  if [ -n "$launcher_tmp" ]; then rm -f -- "$launcher_tmp"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ ! -d "$release_dir" ]; then
  printf 'Downloading Even Better Privacy %s…\n' "$version"
  curl -qfL --proto '=https' --proto-redir '=https' --retry 2 \
    --output "$stage_dir/EBP.AppImage" "$release_url"
  (
    cd -- "$stage_dir"
    printf '%s  EBP.AppImage\n' "$checksum" | sha256sum --check --status - \
      || fail 'The download failed its SHA-256 check.'
    chmod u+x EBP.AppImage
    printf 'Installing Even Better Privacy…\n'
    # Extract once so the application can launch on systems without FUSE.
    ./EBP.AppImage --appimage-extract >/dev/null
    [ -x squashfs-root/AppRun ] && [ -r squashfs-root/EBP.png ] \
      || fail 'The AppImage is missing its launcher or icon.'
    mv -Tn -- squashfs-root "$release_dir"
  )
fi
[ -x "$release_dir/AppRun" ] && [ -r "$release_dir/EBP.png" ] \
  || fail "The installed files in $release_dir are incomplete. Move that directory aside and rerun the installer."

# Pass the path as an argument so desktop launchers can validate the executable
# without interpreting characters from the user's data directory.
exec_command='/bin/sh -c "exec \\"\\$1\\"" ebp'
exec_path=$(printf '%s' "$release_dir/AppRun" | sed -z 's/\\/\\\\\\\\/g; s/["`$]/\\\\&/g; s/%/%%/g; s/\n/\\n/g; s/\r/\\r/g')
icon_path=$(printf '%s' "$release_dir/EBP.png" | sed -z 's/\\/\\\\/g; s/\n/\\n/g; s/\r/\\r/g')
launcher_tmp=$(mktemp "$apps_dir/.com.ebp.app.XXXXXX")
cat > "$launcher_tmp" <<EOF
[Desktop Entry]
Type=Application
Name=Even Better Privacy
Exec=$exec_command "$exec_path"
Icon=$icon_path
Terminal=false
Categories=Network;Email;
Keywords=EBP;
StartupWMClass=ebp_desktop
EOF
chmod 644 "$launcher_tmp"
mv -Tf -- "$launcher_tmp" "$apps_dir/com.ebp.app.desktop"

printf 'Even Better Privacy %s is installed. Open it from your applications menu.\n' "$version"
