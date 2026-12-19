# Several systems on one SD card

Kali with the Flipper One UI is the default system. The Boot menu can also
start Raspberry Pi OS, LibreELEC (Kodi) and OpenWrt, each on its own
partitions. They start **once**: the next reboot or power-on is Kali and the
Flipper UI again, so a system that does not come up can never lock you out.

## How it works

The Raspberry Pi 4 bootloader can start another partition once with
**tryboot**. Kali's boot partition (partition 1) holds `autoboot.txt`:

    [all]
    tryboot_a_b=1
    boot_partition=1
    [tryboot]
    boot_partition=N

A normal start reads `[all]` and boots partition 1, Kali. When the
firmware's one-shot tryboot flag is set, the start reads `[tryboot]` and
boots number N; the flag is cleared by that start, so the next one is
Kali again. **N counts only the FAT partitions** (tested on this Pi:
2 started partition 2, 3 partition 4 and 4 partition 6), so Raspberry Pi
OS is 2, LibreELEC 3 and OpenWrt 4 (`bootNumberOf()` in server.js).
The Boot menu writes N into `autoboot.txt`, sets the flag
(`vcmailbox 0x00038064 4 0 1`) and reboots with `--reboot-argument="N tryboot"`.
`tryboot_a_b=1` makes partition N use its own `config.txt`.

The plain partition reboot (`reboot N`, the watchdog's partition bits) did
not work on this Pi: the firmware's reset record (`rsts` under
/proc/device-tree/chosen/bootloader) showed no partition, although systemd
stored the argument.

The server finds the partitions by their GPT name on the disk Kali runs from
(`partitionOf()` in `fake-flipctl2/server.js`); a system shows up in the Boot
menu only when its partition is on that disk. It cannot be "Select as
default": the Flipper UI stays the default. Only this device's screen may
switch (`/api/session/boot` answers 403 to other hosts).

Needs a bootloader EEPROM that knows GPT and autoboot.txt (2021 or later;
this Pi got the 2026-11-17 one, see "Bootloader" below) and `vcmailbox`.

## Layout (GPT, 256 GB card)

| # | GPT name           | Type  | Label     | Size    | What                         |
|---|--------------------|-------|-----------|---------|------------------------------|
| 1 | kali-boot          | FAT32 | KALIBOOT  | 512 MiB | Kali firmware, kernel        |
| 2 | rpios-boot         | FAT32 | RPIBOOT   | 512 MiB | Raspberry Pi OS boot         |
| 3 | rpios-root         | ext4  | rpiroot   | 20 GiB  | Raspberry Pi OS              |
| 4 | libreelec-system   | FAT32 | LIBREELEC | 1 GiB   | LibreELEC SYSTEM + kernel    |
| 5 | libreelec-storage  | ext4  | STORAGE   | 10 GiB  | LibreELEC /storage           |
| 6 | openwrt-boot       | FAT32 | OWRTBOOT  | 256 MiB | OpenWrt boot                 |
| 7 | openwrt-root       | ext4  | owrtroot  | 1.25 GiB| OpenWrt                      |
| 8 | media              | exFAT | MEDIA     | 50 GiB  | shared: films, music, images |
| 9 | kali-root          | ext4  | kaliroot  | rest    | Kali                         |

## Building it

All of this runs on the Pi with the new card in a USB reader (`/dev/sdX`).
Use a reader with its own power: a bus-powered hub dropped the card mid-write.

1. Partition with `sfdisk` (label: gpt, the table above) and format.
2. **Kali**: `rsync -aAXHx --numeric-ids --exclude='/tmp/*' --exclude='/var/tmp/*' / <kali-root>/`
   and `rsync -rt /boot/firmware/ <kali-boot>/`; a second pass with
   flipper-ui and pihole-FTL stopped catches what changed. Then on the copy:
   `cmdline.txt` root=PARTUUID of kali-root, `/etc/fstab` the UUIDs of
   kali-root and kali-boot.
3. **LibreELEC** (RPi4 aarch64 image), the Boot menu's **TV Media Box**.
   HDMI only: its kernel has no driver for the Waveshare DSI panel
   (`waveshare,7.0inch-c-panel`), and with the panel's overlay the display
   driver waits for it forever, HDMI included. So its `config.txt` gets
   no touchscreen lines, and the Boot menu first asks for a TV
   (`js/apps/hdmi_wait.js`: "Plug in HDMI", then the smiling monitor;
   pictures from the Figma Desktop mode v004 by `hdmi-to-js.py`).: copy partition 1 of the image to
   libreelec-system; `cmdline.txt` = `boot=UUID=<libreelec-system> disk=UUID=<libreelec-storage> quiet console=tty0`.
   libreelec-storage starts empty.
   Add the Pi 4 firmware, `start4.elf` and `fixup4.dat` from Kali's boot
   partition: the image's `start.elf` is not the Pi 4 one, and without
   them the bootloader skipped the partition and started the next one it
   could (OpenWrt). A LibreELEC update does not replace these two files.
4. **OpenWrt** (bcm27xx/bcm2711 ext4-factory image): partition 1 to
   openwrt-boot, partition 2 to openwrt-root; `cmdline.txt`
   root=PARTUUID=<openwrt-root> rootfstype=ext4. `/etc/uci-defaults/99-flipper-one`
   makes it a DHCP client on eth0 with its DHCP server off: its default is
   192.168.1.1 with a DHCP server, which would clash with the home router.
   Find it in the home router's device list as **FlipperWrt**; LuCI is on
   http://its-address/.
5. **Raspberry Pi OS** (64-bit, desktop): partitions 1 and 2 of the image to
   rpios-boot and rpios-root; `cmdline.txt` root=PARTUUID=<rpios-root>
   without the resize/firstboot parts, `/etc/fstab` the new PARTUUIDs.
   The first start asks for a user name and password on the screen.

Raspberry Pi OS's and OpenWrt's `config.txt` get the touchscreen, I2C included (without it the panel
is not found and Kodi drew on HDMI at 1280x720):

    [all]
    dtparam=i2c_arm=on,i2c_baudrate=400000
    dtoverlay=vc4-kms-dsi-waveshare-panel,7_0_inchC,i2c1

## One Kodi library for Kali and the TV Media Box

Kali's Kodi and LibreELEC are both Kodi 21.3, so they share their userdata
from the Media partition, `kodi/` on it: Database, Thumbnails, library,
playlists, keymaps, sources.xml, favourites.xml, passwords.xml,
guisettings.xml, all of addon_data, and the add-ons themselves
(`kodi/addons`, in `.kodi/addons`). An add-on installed or updated in one
is there in the other. Each side links those names to the shared folder.
The add-ons are Python (skins, scripts, plugins); binary ones such as
peripheral.joystick come with each system and stay its own.

A few settings belong to each system: screen, audio device, video
decoder, web server (the TV Media Box app remotes Kodi through it).
[kodi-shared/](kodi-shared/) has `kodi-pin-settings.py` and a list per
system (`pins-kali.txt`, `pins-libreelec.txt`), also in `kodi/` on the
Media partition. Before Kodi starts, each puts its own values back in the
shared guisettings.xml: Kali in the app's server, LibreELEC with
`flipper-kodi-pins.service` (in `/storage/.config/system.d/`, wanted by
kodi.service), which runs `flipper-kodi-pins.sh` (in `/storage/.config/`).
That waits for the Media partition itself, as LibreELEC also mounts it on
its own, and logs to `kodi/pins-libreelec.log` on the Media partition.
It also remounts the Media partition with exec: LibreELEC mounts it
noexec, and binary add-ons in the shared folder (inputstream.adaptive,
which the YouTube add-on plays through) could not load from it. Kodi started some other way in Kali (desktop menu) skips
this and uses the values the last Kodi left.

The script also keeps a good copy (`guisettings.xml.good`): when power
was lost right after Kodi saved, the shared file can be empty; it is then
restored, and a userdata file Kodi wrote in place of the link is kept as
`guisettings.xml.local` and linked again. The app runs `sync` once Kodi
has closed.

The Media partition has the same path in both, `/var/media/MEDIA`, so
sources and the library work in either: in Kali a link to /media/MEDIA,
in LibreELEC its own automount (by the label MEDIA; a mount unit by
partlabel timed out there, as LibreELEC makes no by-partlabel links, and
held the start up 90 s). Put films and music on the
Media partition; `/home/kali/...` is Kali only. Backups of both userdata
folders from before the move: `kodi-backup/` on the Media partition.

## Boot and loading screen

`kodi-shared/splash/flipper-kodi-splash.png` (Flipper One + Kodi) is
LibreELEC's boot screen and Kodi's loading screen, at 1920x1080:
`oemsplash.png` (32-bit PNG) on LibreELEC's boot partition (`/flash`),
and `media/splash.jpg` in Kodi's user folder in LibreELEC
(`/storage/.kodi/media/`) and Kali (`~/.kodi/media/`).

## Bootloader

Kali has no `rpi-eeprom` package. The official tool works from a download:
`rpi-eeprom-update`, `rpi-eeprom-config` and `rpi-eeprom-digest` from
github.com/raspberrypi/rpi-eeprom, the firmware files (pieeprom-*.bin,
recovery.bin **and recovery.dat**, vl805-*.bin) in
`<dir>/firmware-2711/default/`, then
`sudo env PATH=<dir>:$PATH FIRMWARE_ROOT=<dir>/firmware ./rpi-eeprom-update -a`
and reboot. It keeps the current EEPROM settings.

## Going back

The old card (Kali alone) is not touched by any of this: put it back in and
everything is as before.
