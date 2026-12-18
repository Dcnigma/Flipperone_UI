#!/bin/bash
# Install the Flipper UI boot menu. Run on the Pi: sudo bash pi4/install.sh
set -e
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd); repo=$(dirname "$here")
for c in node curl chromium xfwm4 startxfce4 kodi-standalone xrandr; do
    command -v $c >/dev/null || { echo "Missing: $c"; exit 1; }
done
node --check "$repo/fake-flipctl2/server.js"
install -m 755 "$here/flipper-session" /usr/local/bin/flipper-session
install -m 644 "$here/flipper-ui.desktop" /usr/share/xsessions/flipper-ui.desktop
sed "s#@REPO@#$repo#" "$here/flipper-ui.service" > /etc/systemd/system/flipper-ui.service
systemctl daemon-reload
systemctl enable flipper-ui.service
# Serial terminal: the official esptool (Debian's lacks the flasher stub).
[ -x /opt/esptool/bin/esptool.py ] || { python3 -m venv /opt/esptool && /opt/esptool/bin/pip install -q 'esptool>=4.8,<5'; } \
    || echo "esptool not installed: the Serial terminal cannot update ESP32 firmware"
# Each network card answers only for its own address: needed for the bridge.
install -m 644 "$here/60-flipper-arp.conf" /etc/sysctl.d/60-flipper-arp.conf
sysctl -q -p /etc/sysctl.d/60-flipper-arp.conf
systemctl restart flipper-ui.service
for _ in $(seq 1 20); do
    curl -s -m 1 -o /dev/null http://127.0.0.1:8899/api/session/profiles && ok=1 && break
    sleep 0.5
done
[ -n "$ok" ] || { echo "UI server did not start; boot setup left unchanged"; exit 1; }
# Last step: only now does the boot behaviour change.
install -m 644 "$here/60-flipper-ui.conf" /etc/lightdm/lightdm.conf.d/60-flipper-ui.conf
echo "Installed. Reboot to see the boot menu."
