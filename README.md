# Flipper One UI on a Raspberry Pi 4

A DIY take on the **Flipper One** interface, running on a Raspberry Pi 4 with
Kali Linux and a 7" touchscreen. It boots into a pixel-art, amber-on-black UI
(256 x 144, drawn 4x on a 1024 x 600 panel) with a boot menu that starts the
Flipper One UI or the Kali desktop.

> Unofficial fan project, not made by or affiliated with Flipper Devices.
> It builds on their open [flipperone-testing](https://github.com/flipperdevices/flipperone-testing)
> repository (the `fake-flipctl2` UI and the test scripts, see [TESTING.md](TESTING.md)).

## Screenshots

| | |
|:-:|:-:|
| ![Home screen](docs/screenshots/home.png) | ![Home screen, dashboard](docs/screenshots/home_dashboard.png) |
| Home screen: the dolphin swimming in a glass tube | Right: the dashboard, CPU, RAM, disk and network |
| ![Home screen, network](docs/screenshots/home_network.png) | ![The dolphin reports](docs/screenshots/dolphin.png) |
| Right again: temperature, power, target, name and every link | Tap the dolphin: it says how the Pi is doing |
| ![Theme picker](docs/screenshots/display_settings.png) | ![Green theme](docs/screenshots/home_green.png) |
| Settings > Display: pick a theme and warmth from a list | the home screen in Game Boy green |
| ![Blue theme](docs/screenshots/home_blue.png) | ![Amber theme](docs/screenshots/home.png) |
| and in blue | and the default amber (mono B&W too) |
| ![Main menu](docs/screenshots/menu.png) | ![Boot menu](docs/screenshots/boot_menu.png) |
| Main menu | Boot menu: Kali desktop, Flipper One UI, Router and the other systems |
| ![Apps](docs/screenshots/apps.png) | ![Wireless apps](docs/screenshots/wireless.png) |
| Apps, by group | Wireless: Sub-GHz, Sensors, 2.4 GHz scanner, Spectrum, Wireless link |
| ![Nmap](docs/screenshots/nmap.png) | ![Internet radio](docs/screenshots/radio.png) |
| Nmap | Internet radio |
| ![Settings > Dolphin](docs/screenshots/dolphin_settings.png) | ![SSH](docs/screenshots/ssh.png) |
| Settings > Dolphin | Network > SSH: on or off, where to log in |
| ![Passport](docs/screenshots/passport.png) | ![Sub-GHz chat](docs/screenshots/subghz_chat.png) |
| Settings > Passport: the dolphin's card, its face shows the mood | Sub-GHz > Chat with a Flipper Zero on 433.92 MHz |
| ![Waterfall 433 MHz](docs/screenshots/waterfall_433.png) | ![Signal test](docs/screenshots/signal_test.png) |
| Sub-GHz > Waterfall 433 MHz: a Flipper Zero sending on 433.92 | Sub-GHz > Signal test: strength of every burst, for range and antennas |
| ![Alerts](docs/screenshots/alerts.png) | ![The dolphin heard it](docs/screenshots/alert_dolphin.png) |
| Sub-GHz > Alerts: hopping between 315 and 433.92 MHz | A watched signal came by: the dolphin counts |
| ![2.4 GHz scanner](docs/screenshots/scanner_24ghz.png) | ![Wi-Fi channel](docs/screenshots/wifi_channel.png) |
| 2.4 GHz scanner (nRF24): busy channels, Bluetooth marks, waterfall | Wi-Fi channel: the quietest of 1, 6 and 11 |
| ![Wall of Flippers](docs/screenshots/wall_of_flippers.png) | ![Satellites](docs/screenshots/satellites.png) |
| Bluetooth > Wall of Flippers: Flipper Zeros nearby and Bluetooth attacks | GPS > Satellites: sky map, satellites used and in view |
| ![NFC](docs/screenshots/nfc.png) | ![NFC with a tag](docs/screenshots/nfc_tag.png) |
| NFC: a USB ACR122U reader, waiting for a tag | NFC: an amiibo on the reader, named by amiiboapi.org, saved as a backup |
| ![NFC write menu](docs/screenshots/nfc_write.png) | ![RFID](docs/screenshots/rfid.png) |
| NFC: write a text, link, Wi-Fi, contact and more to a tag | RFID: a 125 kHz EM4100 reader (Velleman K8019) with the reader's access list |

Screenshots are the 256 x 144 screen at 4x, taken in headless Chromium.

## Hardware

- Raspberry Pi 4 (4 GB) with Kali Linux (arm64)
- 7" 1024 x 600 DSI touchscreen (Goodix)
- A game controller (a DualShock 4 / PS5-style pad works), or a keyboard
- Optional: USB Ethernet adapter, GPS receiver, Wi-Spy, USB camera and
  microphone, a 4G modem or a phone for USB tethering, a UPS hat
- Optional: a CC1101 433 MHz module (the common blue "433M V2.0" board) for
  Sub-GHz, on the GPIO header:

  | CC1101 pin | Signal | Pi header pin |
  |---|---|---|
  | 1 (square pad) | GND | 20 |
  | 2 | VCC, 3.3 V only | 17 |
  | 3 | GDO0 | 22 (GPIO25) |
  | 4 | CSN | 26 (CE1) |
  | 5 | SCK | 23 |
  | 6 | MOSI | 19 |
  | 7 | MISO | 21 |
  | 8 | GDO2 | 18 (GPIO24) |

  SPI must be on (`dtparam=spi=on`). Pins 3-6 stay free for the touchscreen.
- Optional: an nRF24L01+ module (the PA+LNA board with an antenna works) for
  the 2.4 GHz scanner, on its own SPI bus so no wires are shared with the
  CC1101 (`dtoverlay=spi5-1cs` in config.txt, then /dev/spidev5.0). Same
  2x4 pin order as the CC1101 board:

  | nRF24 pin | Signal | Pi header pin |
  |---|---|---|
  | 1 (square pad) | GND | 34 |
  | 2 | VCC, 3.3 V only | 1 |
  | 3 | CE | 15 (GPIO22) |
  | 4 | CSN | 32 (GPIO12) |
  | 5 | SCK | 10 (GPIO15) |
  | 6 | MOSI | 8 (GPIO14) |
  | 7 | MISO | 33 (GPIO13) |
  | 8 | IRQ (not used) | 16 (GPIO23) |

  Nothing else may claim GPIO12-15 (no serial console on them, no GPIO
  buttons on GPIO13).
- Sub-GHz and the 2.4 GHz scanner ask for their module when it does not
  answer (`spi_probe.py` reads a fixed register over SPI) and open by
  themselves once it does. Plug modules in and out with the Pi off.

## What it does

**Boot menu** - starts the Flipper One UI, the Kali desktop (Xfce) or the
Router, with a default that starts after a countdown. Leaving Kali brings the
menu back. On a card set up as in [pi4/multiboot.md](pi4/multiboot.md) it also
starts Raspberry Pi OS, the TV Media Box (LibreELEC, HDMI only) and OpenWrt,
each from its own partitions; they start once, and the next start is the
Flipper UI again. Kodi in Kali runs from Apps > TV Media Box: Kodi on the TV,
this screen its remote. Its Flipper One skin ([kodi-skin/](kodi-skin/)) also
opens YouTube TV on the TV, with Ghostery blocking ads; the same remote
drives it, and Close YT returns to Kodi.

**Router** (boot profile, like Flipper One's Router target) - shares this
device's internet (Ethernet, Wi-Fi or a 4G modem) with its own network
10.77.0.0/24: a Wi-Fi access point beside the Wi-Fi connection (same channel)
and chosen Ethernet ports, say the TV on the USB adapter. DHCP, NAT, an iperf3
server on 10.77.0.1, and a firewall: its devices reach only DNS, DHCP and
iperf3 on this device. Names come from Pi-hole (ad blocking), which asks Unbound
(no Google or provider DNS). Pages: Router (Wi-Fi name and password, Setup),
Devices, Pi-hole (today's numbers, Pause). Back stops it. Settings, with the
Wi-Fi password, are in `/var/lib/flipper-ui/router.json`. Set up with
`sudo bash pi4/install-router.sh`. A 5 GHz access point needs the Wi-Fi
country (Setup); the bridge and the router cannot run together.

**Main page** - power state (5 V OK / low / USB overload), CPU temperature,
network connections with IPv4 and IPv6.

**SSH** (main menu > Network > SSH, after the Figma flipper_ssh_ui frames):
turns the SSH server on or off, also for the next boot, and shows where to log
in (`user@address`), open sessions, storage and disk speed. Turning it off
while someone is logged in asks first; open sessions stay, new logins are
refused. Only this device's own screen can switch it (`/api/ssh`).

**Passport** (Settings > Passport): the dolphin as a pet. Opening an app
gives 2 XP (3 times a day per app), a first-ever app 10 more, the first app
of a day 5; levels 1 to 10 at 0, 50, 150, 300 ... 3000 XP, and the dolphin
says so on a new level. Its mood drops about 1.5 an hour when the device sits
unused and rises with use and with Pet (once every 30 minutes). On the home
screen a sad dolphin rests on the floor of the jar. Kept in
`/var/lib/flipper-ui/passport.json` (`/api/passport`).

**Apps**, grouped:

| Group | Apps |
|---|---|
| Network | Nmap, Network traffic, Network bridge |
| Wi-Fi | Wi-Fi monitor, Wi-Fi channel (nRF24 for a minute plus the networks around: which of channels 1, 6 and 11 is quietest, and whether to move your own network), Marauder (ESP32 on USB: Wi-Fi and Bluetooth scans, channel map) |
| Bluetooth | Bluetooth, Wall of Flippers |
| Wireless | Wireless link (nRF24 chat with a second nRF24 on an ESP32, sketch in pi4/esp32/flipper_link: channel 76, 250 kbps, delivered ticks, Range test with pings), Sensors (CC1101: weather stations and thermometers nearby as tiles, 24 h graph, names, can keep listening in the background; Sub-GHz goes first), 2.4 GHz scanner (nRF24L01+: how busy each channel 2400-2525 MHz is, Wi-Fi channel ruler, waterfall), Sub-GHz (CC1101, receive only: Read decodes remotes and sensors with rtl_433 and saves them, named on the on-screen keyboard and renamable, as Flipper Zero .sub files in media-box/subghz, Frequency analyzer, Waterfall 433 MHz: 433.0-434.8 MHz as a spectrum and waterfall, Signal test: range and antenna test, receive (strength per burst, 60 s graph) or send a Princeton test signal every 2 s for a Flipper Zero to read; Chat: with Flipper Zeros running "subghz chat 433920000" (their GFSK 9.99 kb packets, as FlipperOne); Remote: sends a saved signal once, only in the EU 433.05-434.79 MHz band at about 3 mW, AM only, max 5 s; Alerts: the dolphin says so when a watched saved signal is received again; one receiver shared with Sensors that hops between the frequencies of the ticked signals, any AM signal the CC1101 receives), Spectrum (Wi-Spy) |
| GPS | Wardriving, Satellites |
| Media | Internet radio, Camera, Voice recorder, Walkie Talkie, TV Media Box |
| NFC | NFC (a USB ACS ACR122U through pcscd and python3-pyscard: reads any 13.56 MHz tag's type and UID, for NTAG/Ultralight also the size and the text, link or Wi-Fi name on it; writes a text or link to your own writable NTAG/Ultralight tags after an OK; a Nintendo amiibo shows its name, series, game and picture from amiiboapi.org (looked up once, kept on the Pi); Save backs an NTAG / Ultralight tag up as a .bin in media-box/nfc; history of the last 30 tags. MIFARE Classic: UID and type only, no key cracking or copying) |
| RFID | RFID (a USB 125 kHz EM4100 reader, Velleman K8019, over its serial protocol: reads a tag's UID on tap, hex and decimal; manages the reader's own stored access list - the cards that work its relay - with add, remove and clear; history of the last 30 tags. Read-only for tag data: EM4100 tags are not rewritable by this reader) |
| Tools | Flipper remote (a Flipper Zero on USB: its screen and buttons), Serial terminal (USB serial devices; ESP32 firmware: Marauder, your own `.bin` files from `~/Firmware`, backups) |

**Dolphin** - the advisor from Flipper One's Figma design: a talking dolphin
portrait with a speech bubble. It greets you and gives a tip the first time an
app opens, and warns at the right moment (Nmap scanning all 65535 ports, a loop
at the bridge, a missing Wi-Fi country for the router). Settings > Dolphin
turns tips on or off and shows them again. Pictures: `js/dolphin_sprites.js`,
made from Figma exports by `fake-flipctl2/dolphin-to-js.py`.

**Home screen** - the Figma "Linux home screen idea" v04.3: an animated dolphin
swimming in a glass tube (own drawings in `assets/home`, amber at twice the
screen grid), a tall clock, day and date, address and interface, and six
readings: memory (or battery temperature), CPU temperature, load, power, network
speed and uptime. Tap the tube and the dolphin says how the device is doing.
Left/right switches to the dashboard (Figma "control panel dashboard": CPU with
a load graph, RAM and disk bars, disk and network speeds, the link with its
speed and addresses, uptime and the time) and to the network view (v002: every
link with its IPv4 and IPv6). Numbers from `/api/system/stats`; the jar is cut
from the Figma mockup by `fake-flipctl2/jar-to-js.py` into `js/jar_sprites.js`.

**Files** - two panes for copying and moving, rename, delete, new folder, a
text editor, USB sticks (mount and eject; Mac disks read-only), network
folders (SMB), and an Admin switch for system folders.

**Network** - Wi-Fi, Ethernet, routing info with a connection check, 4G modem
or a phone shared over USB (iPhone and Android).

**Settings** - System info, Bluetooth (pair speakers, mice, controllers),
Audio (where sound goes, also for Kodi and Kali), Display (colour themes:
Amber, Green Game Boy, Blue, Mono B&W, plus a Warmth step to correct the DSI
panel; the UI is one amber brightness ramp re-tinted by one screen filter),
Battery / power info, Disk info (SD card, USB
sticks, network folders), Update (from a git repository you choose),
Reboot.

## Controls

| Controller | Keyboard | Does |
|---|---|---|
| D-pad | Arrow keys | Move |
| Cross | Enter / K | OK |
| Circle | Backspace / Esc / N | Back |
| Triangle | B | Main action of a screen |
| Square | X | Edit / second action |
| Share | V | Delete / options |
| PS | Tab / H | App switcher |
| L1 | Z | Esc |
| R1 | A | Push to talk (Walkie Talkie) |
| Options | C | Power menu |

**Touchscreen**: tap the bottom buttons, menu rows and keyboard keys, swipe up
and down to scroll, tap the status bar or swipe in from the left edge to go
back.

## Install

On the Pi, as the normal user (`kali`):

```bash
sudo apt install nodejs chromium xfwm4 xfce4 kodi lightdm curl x11-xserver-utils
git clone https://github.com/Dcnigma/FlipperOne_UI.git ~/Flipperone_UI
cd ~/Flipperone_UI
sudo bash pi4/install.sh
sudo reboot
```

`pi4/install.sh` installs the UI server as `flipper-ui.service` (port 8899,
only reachable from the Pi itself) and a LightDM session that shows the boot
menu. `sudo bash pi4/uninstall.sh` puts the normal desktop back.

The boot splash theme is in [pi4/plymouth](pi4/plymouth/README.md).

### Optional tools per app

Apps that miss a tool say so on screen. What they use:

- Network: `nmap`, `network-manager`, `iw`, `ethtool`, `iproute2`, `tshark` (dumpcap)
- Files: `smbclient`, `cifs-utils`, `hfsprogs`, `exfatprogs`, `ntfs-3g`
- 4G modem: `modemmanager`
- GPS: `gpsd`
- Spectrum: `spectools` (Wi-Spy)
- Sub-GHz: `rtl-433` (`--no-install-recommends` is enough), `python3-spidev`,
  `python3-libgpiod`
- Media and sound: `ffmpeg`, `mpg123`, `alsa-utils`
- Hidden mouse pointer when idle: `unclutter-xfixes`
- TV Media Box: `v4l-utils` (cec-ctl), `edid-decode`; YouTube TV:
  `chromium`, `python3-websocket`, and Ghostery's Chromium build
  (ghostery-automation-chromium, from its GitHub releases) unpacked in
  `~/.local/share/flipper-youtube/ghostery`
- Bluetooth: `bluez`, `python3-dbus`, `python3-gi`
- Serial terminal: `python3-serial`; firmware updates use the official
  esptool, which `install.sh` puts in `/opt/esptool`
- Wall of Flippers: [K3YOMI/Wall-of-Flippers](https://github.com/K3YOMI/Wall-of-Flippers)
  in `~/Documents/Wall-of-Flippers` with its own `.venv`. After Kali moves to
  a new Python, build that again: `python3 -m venv --clear .venv &&
  .venv/bin/pip install -r requirements.txt` in that folder
- Router: `hostapd`, `dnsmasq-base`, `nftables`, `unbound`, `iperf3` and Pi-hole
  v6, installed by `pi4/install-router.sh`

## Layout

| Folder | What |
|---|---|
| `fake-flipctl2/` | The UI: `server.js` (Node, no dependencies) and the canvas front end in `js/` |
| `pi4/` | Raspberry Pi setup: boot session, service, installer, Plymouth theme |
| `scripts/`, `tools/` | Input forwarding and helper scripts |
| `temperature/`, `cpu/`, `gpu/`, `sound/`, ... | The original Flipper One test scripts ([TESTING.md](TESTING.md)) |

## Development

Open `http://127.0.0.1:8899` on the Pi, or run the server elsewhere with
`node fake-flipctl2/server.js` (hardware features then show as missing). The
page reloads by itself when the server restarts.
