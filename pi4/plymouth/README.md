# Flipper One × Raspberry Pi — Plymouth theme

A custom amber-on-black pixel-art Plymouth splash theme.

## Included
- `background.png` — generated 1672×941 splash artwork, scaled to the display
- `progress-fill.png` — amber fill used for live Plymouth boot progress
- `flipper-one.plymouth` and `flipper-one.script` — theme definition and script
- `install.sh` — installer for Raspberry Pi OS / Debian-family systems
- `uninstall.sh` — removes the theme and restores the default Plymouth theme

## Install

    sudo ./install.sh && sudo reboot

The installer expects Plymouth to be installed. It copies the theme, adds
`quiet splash plymouth.ignore-serial-consoles` to the kernel command line and
rebuilds the initramfs.

`sudo ./uninstall.sh` restores the previous theme and command line flags.

## If the Pi no longer boots

Put the SD card in another computer. The boot partition has a folder
`flipper-backup` with the original `cmdline.txt` and `initramfs*` files. Copy
them over the files with the same names in the top folder.

## Notes

- Some black screen or text may show before Plymouth takes over.
- The startup text is part of the artwork; the progress bar is live.
