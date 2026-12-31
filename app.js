/*
 * app.js — клиент отопления: подключение к брокеру по WebSocket, карточки
 * комнат, управление уставками и режимами, тревоги, график температуры.
 *
 * Вся «арифметика» — в lib.js (проверяется тестами в test/lib.test.mjs),
 * здесь только DOM, MQTT и хранение настроек в localStorage.
 */
(function () {
    'use strict';

    var L = window.HeaterLib;

    var LS = {
        cfg: 'heater.cfg.v1',
        history: 'heater.history.v1',
        alarmLog: 'heater.alarmlog.v1'
    };

    var DEFAULTS = {
        url: 'wss://m1.wqtt.ru:21095/mqtt',
        user: 'heater_dev',
        pass: '',
        base: 'heater/dom/state',
        saved: false
    };

    var HISTORY_GAP_MS = 60000;       /* точка в историю не чаще раза в минуту */
    var HISTORY_WINDOW_MS = 86400000; /* храним сутки */
    var HISTORY_MAX_POINTS = 2000;
    var ALARM_LOG_MAX = 60;
    var STALE_MS = 25 * 60000;        /* heartbeat 15 мин + запас */

    var state = {
        cfg: Object.assign({}, DEFAULTS),
        topics: null,
        client: null,
        conn: 'idle',
        connError: '',
        data: null,
        dataRaw: '',
        lastStateAt: 0,
        prevStateAt: 0,
        periodMs: 0,
        alarms: [],
        alarmAt: 0,
        alarmKnown: false,
        history: L.emptyHistory(),
        alarmLog: [],
        win: 3600000,
        visible: [true, true, true, true, true, true],
        pendingSp: {},
        hoverX: null,
        toastTimer: null,
        historyDirty: false,
        staleWarned: false
    };

    var ui = {};

    /* ---------- хранение ---------- */

    function loadJSON(key, fallback) {
        try {
            var raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function saveJSON(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            return false;
        }
    }

    /* ---------- мелочи ---------- */

    function $(id) { return document.getElementById(id); }

    function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) { node.className = cls; }
        if (text != null) { node.textContent = text; }
        return node;
    }

    function toast(message, kind) {
        ui.toast.textContent = message;
        ui.toast.className = 'toast ' + (kind || '');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(function () {
            ui.toast.className = 'toast hidden';
        }, 3200);
    }

    function setConn(kind, text) {
        state.conn = kind;
        ui.connText.textContent = text;
        ui.logo.className = 'logo ' + (kind === 'connected' ? 'on'
            : kind === 'connecting' ? 'wait'
            : kind === 'error' ? 'err' : '');
    }

    /* ---------- демо-режим (index.html?demo=1) ---------- */

    var demo = {
        active: false,
        temps: [],
        sps: [],
        man: [],
        rel: [],
        timer: 0,
        alarmTimer: 0
    };

    function demoEmit() {
        var obj = {
            t: demo.temps.slice(),
            sp: demo.sps.slice(),
            man: demo.man.slice(),
            rel: demo.rel.slice()
        };
        onState(JSON.stringify(obj));
    }

    function demoStep() {
        for (var i = 0; i < L.ROOM_NAMES.length; i++) {
            if (demo.temps[i] <= -100) { continue; }
            var sp = demo.sps[i];
            var drift = Math.round(Math.random() * 2) - 1;
            demo.temps[i] = Math.max(120, demo.temps[i] + drift);
            if (!demo.man[i]) {
                demo.rel[i] = 0;
            } else if (demo.temps[i] < sp - 5) {
                demo.rel[i] = 1;
            } else if (demo.temps[i] > sp + 5) {
                demo.rel[i] = 0;
            }
        }
        demoEmit();
    }

    function demoWave(m, i) {
        return 10 * Math.sin((m + i * 25) / 55) + 3 * Math.sin((m + i * 7) / 11);
    }

    function demoSeedHistory() {
        var now = Date.now();
        var h = L.emptyHistory();
        /* кривая ведёт к текущей температуре, чтобы на стыке не было скачка */
        var base = demo.temps.map(function (t, i) { return t - demoWave(2, i); });
        for (var m = 358; m >= 2; m -= 2) {
            var vals = [];
            for (var i = 0; i < L.ROOM_NAMES.length; i++) {
                if (demo.temps[i] <= -100) {
                    vals.push(-999);
                } else {
                    vals.push(Math.round(base[i] + demoWave(m, i)));
                }
            }
            h = L.historyPush(h, now - m * 60000, vals, 0);
        }
        state.history = h;
    }

    function demoCommand(obj) {
        var i = obj.room - 1;
        if (obj.cmd === 'on' && i >= 0) {
            demo.man[i] = 1;
        } else if (obj.cmd === 'off' && i >= 0) {
            demo.man[i] = 0;
            demo.rel[i] = 0;
        } else if (obj.cmd === 'set' && i >= 0) {
            demo.sps[i] = Math.round(obj.sp * 10);
        } else if (obj.cmd === 'all_on') {
            demo.man = demo.man.map(function () { return 1; });
        } else if (obj.cmd === 'all_off') {
            demo.man = demo.man.map(function () { return 0; });
            demo.rel = demo.rel.map(function () { return 0; });
        } else if (obj.cmd === 'reboot') {
            toast('демо: контроллер «перезагружен»', 'ok');
            return;
        }
        demoEmit();
    }

    function demoStart() {
        demo.active = true;
        demo.temps = [224, 219, 240, -999, 217, 222];
        demo.sps = [270, 230, 245, 220, 235, 240];
        demo.man = [1, 1, 1, 0, 1, 1];
        demo.rel = [1, 1, 0, 0, 0, 1];
        demoSeedHistory();
        setConn('connected', 'демо-режим · синтетические данные, брокер не используется');
        demoEmit();
        onAlarm('{"alarm":[{"room":4,"code":"sensor"},{"room":3,"code":"overheat"}]}');
        demo.timer = setInterval(demoStep, 4000);
    }

    /* ---------- подключение ---------- */

    function newClientId() {
        var rnd = Math.random().toString(16).slice(2, 8);
        return 'heater-web-' + rnd;
    }

    function connect() {
        disconnect(true);
        state.topics = L.deriveTopics(state.cfg.base);

        if (!state.cfg.url) {
            setConn('error', 'не задан адрес брокера');
            return;
        }
        if (!state.cfg.pass) {
            setConn('idle', 'нужен пароль брокера — откройте «Настройки»');
            ui.settings.classList.remove('hidden');
            ui.cfgPass.focus();
            return;
        }

        setConn('connecting', 'подключение к ' + state.cfg.url + ' …');

        var client;
        try {
            client = mqtt.connect(state.cfg.url, {
                username: state.cfg.user,
                password: state.cfg.pass,
                clientId: newClientId(),
                protocolVersion: 4,
                keepalive: 45,
                clean: true,
                reconnectPeriod: 5000,
                connectTimeout: 10000
            });
        } catch (e) {
            setConn('error', 'не удалось создать клиента: ' + e.message);
            return;
        }
        state.client = client;

        client.on('connect', function () {
            setConn('connected', 'подключено · ' + state.cfg.url);
            client.subscribe([state.topics.state, state.topics.alarm], function (err) {
                if (err) {
                    toast('не удалось подписаться: ' + err.message, 'err');
                }
            });
        });

        client.on('reconnect', function () {
            setConn('connecting', 'переподключение…');
        });

        client.on('close', function () {
            if (state.conn === 'connected') {
                setConn('idle', 'соединение закрыто, переподключаюсь…');
            }
        });

        client.on('error', function (err) {
            state.connError = err && err.message ? err.message : String(err);
            setConn('error', 'ошибка: ' + state.connError);
        });

        client.on('message', function (topic, payload) {
            var text = payload.toString('utf8');
            if (topic === state.topics.state) {
                onState(text);
            } else if (topic === state.topics.alarm) {
                onAlarm(text);
            }
        });
    }

    function disconnect(quiet) {
        if (state.client) {
            try { state.client.end(true); } catch (e) { /* уже закрыт */ }
            state.client = null;
        }
        if (!quiet) {
            setConn('idle', 'не подключено');
        }
    }

    /* ---------- приём данных ---------- */

    function onState(text) {
        if (text === state.dataRaw) {
            state.lastStateAt = Date.now();
            return;
        }
        var parsed = L.parseState(text);
        if (!parsed.ok) {
            toast('состояние не разобрано: ' + parsed.error, 'err');
            return;
        }
        state.data = parsed;
        state.dataRaw = text;
        state.prevStateAt = state.lastStateAt;
        state.lastStateAt = parsed.at;
        if (state.prevStateAt) {
            state.periodMs = parsed.at - state.prevStateAt;
        }
        state.staleWarned = false;

        state.history = L.historyPush(state.history, parsed.at, parsed.temps, HISTORY_GAP_MS);
        state.history = L.historyTrim(state.history, parsed.at, HISTORY_WINDOW_MS, HISTORY_MAX_POINTS);
        state.historyDirty = true;

        /* сервер подтвердил уставки — снимаем оптимистичные значения */
        Object.keys(state.pendingSp).forEach(function (key) {
            if (state.data.sps[Number(key)] === state.pendingSp[key]) {
                delete state.pendingSp[key];
            }
        });

        updateRooms();
        renderGuard();
        renderAway();
        renderPower();
        updateChannelInfo();
        renderHeader();
        scheduleChart();
    }

    function onAlarm(text) {
        var parsed = L.alarmList(text);
        if (!parsed.ok) {
            return;
        }
        state.alarmKnown = true;
        state.alarmAt = Date.now();
        if (!L.alarmsEqual(parsed.items, state.alarms)) {
            logAlarmChange(parsed.items);
            state.alarms = parsed.items;
        }
        renderAlarms();
        renderHeader();
        updateChannelInfo();
    }

    function logAlarmChange(items) {
        var now = Date.now();
        var before = state.alarms;
        var added = items.filter(function (it) {
            return !before.some(function (b) { return b.room === it.room && b.code === it.code; });
        });
        var removed = before.filter(function (b) {
            return !items.some(function (it) { return it.room === b.room && it.code === b.code; });
        });
        added.forEach(function (it) {
            state.alarmLog.unshift({ at: now, text: '⚠ ' + L.alarmText(it), kind: 'bad' });
        });
        removed.forEach(function (it) {
            state.alarmLog.unshift({ at: now, text: '✓ снята: ' + L.alarmText(it), kind: 'ok' });
        });
        state.alarmLog = state.alarmLog.slice(0, ALARM_LOG_MAX);
        saveJSON(LS.alarmLog, state.alarmLog);
    }

    /* ---------- команды ---------- */

    function publishCmd(obj) {
        if (demo.active) {
            demoCommand(obj);
            return true;
        }
        if (!state.client || state.conn !== 'connected' || !state.topics) {
            toast('Нет связи с брокером — команда не отправлена', 'err');
            return false;
        }
        state.client.publish(state.topics.cmd, JSON.stringify(obj), { qos: 0, retain: false });
        return true;
    }

    function cmdToggleRoom(index) {
        var room = L.roomsFromState(state.data)[index];
        var on = room.man === 1 || (room.man === null && room.rel === 1);
        if (publishCmd({ cmd: on ? 'off' : 'on', room: index + 1 })) {
            toast((on ? 'Выключено: ' : 'Включено: ') + room.name, 'ok');
        }
    }

    function cmdSetPoint(index, deltaTenths) {
        var rooms = L.roomsFromState(state.data);
        var current = state.pendingSp[index] != null
            ? state.pendingSp[index]
            : rooms[index].sp;
        if (current == null) {
            toast('Уставка этой комнаты неизвестна', 'err');
            return;
        }
        var next = L.clampSp(current + deltaTenths);
        if (next === current) {
            return;
        }
        state.pendingSp[index] = next;
        if (publishCmd({ cmd: 'set', room: index + 1, sp: next / 10 })) {
            updateRooms();
        } else {
            delete state.pendingSp[index];
        }
    }

    function cmdAll(on) {
        if (publishCmd({ cmd: on ? 'all_on' : 'all_off' })) {
            toast(on ? 'Команда: все включить' : 'Команда: все выключить', 'ok');
        }
    }

    /* ---------- OTA: прошивка кусками через MQTT ---------- */
    var OTA_URL = 'https://raw.githubusercontent.com/sergfat-boop/heater-web/main/fw/heater.bin';
    var OTA_CHUNK = 512;
    var otaBusy = false;

    function otaSleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    async function cmdOta() {
        if (otaBusy) return;
        if (!state.client || state.conn !== 'connected' || !state.topics) {
            toast('Нет связи с брокером', 'err');
            return;
        }
        if (!window.confirm('Обновить прошивку контроллера? Отопление прервётся на время обновления.')) return;
        otaBusy = true;
        var btn = ui.otaBtn;
        btn.disabled = true;
        try {
            btn.textContent = 'Скачиваю файл…';
            var resp = await fetch(OTA_URL + '?t=' + Date.now());
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            var buf = new Uint8Array(await resp.arrayBuffer());
            if (buf.length < 40 || buf[0] !== 0x48 || buf[1] !== 0x45) throw new Error('не тот файл');
            if (!publishCmd({ cmd: 'ota', size: buf.length })) throw new Error('нет связи');
            toast('Файл ' + buf.length + ' байт. Стираю слот…', 'ok');
            await otaSleep(12000);
            for (var off = 0; off < buf.length; off += OTA_CHUNK) {
                var end = Math.min(off + OTA_CHUNK, buf.length);
                var part = buf.subarray(off, end);
                var payload = new Uint8Array(8 + part.length);
                payload[0] = 0x4F; payload[1] = 0x43; payload[2] = 0x48; payload[3] = 0x31;
                payload[4] = off & 255; payload[5] = (off >> 8) & 255;
                payload[6] = (off >> 16) & 255; payload[7] = (off >> 24) & 255;
                payload.set(part, 8);
                state.client.publish(state.topics.cmd, payload, { qos: 0, retain: false });
                btn.textContent = 'Отправка… ' + Math.round(end * 100 / buf.length) + '%';
                await otaSleep(400);
            }
            btn.textContent = 'Отправлено. Ждём перезагрузку…';
            toast('Прошивка передана, контроллер перезагружается', 'ok');
            await otaSleep(15000);
            btn.disabled = false;
            btn.textContent = 'Обновить прошивку';
        } catch (e) {
            toast('OTA: ' + e.message, 'err');
            btn.disabled = false;
            btn.textContent = 'Обновить прошивку';
        }
        otaBusy = false;
    }

    function cmdReboot() {
        if (!window.confirm('Перезагрузить контроллер? Отопление прервётся на несколько секунд.')) {
            return;
        }
        if (publishCmd({ cmd: 'reboot' })) {
            toast('Команда перезагрузки отправлена', 'ok');
        }
    }

    /* ---------- отрисовка: комнаты ---------- */

    function buildRooms() {
        ui.rooms.innerHTML = '';
        ui.roomCards = [];
        for (var i = 0; i < L.ROOM_NAMES.length; i++) {
            var card = el('article', 'room');
            card.dataset.i = String(i);
            card.innerHTML = [
                '<div class="room-head">',
                '  <span class="room-name"></span>',
                '  <span class="room-status">—</span>',
                '</div>',
                '<div class="room-temp">--.-<span class="unit">°C</span></div>',
                '<div class="room-sp">',
                '  <button class="step" type="button" data-act="dec" aria-label="Уменьшить уставку">−</button>',
                '  <div class="sp-box"><div class="label">уставка</div><div class="value">--.-</div></div>',
                '  <button class="step" type="button" data-act="inc" aria-label="Увеличить уставку">+</button>',
                '</div>',
                '<div class="room-foot"><button class="btn" type="button" data-act="toggle">Включить</button></div>',
                '<div class="room-alarm hidden"></div>'
            ].join('');
            card.querySelector('.room-name').textContent = L.ROOM_NAMES[i];
            ui.rooms.appendChild(card);
            ui.roomCards.push({
                root: card,
                status: card.querySelector('.room-status'),
                temp: card.querySelector('.room-temp'),
                spValue: card.querySelector('.sp-box .value'),
                toggle: card.querySelector('[data-act="toggle"]'),
                alarm: card.querySelector('.room-alarm')
            });
        }
    }

    function updateRooms() {
        var rooms = L.roomsFromState(state.data);
        var alarmByRoom = {};
        state.alarms.forEach(function (a) { alarmByRoom[a.room] = a; });

        rooms.forEach(function (room, i) {
            var node = ui.roomCards[i];
            var st = L.roomStatus(room);
            var alarm = alarmByRoom[i + 1];

            node.root.className = 'room is-' + st.key + (alarm ? ' has-alarm' : '');
            node.status.textContent = st.assumed ? st.label + ' ?' : st.label;

            if (room.temp <= -100) {
                node.temp.innerHTML = '--.-<span class="unit">°C</span>';
                node.temp.classList.add('missing');
            } else {
                node.temp.innerHTML = L.formatTemp(room.temp) + '<span class="unit">°C</span>';
                node.temp.classList.remove('missing');
            }

            var sp = state.pendingSp[i] != null ? state.pendingSp[i] : room.sp;
            node.spValue.textContent = sp == null ? '--.-' : L.formatSp(sp);

            var on = room.man === 1 || (room.man === null && room.rel === 1);
            node.toggle.textContent = on ? 'Выключить' : 'Включить';
            node.toggle.classList.toggle('primary', !on && st.key !== 'nosensor');
            node.toggle.title = st.key === 'nosensor'
                ? 'Датчик не отвечает: нагрев не включится, пока нет температуры'
                : '';

            if (alarm) {
                node.alarm.className = 'room-alarm';
                node.alarm.textContent = '⚠ ' + (L.CODE_LABELS[alarm.code] || alarm.code);
            } else {
                node.alarm.className = 'room-alarm hidden';
            }
        });

        renderLegend();
    }

    /* ---------- отрисовка: заголовок, тревоги, канал ---------- */

    function renderHeader() {
        var hasAlarm = state.alarms.length > 0;
        ui.alarmChip.classList.toggle('hidden', !hasAlarm);
        if (hasAlarm) {
            ui.alarmChip.textContent = 'ТРЕВОГА · ' + state.alarms.length;
        }
        ui.alarmCount.textContent = String(state.alarms.length);
        ui.alarmCount.classList.toggle('on', hasAlarm);
    }

    function renderAlarms() {
        ui.alarmNow.innerHTML = '';
        if (!state.alarmKnown) {
            var hint = el('div', 'alarm-now', state.data
                ? 'Контроллер не публикует тревоги (прошивка без топика alarm)'
                : 'Данных ещё нет');
            hint.style.color = 'var(--dim)';
            ui.alarmNow.appendChild(hint);
        } else if (state.alarms.length === 0) {
            ui.alarmNow.appendChild(el('div', 'alarm-now ok', 'Тревог нет'));
        } else {
            state.alarms.forEach(function (a) {
                var row = el('div', 'alarm-row');
                row.appendChild(el('strong', null, L.ROOM_NAMES[a.room - 1] || ('комната ' + a.room)));
                row.appendChild(el('span', null, L.CODE_LABELS[a.code] || a.code));
                ui.alarmNow.appendChild(row);
            });
        }
        renderAlarmLog();
    }

    function renderGuard() {
        var armed = !!(state.data && state.data.guard);
        var moving = !!(state.data && state.data.pir);

        ui.guardState.textContent = armed ? 'охрана включена' : 'охрана снята';
        ui.guardState.classList.toggle('on', armed);
        ui.guardBtn.textContent = armed ? 'Снять с охраны' : 'На охрану';
        ui.guardBtn.classList.toggle('primary', !armed);

        ui.motionLine.textContent = moving ? 'движение: есть' : 'движение: нет';
        ui.motionLine.classList.toggle('on', moving);
    }

    function renderAway() {
        var away = !!(state.data && state.data.away);
        ui.awayState.textContent = away ? 'режим: уехал' : 'дома';
        ui.awayState.classList.toggle('on', away);
        ui.awayBtn.textContent = away ? 'Вернулся' : 'Уехал';
        ui.awayBtn.classList.toggle('primary', !away);
    }

    function cmdAway(goAway) {
        if (goAway && !window.confirm(
                'Включить режим «Уехал»?\nВключённые комнаты перейдут на защиту +5…+8 °C.')) {
            return;
        }
        if (publishCmd({ cmd: goAway ? 'away' : 'home' })) {
            toast(goAway ? 'Режим «Уехал» включён' : 'С возвращением', 'ok');
        }
    }

    function renderPower() {
        if (!ui.pwrTotal) {
            return;
        }
        var d = state.data;
        var ok = !!(d && d.ok && d.pz);
        ui.pzBadge.textContent = ok ? 'есть' : 'нет';
        ui.pzBadge.classList.toggle('on', ok);
        ui.phaseRows.innerHTML = '';
        if (!ok) {
            ui.pwrTotal.textContent = '—';
            ui.pwrUnit.textContent = '';
            ui.pwrEnergy.textContent = '—';
            return;
        }
        var w = d.pwr;
        if (w >= 1000) {
            ui.pwrTotal.textContent = (w / 1000).toFixed(2);
            ui.pwrUnit.textContent = 'кВт';
        } else {
            ui.pwrTotal.textContent = String(Math.round(w));
            ui.pwrUnit.textContent = 'Вт';
        }
        ui.pwrEnergy.textContent = (d.kwh / 10).toFixed(1);
        [['A', d.ua, d.ia, d.pa],
         ['B', d.ub, d.ib, d.pb],
         ['C', d.uc, d.ic, d.pc]].forEach(function (p) {
            var tr = document.createElement('tr');
            var th = document.createElement('th');
            th.textContent = p[0];
            tr.appendChild(th);
            [(p[1] / 10).toFixed(1), (p[2] / 100).toFixed(2),
             String(Math.round(p[3]))].forEach(function (txt) {
                var td = document.createElement('td');
                td.textContent = txt;
                tr.appendChild(td);
            });
            ui.phaseRows.appendChild(tr);
        });
    }

    function cmdGuard(arm) {
        if (publishCmd({ cmd: arm ? 'arm' : 'disarm' })) {
            toast(arm ? 'Команда: на охрану' : 'Команда: снять с охраны', 'ok');
        }
    }

    function renderAlarmLog() {
        ui.alarmLog.innerHTML = '';
        if (!state.alarmLog.length) {
            ui.alarmLog.appendChild(el('li', null, 'пока пусто'));
            return;
        }
        state.alarmLog.slice(0, 20).forEach(function (item) {
            var li = el('li');
            li.appendChild(el('time', null, L.formatClock(item.at)));
            li.appendChild(el('span', item.kind === 'ok' ? 'ok' : 'bad', item.text));
            ui.alarmLog.appendChild(li);
        });
    }

    function updateChannelInfo() {
        ui.kvBroker.textContent = demo.active
            ? 'демо-режим (брокер не используется)'
            : (state.cfg.url || '—');
        ui.kvTopics.textContent = state.topics
            ? state.topics.state.replace(/\/state$/, '') + '/…'
            : '—';
        ui.kvState.textContent = state.lastStateAt
            ? L.formatAge(Date.now() - state.lastStateAt)
            : 'нет данных';
        ui.kvAlarm.textContent = !state.alarmKnown
            ? 'топик не получен'
            : state.alarmAt ? L.formatAge(Date.now() - state.alarmAt) : '—';

        ui.kvBeat.textContent = state.periodMs
            ? 'между сообщениями ' + Math.max(1, Math.round(state.periodMs / 1000)) + ' с'
            : 'ждём второе сообщение';

        if (state.data && state.data.man === null) {
            ui.fwHint.textContent = 'Прошивка без поля man: «включено/выключено» показано по реле. Обновите до v45 для полной картины.';
        } else {
            ui.fwHint.textContent = '';
        }
        ui.updatedChip.textContent = state.lastStateAt
            ? L.formatAge(Date.now() - state.lastStateAt)
            : 'нет данных';
        ui.updatedChip.classList.toggle('alarm', state.lastStateAt > 0 && (Date.now() - state.lastStateAt) > STALE_MS);
    }

    /* ---------- график ---------- */

    function visibleSeries() {
        var series = [];
        for (var i = 0; i < L.ROOM_NAMES.length; i++) {
            if (!state.visible[i]) { continue; }
            series.push({ index: i, color: L.ROOM_COLORS[i], points: state.history.rooms[i] });
        }
        return series;
    }

    function renderLegend() {
        if (ui.legend.childElementCount === L.ROOM_NAMES.length) {
            for (var i = 0; i < L.ROOM_NAMES.length; i++) {
                ui.legend.children[i].classList.toggle('on', state.visible[i]);
            }
            return;
        }
        ui.legend.innerHTML = '';
        for (var j = 0; j < L.ROOM_NAMES.length; j++) {
            (function (index) {
                var b = el('button');
                b.type = 'button';
                var dot = el('span', 'dot');
                dot.style.background = L.ROOM_COLORS[index];
                b.appendChild(dot);
                b.appendChild(el('span', null, L.ROOM_NAMES[index]));
                b.classList.toggle('on', state.visible[index]);
                b.addEventListener('click', function () {
                    state.visible[index] = !state.visible[index];
                    renderLegend();
                    drawChart();
                });
                ui.legend.appendChild(b);
            })(j);
        }
    }

    function scheduleChart() {
        if (state.chartRaf) { return; }
        state.chartRaf = requestAnimationFrame(function () {
            state.chartRaf = 0;
            drawChart();
        });
    }

    function drawChart() {
        var canvas = ui.chart;
        var wrap = canvas.parentElement;
        var cssW = wrap.clientWidth;
        var cssH = wrap.clientHeight;
        if (cssW < 10 || cssH < 10) { return; }

        var dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
            canvas.width = Math.round(cssW * dpr);
            canvas.height = Math.round(cssH * dpr);
        }
        var ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);

        var padL = 44, padR = 12, padT = 12, padB = 26;
        var plotW = cssW - padL - padR;
        var plotH = cssH - padT - padB;
        if (plotW <= 10 || plotH <= 10) { return; }

        var now = Date.now();
        var series = visibleSeries();
        var geo = L.chartGeometry(series, { now: now, windowMs: state.win });
        var yMin = geo.yMin, yMax = geo.yMax;

        function xOf(ts) { return padL + (ts - geo.from) / (geo.to - geo.from) * plotW; }
        function yOf(v) { return padT + (yMax - v) / (yMax - yMin) * plotH; }

        /* сетка и подписи Y */
        ctx.font = '12px "Segoe UI", system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        geo.lines.forEach(function (v) {
            var y = yOf(v);
            if (y < padT - 1 || y > padT + plotH + 1) { return; }
            ctx.strokeStyle = 'rgba(255,255,255,0.06)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(padL, Math.round(y) + 0.5);
            ctx.lineTo(padL + plotW, Math.round(y) + 0.5);
            ctx.stroke();
            ctx.fillStyle = '#62748a';
            ctx.textAlign = 'right';
            ctx.fillText(v.toFixed(1) + '°', padL - 8, y);
        });

        /* подписи X */
        var span = geo.to - geo.from;
        var steps = 4;
        ctx.textAlign = 'center';
        ctx.fillStyle = '#62748a';
        for (var s = 0; s <= steps; s++) {
            var ts = geo.from + span * s / steps;
            var x = xOf(ts);
            ctx.fillText(L.formatClock(ts), x, cssH - 10);
        }

        /* линии */
        series.forEach(function (ser) {
            var pts = ser.points.filter(function (p) { return p[0] >= geo.from - 60000; });
            if (pts.length < 2) { return; }
            ctx.strokeStyle = ser.color;
            ctx.lineWidth = 2;
            ctx.lineJoin = 'round';
            ctx.beginPath();
            var started = false;
            for (var i = 0; i < pts.length; i++) {
                var px = xOf(pts[i][0]);
                var py = yOf(pts[i][1] / 10);
                if (!started) {
                    ctx.moveTo(px, py);
                    started = true;
                } else {
                    ctx.lineTo(px, py);
                }
            }
            ctx.stroke();

            var last = pts[pts.length - 1];
            if (last) {
                ctx.fillStyle = ser.color;
                ctx.beginPath();
                ctx.arc(xOf(last[0]), yOf(last[1] / 10), 3, 0, Math.PI * 2);
                ctx.fill();
            }
        });

        /* курсор */
        if (state.hoverX != null) {
            var hx = Math.max(padL, Math.min(padL + plotW, state.hoverX));
            ctx.strokeStyle = 'rgba(255,255,255,0.16)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(Math.round(hx) + 0.5, padT);
            ctx.lineTo(Math.round(hx) + 0.5, padT + plotH);
            ctx.stroke();
            renderTooltip(hx, padL, plotW, geo, series, cssW);
        } else {
            ui.tooltip.classList.add('hidden');
        }
    }

    function renderTooltip(hx, padL, plotW, geo, series, cssW) {
        var t = geo.from + (hx - padL) / plotW * (geo.to - geo.from);
        var rows = [];
        series.forEach(function (ser) {
            var best = null;
            for (var i = 0; i < ser.points.length; i++) {
                var p = ser.points[i];
                if (p[0] > t + 120000) { break; }
                if (p[0] >= geo.from && (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t))) {
                    best = p;
                }
            }
            if (best) {
                rows.push({ color: ser.color, name: L.ROOM_NAMES[ser.index], v: L.formatTemp(best[1]) });
            }
        });
        if (!rows.length) {
            ui.tooltip.classList.add('hidden');
            return;
        }
        ui.tooltip.innerHTML = '';
        ui.tooltip.appendChild(el('div', 't', L.formatClock(t)));
        rows.forEach(function (r) {
            var row = el('div', 'row');
            var dot = el('span', 'dot');
            dot.style.background = r.color;
            row.appendChild(dot);
            row.appendChild(el('span', null, r.name + ': ' + r.v + '°'));
            ui.tooltip.appendChild(row);
        });
        ui.tooltip.classList.remove('hidden');
        var left = Math.min(Math.max(hx, 80), cssW - 80);
        ui.tooltip.style.left = left + 'px';
        ui.tooltip.style.top = '50px';
    }

    /* ---------- настройки ---------- */

    function fillSettings() {
        ui.cfgUrl.value = state.cfg.url;
        ui.cfgUser.value = state.cfg.user;
        ui.cfgPass.value = state.cfg.pass;
        ui.cfgBase.value = state.cfg.base;
        ui.topicHint.textContent = state.topics
            ? '→ ' + state.topics.cmd + ' · ' + state.topics.alarm
            : '';
    }

    function readSettings() {
        state.cfg.url = ui.cfgUrl.value.trim();
        state.cfg.user = ui.cfgUser.value.trim();
        state.cfg.pass = ui.cfgPass.value;
        state.cfg.base = ui.cfgBase.value.trim();
        if (!/^wss?:\/\//i.test(state.cfg.url)) {
            toast('Адрес должен начинаться с wss:// или ws://', 'err');
            ui.cfgUrl.focus();
            return false;
        }
        state.cfg.saved = true;
        saveJSON(LS.cfg, state.cfg);
        state.topics = L.deriveTopics(state.cfg.base);
        fillSettings();
        return true;
    }

    /* ---------- события ---------- */

    function bind() {
        ui.settingsToggle.addEventListener('click', function () {
            var hidden = ui.settings.classList.toggle('hidden');
            ui.settingsToggle.setAttribute('aria-expanded', String(!hidden));
            ui.settingsToggle.classList.toggle('primary', !hidden);
        });

        ui.applyCfg.addEventListener('click', function () {
            if (readSettings()) {
                connect();
            }
        });

        ui.disconnectBtn.addEventListener('click', function () {
            disconnect(false);
        });

        ui.guardBtn.addEventListener('click', function () {
            cmdGuard(!(state.data && state.data.guard));
        });

        if (ui.awayBtn) {
            ui.awayBtn.addEventListener('click', function () {
                cmdAway(!(state.data && state.data.away));
            });
        }

        ui.allOn.addEventListener('click', function () { cmdAll(true); });
        ui.allOff.addEventListener('click', function () { cmdAll(false); });
        ui.rebootBtn.addEventListener('click', cmdReboot);
        ui.otaBtn.addEventListener('click', cmdOta);

        ui.pzReset.addEventListener('click', function () {
            if (!window.confirm('Сбросить счётчик энергии на ноль?')) {
                return;
            }
            if (publishCmd({ cmd: 'pzreset' })) {
                toast('Счётчик сброшен', 'ok');
            }
        });

        ui.rooms.addEventListener('click', function (ev) {
            var btn = ev.target.closest('button[data-act]');
            if (!btn) { return; }
            var card = btn.closest('.room');
            if (!card) { return; }
            var index = Number(card.dataset.i);
            var act = btn.dataset.act;
            if (act === 'toggle') { cmdToggleRoom(index); }
            else if (act === 'inc') { cmdSetPoint(index, 5); }
            else if (act === 'dec') { cmdSetPoint(index, -5); }
        });

        ui.windowSeg.addEventListener('click', function (ev) {
            var btn = ev.target.closest('button[data-win]');
            if (!btn) { return; }
            state.win = Number(btn.dataset.win);
            Array.prototype.forEach.call(ui.windowSeg.children, function (b) {
                b.classList.toggle('on', b === btn);
            });
            scheduleChart();
        });

        ui.chart.addEventListener('mousemove', function (ev) {
            var rect = ui.chart.getBoundingClientRect();
            state.hoverX = ev.clientX - rect.left;
            scheduleChart();
        });
        ui.chart.addEventListener('mouseleave', function () {
            state.hoverX = null;
            ui.tooltip.classList.add('hidden');
            scheduleChart();
        });

        window.addEventListener('resize', scheduleChart);

        window.addEventListener('pagehide', function () {
            if (state.historyDirty) {
                saveJSON(LS.history, state.history);
            }
            disconnect(true);
        });

        document.addEventListener('visibilitychange', function () {
            if (document.hidden && state.historyDirty) {
                saveJSON(LS.history, state.history);
                state.historyDirty = false;
            }
        });
    }

    function tick() {
        updateChannelInfo();
        /* история и «свежесть» графика */
        if (state.historyDirty) {
            state.historyDirty = false;
            saveJSON(LS.history, state.history);
        }
        if (Date.now() - state.lastStateAt > STALE_MS && !state.staleWarned) {
            state.staleWarned = true;
            toast('Нет данных от контроллера дольше ' + Math.round(STALE_MS / 60000) + ' мин', 'err');
        }
    }

    /* ---------- старт ---------- */

    function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) {
            return;
        }
        if (!/^https?:$/.test(location.protocol)) {
            return;   /* с file:// service worker недоступен */
        }
        window.addEventListener('load', function () {
            navigator.serviceWorker.register('sw.js').catch(function () {
                /* без service worker клиент работает так же, просто без офлайна */
            });
        });
    }

    function init() {
        ui = {
            logo: document.querySelector('.logo'),
            connText: $('connText'),
            updatedChip: $('updatedChip'),
            alarmChip: $('alarmChip'),
            allOn: $('allOn'),
            allOff: $('allOff'),
            settingsToggle: $('settingsToggle'),
            settings: $('settings'),
            cfgUrl: $('cfgUrl'),
            cfgUser: $('cfgUser'),
            cfgPass: $('cfgPass'),
            cfgBase: $('cfgBase'),
            applyCfg: $('applyCfg'),
            disconnectBtn: $('disconnectBtn'),
            topicHint: $('topicHint'),
            rooms: $('rooms'),
            roomCards: [],
            alarmCard: $('alarmCard'),
            alarmCount: $('alarmCount'),
            alarmNow: $('alarmNow'),
            guardState: $('guardState'),
            guardBtn: $('guardBtn'),
            awayState: $('awayState'),
            awayBtn: $('awayBtn'),
            motionLine: $('motionLine'),
            alarmLog: $('alarmLog'),
            kvBroker: $('kvBroker'),
            kvTopics: $('kvTopics'),
            kvState: $('kvState'),
            kvAlarm: $('kvAlarm'),
            kvBeat: $('kvBeat'),
            fwHint: $('fwHint'),
            rebootBtn: $('rebootBtn'),
            otaBtn: $('otaBtn'),
            pzBadge: $('pzBadge'),
            pwrTotal: $('pwrTotal'),
            pwrUnit: $('pwrUnit'),
            pwrEnergy: $('pwrEnergy'),
            phaseRows: $('phaseRows'),
            pzReset: $('pzReset'),
            legend: $('legend'),
            chart: $('chart'),
            tooltip: $('tooltip'),
            windowSeg: $('windowSeg'),
            toast: $('toast')
        };

        var savedCfg = loadJSON(LS.cfg, null);
        if (savedCfg && typeof savedCfg === 'object') {
            state.cfg = Object.assign({}, DEFAULTS, savedCfg);
        }
        state.topics = L.deriveTopics(state.cfg.base);

        var savedHist = loadJSON(LS.history, null);
        if (savedHist && Array.isArray(savedHist.rooms)) {
            state.history = L.historyTrim(savedHist, Date.now(), HISTORY_WINDOW_MS, HISTORY_MAX_POINTS);
        }
        var savedLog = loadJSON(LS.alarmLog, null);
        if (Array.isArray(savedLog)) {
            state.alarmLog = savedLog.slice(0, ALARM_LOG_MAX);
        }

        buildRooms();
        fillSettings();
        bind();
        updateRooms();
        renderAlarms();
        renderGuard();
        renderAway();
        renderPower();
        renderHeader();
        updateChannelInfo();
        renderLegend();

        setInterval(tick, 1000);
        setTimeout(scheduleChart, 30);
        registerServiceWorker();

        var isDemo = /[?&]demo(=1)?(&|$)/.test(location.search) || location.hash === '#demo';
        if (isDemo) {
            demoStart();
            return;
        }

        if (state.cfg.saved && state.cfg.pass) {
            connect();
        } else {
            setConn('idle', 'не подключено · откройте «Настройки»');
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
