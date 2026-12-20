/**
 * Passport: the dolphin's level, XP and mood, kept in
 * /var/lib/flipper-ui/passport.json so it outlives reboots and browsers.
 *
 * XP: opening an app gives 2 XP, at most 3 times a day per app (no farming);
 * the first time ever for an app gives 10 more; the first app of a day 5.
 * Levels at 0, 50, 150, 300 ... 3000 XP (10 levels).
 * Mood 0..100 drops about 1.5 an hour with nothing to do; using an app
 * gives 8, petting 15 (once every 30 minutes).
 */
var fs = require('fs');
var os = require('os');

var FILE = '/var/lib/flipper-ui/passport.json';
var LEVELS = [0, 50, 150, 300, 500, 800, 1200, 1700, 2300, 3000];
var DROP_PER_HOUR = 1.5, PET_EVERY = 30 * 60 * 1000;

// A random name in the style of Flipper names: two or three made-up
// syllables, at most 8 letters, now and then a letter as a digit (L1kiok).
var START = ['b', 'br', 'd', 'dr', 'f', 'fl', 'g', 'gr', 'k', 'kr', 'l', 'm', 'n', 'p', 'pl', 'r', 's', 'sk', 'st', 't', 'tr', 'v', 'z', 'zw'];
var VOWEL = ['a', 'e', 'i', 'o', 'u', 'a', 'i', 'o', 'y', 'ee', 'oo', 'ia'];
var END   = ['', '', '', 'k', 'n', 'r', 'x', 'z', 'l', 'm', 'nk', 'p', 't', 'b'];
var LEET  = { i: '1', o: '0', e: '3', a: '4' };
function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
function randomName() {
    var n;
    do {
        n = '';
        var parts = Math.random() < 0.6 ? 2 : 3;
        for (var i = 0; i < parts; i++) n += pick(START) + pick(VOWEL) + (i === parts - 1 ? pick(END) : '');
    } while (n.length < 4 || n.length > 8);
    if (Math.random() < 0.35) {
        var spots = [];
        for (var j = 1; j < n.length; j++) if (LEET[n[j]]) spots.push(j);
        if (spots.length) { var k = pick(spots); n = n.slice(0, k) + LEET[n[k]] + n.slice(k + 1); }
    }
    return n.charAt(0).toUpperCase() + n.slice(1);
}

module.exports = function() {
    var p = load();
    // Older passports were named after the computer (Kali): a name of its own.
    var host = os.hostname().split(/[-.]/)[0];
    if (!p.name || p.name.toLowerCase() === (host || '').toLowerCase()) { p.name = randomName(); save(); }

    function load() {
        try {
            var d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
            if (d && typeof d.xp === 'number') return d;
        } catch (e) {}
        return {
            name: randomName(), born: Date.now(), xp: 0, apps: {},
            today: '', todayApps: {}, days: 0, mood: 70, moodAt: Date.now(), petAt: 0
        };
    }
    function save() {
        try {
            fs.mkdirSync('/var/lib/flipper-ui', { recursive: true });
            fs.writeFileSync(FILE + '.tmp', JSON.stringify(p));
            fs.renameSync(FILE + '.tmp', FILE);
        } catch (e) { console.warn('[passport] ' + e.message); }
    }

    function day(t) {
        var d = new Date(t);
        return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    }
    function mood(now) {
        return Math.max(0, Math.min(100, p.mood - (now - p.moodAt) / 3600000 * DROP_PER_HOUR));
    }
    function setMood(v, now) { p.mood = Math.max(0, Math.min(100, v)); p.moodAt = now; }
    function level(xp) {
        var l = 0;
        while (l < LEVELS.length && xp >= LEVELS[l]) l++;
        return l;
    }
    function word(m) {
        return m >= 80 ? 'Happy' : m >= 55 ? 'Good' : m >= 30 ? 'Okay' : m >= 10 ? 'Bored' : 'Sad';
    }

    function state() {
        var now = Date.now(), m = mood(now), l = level(p.xp);
        var top = Object.keys(p.apps).map(function(k) { return { name: k, count: p.apps[k] }; })
            .sort(function(a, b) { return b.count - a.count || (a.name < b.name ? -1 : 1); });
        return {
            name: p.name, born: p.born, xp: p.xp, level: l,
            levelStart: LEVELS[l - 1], levelNext: l < LEVELS.length ? LEVELS[l] : null,
            mood: Math.round(m), moodWord: word(m), days: p.days, appsUsed: top.length, apps: top.slice(0, 8),
            petIn: Math.max(0, Math.ceil((p.petAt + PET_EVERY - now) / 60000))
        };
    }

    function deed(app) {
        var now = Date.now(), before = level(p.xp), gained = 0, notes = [];
        if (p.today !== day(now)) {
            p.today = day(now);
            p.todayApps = {};
            p.days++;
            gained += 5;
            notes.push('daily visit');
        }
        if (!p.apps[app]) { gained += 10; notes.push('new app'); }
        p.apps[app] = (p.apps[app] || 0) + 1;
        p.todayApps[app] = (p.todayApps[app] || 0) + 1;
        if (p.todayApps[app] <= 3) gained += 2;
        p.xp += gained;
        setMood(mood(now) + 8, now);
        save();
        var after = level(p.xp);
        return { gained: gained, notes: notes, levelUp: after > before ? after : null, state: state() };
    }

    function pet() {
        var now = Date.now();
        if (now < p.petAt + PET_EVERY) return { pet: false, state: state() };
        p.petAt = now;
        setMood(mood(now) + 15, now);
        save();
        return { pet: true, state: state() };
    }

    // A new name: letters, digits, space, - and _, at most 12.
    function rename(name) {
        name = String(name || '').trim();
        if (!/^[A-Za-z0-9 _-]{1,12}$/.test(name)) return { ok: false, state: state() };
        p.name = name;
        save();
        return { ok: true, state: state() };
    }

    return { state: state, deed: deed, pet: pet, rename: rename };
};
