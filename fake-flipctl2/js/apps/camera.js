/**
 * CameraScene
 *
 * Live view from a USB webcam with a photo button, plus a photo viewer.
 * Frames come from GET /api/camera/frame one at a time, so the preview
 * never queues up; the server switches the camera off when requests stop.
 *
 * Live:   OK takes a photo, Color toggles amber / normal colours,
 *         Photos opens the viewer, Back leaves.
 * Photos: left/right browses, Delete asks first, Back returns to live.
 */
var CameraScene = (function() {
    var VIEW_Y = 13, VIEW_W = 256, VIEW_H = 131;
    var NOTE_MS = 1800, RETRY_MS = 1500;
    var DARK = [0, 0, 0], LIGHT = [255, 171, 61];   // black / #ffab3d
    var SHADES = 4;                                 // steps between them
    var BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

    var CAMERA_ICON = Icons.fromBits({ w: 14, h: 14, d: [
        0x00, 0x00, 0x00, 0x00, 0x0F, 0x00, 0x10, 0x80, 0x7F, 0xE0, 0x80, 0x10, 0x87, 0x10,
        0x88, 0x90, 0x88, 0x90, 0x88, 0x90, 0x87, 0x10, 0x80, 0x10, 0x7F, 0xE0, 0x00, 0x00
    ] });

    var savedColor = false;   // kept between visits

    function CameraScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Camera';
        this.breadcrumbTitle = 'Camera';
        this._isApp   = true;
        this._mode    = 'live';      // 'live' | 'photos'
        this._image   = null;        // picture on screen
        this._message = 'Starting camera...';
        this._note    = '';
        this._photos  = [];
        this._index   = 0;
        this._confirm = false;

        this._amber = document.createElement('canvas');
        this._amber.width  = VIEW_W;
        this._amber.height = VIEW_H;

        this._colorBtn  = new UI.MiddleToggleButton('Color', 1, 48, 4, 'edit', null, savedColor);
        this._photosBtn = new UI.MiddleButton('Photos', 3, 48, 4, 'del');
        this._deleteBtn = new UI.MiddleButton('Delete', 3, 48, 4, 'del');
    }
    CameraScene.ICON = CAMERA_ICON;

    function repaint() { if (window.requestRender) window.requestRender(); }

    function api(method, url, body, cb) {
        var x = new XMLHttpRequest();
        x.open(method, url, true);
        x.timeout = 5000;
        if (body) x.setRequestHeader('Content-Type', 'application/json');
        x.onloadend = function() {
            var d = null;
            try { d = JSON.parse(x.responseText); } catch (e) {}
            cb(d || { success: false, error: 'No answer from server' });
        };
        x.send(body ? JSON.stringify(body) : null);
    }

    CameraScene.prototype.enter = function() {
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, CAMERA_ICON,
                function(sm) { return new CameraScene(sm); });
        }
        this._showNote('OK = photo');
        this._startLive();
    };

    CameraScene.prototype.exit = function() {
        this._active = false;
        this._run = null;
        clearTimeout(this._noteTimer);
        var el = document.getElementById('screen');
        if (el && window._lastRenderedScene === this && typeof RunningApps !== 'undefined') {
            var snap = document.createElement('canvas');
            snap.width = el.width;
            snap.height = el.height;
            snap.getContext('2d').drawImage(el, 0, 0);
            RunningApps.setSnapshot(this.displayName, snap);
        }
    };

    CameraScene.prototype._showNote = function(text) {
        var self = this;
        this._note = text;
        clearTimeout(this._noteTimer);
        this._noteTimer = setTimeout(function() { self._note = ''; repaint(); }, NOTE_MS);
        repaint();
    };

    // ── Live view ──
    CameraScene.prototype._startLive = function() {
        var self = this, run = this._run = {};   // a new run ends the old loop
        var failed = 0;
        this._mode = 'live';
        this._image = null;
        this._message = 'Starting camera...';
        function next() {
            if (self._run !== run) return;
            fetch('/api/camera/frame', { cache: 'no-store' }).then(function(r) {
                if (r.ok) return r.blob().then(createImageBitmap);
                return r.json().then(function(d) { throw new Error(d.error); });
            }).then(function(bitmap) {
                if (self._run !== run) return;
                failed = 0;
                self._setImage(bitmap);
                next();
            }).catch(function(e) {
                if (self._run !== run) return;
                // One bad frame: keep the last picture and try again.
                if (self._image && ++failed < 3) { setTimeout(next, 50); return; }
                self._image = null;
                self._message = e.message || 'No picture';
                repaint();
                setTimeout(next, RETRY_MS);
            });
        }
        next();
    };

    // Keep the picture and prepare the amber version.
    CameraScene.prototype._setImage = function(img) {
        if (this._image && this._image.close) this._image.close();
        this._image = img;
        if (!this._colorBtn.toggled) this._makeAmber();
        repaint();
    };

    // Source rectangle that fills the view without distortion.
    function crop(img) {
        var w = img.width, h = Math.round(w * VIEW_H / VIEW_W);
        if (h > img.height) { h = img.height; w = Math.round(h * VIEW_W / VIEW_H); }
        return [Math.floor((img.width - w) / 2), Math.floor((img.height - h) / 2), w, h];
    }

    CameraScene.prototype._makeAmber = function() {
        var ctx = this._amber.getContext('2d', { willReadFrequently: true });
        var c = crop(this._image);
        ctx.drawImage(this._image, c[0], c[1], c[2], c[3], 0, 0, VIEW_W, VIEW_H);
        var px = ctx.getImageData(0, 0, VIEW_W, VIEW_H), d = px.data;
        for (var i = 0, p = 0; p < d.length; i++, p += 4) {
            var lum = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) / 65280;   // 0..1
            var x = i % VIEW_W, y = (i / VIEW_W) | 0;
            // Ordered dithering between the shades.
            var t = (BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16;
            var v = Math.min(SHADES - 1, Math.floor(lum * (SHADES - 1) + t)) / (SHADES - 1);
            for (var k = 0; k < 3; k++) d[p + k] = DARK[k] + (LIGHT[k] - DARK[k]) * v;
        }
        ctx.putImageData(px, 0, 0);
    };

    CameraScene.prototype._takePhoto = function() {
        var self = this;
        if (!this._image || this._saving) return;
        this._saving = true;
        this._flash = true;
        repaint();
        setTimeout(function() { self._flash = false; repaint(); }, 90);
        api('POST', '/api/camera/photo', {}, function(d) {
            self._saving = false;
            if (self._active) self._showNote(d.success ? 'Photo saved' : d.error);
        });
    };

    // ── Photo viewer ──
    CameraScene.prototype._openPhotos = function() {
        this._run = null;
        this._mode = 'photos';
        this._image = null;
        this._note = '';
        this._message = 'Loading...';
        this._loadPhotos(0);
        repaint();
    };

    CameraScene.prototype._loadPhotos = function(index) {
        var self = this;
        api('GET', '/api/camera/photos', null, function(d) {
            if (!self._active || self._mode !== 'photos') return;
            self._photos = d.photos || [];
            self._showPhoto(Math.min(index, self._photos.length - 1));
        });
    };

    CameraScene.prototype._showPhoto = function(index) {
        var self = this;
        if (!this._photos.length) {
            this._image = null;
            this._message = 'No photos yet';
            repaint();
            return;
        }
        var n = this._photos.length;
        this._index = (index + n) % n;
        var name = this._photos[this._index];
        var img = new Image();
        function current() {
            return self._active && self._mode === 'photos' && self._photos[self._index] === name;
        }
        img.onload  = function() { if (current()) self._setImage(img); };
        img.onerror = function() {
            if (!current()) return;
            self._image = null;
            self._message = 'Cannot open photo';
            repaint();
        };
        img.src = '/api/camera/photo/' + encodeURIComponent(name);
    };

    CameraScene.prototype._deletePhoto = function() {
        var self = this;
        api('POST', '/api/camera/delete', { name: this._photos[this._index] }, function(d) {
            if (!self._active) return;
            if (!d.success) self._showNote(d.error);
            self._loadPhotos(self._index);
        });
    };

    CameraScene.prototype.handleInput = function(action) {
        if (action === 'edit') {
            savedColor = this._colorBtn.toggled = !this._colorBtn.toggled;
            if (this._image && !savedColor) this._makeAmber();
        } else if (this._mode === 'live') {
            if (action === 'back' || action === 'esc') return 'pop';
            if (action === 'ok') this._takePhoto();
            if (action === 'del') this._openPhotos();
        } else if (this._confirm) {
            this._confirm = false;
            if (action === 'ok') this._deletePhoto();
        } else {
            if (action === 'back' || action === 'esc') this._startLive();
            if (action === 'left')  this._showPhoto(this._index - 1);
            if (action === 'right') this._showPhoto(this._index + 1);
            if (action === 'del' && this._photos.length) this._confirm = true;
        }
        repaint();
    };

    // Touchscreen: live view takes a photo; in photos the left / right half browses,
    // and the delete question is yes on its box, no elsewhere.
    CameraScene.prototype.handleTap = function(x, y) {
        if (this._mode === 'live') return false;
        if (this._confirm) return this.handleInput(y >= 64 && y < 78 ? 'ok' : 'back') || true;
        return this.handleInput(x < 128 ? 'left' : 'right') || true;
    };

    // Text in a small amber box, so it stays readable on any picture.
    function label(canvas, text, x, y) {
        var w = HaxrcorpFont16.textWidth(text) + 8;
        canvas.drawRoundRect(x, y, w, 14, 3, '#ffab3d');
        canvas.drawRoundFrame(x, y, w, 14, 3, '#000');
        HaxrcorpFont16.draw(canvas.ctx, text, x + 4, y + 1, '#000');
    }
    function centred(canvas, text, y) {
        label(canvas, text, Math.floor((canvas.w - HaxrcorpFont16.textWidth(text) - 8) / 2), y);
    }

    CameraScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16;
        canvas.clear('#ffab3d');
        if (this._flash) {
            // Blank frame: shutter.
        } else if (this._image) {
            if (this._colorBtn.toggled) {
                var c = crop(this._image);
                ctx.imageSmoothingEnabled = true;
                ctx.drawImage(this._image, c[0], c[1], c[2], c[3], 0, VIEW_Y, VIEW_W, VIEW_H);
            } else {
                ctx.imageSmoothingEnabled = false;
                ctx.drawImage(this._amber, 0, VIEW_Y);
            }
        } else {
            F.draw(ctx, this._message, Math.floor((canvas.w - F.textWidth(this._message)) / 2), 62, '#000');
        }
        UI.drawStatusBar(canvas, '');

        // The title bar over the top of the picture; in Photos which one.
        var photos = this._mode === 'photos';
        UI.drawAppTitle(canvas, CAMERA_ICON, photos ? 'Photos' : 'Camera', photos && this._photos.length
            ? (this._index + 1) + '/' + this._photos.length + '  ' + this._photos[this._index].replace(/^photo_|\.jpg$/g, '').replace('_', ' ')
            : '');
        if (this._note) centred(canvas, this._note, 110);
        if (this._confirm) centred(canvas, 'Delete this photo?  OK = yes', 64);

        this._colorBtn.render(canvas);
        if (!photos) this._photosBtn.render(canvas);
        else if (this._photos.length) this._deleteBtn.render(canvas);
    };

    return CameraScene;
})();
