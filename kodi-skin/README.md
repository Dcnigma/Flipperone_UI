# Flipper One Kodi skin

`skin.flipper.one` is a copy of Estuary, Kodi 21.3's default skin
(xbmc/xbmc tag 21.3-Omega, `addons/skin.estuary`), with its images as
loose PNGs in `media/` instead of packed `.xbt` files, so they can be
edited. Licence: CC BY-SA 4.0 / GPL 2.0 (LICENSE.txt), as Estuary.

Changed from Estuary so far:

- Flipper orange instead of blue, and an orange-brown background
  (`colors/defaults.xml`).
- The Flipper logo in place of Kodi's on the home screen
  (`media/flipper_logo.png`, from `tools/flipper_logo_white.png`).
- Main menu: Videos right after Movies, then YouTube: YouTube TV
  (youtube.com/tv) in its own Chromium with Ghostery, full-screen on the
  TV over Kodi; the TV Media Box app is its remote and has Close YT. It
  asks the Flipper server (`/api/youtube/start`). In LibreELEC (no
  browser) it opens the Kodi YouTube add-on instead, or offers to
  install it; `extras/youtube.py` decides. The add-on only has Kodi's
  plain lists: the youtube.com/tv look needs the browser, so Kali only.
  To come closer, the skin shows the add-on's folders as a wall of 16:9
  thumbnails (`View_520_YouTubeWall.xml`, only for plugin.video.youtube,
  first list view in MyVideoNav). Pick another view in the side menu
  (left) and Kodi remembers that per folder. Hide it in Skin settings >
  Main menu items.

`tools/make-images.py` makes the logo and the YouTube icon (run it on the
Pi, which has PIL: `python3 make-images.py <skin folder>`).

Where things are:

- `xml/` - the screens. `Home.xml` is the main menu, `Includes*.xml`
  shared parts, `Variables.xml`, `DialogButtonMenu.xml` (power menu).
- `colors/defaults.xml` - colour names; `themes/` - colour themes.
- `media/` - images, `fonts/` + `xml/Font.xml` - fonts.
- `addon.xml` - id, name, version, supported resolutions.

On the Pi it lives in the shared add-ons folder (`kodi/addons` on the
Media partition), so Kali's Kodi and the TV Media Box use the same copy.
Deploy after a change:

    rsync -rt --delete kodi-skin/skin.flipper.one/ kali@<pi>:/media/MEDIA/kodi/addons/skin.flipper.one/

Then in Kodi: Settings > Interface > Skin > Reload skin (or restart Kodi).
Its settings (menu items) are in `addon_data/skin.flipper.one/`.
