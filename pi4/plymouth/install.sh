#!/usr/bin/env bash
# Install the Flipper One boot screen on a Raspberry Pi (Debian family).
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo $0"; exit 1; }
PATH=$PATH:/usr/sbin:/sbin
SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BOOT=/boot/firmware
BACKUP=$BOOT/flipper-backup            # readable from any computer
STATE=/var/lib/flipper-one-plymouth

command -v plymouthd >/dev/null || { echo "Install plymouth first."; exit 1; }
[[ -f $BOOT/cmdline.txt ]] || { echo "$BOOT/cmdline.txt not found."; exit 1; }

# Keep the originals from before the first install.
if [[ ! -f $BACKUP/complete ]]; then
    mkdir -p "$BACKUP"
    for f in "$BOOT"/cmdline.txt "$BOOT"/initramfs*; do
        cp "$f" "$BACKUP/"
        cmp "$f" "$BACKUP/${f##*/}"
    done
    touch "$BACKUP/complete"
fi
mkdir -p "$STATE"
theme=$(plymouth-set-default-theme)
[[ $theme == flipper-one ]] || echo "$theme" > "$STATE/previous-theme"

mkdir -p /usr/share/plymouth/themes/flipper-one
install -m 644 "$SRC"/flipper-one/* /usr/share/plymouth/themes/flipper-one/

# cmdline.txt must stay a single line.
for flag in quiet splash plymouth.ignore-serial-consoles; do
    if ! grep -qE "(^| )$flag( |\$)" "$BOOT/cmdline.txt"; then
        sed -i "1s/[[:space:]]*\$/ $flag/" "$BOOT/cmdline.txt"
        echo "$flag" >> "$STATE/added-flags"
    fi
done

plymouth-set-default-theme flipper-one
update-initramfs -u -k all
sync
echo "Boot screen installed. Originals are in $BACKUP."
