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

module.exports = function() {
    var p = load();

    function load() {
        try {
            var d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
            if (d && typeof d.xp === 'number') return d;
        } catch (e) {}
        var host = os.hostname().split(/[-.]/)[0] || 'Dolphin';
        return {
            name: host.charAt(0).toUpperCase() + host.slice(1), born: Date.now(), xp: 0, apps: {},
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

    return { state: state, deed: deed, pet: pet };
};
