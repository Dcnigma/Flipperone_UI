#!/bin/bash
# Boot straight to the Kali desktop again. Run on the Pi: sudo pi4/uninstall.sh
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
rm -f /etc/lightdm/lightdm.conf.d/60-flipper-ui.conf /usr/share/xsessions/flipper-ui.desktop \
      /usr/local/bin/flipper-session /etc/sysctl.d/60-flipper-arp.conf
systemctl disable --now flipper-ui.service
rm -f /etc/systemd/system/flipper-ui.service
systemctl daemon-reload
rm -rf /opt/esptool
# LightDM remembers the last session per user.
sed -i -E 's/^(X?Session)=flipper-ui$/\1=xfce/' /home/*/.dmrc /var/lib/AccountsService/users/* 2>/dev/null
echo "Removed. Reboot to go back to the desktop."
