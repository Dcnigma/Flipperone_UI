var DesktopScene = (function() {
    var VIEWS = ['tube', 'dash', 'network'];   // home views, left/right cycles
    var BATTERY_TEMP_POLL_MS = 5000;
    // Display name — picked up by main.js → getSceneName so the App
    // Switcher's title bar shows "Desktop" when Tab is pressed here.
    var DISPLAY_NAME = 'Desktop';

    function DesktopScene(sceneManager) {
        this.sceneManager = sceneManager;
        this.displayName = DISPLAY_NAME;

        // Hostname — populated asynchronously via /api/hostname.
        // `hostnameRaw` is the raw kernel hostname string used for the
        // desktop display; the parsed lines are kept for any view that
        // wants the split form (e.g. "Flipper One 3c6d04" / "Build 1070").
        this.hostnameRaw = '';
        this.hostnameLine1 = '';
        this.hostnameLine2 = '';

        // Active boot profile shown above the hostname — "TV Media
        // Box" / "Desktop Computer". Populated from
        // /api/target/current (empty until the first fetch
        // resolves, in which case the line is simply not drawn).
        this.currentTargetProfile = '';

        // Thermal readings in °C (null = not yet read).
        this.batteryTempC = null;
        this.cpuTempC = null;
        // Battery power flow in W; negative = discharging.
        this.powerWatts = null;
        // Without a battery gauge: 'ok', 'low' (5 V too low) or 'usb' (USB overload).
        this.powerState = null;
        // List of active Ethernet interfaces (display name + addresses).
        // Populated from /api/ethernet on enter and on each poll tick.
        this.ethList = [];
        // Connected Wi-Fi card. Same shape as an ethList entry
        // ({name, ip4, ip6}) so the same renderer paints both.
        // null when not connected or no IPv4 yet.
        this.wifi = null;
        this._tempTimer = null;
        // Home view: 'jar' (the Figma "Linux home screen idea": clock and
        // the dolphin in a glass jar) or 'network' (the cards below).
        // Left/right switches; the choice is kept.
        // Home views: tube (Figma linux_desktop_v04.3, default), dash (the CCTV dashboard), network (v002).
        var saved = localStorage.getItem('home.view2');
        this.view = VIEWS.indexOf(saved) >= 0 ? saved : 'tube';
        // From /api/system/stats: CPU busy %, memory in use %, uptime in s.
        this.load = null;
        this.mem = null;
        this.uptime = null;
        this._bob = 0;
        // Passport mood 0..100: below 10 the dolphin rests on the jar floor.
        this.mood = null;
        this._animTimer = null;

        // Bottom-bar "Menu" button — visual affordance for the X
        // key (`edit` action) which opens the Main Menu via _onMenu().
        // Slot 1 matches the original Desktop layout (left of centre).
        this.menuBtn = new UI.MiddleButton('Menu', 1, 48, 2, 'edit');

        // Bottom-bar right-side "TV Media" button — flush with the
        // right screen edge. Uses the RightButtonTopCut variant
        // (top black stroke cut 21 px short on the right); the
        // stock RightButton is left untouched. Fires on the right
        // soft-key (`run` / b) and launches the TV Media Box app.
        // "TV Media" is 38 px wide, so it fits the 48 px slot.
        this.tvMediaBtn = new UI.RightButtonTopCut('TV Media', 48, 'run');
        // Shown instead when the active target is the Desktop
        // (graphical) profile. Same slot / style; carries the
        // desktop_small_icon (instead of the default media icon).
        this.desktopBtn = new UI.RightButtonTopCut('Desktop', 48, 'run');
        if (typeof Icons !== 'undefined' && Icons.desktop_small_icon) {
            this.desktopBtn.icon = Icons.desktop_small_icon;
        }
    }

    DesktopScene.prototype._fetchHostname = function() {
        var self = this;
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/hostname', true);
        xhr.timeout = 3000;
        xhr.onload = function() {
            if (xhr.status !== 200) return;
            var data;
            try { data = JSON.parse(xhr.responseText); } catch (e) { return; }
            self._setHostname(data.hostname || '');
        };
        xhr.send();
    };

    // Which boot profile is running right now. Stored as the
    // friendly name ("Desktop Computer", …) and repainted only on
    // change so a steady-state poll doesn't thrash the canvas.
    DesktopScene.prototype._fetchCurrentTarget = function() {
        var self = this;
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/target/current', true);
        xhr.timeout = 3000;
        xhr.onload = function() {
            if (xhr.status !== 200) return;
            var data;
            try { data = JSON.parse(xhr.responseText); } catch (e) { return; }
            var next = (data && data.profile) ? data.profile : '';
            if (next !== self.currentTargetProfile) {
                self.currentTargetProfile = next;
                if (typeof window.requestRender === 'function') window.requestRender();
            }
        };
        xhr.send();
    };

    DesktopScene.prototype._setHostname = function(raw) {
        this.hostnameRaw = raw;
        // Expected format: flipperone-<id>-build-<rest>
        // e.g. flipperone-3c6d04-build-1049-test-dp-exp
        var m = raw.match(/^flipperone-([^-]+)-build-(.+)$/i);
        if (m) {
            this.hostnameLine1 = 'Flipper One ' + m[1];
            this.hostnameLine2 = 'Build ' + m[2];
        } else {
            this.hostnameLine1 = raw;
            this.hostnameLine2 = '';
        }
        if (typeof window.requestRender === 'function') window.requestRender();
    };

    // Generic XHR helper for a JSON stat endpoint. Reads `valueKey` off the
    // response body, stores it on `field`, and triggers a repaint only
    // when the value actually changed.
    DesktopScene.prototype._fetchStat = function(url, valueKey, field) {
        var self = this;
        var xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.timeout = 3000;
        xhr.onload = function() {
            if (xhr.status !== 200) return;
            var data;
            try { data = JSON.parse(xhr.responseText); } catch (e) { return; }
            var next = (data && typeof data[valueKey] === 'number') ? data[valueKey] : null;
            if (next !== self[field]) {
                self[field] = next;
                if (typeof window.requestRender === 'function') window.requestRender();
            }
        };
        xhr.send();
    };

    DesktopScene.prototype._fetchPowerState = function() {
        var self = this;
        fetch('/api/power/usage', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            var next = d && typeof d.state === 'string' ? d.state : null;
            if (next !== self.powerState) {
                self.powerState = next;
                if (typeof window.requestRender === 'function') window.requestRender();
            }
        }).catch(function() {});
    };

    DesktopScene.prototype._fetchAllStats = function() {
        this._fetchStat('/api/battery/temp', 'tempC', 'batteryTempC');
        this._fetchStat('/api/cpu/temp',     'tempC', 'cpuTempC');
        this._fetchStat('/api/power/usage',  'watts', 'powerWatts');
        this._fetchPowerState();
        this._fetchEthernet();
        this._fetchWifi();
        this._fetchCurrentTarget();
        this._fetchSystem();
    };

    DesktopScene.prototype._fetchSystem = function() {
        var self = this;
        fetch('/api/system/stats', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self.load = typeof d.load === 'number' ? d.load : null;
            self.mem = typeof d.mem === 'number' ? d.mem : null;
            self.uptime = typeof d.uptime === 'number' ? d.uptime : null;
            self.net = typeof d.net === 'number' ? d.net : null;
            self.sys = d;
            if (typeof d.load === 'number') {
                self.loadHist = (self.loadHist || []).concat([d.load]).slice(-DASH_HIST);
            }
            if (self.view !== 'network' && window.requestRender) window.requestRender();
        }).catch(function() {});
        fetch('/api/passport', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self.mood = typeof d.mood === 'number' ? d.mood : null;
            self.dolphinName = d.name || null;
        }).catch(function() {});
    };

    // Pull /api/ethernet, keep one snapshot per connected interface,
    // and render them as separate cards. We strip CIDR suffixes off the
    // addresses ("192.168.1.50/24" -> "192.168.1.50") and re-label the
    // kernel device names (end0/end1) as ETH0/ETH1 so the desktop shows
    // the friendly form regardless of the underlying driver convention.
    // An interface is considered "connected" only when it has at least
    // one IPv4 address — the link could be up but unaddressed during
    // DHCP setup, and we don't want a flicker card for that.
    DesktopScene.prototype._fetchEthernet = function() {
        var self = this;
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/ethernet', true);
        xhr.timeout = 3000;
        xhr.onload = function() {
            if (xhr.status !== 200) return;
            var data;
            try { data = JSON.parse(xhr.responseText); } catch (e) { return; }
            // /api/ethernet returns the interface array directly.
            var list = Array.isArray(data) ? data : [];
            var stripCidr = function(s) { return (s || '').replace(/\/\d+$/, ''); };
            var snaps = [];
            // Friendly-name map for the Desktop card. Only the kernel
            // network ports (end0/end1) surface here — the USB-gadget
            // interface (flipusb0) is intentionally hidden on Desktop;
            // it's still visible on the Ethernet detail page.
            function friendlyName(rawName) {
                var n = String(rawName || '');
                if (/^(end|eth)\d+$/i.test(n)) return n.replace(/^(end|eth)/i, 'ETH').toUpperCase();
                return n.toUpperCase();
            }
            for (var i = 0; i < list.length; i++) {
                var f = list[i];
                if (!f) continue;
                var hasIp = Array.isArray(f.ip4) && f.ip4.length > 0;
                // Also a cable without an address of its own (e.g. a port of the bridge).
                if (!hasIp && !f.cable) continue;
                // Skip USB-gadget Ethernet on Desktop — only "real"
                // physical ports earn a card here.
                if (/^flipusb\d*$/i.test(String(f.name || ''))) continue;
                var ip6 = (f.ip6 || []).filter(function(a) { return !/^fe80:/i.test(a); });
                snaps.push({
                    name: friendlyName(f.name),
                    ip4: hasIp ? stripCidr(f.ip4[0]) : (f.bridged ? 'in bridge' : 'no address'),
                    ip6: hasIp && ip6.length ? stripCidr(ip6[0]) : ''
                });
            }
            // Cheap shallow comparison so we only repaint on real changes.
            var changed = snaps.length !== self.ethList.length;
            if (!changed) {
                for (var k = 0; k < snaps.length; k++) {
                    var a = snaps[k], b = self.ethList[k];
                    if (a.name !== b.name || a.ip4 !== b.ip4 || a.ip6 !== b.ip6) {
                        changed = true;
                        break;
                    }
                }
            }
            if (changed) {
                self.ethList = snaps;
                if (typeof window.requestRender === 'function') window.requestRender();
            }
        };
        xhr.send();
    };

    // Pull /api/wifi and turn it into a single ETH-card-shaped snapshot
    // ({name, ip4, ip6}) so `drawEthCard` paints it without changes.
    // Display name is hard-wired to "WIFI" — only one wireless interface
    // is ever active on Flipper One, so the kernel device name (wlan0,
    // wlp2s0, etc.) would just be noise. The card is shown only when:
    //   - we're connected (NetworkManager state = activated), AND
    //   - at least one IPv4 address is present.
    // Same gate as ETH — link can be up but unaddressed mid-DHCP and we
    // don't want a flicker card during association.
    DesktopScene.prototype._fetchWifi = function() {
        var self = this;
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/wifi', true);
        xhr.timeout = 3000;
        xhr.onload = function() {
            if (xhr.status !== 200) return;
            var data;
            try { data = JSON.parse(xhr.responseText); } catch (e) { return; }
            var stripCidr = function(s) { return (s || '').replace(/\/\d+$/, ''); };
            var snap = null;
            if (data && data.connected
                && Array.isArray(data.ip4) && data.ip4.length > 0) {
                snap = {
                    name: 'WIFI',
                    ip4: stripCidr(data.ip4[0]),
                    ip6: data.ip6 && data.ip6.length ? stripCidr(data.ip6[0]) : ''
                };
            }
            // Re-render only on real changes (presence or address shift).
            var prev = self.wifi;
            var changed = (snap === null) !== (prev === null)
                || (snap && prev && (snap.ip4 !== prev.ip4 || snap.ip6 !== prev.ip6));
            if (changed) {
                self.wifi = snap;
                if (typeof window.requestRender === 'function') window.requestRender();
            }
        };
        xhr.send();
    };

    DesktopScene.prototype.enter = function() {
        this._fetchHostname();
        this._fetchAllStats();
        var self = this;
        this._tempTimer = setInterval(function() { self._fetchAllStats(); }, BATTERY_TEMP_POLL_MS);
        // The dolphin floats up and down (and the clock stays current).
        this._animTimer = setInterval(function() {
            if (self.view !== 'jar') return;
            self._bob++;
            if (window.requestRender) window.requestRender();
        }, 450);
        // The tube: the dolphin's animation, 270 ms a frame (its GIF: 180).
        this._tubeTimer = setInterval(function() {
            if ((self.view === 'tube' || self.view === 'dash') && window.requestRender) window.requestRender();
        }, TUBE.ms);
    };
    DesktopScene.prototype.exit = function() {
        if (this._tempTimer !== null) {
            clearInterval(this._tempTimer);
            this._tempTimer = null;
        }
        if (this._animTimer !== null) {
            clearInterval(this._animTimer);
            this._animTimer = null;
        }
        clearInterval(this._tubeTimer);
    };

    DesktopScene.prototype._onMenu = function() {
        // Pass the active target so the menu's first item is the right
        // app (TV Media Box / Desktop Computer).
        this.sceneManager.push(new MenuScene(this.sceneManager, this.currentTargetProfile));
    };

    // Launch the TV Media Box app — same scene the Apps menu opens
    // (Apps → TV Media Box), pushed straight onto the stack.
    DesktopScene.prototype._onTVMedia = function() {
        if (typeof TVMediaBoxScene !== 'function') return;
        this.sceneManager.push(new TVMediaBoxScene(this.sceneManager));
    };

    // Desktop target's app-defined button → opens the Desktop
    // Computer app (same scene the main menu's first slot opens).
    DesktopScene.prototype._onDesktop = function() {
        if (typeof DesktopComputerScene !== 'function') return;
        this.sceneManager.push(new DesktopComputerScene(this.sceneManager));
    };

    // The right app-defined button for the active target, or null
    // until the target is known: TV Media Box → tvMediaBtn,
    // Desktop Computer → desktopBtn.
    DesktopScene.prototype._targetBtn = function() {
        if (this.currentTargetProfile === 'TV Media Box')     return this.tvMediaBtn;
        if (this.currentTargetProfile === 'Desktop Computer') return this.desktopBtn;
        return null;
    };

    DesktopScene.prototype.handleInput = function(action) {
        // Menu opens on the X key (`edit` action) — the binding
        // surfaced by the visible bottom-bar Menu button — and on OK
        // (centre) as a primary-action alias.
        if (action === 'edit' || action === 'ok') {
            this._onMenu();
            return;
        }
        if (action === 'left' || action === 'right') {
            var i = VIEWS.indexOf(this.view) + (action === 'right' ? 1 : -1);
            this.view = VIEWS[(i + VIEWS.length) % VIEWS.length];
            localStorage.setItem('home.view2', this.view);
            if (window.requestRender) window.requestRender();
            return;
        }
        // Right soft-key (`run` / b) → the "TV Media" button: brief
        // press flash for feedback, then launch the TV Media Box app.
        if (action === 'run') {
            // Fires whichever target button is currently shown.
            var btn = this._targetBtn();
            if (!btn) return;
            btn.press();
            if (window.requestRender) window.requestRender();
            setTimeout(function() {
                btn.release();
                if (window.requestRender) window.requestRender();
            }, 30);
            if (btn === this.tvMediaBtn) this._onTVMedia();
            else                          this._onDesktop();
            return;
        }
    };

    // Renders one thermal block: a label, an icon, and a temperature value
    // to the right of the icon. The label and icon take independent absolute
    // coordinates so we can position the title separately from the readout.
    // `tempC` may be null while the first fetch is in flight — the icon is
    // drawn either way and the temperature string is omitted.
    function drawThermalCard(canvas, labelX, labelY, iconX, iconY, label, icon, tempC) {
        if (label) {
            HaxrcorpFont16.draw(canvas.ctx, label, labelX, labelY, '#8B5D21');
        }
        canvas.drawSprite(icon, iconX, iconY, '#000');

        if (tempC === null) return;

        // Temperature value, right of the icon. One-decimal precision to
        // match the sensor's native resolution (e.g. 44.4, 55.5).
        var tempStr = tempC.toFixed(1);
        var textX = iconX + icon.w + 3;
        // Vertical centering of 7px glyph against icon, shifted 1px up.
        var textY = iconY + Math.floor((icon.h - 7) / 2) - 1;
        HaxrcorpFont16.draw(canvas.ctx, tempStr, textX, textY, '#000');

        var numWidth = HaxrcorpFont16.textWidth(tempStr);
        var degX = textX + numWidth + 1;
        // Degree glyph sits 2 px below the digit baseline so it visually
        // hangs at the top-right of the number, like a true superscript ring.
        canvas.drawSprite(Icons.degree_symbol, degX, textY + 2, '#000');

        var cX = degX + Icons.degree_symbol.w + 1;
        HaxrcorpFont16.draw(canvas.ctx, 'C', cX, textY, '#000');
    }

    // Renders a power-flow block: optional label, power_usage icon, and
    // signed "<±N.NN> W" text. Convention:
    //   +  → power flowing INTO the battery (charging)
    //   −  → power flowing OUT of the battery (discharging)
    //   0  → idle / balanced (a leading space keeps the column width
    //        identical to the signed forms so the value doesn't jitter
    //        horizontally when it crosses zero).
    // Two decimals to match the kernel sysfs reading (`power_now` in µW
    // → W, formatted via `awk '{printf "%.2f W"}' …`).
    function drawPowerCard(canvas, labelX, labelY, iconX, iconY, label, icon, watts, state) {
        if (label) {
            HaxrcorpFont16.draw(canvas.ctx, label, labelX, labelY, '#8B5D21');
        }
        canvas.drawSprite(icon, iconX, iconY, '#000');
        if (watts === null) {
            // No battery gauge (the Pi): the state of the supply instead.
            var word = { ok: '5V OK', low: '5V low!', usb: 'USB overload!' }[state];
            if (!word) return;
            var warn = state !== 'ok';
            var wx = iconX + icon.w + 3, wy = iconY + Math.floor((icon.h - 7) / 2) - 1;
            if (warn) canvas.drawRoundRect(wx - 2, wy, HaxrcorpFont16.textWidth(word) + 4, 12, 2, '#000');
            HaxrcorpFont16.draw(canvas.ctx, word, wx, wy, warn ? '#ffab3d' : '#000');
            return;
        }

        var sign = watts > 0 ? '+' : (watts < 0 ? '-' : ' ');
        var str  = sign + Math.abs(watts).toFixed(2) + ' W';
        var textX = iconX + icon.w + 3;
        var textY = iconY + Math.floor((icon.h - 7) / 2) - 1;
        HaxrcorpFont16.draw(canvas.ctx, str, textX, textY, '#000');
    }

    // Pixel-precise x at which the CPU temperature module ends — i.e. the
    // right edge of the "C" glyph after "<temp>°C". Used to place the next
    // module a fixed gap to the right of the CPU readout.
    function cpuTempEndX(cpuTempC) {
        var tempStr = (cpuTempC !== null) ? cpuTempC.toFixed(1) : '55.5';
        var textX = 82 + Icons.cpu_15px.w + 3;  // CPU icon at x=82, value text starts here
        return textX
            + HaxrcorpFont16.textWidth(tempStr)
            + 1 + Icons.degree_symbol.w
            + 1 + HaxrcorpFont16.textWidth('C');
    }

    // A tap on the jar: the dolphin tells how the device is doing.
    // Anything else falls through to OK (the menu).
    DesktopScene.prototype.handleTap = function(x, y) {
        if (this.view === 'tube' && typeof Dolphin !== 'undefined') {
            if (x < TUBE.x || x >= TUBE.x + TUBE.w || y < TUBE.y || y >= TUBE.y + TUBE.h) return false;
            Dolphin.say(this.sceneManager, [this._report()]);
            return true;
        }
        if (this.view !== 'jar' || typeof Dolphin === 'undefined' || typeof JarSprites === 'undefined') return false;
        var J = JarSprites.jar;
        if (x < J.x || x >= J.x + J.w || y < J.y || y >= J.y + J.h) return false;
        Dolphin.say(this.sceneManager, [this._report()]);
        return true;
    };

    DesktopScene.prototype._report = function() {
        var bits = [], title = 'All good!';
        if (this.cpuTempC !== null) bits.push('The CPU is at ' + Math.round(this.cpuTempC) + ' degrees');
        if (this.load !== null) bits.push('busy ' + this.load + '%');
        if (this.mem !== null) bits.push(this.mem + '% of the memory is in use');
        var text = bits.length ? bits.join(', ') + '.' : 'Still reading the sensors.';
        if (this.uptime !== null) {
            var d = Math.floor(this.uptime / 86400), h = Math.floor(this.uptime % 86400 / 3600), m = Math.floor(this.uptime % 3600 / 60);
            text += ' Up for ' + (d ? d + 'd ' + h + 'h' : h ? h + 'h ' + m + 'm' : m + ' minutes') + '.';
        }
        if (this.cpuTempC !== null && this.cpuTempC >= 75) title = "I'm hot!";
        if (this.powerState === 'low' || this.powerState === 'usb') {
            title = 'Power trouble!';
            text = (this.powerState === 'low' ? 'The 5V supply is too low.' : 'A USB device draws too much.') + ' ' + text;
        }
        return { title: title, text: text };
    };

    DesktopScene.prototype.render = function(canvas) {
        if (this.view === 'tube' || this.view === 'dash') {
            if (this.view === 'tube') this._renderTube(canvas); else this._renderDash(canvas);
            this.menuBtn.render(canvas);
            var tbt = this._targetBtn();
            if (tbt) tbt.render(canvas);
            return;
        }
        if (this.view === 'jar' && typeof JarSprites !== 'undefined') {
            this._renderJar(canvas);
            this.menuBtn.render(canvas);
            var tb = this._targetBtn();
            if (tb) tb.render(canvas);
            return;
        }
        canvas.clear('#ffab3d');

        // Status bar — same style as the Main Menu (default dark theme).
        UI.drawStatusBar(canvas, '');

        // Hostname row sitting between the two dividers, centered.
        //   Short hostnames (≤ 40 chars) sit on a single line:
        //     "Hostname  <value>" — label gray, value black.
        //   Long hostnames wrap to two lines:
        //     line 1: "Hostname"
        //     line 2: <value>
        //   When wrapped, every element below the row (lower divider,
        //   ETH cards) shifts down by HOSTNAME_LINE_H so the whole
        //   layout breathes. Stored in `hostnameShift` so the rest
        //   of the render path can reuse it.
        var HOSTNAME_LINE_H = 12;
        var HOSTNAME_WRAP_THRESHOLD = 40;
        var hostnameY = UI.STATUS_BAR_H + 49;
        // "Hostname" label baseline — nudged 1 px below the value
        // baseline (visual tweak for the gray label only).
        var hostnameLabelY = hostnameY + 1;
        // "Current target: <profile>" line, one row above the
        // hostname (same centered label+value styling).
        var targetY = UI.STATUS_BAR_H + 36;
        // Divider separating the current-target line from the
        // hostname. Sits above the hostname label, so it stays
        // put regardless of hostnameShift (only rows below the
        // value-line move when the hostname wraps).
        var midDividerY = UI.STATUS_BAR_H + 48;
        var hostnameLabel = 'Hostname';
        var hostnameWraps = !!(this.hostnameRaw
            && this.hostnameRaw.length > HOSTNAME_WRAP_THRESHOLD);
        var hostnameShift = hostnameWraps ? HOSTNAME_LINE_H : 0;

        // Horizontal divider rules below the status bar — top at 34 px,
        // a middle rule between the current-target and hostname lines,
        // and the bottom at 62 px (shifted by hostnameShift when the
        // value wraps). 1 px tall, full canvas width, light gray.
        canvas.drawRect(0, UI.STATUS_BAR_H + 34, canvas.w, 1, '#FFAF46');
        canvas.drawRect(0, midDividerY, canvas.w, 1, '#FFAF46');
        canvas.drawRect(0, UI.STATUS_BAR_H + 62 + hostnameShift, canvas.w, 1, '#FFAF46');

        // Current-target line — centered "Current target: <profile>"
        // (label gray, value black). Drawn only once the active
        // profile is known so the label never flashes value-less
        // before /api/target/current resolves.
        if (this.currentTargetProfile) {
            var tgtLabel  = 'Current target:';
            var tgtLabelW = HaxrcorpFont16.textWidth(tgtLabel);
            var tgtGap    = 4;
            var tgtValueW = HaxrcorpFont16.textWidth(this.currentTargetProfile);
            var tgtLabelX = Math.floor((canvas.w - (tgtLabelW + tgtGap + tgtValueW)) / 2);
            HaxrcorpFont16.draw(canvas.ctx, tgtLabel, tgtLabelX, targetY, '#8B5D21');
            HaxrcorpFont16.draw(canvas.ctx, this.currentTargetProfile,
                tgtLabelX + tgtLabelW + tgtGap, targetY, '#000');
        }

        if (hostnameWraps) {
            // Two-line layout: label on top, value below, both centered.
            var lblW = HaxrcorpFont16.textWidth(hostnameLabel);
            HaxrcorpFont16.draw(canvas.ctx, hostnameLabel,
                Math.floor((canvas.w - lblW) / 2), hostnameLabelY, '#8B5D21');
            var valW = HaxrcorpFont16.textWidth(this.hostnameRaw);
            HaxrcorpFont16.draw(canvas.ctx, this.hostnameRaw,
                Math.floor((canvas.w - valW) / 2),
                hostnameY + HOSTNAME_LINE_H, '#000');
        } else {
            // Single-line layout: label + gap + value, treated as one
            // block centered on the canvas.
            var hostnameLabelW = HaxrcorpFont16.textWidth(hostnameLabel);
            var hostnameGap = 4;
            var hostnameValueW = this.hostnameRaw
                ? HaxrcorpFont16.textWidth(this.hostnameRaw)
                : 0;
            var hostnameTotalW = hostnameLabelW
                + (this.hostnameRaw ? hostnameGap + hostnameValueW : 0);
            var hostnameLabelX = Math.floor((canvas.w - hostnameTotalW) / 2);
            HaxrcorpFont16.draw(canvas.ctx, hostnameLabel, hostnameLabelX, hostnameLabelY, '#8B5D21');
            if (this.hostnameRaw) {
                var hostValueX = hostnameLabelX + hostnameLabelW + hostnameGap;
                HaxrcorpFont16.draw(canvas.ctx, this.hostnameRaw, hostValueX, hostnameY, '#000');
            }
        }

        // Battery thermal block.
        //   "Temperature" label — 57 px from left, 3 px below status bar.
        //   Battery icon + reading module — 36 px from left;
        //   icon top edge is 14 px below the status bar.
        drawThermalCard(canvas,
            57, UI.STATUS_BAR_H + 3,            // label position
            36, UI.STATUS_BAR_H + 14,           // icon position
            'Temperature', Icons.battery_vertical, this.batteryTempC);

        // CPU thermal block — icon + reading only, no label.
        //   Icon — 82 px from left; top edge 15 px below the status bar
        //   (this puts the bottom of the 15-tall CPU icon at the same y as
        //   the bottom of the 16-tall battery icon — they line up cleanly).
        drawThermalCard(canvas,
            0, 0,                                // no label
            82, UI.STATUS_BAR_H + 15,            // icon position
            null, Icons.cpu_15px, this.cpuTempC);

        // Battery power flow.
        //   "Power usage" label — 163 px from left, on the same baseline as
        //   the "Temperature" label.
        //   Power icon — placed 34 px to the right of where the CPU temp
        //   readout ends, so the gap stays consistent regardless of the
        //   numeric width of the CPU value.
        //   Icon top y matches CPU's so all three icons bottom-align.
        var powerIconX = cpuTempEndX(this.cpuTempC) + 34;
        drawPowerCard(canvas,
            163, UI.STATUS_BAR_H + 3,            // label position
            powerIconX, UI.STATUS_BAR_H + 15,    // icon position
            'Power flow', Icons.power_usage, this.powerWatts, this.powerState);

        // Connection cards — one per active link, stacked vertically below
        // the lower divider. Ethernet interfaces come first (ETH0/ETH1…),
        // followed by the Wi-Fi card if connected (label "WIFI"). Each
        // card is two lines ("<NAME> IPv4: <ipv4>" / "IPv6: <ipv6>")
        // centered horizontally. Interface names and IP values render in
        // black; "IPv4:"/"IPv6:" labels are gray (#8B5D21).
        // Build the card list so the renderer doesn't have to know
        // which slot index belongs to ETH vs WIFI — they're all just
        // {name, ip4, ip6} entries.
        var connCards = this.ethList.slice();
        if (this.wifi) connCards.push(this.wifi);
        // Same +hostnameShift as the lower divider so the spacing
        // between divider and first card stays consistent whether
        // the hostname wrapped or not. Offset shrunk 67 → 65 to
        // tighten the gap below the divider by 2 px.
        var connStartY = UI.STATUS_BAR_H + 65 + hostnameShift;
        // Name and IPv4 on one line, IPv6 small under it: 17 px a link. When
        // that does not fit above the buttons, IPv4 only.
        var full = 17, bottom = canvas.h - 15;
        var compact = connStartY + connCards.length * full - 2 > bottom;
        var cardH = compact ? 11 : full;
        for (var ci = 0; ci < connCards.length && connStartY + ci * cardH + 9 <= bottom; ci++) {
            var line1Y = connStartY + ci * cardH;
            drawEthCard(canvas, connCards[ci], line1Y, compact ? null : line1Y + 10);
        }

        // Bottom-bar buttons — drawn last so they sit above any
        // connection card that the worst-case stack might extend
        // close to the canvas bottom. Menu (centre slot) + the
        // right-edge "TV Media" shortcut.
        this.menuBtn.render(canvas);
        // Right app-defined button matches the active target — "TV
        // Media" under the TV Media Box target, "Desktop" under the
        // Desktop target (nothing until the target is known).
        var targetBtn = this._targetBtn();
        if (targetBtn) targetBtn.render(canvas);
    };

    // Big clock digits: 5x7 pixels drawn at 2x (about the size of the
    // "13:37" in the Figma home screen).
    var DIGITS = {
        '0': [14, 17, 17, 17, 17, 17, 14], '1': [4, 12, 4, 4, 4, 4, 4], '2': [14, 17, 1, 2, 4, 8, 31],
        '3': [31, 2, 4, 2, 1, 17, 14], '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 30, 1, 1, 17, 14],
        '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8], '8': [14, 17, 17, 14, 17, 17, 14],
        '9': [14, 17, 17, 15, 1, 2, 12]
    };
    function bigWidth(text) {
        var w = 0;
        for (var i = 0; i < text.length; i++) w += (text[i] === ':' ? 2 : 10) + (i ? 2 : 0);
        return w;
    }
    // The same digits, each font pixel sx wide and sy high (the tall clock).
    function drawBigScaled(canvas, text, x, y, sx, sy, color) {
        for (var i = 0; i < text.length; i++) {
            if (i) x += sx;
            if (text[i] === ':') {
                canvas.drawRect(x, y + 2 * sy, sx, sy, color);
                canvas.drawRect(x, y + 4 * sy, sx, sy, color);
                x += sx;
                continue;
            }
            var g = DIGITS[text[i]];
            for (var row = 0; row < 7; row++) {
                for (var col = 0; col < 5; col++) {
                    if (g[row] & (16 >> col)) canvas.drawRect(x + col * sx, y + row * sy, sx, sy, color);
                }
            }
            x += 5 * sx;
        }
    }
    function drawBig(canvas, text, x, y, color) {
        for (var i = 0; i < text.length; i++) {
            if (i) x += 2;
            if (text[i] === ':') {
                canvas.drawRect(x, y + 4, 2, 2, color);
                canvas.drawRect(x, y + 9, 2, 2, color);
                x += 2;
                continue;
            }
            var g = DIGITS[text[i]];
            for (var row = 0; row < 7; row++) {
                for (var col = 0; col < 5; col++) {
                    if (g[row] & (16 >> col)) canvas.drawRect(x + col * 2, y + row * 2, 2, 2, color);
                }
            }
            x += 10;
        }
    }

    // A leader line from a reading to the jar: flat, then slanting to (x2, y2).
    function leader(canvas, x0, x1, y, x2, y2, color) {
        canvas.drawRect(Math.min(x0, x1), y, Math.abs(x1 - x0) + 1, 1, color);
        var n = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y));
        for (var i = 1; i <= n; i++) {
            canvas.drawRect(Math.round(x1 + (x2 - x1) * i / n), Math.round(y + (y2 - y) * i / n), 1, 1, color);
        }
    }

    // "52.1°C" in the small font; gives the x where it ends.
    function tempText(canvas, tempC, x, y) {
        var F = HaxrcorpFont16, t = tempC.toFixed(1);
        F.draw(canvas.ctx, t, x, y, '#000');
        x += F.textWidth(t) + 1;
        canvas.drawSprite(Icons.degree_symbol, x, y + 2, '#000');
        x += Icons.degree_symbol.w + 1;
        F.draw(canvas.ctx, 'C', x, y, '#000');
        return x + F.textWidth('C');
    }

    // Small pictures the Figma screen has that icons.js has not.
    function ramIcon(canvas, x, y) {
        canvas.drawRect(x, y + 3, 14, 7, '#000');
        canvas.drawRect(x + 1, y + 4, 12, 5, '#ffab3d');
        for (var i = 0; i < 4; i++) canvas.drawRect(x + 2 + i * 3, y + 5, 2, 3, '#000');
        for (var j = 0; j < 6; j++) canvas.drawRect(x + 1 + j * 2 + (j > 2 ? 1 : 0), y + 10, 1, 2, '#000');
    }
    function thermometer(canvas, x, y) {
        canvas.drawRect(x + 2, y, 3, 1, '#000');
        canvas.drawRect(x + 1, y + 1, 1, 11, '#000');
        canvas.drawRect(x + 5, y + 1, 1, 11, '#000');
        canvas.drawRect(x + 3, y + 5, 1, 8, '#8B5D21');
        canvas.drawRect(x + 1, y + 12, 5, 6, '#8B5D21');
        canvas.drawRect(x, y + 13, 7, 4, '#8B5D21');
        for (var i = 2; i < 11; i += 2) canvas.drawRect(x + 7, y + i, 2, 1, '#8B5D21');
    }

    // ── The tube home screen (Figma linux_desktop_v04.3) ─────────────
    // The tube and the dolphin are pictures at twice the screen's pixel
    // grid (assets/home, made from the user's own drawings): drawn at
    // half size they keep their detail on the 1024x600 panel. Layers:
    // the dolphin, a faint glass sheen, then the tube (clear glass).
    var TUBE = { x: 3, y: 14, w: 67, h: 124.5, ms: 270, frames: 8, fw: 77, fh: 104 };
    var tubeArt = {};
    ['tube', 'tube_glass', 'dolphin_sheet'].forEach(function(n) {
        var im = new Image();
        im.onload = function() { tubeArt[n] = im; if (window.requestRender) window.requestRender(); };
        im.src = 'assets/home/' + n + '.png';
    });
    // Small 7 px pictures for the six readings.
    var MINI = {
        battery: Icons.fromRows(['.###.', '#####', '#...#', '#####', '#####', '#####', '#####']),
        memory:  Icons.fromRows(['#.#.#.#', '#######', '#.....#', '#.###.#', '#.....#', '#######', '#.#.#.#']),
        thermo:  Icons.fromRows(['.#...', '.#.#.', '.#...', '.#.#.', '###..', '###..', '.#...']),
        chip:    Icons.fromRows(['.#.#.#.', '#######', '.#####.', '##...##', '.#####.', '#######', '.#.#.#.']),
        bolt:    Icons.fromRows(['...##', '..##.', '.##..', '#####', '..##.', '.##..', '##...']),
        net:     Icons.fromRows(['#......', '.#.....', '..#..#.', '...#.#.', '....##.', '..####.', '.......']),
        clock:   Icons.fromRows(['.#####.', '#..#..#', '#..#..#', '#..##.#', '#.....#', '#.....#', '.#####.'])
    };
    function rate(b) {
        if (b === null || b === undefined) return '--';
        return b < 1000 ? b + ' B/s' : b < 1e6 ? (b / 1e3).toFixed(b < 1e4 ? 1 : 0) + ' KB/s' : (b / 1e6).toFixed(1) + ' MB/s';
    }
    function upText(s) {
        if (s === null || s === undefined) return '--';
        var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
        return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + m + 'm' : m + ' min';
    }
    function dotted(canvas, x, y, len, vertical, color) {
        for (var i = 0; i < len; i += 2) canvas.drawRect(vertical ? x : x + i, vertical ? y + i : y, 1, 1, color);
    }

    DesktopScene.prototype._renderTube = function(canvas) {
        var F = HaxrcorpFont16, ctx = canvas.ctx, GREY = '#8B5D21', DOTS = '#9a5a10';
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');

        // The tube: dolphin (bobbing, sad: low), glass sheen, tube.
        ctx.imageSmoothingEnabled = false;
        var t = Date.now(), f = Math.floor(t / TUBE.ms) % TUBE.frames;
        var bob = Math.round(Math.sin(t / 700) * 2);
        if (this.mood !== null && this.mood < 10) bob = 6;
        if (tubeArt.dolphin_sheet) {
            ctx.drawImage(tubeArt.dolphin_sheet, f * TUBE.fw, 0, TUBE.fw, TUBE.fh,
                TUBE.x + 15, TUBE.y + 34 + bob, TUBE.fw / 2, TUBE.fh / 2);
        }
        if (tubeArt.tube_glass) ctx.drawImage(tubeArt.tube_glass, TUBE.x, TUBE.y, TUBE.w, TUBE.h);
        if (tubeArt.tube) ctx.drawImage(tubeArt.tube, TUBE.x, TUBE.y, TUBE.w, TUBE.h);

        // Clock (tall digits), day and date, address and its interface.
        var now = new Date();
        var time = ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
        drawBigScaled(canvas, time, 74, 17, 3, 4, '#000');
        F.draw(ctx, DAYS[now.getDay()], 153, 18, '#000');
        F.draw(ctx, MONTHS[now.getMonth()] + ' ' + now.getDate(), 153, 29, GREY);
        var link = this.ethList.concat(this.wifi ? [this.wifi] : []).filter(function(l) { return l.ip4; })[0];
        var ip = link ? link.ip4 : 'offline', dev = link ? link.name.toLowerCase() : '';
        F.draw(ctx, ip, 253 - F.textWidth(ip), 18, link ? '#000' : GREY);
        if (dev) F.draw(ctx, dev, 253 - F.textWidth(dev), 33, GREY);
        canvas.drawRect(74, 49, 180, 1, '#000');

        // Six readings in two rows of three, dotted lines between them.
        var mem = this.batteryTempC === null;
        var pw = this.powerWatts !== null ? this.powerWatts.toFixed(2) + ' W'
               : ({ ok: '5V OK', low: '5V low!', usb: 'USB over!' })[this.powerState] || '--';
        var cells = [
            [mem ? 'Memory' : 'Temp', mem ? MINI.memory : MINI.battery,
             mem ? (this.mem === null ? '--' : this.mem + '%') : this.batteryTempC.toFixed(1) + ' C'],
            ['CPU', MINI.thermo, this.cpuTempC === null ? '--' : this.cpuTempC.toFixed(1) + ' C'],
            ['Load', MINI.chip, this.load === null ? '--' : this.load + '%'],
            ['Power', MINI.bolt, pw],
            ['Network', MINI.net, rate(this.net)],
            ['Uptime', MINI.clock, upText(this.uptime)]
        ];
        var COLS = [74, 135, 198], ROWS = [55, 88];
        cells.forEach(function(c, i) {
            var x = COLS[i % 3], y = ROWS[Math.floor(i / 3)];
            F.draw(ctx, c[0], x, y, GREY);
            canvas.drawSprite(c[1], x, y + 14, '#000');
            var v = c[2], vx = x + 9;
            // "47.4 C": the C with a small degree sign.
            if (/ C$/.test(v)) {
                var num = v.slice(0, -2);
                F.draw(ctx, num, vx, y + 12, '#000');
                var dx = vx + F.textWidth(num) + 1;
                canvas.drawSprite(Icons.degree_symbol, dx, y + 14, '#000');
                F.draw(ctx, 'C', dx + Icons.degree_symbol.w + 1, y + 12, '#000');
            } else {
                F.draw(ctx, v, vx, y + 12, '#000');
            }
        });
        dotted(canvas, 74, 85, 180, false, DOTS);
        dotted(canvas, 74, 118, 180, false, DOTS);
        dotted(canvas, 130, 54, 62, true, DOTS);
        dotted(canvas, 193, 54, 62, true, DOTS);

        // The dolphin's name and the computer's, between the buttons.
        var name = [this.dolphinName, (this.hostnameRaw || '').split('-')[0]].filter(Boolean).join('  ');
        if (name) F.draw(ctx, name, 204 - F.textWidth(name), 120, '#000');
    };

    // ── The dashboard (Figma flipctl_control_pannel_dashboard_cctv_005) ──
    // CPU with a load graph, RAM and disk bars, network, and a black bar
    // with the uptime and the time; our own status bar on top in place of
    // the design's name bar (the name sits in the middle of it).
    var DASH_HIST = 36;               // load samples in the graph (5 s each: 3 min)
    var DASH_ICONS = {
        globe: Icons.fromRows(['....###....', '..##.#.##..', '.#..#.#..#.', '.#..#.#..#.', '###########', '#...#.#...#',
                               '#...#.#...#', '###########', '.#..#.#..#.', '.#..#.#..#.', '..##.#.##..', '....###....']),
        disk:  Icons.fromRows(['##########', '#........#', '#..####..#', '#.#....#.#', '#.#.##.#.#', '#.#.##.#.#',
                               '#.#....#.#', '#..####..#', '#.......##', '##########'])
    };
    function bytesGB(b) { return (b / 1073741824).toFixed(b < 1e10 ? 1 : 0); }
    function line(canvas, x0, y0, x1, y1, color) {
        var dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1, e = dx + dy;
        for (;;) {
            canvas.drawRect(x0, y0, 1, 1, color);
            if (x0 === x1 && y0 === y1) return;
            var e2 = 2 * e;
            if (e2 >= dy) { e += dy; x0 += sx; }
            if (e2 <= dx) { e += dx; y0 += sy; }
        }
    }
    // A bar with a black part for what is used and the numbers on it: amber
    // on the black part, black on the rest (as in the design).
    function usageBar(canvas, x, y, w, h, used, total, text) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, AMB = '#ffab3d';
        canvas.drawRect(x + 1, y, w - 2, 1, '#000'); canvas.drawRect(x + 1, y + h - 1, w - 2, 1, '#000');
        canvas.drawRect(x, y + 1, 1, h - 2, '#000'); canvas.drawRect(x + w - 1, y + 1, 1, h - 2, '#000');
        var fill = total ? Math.round((w - 2) * Math.min(1, used / total)) : 0;
        if (fill) canvas.drawRect(x + 1, y + 1, fill, h - 2, '#000');
        var tx = x + Math.round((w - F.textWidth(text)) / 2), ty = y + Math.round((h - 11) / 2) - 1;
        F.draw(ctx, text, tx, ty, '#000');
        ctx.save(); ctx.beginPath(); ctx.rect(x + 1, y + 1, fill, h - 2); ctx.clip();
        F.draw(ctx, text, tx, ty, AMB);
        ctx.restore();
    }
    function labelValue(canvas, label, value, x, y) {
        var F = HaxrcorpFont16;
        F.draw(canvas.ctx, label, x, y, '#8B5D21');
        F.draw(canvas.ctx, value, x + F.textWidth(label) + 2, y, '#000');
    }
    function degrees(canvas, v, x, y, color) {
        var F = HaxrcorpFont16, t = v.toFixed(1);
        F.draw(canvas.ctx, t, x, y, color);
        x += F.textWidth(t) + 1;
        canvas.drawSprite(Icons.degree_symbol, x, y + 2, color);
        F.draw(canvas.ctx, 'C', x + Icons.degree_symbol.w + 1, y, color);
    }

    DesktopScene.prototype._renderDash = function(canvas) {
        var F = HaxrcorpFont16, B = Born2bSportyV2Medium, ctx = canvas.ctx;
        var GREY = '#8B5D21', RULE = '#ffd08f', s = this.sys || {};
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        var host = (this.hostnameRaw || '').toUpperCase();
        if (host) F.draw(ctx, host, Math.round((canvas.w - F.textWidth(host)) / 2), 1, '#ffab3d');

        // CPU: name, clock and cores; load with its graph; temperature.
        B.draw(ctx, 'CPU', 2, 13, '#000');
        var cpu = [s.cpu, s.ghz ? s.ghz + 'GHz' : '', s.cores ? s.cores + 'x cores' : ''].filter(Boolean).join(' ');
        F.draw(ctx, cpu, 4 + B.textWidth('CPU'), 15, '#000');
        canvas.drawSprite(Icons.cpu_15px, 2, 27, '#000');
        labelValue(canvas, 'LOAD:', this.load === null ? '--' : this.load + '%', 20, 29);
        var GX = 70, GW = 118, GY = 29, GH = 11;
        for (var r = 0; r < GH; r += 3) canvas.drawRect(GX, GY + r, GW, 1, RULE);
        var h = this.loadHist || [];
        for (var i = 1; i < h.length; i++) {
            var x0 = GX + Math.round((i - 1) * (GW - 1) / (DASH_HIST - 1)), x1 = GX + Math.round(i * (GW - 1) / (DASH_HIST - 1));
            line(canvas, x0, GY + GH - 1 - Math.round(h[i - 1] * (GH - 1) / 100), x1, GY + GH - 1 - Math.round(h[i] * (GH - 1) / 100), '#000');
        }
        thermometer(canvas, 194, 16);
        F.draw(ctx, 'CPU Temp', 204, 13, GREY);
        if (this.cpuTempC !== null) degrees(canvas, this.cpuTempC, 204, 27, '#000');
        else F.draw(ctx, '--', 204, 27, '#000');
        canvas.drawRect(0, 44, canvas.w, 1, RULE);

        // RAM and disk.
        B.draw(ctx, 'RAM', 2, 44, '#000');
        ramIcon(canvas, 2, 58);
        usageBar(canvas, 19, 58, 80, 14, s.memUsed, s.memTotal,
            s.memTotal ? bytesGB(s.memUsed) + '/' + bytesGB(s.memTotal) + 'GB' : '--');
        canvas.drawRect(104, 48, 1, 24, RULE);
        B.draw(ctx, 'DISK', 108, 44, '#000');
        canvas.drawSprite(DASH_ICONS.disk, 108, 60, '#000');
        usageBar(canvas, 121, 58, 66, 14, s.diskUsed, s.diskTotal,
            s.diskTotal ? bytesGB(s.diskUsed) + '/' + bytesGB(s.diskTotal) + 'GB' : '--');
        labelValue(canvas, 'R:', rate(s.diskRead), 191, 54);
        labelValue(canvas, 'W:', rate(s.diskWrite), 191, 64);
        canvas.drawRect(0, 76, canvas.w, 1, RULE);

        // Network: down and up, the link, its addresses.
        B.draw(ctx, 'NETWORK', 2, 76, '#000');
        canvas.drawSprite(DASH_ICONS.globe, 2, 93, '#000');
        canvas.drawSprite(Icons.arrow_down, 17, 91, GREY);
        F.draw(ctx, rate(s.rx), 24, 89, '#000');
        canvas.drawSprite(Icons.arrow_up, 17, 101, GREY);
        F.draw(ctx, rate(s.tx), 24, 99, '#000');
        var links = this.ethList.concat(this.wifi ? [this.wifi] : []).filter(function(l) { return l.ip4; });
        var link = links.filter(function(l) { return s.iface && l.name.toLowerCase() === s.iface; })[0] || links[0];
        var NX = 80;
        if (link) {
            var head = link.name.toUpperCase() + (s.linkMbps && s.iface === link.name.toLowerCase()
                ? ' ' + (s.linkMbps >= 1000 ? s.linkMbps / 1000 + 'Gbps' : s.linkMbps + 'Mbps') : '');
            F.draw(ctx, head, NX, 78, '#000');
            F.draw(ctx, link.ip4, NX, 88, '#000');
            if (link.ip6) {
                if (NX + F.textWidth(link.ip6) <= canvas.w - 2) F.draw(ctx, link.ip6, NX, 98, '#000');
                else drawTiny(canvas, link.ip6, NX, 101, '#000');
            }
        } else {
            F.draw(ctx, 'offline', NX, 78, GREY);
        }

        // The black bar: uptime, day, date and the time.
        canvas.drawRect(0, 111, canvas.w, 13, '#000');
        labelValueOn(canvas, 'Uptime:', upText(this.uptime), 3, 112);
        var now = new Date(), p2 = function(n) { return ('0' + n).slice(-2); };
        var clock = p2(now.getHours()) + ':' + p2(now.getMinutes()) + ':' + p2(now.getSeconds());
        var day = DAYS[now.getDay()] + '. ' + MONTHS[now.getMonth()] + '. ' + now.getDate() + ' ';
        var cx = canvas.w - 3 - F.textWidth(clock);
        F.draw(ctx, clock, cx, 112, '#ffab3d');
        F.draw(ctx, day, cx - 3 - F.textWidth(day), 112, '#B2782B');
    };
    function labelValueOn(canvas, label, value, x, y) {
        var F = HaxrcorpFont16;
        F.draw(canvas.ctx, label, x, y, '#B2782B');
        F.draw(canvas.ctx, value, x + F.textWidth(label) + 2, y, '#ffab3d');
    }

    var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var BOB = [0, 0, -1, -1, -2, -2, -2, -1, -1, 0, 0, 1, 1, 1];

    // The Figma "Linux home screen idea" (linux_desktop_v002): name and
    // address at the top, the clock, four readings with lines to the jar.
    DesktopScene.prototype._renderJar = function(canvas) {
        var F = HaxrcorpFont16, ctx = canvas.ctx, GREY = '#8B5D21', LINE = '#d98a1c';
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');

        // Name, split at the first dash: "kali" / "raspberrypi".
        var host = this.hostnameRaw || '', cut = host.indexOf('-');
        var h1 = cut > 0 ? host.slice(0, cut) : host, h2 = cut > 0 ? host.slice(cut + 1) : '';
        F.draw(ctx, h1, 28, 16, '#000');
        if (h2) F.draw(ctx, h2, 28, 27, GREY);

        // Address of the first link that has one, and its name under it.
        var link = this.ethList.concat(this.wifi ? [this.wifi] : []).filter(function(l) { return l.ip4; })[0];
        var ip = link ? link.ip4 : 'offline', dev = link ? link.name.toLowerCase() : '';
        F.draw(ctx, ip, 245 - F.textWidth(ip), 16, link ? '#000' : GREY);
        if (dev) F.draw(ctx, dev, 245 - F.textWidth(dev), 27, GREY);

        // Clock and date.
        var now = new Date();
        var time = ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
        drawBig(canvas, time, 122 - Math.floor(bigWidth(time) / 2), 17, '#000');
        var date = DAYS[now.getDay()] + '  ' + MONTHS[now.getMonth()] + ' ' + now.getDate();
        F.draw(ctx, date, 122 - Math.floor(F.textWidth(date) / 2), 33, GREY);

        // Upper left: battery temperature, or memory when there is no battery.
        if (this.batteryTempC !== null) {
            F.draw(ctx, 'Temp', 28, 44, GREY);
            canvas.drawSprite(Icons.battery_vertical, 14, 53, '#000');
            leader(canvas, tempText(canvas, this.batteryTempC, 28, 55) + 3, 88, 58, 100, 70, LINE);
        } else {
            F.draw(ctx, 'Memory', 28, 44, GREY);
            ramIcon(canvas, 10, 54);
            var mem = this.mem === null ? '--' : this.mem + '%';
            F.draw(ctx, mem, 28, 55, '#000');
            leader(canvas, 28 + F.textWidth(mem) + 4, 88, 58, 100, 70, LINE);
        }

        // Lower left: CPU load.
        F.draw(ctx, 'Load', 28, 99, GREY);
        canvas.drawSprite(Icons.cpu_15px, 10, 107, '#000');
        var load = this.load === null ? '--' : this.load + '%';
        F.draw(ctx, load, 28, 110, '#000');
        leader(canvas, 28 + F.textWidth(load) + 4, 88, 114, 100, 103, LINE);

        // Upper right: power.
        F.draw(ctx, this.powerWatts !== null ? 'Power usage' : 'Power', 195, 44, GREY);
        var pw = this.powerWatts !== null ? this.powerWatts.toFixed(2) + ' W'
               : ({ ok: '5V OK', low: '5V low!', usb: 'USB overload!' })[this.powerState] || '--';
        var warn = this.powerState === 'low' || this.powerState === 'usb';
        if (warn) canvas.drawRoundRect(193, 55, F.textWidth(pw) + 4, 12, 2, '#000');
        F.draw(ctx, pw, 195, 55, warn ? '#ffab3d' : '#000');
        if (!warn) canvas.drawSprite(Icons.power_usage, 199 + F.textWidth(pw), 52, '#000');
        leader(canvas, 190, 157, 58, 146, 69, LINE);

        // Lower right: CPU temperature.
        F.draw(ctx, 'CPU', 195, 99, GREY);
        var end = this.cpuTempC !== null ? tempText(canvas, this.cpuTempC, 195, 110) : 195 + F.textWidth('--');
        if (this.cpuTempC === null) F.draw(ctx, '--', 195, 110, '#000');
        thermometer(canvas, Math.max(end + 4, 224), 98);
        leader(canvas, 190, 157, 114, 146, 103, LINE);

        // The jar, and the dolphin floating in it.
        var J = JarSprites.jar, D = JarSprites.dolphin, dy = BOB[this._bob % BOB.length];
        if (this.mood !== null && this.mood < 10) dy = 3;                  // sad: resting on the floor
        else if (this.mood !== null && this.mood < 30) dy = BOB[Math.floor(this._bob / 2) % BOB.length];
        canvas.drawSprite(J, J.x, J.y, '#000');
        for (var i = 0; i < D.mask.length; i += 3) {
            canvas.drawRect(D.x + D.mask[i + 1], D.y + dy + D.mask[i], D.mask[i + 2] - D.mask[i + 1], 1, '#ffab3d');
        }
        canvas.drawSprite(D, D.x, D.y + dy, '#000');
    };

    // Renders a single interface card. Two lines, each centered:
    //   line1: <NAME>  IPv4: <ipv4>
    //   line2: IPv6: <ipv6>
    // Tiny 3x5 font for IPv6 addresses: only hex digits and ':' are needed.
    // Each glyph is 5 rows of 3 bits (4 = left pixel).
    var TINY = {
        '0': [7, 5, 5, 5, 7], '1': [2, 6, 2, 2, 7], '2': [7, 1, 7, 4, 7], '3': [7, 1, 3, 1, 7],
        '4': [5, 5, 7, 1, 1], '5': [7, 4, 7, 1, 7], '6': [7, 4, 7, 5, 7], '7': [7, 1, 1, 2, 2],
        '8': [7, 5, 7, 5, 7], '9': [7, 5, 7, 1, 7], 'a': [2, 5, 7, 5, 5], 'b': [6, 5, 6, 5, 6],
        'c': [3, 4, 4, 4, 3], 'd': [6, 5, 5, 5, 6], 'e': [7, 4, 6, 4, 7], 'f': [7, 4, 6, 4, 4],
        ':': [0, 2, 0, 2, 0]
    };
    function tinyWidth(text) { return text.length * 4 - 1; }
    function drawTiny(canvas, text, x, y, color) {
        for (var k = 0; k < text.length; k++) {
            var g = TINY[text[k].toLowerCase()] || [0, 0, 0, 0, 0];
            for (var row = 0; row < 5; row++) {
                for (var col = 0; col < 3; col++) {
                    if (g[row] & (4 >> col)) canvas.drawRect(x + k * 4 + col, y + row, 1, 1, color);
                }
            }
        }
    }

    // One connection: name and IPv4 centred, the IPv6 address small below it.
    function drawEthCard(canvas, eth, line1Y, line2Y) {
        var F = HaxrcorpFont16, GAP = 5;
        var ip4 = eth.ip4 || 'no IPv4';
        var w = F.textWidth(eth.name) + GAP + F.textWidth(ip4), x = Math.floor((canvas.w - w) / 2);
        F.draw(canvas.ctx, eth.name, x, line1Y, '#8B5D21');
        F.draw(canvas.ctx, ip4, x + F.textWidth(eth.name) + GAP, line1Y, '#000');
        if (line2Y === null || !eth.ip6) return;        // no room, or none
        drawTiny(canvas, eth.ip6, Math.floor((canvas.w - tinyWidth(eth.ip6)) / 2), line2Y, '#000');
    }

    return DesktopScene;
})();
