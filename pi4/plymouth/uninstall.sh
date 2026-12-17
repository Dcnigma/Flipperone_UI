#!/usr/bin/env bash
# Remove the Flipper One boot screen and restore the previous one.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo $0"; exit 1; }
PATH=$PATH:/usr/sbin:/sbin
BOOT=/boot/firmware
STATE=/var/lib/flipper-one-plymouth

theme=$(cat "$STATE/previous-theme" 2>/dev/null || echo details)
plymouth-set-default-theme "$theme"
if [[ -f $STATE/added-flags ]]; then
    while read -r flag; do
        sed -i "1s/ $flag\( \|\$\)/\1/" "$BOOT/cmdline.txt"
    done < "$STATE/added-flags"
fi
rm -rf /usr/share/plymouth/themes/flipper-one "$STATE"
update-initramfs -u -k all
sync
echo "Restored the '$theme' boot screen. $BOOT/flipper-backup can be deleted."
