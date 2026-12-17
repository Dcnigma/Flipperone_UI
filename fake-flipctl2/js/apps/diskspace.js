/**
 * DiskSpaceScene (Settings > Disk info)
 *
 * The SD card, USB disks and saved network folders, with how full they are.
 * Triangle mounts the selected USB disk or network folder, or ejects it.
 */
var DiskSpaceScene = (function() {
    var S = SettingsUI, ITEM_H = 26, VISIBLE = 3;
    var ICON = Icons.fromRows([
        '..............',
        '...########...',
        '..#........#..',
        '..#.######.#..',
        '..#.#....#.#..',
        '..#.######.#..',
        '..#........#..',
        '..#........#..',
        '..#.##..##.#..',
        '..#.##..##.#..',
        '..#........#..',
        '...########...',
        '..............',
        '..............'
    ]);

    function DiskSpaceScene() {
        this.displayName = 'Disk info';
        this.breadcrumbTitle = 'Disk info';
        this._disks = null;
        this._error = 'Loading...';
        this._index = 0;
        this._top = 0;
        this._busy = '';
        this._msg = '';
        this._btn = new UI.RightButton('Mount', 48, 'run');
    }

    DiskSpaceScene.prototype.enter = function() {
        var self = this;
        this._load();
        this._timer = setInterval(function() { self._load(); }, 3000);
    };
    DiskSpaceScene.prototype.exit = function() { clearInterval(this._timer); };
    DiskSpaceScene.prototype._load = function() {
        var self = this;
        S.get('/api/settings/disks').then(function(d) {
            var sel = self._disks && self._disks[self._index];
            self._disks = d.disks || [];
            // Keep the same disk selected when the list changes.
            var keep = sel ? self._disks.findIndex(function(x) { return x.device ? x.device === sel.device : x.path === sel.path; }) : -1;
            self._index = keep >= 0 ? keep : Math.min(self._index, self._disks.length - 1);
            self._error = '';
            self._scroll();
            S.repaint();
        }, function() { self._error = 'No answer from the server'; S.repaint(); });
    };
    DiskSpaceScene.prototype._scroll = function() {
        if (this._index < this._top) this._top = this._index;
        if (this._index >= this._top + VISIBLE) this._top = this._index - VISIBLE + 1;
        this._top = Math.max(0, Math.min(this._top, (this._disks || []).length - VISIBLE));
    };
    DiskSpaceScene.prototype._selected = function() { return this._disks && this._disks[this._index]; };

    /** Mount or eject the selected USB disk or network folder. */
    DiskSpaceScene.prototype._toggle = function() {
        var self = this, d = this._selected();
        if (!d || !d.device || this._busy) return;
        this._busy = d.path ? 'Ejecting...' : 'Mounting...';
        this._msg = '';
        S.post('/api/files/' + (d.path ? 'eject' : 'mount'), { device: d.device }).then(function(r) {
            self._busy = '';
            self._msg = r.error ? r.error : r.ejected ? r.ejected + ' can be removed' : '';
            self._load();
        }, function() { self._busy = ''; self._msg = 'No answer from the server'; S.repaint(); });
        S.repaint();
    };

    DiskSpaceScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        var n = (this._disks || []).length;
        if (!n) return;
        if (action === 'up' || action === 'down') {
            this._index = (this._index + (action === 'down' ? 1 : n - 1)) % n;
            this._msg = '';
            this._scroll();
        } else if (action === 'run' || action === 'ok') {
            this._toggle();
        }
    };
    // Touchscreen: tap a disk to select it.
    DiskSpaceScene.prototype.handleTap = function(x, y) {
        var top = UI.STATUS_BAR_H + S.TITLE_H + 2;
        var i = Touch.row(y, top, ITEM_H, this._top);
        if (i >= 0 && i < (this._disks || []).length && i < this._top + VISIBLE) { this._index = i; this._msg = ''; }
        return true;
    };

    DiskSpaceScene.prototype.render = function(canvas) {
        var list = this._disks, H = S.ROW_H, F = HaxrcorpFont16;
        var usb = list ? list.filter(function(d) { return d.kind === 'usb'; }).length : 0;
        var y = S.frame(canvas, ICON, 'Disks', list ? list.length + ' disks' + (usb ? ', ' + usb + ' USB' : '') : '');
        if (!list) return S.text(canvas, this._error, 6, y + 30);

        for (var i = 0; i < VISIBLE && this._top + i < list.length; i++) {
            var k = this._top + i, d = list[k], ry = y + i * ITEM_H, sel = k === this._index;
            var color = sel ? '#ffab3d' : '#000';
            if (sel) canvas.drawRoundRect(1, ry, 248, ITEM_H - 1, 3, '#000');
            var kind = { sd: 'SD card', boot: 'boot', usb: 'USB', net: 'network' }[d.kind];
            var head = d.kind === 'sd' || d.kind === 'boot' ? d.name : d.name + '  (' + kind + ')';
            var size = d.usage ? S.bytes(d.usage.used) + ' of ' + S.bytes(d.usage.total) : d.size ? S.bytes(d.size) : '';
            F.draw(canvas.ctx, size, 245 - F.textWidth(size), ry, color);
            F.draw(canvas.ctx, S.fit(head, 234 - F.textWidth(size)), 5, ry, color);
            var line = ry + H;
            if (d.usage) {
                var part = d.usage.total ? d.usage.used / d.usage.total : 0;
                canvas.drawFrame(5, line + 3, 120, 7, color);
                var f = Math.round(118 * part);
                if (f > 0) canvas.drawRect(6, line + 4, f, 5, color);
                F.draw(canvas.ctx, S.fit(Math.round(part * 100) + '% used' + (d.type ? '   ' + d.type : ''), 112), 131, line, color);
            } else {
                F.draw(canvas.ctx, 'not mounted' + (d.type ? '   ' + d.type : ''), 5, line, color);
            }
        }
        if (list.length > VISIBLE) new UI.Scrollbar(list.length - VISIBLE + 1, 1, this._top).render(canvas, 252, y, VISIBLE * ITEM_H - 2, 1);

        var by = y + VISIBLE * ITEM_H + 1, d0 = this._selected();
        canvas.drawRect(0, by - 2, canvas.w, 1, '#824704');
        var hint = this._busy || this._msg || (d0 && d0.device ? (d0.path ? 'Triangle ejects it' : 'Triangle mounts it') : 'Used by the system');
        S.text(canvas, S.fit(hint, 196), 5, by + 1);
        if (d0 && d0.device && !this._busy) {
            this._btn.text = d0.path ? 'Eject' : 'Mount';
            this._btn.render(canvas);
        }
    };

    return DiskSpaceScene;
})();
