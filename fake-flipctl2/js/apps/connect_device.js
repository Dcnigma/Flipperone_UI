/**
 * ConnectDeviceScene
 *
 * Shown before an app that needs a USB device or a module on the GPIO
 * header (spi_probe.py). Opens the app at once when
 * the device is there; otherwise asks for it and opens the app as soon as
 * it is plugged in. Skip opens the app without it, for apps where that is
 * useful. Use ConnectDeviceScene.before(id, factory) around an app factory.
 */
var ConnectDeviceScene = (function() {
    var POLL_MS = 1000;
    // Ids as in GET /api/devices. `without`: what still works after Skip.
    var DEVICES = {
        wispy:   { name: 'Wi-Spy' },
        flipper: { name: 'Flipper Zero' },
        gps:     { name: 'GPS receiver', without: 'Skip: scan without saving' },
        camera:  { name: 'USB camera', without: 'Skip: look at your photos' },
        mic:     { name: 'USB microphone', without: 'Skip: play your recordings' },
        // On the GPIO header, not USB: `pins` draws a module instead of a plug.
        cc1101:  { name: 'CC1101 module', pins: true, hint: '433 MHz, on the GPIO header' },
        nrf24:   { name: 'nRF24 module', pins: true, hint: '2.4 GHz, on the GPIO header' }
    };

    function ConnectDeviceScene(sceneManager, id, factory, required) {
        this.sceneManager = sceneManager;
        this._id      = id;
        this._device  = DEVICES[id];
        if (required) {     // the app is useless without it: no Skip
            this._device = Object.assign({}, DEVICES[id]);
            delete this._device.without;
        }
        this._factory = factory;
        this._missing = false;   // known to be absent, so ask for it
        this._skipBtn = new UI.MiddleButton('Skip', 3, 48, 4, 'del');
    }

    // required: the app is useless without it, so no Skip.
    ConnectDeviceScene.before = function(id, factory, required) {
        return function(sm) { return new ConnectDeviceScene(sm, id, factory, required); };
    };

    ConnectDeviceScene.prototype.enter = function() {
        var self = this;
        this._check();
        this._timer = setInterval(function() { self._check(); }, POLL_MS);
    };
    ConnectDeviceScene.prototype.exit = function() { clearInterval(this._timer); };

    ConnectDeviceScene.prototype._check = function() {
        var self = this;
        fetch('/api/devices', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            if (self.sceneManager.current() !== self) return;
            if (d[self._id]) { self._open(); return; }
            self._missing = true;
            if (window.requestRender) window.requestRender();
        }).catch(function() {});
    };

    // Take this screen's place, so Back in the app returns to the menu.
    ConnectDeviceScene.prototype._open = function() {
        this.sceneManager.pop();
        this.sceneManager.push(this._factory(this.sceneManager));
        if (window.requestRender) window.requestRender();
    };

    ConnectDeviceScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'del' && this._missing && this._device.without) this._open();
    };

    ConnectDeviceScene.prototype.render = function(canvas) {
        var F = HaxrcorpFont16;
        function centred(t, y) {
            F.draw(canvas.ctx, t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, '#000');
        }
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        if (!this._missing) return;   // the first answer takes a moment

        if (this._device.pins) {
            // A small module: board, its 2x4 pin header and an antenna.
            canvas.drawRoundFrame(100, 30, 46, 22, 3, '#000');
            for (var i = 0; i < 4; i++) {
                canvas.drawRect(104, 33 + i * 4, 2, 2, '#000');
                canvas.drawRect(108, 33 + i * 4, 2, 2, '#000');
            }
            canvas.drawRect(118, 36, 10, 10, '#000');
            canvas.drawRect(146, 39, 8, 4, '#000');
            canvas.drawRect(154, 40, 14, 2, '#000');
        } else {
            // USB plug.
            canvas.drawRoundFrame(96, 30, 36, 20, 3, '#000');
            canvas.drawRect(132, 33, 22, 14, '#000');
            canvas.drawRect(136, 36, 5, 3, '#ffab3d');
            canvas.drawRect(136, 41, 5, 3, '#ffab3d');
            canvas.drawRect(76, 39, 20, 2, '#000');
        }

        centred('Connect the ' + this._device.name, 60);
        centred('The app opens by itself', 76);
        if (this._device.hint) centred(this._device.hint, 92);
        if (this._device.without) {
            centred(this._device.without, 100);
            this._skipBtn.render(canvas);
        }
    };

    return ConnectDeviceScene;
})();
