#!/bin/bash
# Router boot profile: hostapd (Wi-Fi access point), Unbound (looks up names
# itself, from the root servers) and Pi-hole (blocks ads, asks Unbound).
# Run on the Pi: sudo bash pi4/install-router.sh
set -e
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)

echo "apt would change:"
apt-get install -s hostapd unbound iperf3 | grep -E '^(Inst|Remv)' || echo "  nothing"
read -r -p "Go on? [y/N] " yes; [ "$yes" = y ] || exit 1

# Before Unbound is installed, so it never takes port 53 from Pi-hole.
install -D -m 644 "$here/unbound-pi-hole.conf" /etc/unbound/unbound.conf.d/flipper-pi-hole.conf
DEBIAN_FRONTEND=noninteractive apt-get install -y -q hostapd unbound iperf3
systemctl enable --now unbound          # Kali installs network services switched off
dig +short @127.0.0.1 -p 5335 kali.org >/dev/null && echo "Unbound answers on 127.0.0.1:5335"

if [ ! -x /usr/bin/pihole-FTL ]; then
    install -d -m 755 /etc/pihole
    [ -f /etc/pihole/pihole.toml ] || install -m 644 "$here/pihole-seed.toml" /etc/pihole/pihole.toml
    curl -sSL -o /tmp/pihole-install.sh https://install.pi-hole.net
    read -r -p "Pi-hole's installer is in /tmp/pihole-install.sh. Read it, then press Enter to run it. "
    bash /tmp/pihole-install.sh --unattended
fi
# Pi-hole's own time server and clock setting: not needed here.
pihole-FTL --config ntp.ipv4.active false >/dev/null
pihole-FTL --config ntp.ipv6.active false >/dev/null
pihole-FTL --config ntp.sync.active false >/dev/null
# Web admin from this device, the home network and router clients only.
pihole-FTL --config webserver.acl "-0.0.0.0/0,+127.0.0.1,+[::1],+192.168.0.0/16,+10.77.0.0/24" >/dev/null
echo "Done. Router is now in the boot menu. Web admin password for Pi-hole: sudo pihole setpassword"
