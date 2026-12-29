#!/bin/sh
# Lets Bunker use one Windows folder: share.sh <Windows folder> <name>, for example 'D:\Papers' Papers.
# `windows/bunker.ps1 share` sends the copy on Windows in to be run as root. Never run the copy inside Bunker's own
# Linux system as root: it belongs to the user Bunker's agents run as.
# The folder appears as ~/Windows/<name>, and nothing else of the Windows drives is reachable.
set -eu
[ "$#" -eq 2 ] || { echo "Give the Windows folder and a name for it." >&2; exit 2; }
USER_NAME="bunker"
home="$(getent passwd "$USER_NAME" | cut -d: -f6)"
case "$2" in
  "" | .* | *[!A-Za-z0-9._\ -]*) echo "Use a name of letters, digits, spaces, dots, dashes and underscores." >&2; exit 2 ;;
esac
place="$home/Windows/$2"
# fstab keeps spaces as \040; Windows accepts forward slashes, which need no escaping.
escape() { printf '%s' "$1" | sed 's/ /\\040/g'; }
source="$(escape "$(printf '%s' "$1" | tr '\\' '/')")"
target="$(escape "$place")"
if grep -qF " $target drvfs " /etc/fstab 2>/dev/null; then
  grep -qF "$source $target drvfs " /etc/fstab || { echo "The name $2 is already used for another folder." >&2; exit 1; }
else
  echo "$source $target drvfs metadata,uid=$(id -u "$USER_NAME"),gid=$(id -g "$USER_NAME"),umask=022,nofail 0 0" >> /etc/fstab
fi
install -d -o "$USER_NAME" -g "$USER_NAME" "$home/Windows"
mountpoint -q "$place" || { install -d -o "$USER_NAME" -g "$USER_NAME" "$place"; mount "$place"; }
echo "Bunker can use $1 as ~/Windows/$2"
# PowerShell ends what it sends with a Windows line end, which would be read as a command.
exit 0
