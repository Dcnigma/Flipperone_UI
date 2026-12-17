/**
 * Touchscreen. A tap on a bottom button runs its action; otherwise the scene
 * gets handleTap(x, y) in screen pixels (256 x 144) when it has one, else a
 * tap is OK. A tap on the status bar is Back. Swiping up or down moves the
 * selection, a swipe from the left edge is Back.
 */
var Touch = (function() {
    var TAP_MOVE = 6, STEP = 12, EDGE = 14, SWIPE = 30;
    var targets = [], down = null, popScene = null;

    function queue(action) {
        if (window.input) window.input._queue.push(action);
    }
    function where(e, el) {
        var r = el.getBoundingClientRect();
        var px = (e.clientX - r.left) * el.width / r.width, py = (e.clientY - r.top) * el.height / r.height;
        return { x: px / 4, y: (py - (el.height - 144 * 4)) / 4 };       // the screen sits at the bottom
    }
    function inside(t, p) { return p.x >= t.x && p.x < t.x + t.w && p.y >= t.y && p.y < t.y + t.h; }

    function tap(p, scene) {
        for (var i = targets.length - 1; i >= 0; i--) {
            if (inside(targets[i], p)) return queue(targets[i].action);
        }
        if (p.y < UI.STATUS_BAR_H) return queue('back');
        if (scene && scene.handleTap) {
            var r = scene.handleTap(p.x, p.y);
            if (r === 'pop' && popScene) popScene();
            if (r !== false) return window.requestRender && window.requestRender();
        }
        queue('ok');
    }

    return {
        /** Called from main.js with the canvas and a function giving the scene on top. */
        start: function(el, current, pop) {
            popScene = pop;
            el.style.touchAction = 'none';
            el.addEventListener('pointerdown', function(e) {
                down = { p: where(e, el), moved: 0, steps: 0 };
                el.setPointerCapture(e.pointerId);
            });
            el.addEventListener('pointermove', function(e) {
                if (!down) return;
                var p = where(e, el), dy = p.y - down.p.y;
                down.moved = Math.max(down.moved, Math.abs(dy), Math.abs(p.x - down.p.x));
                // Scrolling follows the finger: one row per STEP pixels.
                var steps = Math.trunc(dy / STEP);
                while (down.steps < steps) { queue('up'); down.steps++; }
                while (down.steps > steps) { queue('down'); down.steps--; }
            });
            el.addEventListener('pointerup', function(e) {
                if (!down) return;
                var p = where(e, el), d = down;
                down = null;
                if (d.moved < TAP_MOVE) return tap(d.p, current());
                if (d.p.x < EDGE && p.x - d.p.x > SWIPE && Math.abs(p.y - d.p.y) < SWIPE) queue('back');
            });
            el.addEventListener('pointercancel', function() { down = null; });
        },
        /** Bottom buttons register themselves while drawing a frame. */
        clear: function() { targets = []; },
        keys: [],                   // keyboard keys on the screen, set while drawing
        add: function(x, y, w, h, action) { if (action) targets.push({ x: x, y: y, w: w, h: h, action: action }); },
        /** Row of a list at y: top of the first row, row height, first visible index. */
        row: function(y, top, height, first) { return y < top ? -1 : first + Math.floor((y - top) / height); }
    };
})();
