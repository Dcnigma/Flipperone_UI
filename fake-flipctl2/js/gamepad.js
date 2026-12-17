// Game controller -> Input actions, through the browser Gamepad API
// (standard mapping: DualShock 4, DualSense and most clones).
// Only active while the UI is on screen, so Kodi and the desktop keep
// their own controller handling.
(function() {
    var BUTTONS = {
        0: 'ok',     // Cross
        1: 'back',   // Circle
        2: 'edit',   // Square
        3: 'run',    // Triangle
        4: 'esc',    // L1
        5: 'ptt',    // R1
        8: 'del',    // Share / Create
        9: 'power',  // Options
        12: 'up', 13: 'down', 14: 'left', 15: 'right',
        16: 'appsw'  // PS
    };
    var REPEATS = { up: true, down: true, left: true, right: true };
    var FIRST_REPEAT_MS = 400, REPEAT_MS = 120, STICK = 0.6;
    var down = {};   // action -> time of the next repeat

    function poll() {
        var now = Date.now(), active = {};
        if (document.hasFocus() && navigator.getGamepads) {
            var pads = navigator.getGamepads();
            for (var p = 0; p < pads.length; p++) {
                var pad = pads[p];
                if (!pad || pad.mapping !== 'standard') continue;
                for (var b in BUTTONS) {
                    if (pad.buttons[b] && pad.buttons[b].pressed) active[BUTTONS[b]] = true;
                }
                if (pad.axes[0] < -STICK) active.left  = true;
                if (pad.axes[0] >  STICK) active.right = true;
                if (pad.axes[1] < -STICK) active.up    = true;
                if (pad.axes[1] >  STICK) active.down  = true;
            }
        }
        var input = window.input;
        if (input) {
            for (var a in active) {
                if (!(a in down)) {
                    input.press(a);
                    down[a] = now + FIRST_REPEAT_MS;
                } else if (REPEATS[a] && now >= down[a]) {
                    input.press(a);
                    down[a] = now + REPEAT_MS;
                }
            }
            for (var d in down) {
                if (!active[d]) { input.release(d); delete down[d]; }
            }
        }
    }
    setInterval(poll, 16);
})();
