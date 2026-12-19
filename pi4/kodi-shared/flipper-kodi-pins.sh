#!/bin/sh
# LibreELEC: before Kodi starts, put LibreELEC's own values back in the
# shared Kodi settings (kodi-pin-settings.py on the Media partition).
# In /storage/.config/, run by flipper-kodi-pins.service. Waits for the
# Media partition itself, which LibreELEC mounts on its own (/var/media/MEDIA,
# by its label).
M=/var/media/MEDIA/kodi
for i in $(seq 1 40); do
    [ -f "$M/kodi-pin-settings.py" ] && break
    sleep 0.5
done
LOG=$M/pins-libreelec.log
# LibreELEC mounts it noexec: binary add-ons in the shared add-ons folder
# (inputstream.adaptive for YouTube) then fail with "failed to map segment".
mount -o remount,exec /var/media/MEDIA
{
    echo "$(date) start (waited $i)"
    grep " /var/media/MEDIA " /proc/mounts
    /usr/bin/python3 "$M/kodi-pin-settings.py" /storage/.kodi/userdata/guisettings.xml "$M/pins-libreelec.txt"
    echo "exit $?"
} >> "$LOG" 2>&1
