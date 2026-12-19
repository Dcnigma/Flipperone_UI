# Flipper One skin: the YouTube item runs this inside Kodi (RunScript).
#
# Kali: ask the Flipper server to open YouTube TV in a browser on the TV,
#   over Kodi; the TV Media Box app is its remote. (System.Exec would treat
#   it as an external player and stop Kodi drawing.)
# LibreELEC (no browser): open the Kodi YouTube add-on, or offer to
#   install it. Add-ons are shared, so it then shows in Kali's list too.
import json, urllib.request
import xbmc, xbmcgui

ADDON = 'plugin.video.youtube'

if xbmc.getCondVisibility('System.HasAddon(service.libreelec.settings)'):
    if xbmc.getCondVisibility('System.HasAddon(%s)' % ADDON):
        xbmc.executebuiltin('ActivateWindow(Videos,plugin://%s/,return)' % ADDON)
    else:
        xbmc.executebuiltin('InstallAddon(%s)' % ADDON)
else:
    try:
        req = urllib.request.Request('http://127.0.0.1:8899/api/youtube/start', data=b'', method='POST')
        r = json.load(urllib.request.urlopen(req, timeout=10))
        if not r.get('success'):
            xbmcgui.Dialog().notification('YouTube', r.get('error') or 'Could not open', xbmcgui.NOTIFICATION_WARNING)
    except Exception:
        xbmcgui.Dialog().notification('YouTube', 'Flipper server not reachable', xbmcgui.NOTIFICATION_WARNING)
