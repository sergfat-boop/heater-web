/*
 * lib.js — чистая логика клиента отопления: разбор сообщений, топики,
 * форматирование, история и геометрия графика. Без DOM и без MQTT,
 * чтобы это можно было проверять в Node (см. test/lib.test.mjs).
 *
 * Подключается обычным <script> и кладёт API в globalThis.HeaterLib.
 */
(function (root) {
    'use strict';

    var MISSING = -999;
    var ROOM_NAMES = ['Спальня', 'Кухня', 'Туалет', 'Бабушка', 'Гости', 'Илья'];
    var ROOM_COLORS = ['#ff7a59', '#ffc247', '#5ec8ff', '#b489ff', '#5ee6a8', '#ff8fd1'];
    var CODE_LABELS = {
        sensor: 'нет датчика',
        overheat: 'перегрев',
        noheat: 'нет нагрева',
        intrusion: 'проникновение'
    };

    /* ---------- топики ---------- */

    function normalizeBase(base) {
        var s = String(base == null ? '' : base).trim();
        s = s.replace(/^\/+/, '').replace(/\/+$/, '');
        return s || 'heater/dom/state';
    }

    function swapSuffix(base, suffix) {
        if (/\/state$/i.test(base)) {
            return base.replace(/\/state$/i, '/' + suffix);
        }
        return base + '/' + suffix;
    }

    function deriveTopics(base) {
        var b = normalizeBase(base);
        return {
            state: b,
            cmd: swapSuffix(b, 'cmd'),
            alarm: swapSuffix(b, 'alarm')
        };
    }

    /* ---------- разбор состояния ---------- */

    function toIntArray(value, len, fallback) {
        if (!Array.isArray(value)) {
            return null;
        }
        var out = [];
        for (var i = 0; i < len; i++) {
            var v = value[i];
            out.push(typeof v === 'number' && isFinite(v) ? Math.round(v) : fallback);
        }
        return out;
    }

    function parseState(payload) {
        var obj = payload;
        if (typeof obj === 'string') {
            try {
                obj = JSON.parse(obj);
            } catch (e) {
                return { ok: false, error: 'не JSON: ' + e.message };
            }
        }
        if (!obj || typeof obj !== 'object') {
            return { ok: false, error: 'ожидался объект' };
        }
        var len = ROOM_NAMES.length;
        var temps = toIntArray(obj.t, len, MISSING);
        var sps = toIntArray(obj.sp, len, null);
        if (!temps || !sps) {
            return { ok: false, error: 'нет полей t/sp' };
        }
        var rel = toIntArray(obj.rel, len, 0) || [];
        var man = toIntArray(obj.man, len, null);
        function num(v) {
            return typeof v === 'number' && isFinite(v) ? v : 0;
        }
        return {
            ok: true,
            temps: temps,
            sps: sps,
            rel: rel.map(function (v) { return v ? 1 : 0; }),
            man: man ? man.map(function (v) { return v ? 1 : 0; }) : null,
            pir: obj.pir === 1 || obj.pir === true ? 1 : 0,
            guard: obj.guard === 1 || obj.guard === true ? 1 : 0,
            away: obj.away === 1 || obj.away === true ? 1 : 0,
            pz: obj.pz === 1 || obj.pz === true ? 1 : 0,
            pwr: num(obj.pwr),
            kwh: num(obj.kwh),
            ua: num(obj.ua), ub: num(obj.ub), uc: num(obj.uc),
            ia: num(obj.ia), ib: num(obj.ib), ic: num(obj.ic),
            pa: num(obj.pa), pb: num(obj.pb), pc: num(obj.pc),
            ea: num(obj.ea), eb: num(obj.eb), ec: num(obj.ec),
            at: Date.now()
        };
    }

    /* ---------- состояние комнаты ---------- */

    function roomStatus(room) {
        if (!room || typeof room.temp !== 'number' || room.temp <= -100) {
            return { key: 'nosensor', label: 'НЕТ ДАТЧ', tone: 'bad' };
        }
        if (room.rel) {
            return { key: 'heat', label: 'ГРЕЕТ', tone: 'heat' };
        }
        if (room.man === 1) {
            return { key: 'wait', label: 'ОЖИД', tone: 'wait' };
        }
        if (room.man === 0) {
            return { key: 'off', label: 'ВЫКЛ', tone: 'off' };
        }
        /* прошивка без поля man: знаем только реле */
        return { key: 'off', label: 'ВЫКЛ', tone: 'off', assumed: true };
    }

    function roomsFromState(state) {
        var rooms = [];
        for (var i = 0; i < ROOM_NAMES.length; i++) {
            rooms.push({
                index: i,
                name: ROOM_NAMES[i],
                color: ROOM_COLORS[i],
                temp: state && state.ok ? state.temps[i] : MISSING,
                sp: state && state.ok ? state.sps[i] : null,
                man: state && state.ok && state.man ? state.man[i] : null,
                rel: state && state.ok ? state.rel[i] : 0
            });
        }
        return rooms;
    }

    /* ---------- тревоги ---------- */

    function alarmList(payload) {
        var obj = payload;
        if (typeof obj === 'string') {
            try {
                obj = JSON.parse(obj);
            } catch (e) {
                return { ok: false, error: 'не JSON' };
            }
        }
        var items = null;
        if (Array.isArray(obj)) {
            items = obj;
        } else if (obj && typeof obj === 'object' && Array.isArray(obj.alarm)) {
            items = obj.alarm;
        }
        if (!items) {
            return { ok: false, error: 'нет поля alarm' };
        }
        var out = [];
        for (var i = 0; i < items.length; i++) {
            var it = items[i] || {};
            var room = Number(it.room);
            var code = String(it.code || '');
            /* room 0 — тревога по всему дому (охрана, проникновение) */
            if (!(room >= 0 && room <= ROOM_NAMES.length) || !code) {
                continue;
            }
            out.push({ room: room, code: code, known: Object.prototype.hasOwnProperty.call(CODE_LABELS, code) });
        }
        out.sort(function (a, b) { return a.room - b.room; });
        return { ok: true, items: out };
    }

    function alarmText(item) {
        var name = item.room === 0
            ? 'Дом'
            : (ROOM_NAMES[(item.room || 0) - 1] || ('комната ' + item.room));
        var label = CODE_LABELS[item.code] || item.code;
        return name + ': ' + label;
    }

    function alarmsEqual(a, b) {
        var x = (a || []).map(function (i) { return i.room + ':' + i.code; }).join(',');
        var y = (b || []).map(function (i) { return i.room + ':' + i.code; }).join(',');
        return x === y;
    }

    /* ---------- форматирование ---------- */

    function formatTemp(tenths) {
        if (typeof tenths !== 'number' || tenths <= -100) {
            return '--.-';
        }
        var sign = tenths < 0 ? '-' : '';
        var v = Math.abs(tenths);
        return sign + Math.floor(v / 10) + '.' + (v % 10);
    }

    function formatSp(tenths) {
        return formatTemp(tenths);
    }

    function clampSp(tenths) {
        var step = 5; /* 0.5 °C */
        var v = Math.round(tenths / step) * step;
        if (v < 10) { v = 10; }
        if (v > 350) { v = 350; }
        return v;
    }

    function formatAge(ms) {
        if (typeof ms !== 'number' || ms < 0) {
            return '—';
        }
        var s = Math.floor(ms / 1000);
        if (s < 3) { return 'только что'; }
        if (s < 60) { return s + ' с назад'; }
        var m = Math.floor(s / 60);
        if (m < 60) { return m + ' мин назад'; }
        var h = Math.floor(m / 60);
        if (h < 48) { return h + ' ч назад'; }
        return Math.floor(h / 24) + ' дн назад';
    }

    function formatClock(ts) {
        var d = new Date(ts);
        function p(n) { return (n < 10 ? '0' : '') + n; }
        return p(d.getHours()) + ':' + p(d.getMinutes());
    }

    /* ---------- история ---------- */

    function emptyHistory() {
        var rooms = [];
        for (var i = 0; i < ROOM_NAMES.length; i++) {
            rooms.push([]);
        }
        return { rooms: rooms };
    }

    /*
     * Добавляет точку в историю комнат. Точка ставится, если значение
     * изменилось или прошло не меньше minGapMs (чтобы линия не рвалась,
     * даже когда температура стоит).
     */
    function historyPush(history, now, temps, minGapMs) {
        var h = history && Array.isArray(history.rooms) ? history : emptyHistory();
        var out = { rooms: [] };
        for (var i = 0; i < ROOM_NAMES.length; i++) {
            var src = Array.isArray(h.rooms[i]) ? h.rooms[i] : [];
            var arr = src.slice(src.length > 4000 ? src.length - 4000 : 0);
            var v = temps ? temps[i] : undefined;
            if (typeof v === 'number' && v > -100) {
                var last = arr.length ? arr[arr.length - 1] : null;
                if (!last || last[1] !== v || now - last[0] >= minGapMs) {
                    arr.push([now, v]);
                }
            }
            out.rooms.push(arr);
        }
        return out;
    }

    function historyTrim(history, now, windowMs, maxPoints) {
        var h = history && Array.isArray(history.rooms) ? history : emptyHistory();
        var cut = now - windowMs;
        var out = { rooms: [] };
        for (var i = 0; i < ROOM_NAMES.length; i++) {
            var arr = Array.isArray(h.rooms[i]) ? h.rooms[i] : [];
            var kept = arr.filter(function (p) { return p[0] >= cut; });
            if (maxPoints && kept.length > maxPoints) {
                kept = kept.slice(kept.length - maxPoints);
            }
            out.rooms.push(kept);
        }
        return out;
    }

    /* ---------- график ---------- */

    function niceStep(span) {
        var raw = span / 4;
        var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
        var norm = raw / pow;
        var mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
        return mult * pow;
    }

    function niceScale(min, max) {
        if (!isFinite(min) || !isFinite(max)) {
            min = 15; max = 25;
        }
        if (max - min < 2) {
            var mid = (min + max) / 2;
            min = mid - 1;
            max = mid + 1;
        }
        var pad = Math.max(0.3, (max - min) * 0.1);
        var lo = min - pad;
        var hi = max + pad;
        var step = niceStep(hi - lo);
        lo = Math.floor(lo / step) * step;
        hi = Math.ceil(hi / step) * step;
        var lines = [];
        for (var v = lo; v <= hi + step / 2; v += step) {
            lines.push(Math.round(v * 100) / 100);
        }
        return { min: lo, max: hi, lines: lines };
    }

    /*
     * series: [{points: [[ts, tenths], ...]}]
     */
    function chartGeometry(series, opts) {
        var o = opts || {};
        var now = o.now || Date.now();
        var windowMs = o.windowMs || 3600000;
        var from = now - windowMs;
        var min = Infinity;
        var max = -Infinity;
        (series || []).forEach(function (s) {
            (s.points || []).forEach(function (p) {
                if (p[0] < from) { return; }
                var v = p[1] / 10;
                if (v < min) { min = v; }
                if (v > max) { max = v; }
            });
        });
        if (!isFinite(min)) {
            min = 20;
            max = 24;
        }
        var scale = niceScale(min, max);
        return {
            from: from,
            to: now,
            yMin: scale.min,
            yMax: scale.max,
            lines: scale.lines
        };
    }

    var api = {
        MISSING: MISSING,
        ROOM_NAMES: ROOM_NAMES,
        ROOM_COLORS: ROOM_COLORS,
        CODE_LABELS: CODE_LABELS,
        normalizeBase: normalizeBase,
        deriveTopics: deriveTopics,
        parseState: parseState,
        roomStatus: roomStatus,
        roomsFromState: roomsFromState,
        alarmList: alarmList,
        alarmText: alarmText,
        alarmsEqual: alarmsEqual,
        formatTemp: formatTemp,
        formatSp: formatSp,
        clampSp: clampSp,
        formatAge: formatAge,
        formatClock: formatClock,
        emptyHistory: emptyHistory,
        historyPush: historyPush,
        historyTrim: historyTrim,
        niceScale: niceScale,
        chartGeometry: chartGeometry
    };

    root.HeaterLib = api;
    if (typeof module === 'object' && module && module.exports) {
        module.exports = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
