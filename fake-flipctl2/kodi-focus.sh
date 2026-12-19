#!/bin/sh
# Kodi on the TV beside the Flipper UI (TV Media Box app): Kodi takes the
# window focus when it opens and again while it sets up, but the UI reads
# the controller only while it has the focus. As long as Kodi runs, give
# the focus back to the UI whenever Kodi has it; Kodi needs none, the app
# remotes it over JSON-RPC. The same for YouTube TV opened from Kodi (the
# app remotes that over DevTools). Started by server.js with DISPLAY/XAUTHORITY.
sleep 3
while pgrep -x kodi.bin >/dev/null; do
    case "$(xdotool getactivewindow getwindowname 2>/dev/null)" in
        Kodi*|*YouTube*|*youtube.com*)   # Kodi, or YouTube TV over it
            w=$(xdotool search --onlyvisible --class chromium | head -1)
            [ -n "$w" ] && xdotool windowactivate "$w"
            ;;
    esac
    sleep 1
done
