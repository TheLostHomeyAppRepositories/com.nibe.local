/* Shared pairing/Repair navigation. Sections stay mounted so Back preserves drafts. */
/* global Homey */
/* eslint-disable no-unused-vars */
// Pair and Repair share the same disclosure. Leave the checkbox and its label
// independent so viewing the available features never changes a selection.
function nibeDisclosure(name, id, details, onOpen) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'expand hy-nostyle';
    button.setAttribute('aria-label', name);
    button.setAttribute('aria-controls', id);
    button.setAttribute('aria-expanded', 'false');
    details.id = id;
    details.hidden = true;
    button.onclick = function () {
        details.hidden = !details.hidden;
        button.setAttribute('aria-expanded', String(!details.hidden));
        if (!details.hidden && onOpen) onOpen();
    };
    return button;
}

// Inline masks follow the Homey theme. test/icons.test.ts checks them against both drivers.
function nibeIcon(role) {
    var artwork = {
        "main": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M10 8V4a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 22 4v16a1.5 1.5 0 0 1-1.5 1.5H16M14 6.5h4\"/><rect x=\"1.7\" y=\"10.9\" width=\"11.6\" height=\"10.6\" rx=\"1.5\"/><circle cx=\"7.5\" cy=\"16.2\" r=\"2.5\" stroke-width=\"1.65\"/></svg>",
        "heating": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M9.3 13.3V5a2.7 2.7 0 0 1 5.4 0v8.3a4.8 4.8 0 1 1-5.4 0Z\"/><path d=\"M12 9.8v7.5\" stroke-width=\"2\"/><circle cx=\"12\" cy=\"17.3\" r=\"2.45\" stroke=\"none\" fill=\"currentColor\"/></svg>",
        "hotwater": "<svg viewBox=\"0 0 100 100\" xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M50 10 C66 38 71 50 71 57 A21 21 0 0 1 29 57 C29 50 34 38 50 10 Z\" fill=\"currentColor\"/><path d=\"M22 86 c9-8 19-8 28 0 s19 8 28 0\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"5\" stroke-linecap=\"round\"/></svg>",
        "pool": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M6.5 14V5a2.5 2.5 0 0 1 5 0M14 14V5a2.5 2.5 0 0 1 5 0M6.5 8H14m-7.5 3.8H14M2 16q2.5-2 5 0t5 0 5 0 5 0M2 20.5q2.5-2 5 0t5 0 5 0 5 0\"/></svg>",
        "cooling": "<svg viewBox=\"0 0 100 100\" xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M28 34 a8 8 0 0 1 16 0 v30 a14 14 0 1 1 -16 0 Z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"5\" stroke-linejoin=\"round\"/><circle cx=\"36\" cy=\"76\" r=\"9.5\" fill=\"currentColor\"/><rect x=\"32\" y=\"62\" width=\"8\" height=\"14\" fill=\"currentColor\"/><g stroke=\"currentColor\" stroke-width=\"4.5\" stroke-linecap=\"round\"><line x1=\"72\" y1=\"18\" x2=\"72\" y2=\"50\"/><line x1=\"58\" y1=\"26\" x2=\"86\" y2=\"42\"/><line x1=\"86\" y1=\"26\" x2=\"58\" y2=\"42\"/></g></svg>",
        "solar": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"4.65\"/><path d=\"M12 2v2.55M12 19.45V22M2 12h2.55M19.45 12H22M4.93 4.93l1.8 1.8M17.27 17.27l1.8 1.8M4.93 19.07l1.8-1.8M17.27 6.73l1.8-1.8\"/></svg>"
    };
    var span = document.createElement('span');
    span.className = 'role-icon';
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = Object.prototype.hasOwnProperty.call(artwork, role) ? artwork[role] : '';
    return span;
}

function NibeSetup(options) {
    var api = this;
    var t = function (key) { return Homey.__('pair.setup.' + key); };
    var originalTitle = Homey.__(options.mode === 'pair' ? 'pair.devices.title' : 'pair.features.title');
    var originalIntro = options.intro || Homey.__(options.mode === 'pair' ? 'pair.devices.intro' : 'pair.features.intro');
    var view = document.getElementById(options.mode === 'pair' ? 'nibe-pair-setup' : 'nibe-repair-setup');
    var form = view.querySelector('form');
    var navigation = el('nav', undefined, 'setup-navigation ap-navigation'); navigation.hidden = true;
    // Back goes in Homey's title row (#hy-header, part of this page), mirroring the close X that
    // Homey draws above the page. Without that header (a browser preview) it leads the intro.
    function placeNavigation() {
        var header = document.getElementById('hy-header');
        if (header && navigation.parentNode !== header) {
            header.appendChild(navigation); navigation.classList.add('in-header');
            // Homey sets the title after us, and Back comes and goes: fit again on either.
            new MutationObserver(fitHeader).observe(header, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden']});
            window.addEventListener('resize', fitHeader);
        }
        else if (!header && !navigation.parentNode) view.querySelector('.pair-hero').before(navigation);
    }
    placeNavigation();
    // Shared progress indicator, hidden by every new screen.
    var shell = document.createElement('div');
    shell.className = 'setup-shell';
    shell.hidden = true;
    form.appendChild(shell);
    var parking = document.createElement('div'); parking.hidden = true; form.appendChild(parking);
    var sections = [];
    var ready = {};
    var config = options.indoorSensors || null;
    var useHomey = !!config && config.state !== 'read';
    var selected = (config && config.sensors || []).slice();
    var inventory = [];
    var validated = false;
    var reviewedTemperature;
    function degrees(value) {
        return typeof value === 'number' ? localNumber(value) + ' °C' : '—';
    }
    var heating;
    var active = config && config.state === 'active';
    var activeMessage = 'active_note';
    var error;
    var generation = 0;
    var discardPending = false;
    form.onsubmit = function (e) { e.preventDefault(); };
    function el(tag, text, cls) {
        var node = document.createElement(tag);
        if (text !== undefined) node.textContent = text;
        if (cls) node.className = cls;
        return node;
    }
    /** A text action ("Undo"): not one of Homey's full-size buttons. */
    function smallAction(text, fn) {
        var b = el('button', text, 'setup-small-action hy-nostyle'); b.type = 'button'; b.onclick = function () { fn(); }; return b;
    }
    function button(text, fn, primary) {
        var b = el('button', text, primary ? 'homey-button-primary-full' : 'homey-button-secondary');
        b.type = 'button'; b.onclick = function () { fn(); }; return b;
    }
    // ---- What every setup screen is built from: cards of rows, a quiet caption over a card and a
    // note under it. The screen's name is Homey's own title, so no screen repeats it.
    function card() {
        var node = el('div', undefined, 'setup-card');
        Array.from(arguments).forEach(function (row) { if (row) node.appendChild(row); });
        return node;
    }
    function caption(text) { return el('h3', text, 'setup-caption'); }
    function footnote(text) { return el('p', text, 'setup-foot'); }
    function rowText(title, detail) {
        var copy = el('span', undefined, 'setup-row-text');
        copy.appendChild(el('span', title, 'setup-row-title'));
        if (detail) copy.appendChild(el('span', detail, 'setup-row-detail'));
        return copy;
    }
    /** A row that opens its own screen. */
    function navRow(title, go) {
        var row = el('button', undefined, 'setup-row is-nav is-link hy-nostyle'); row.type = 'button';
        row.onclick = function () { go(); };
        row.append(rowText(title), el('span', undefined, 'setup-row-value'));
        return row;
    }
    /** A value to read, nothing to open. */
    function factRow(title, value, detail) {
        var row = el('div', undefined, 'setup-row');
        row.append(rowText(title, detail), el('span', value || '', 'setup-row-value'));
        return row;
    }
    /** One choice (`radio`) or a switch of its own (`checkbox`). `o`: title, detail, value, checked, disabled. */
    function pickRow(type, name, o, onchange) {
        var row = el('label', undefined, 'setup-row is-pick' + (o.disabled ? ' is-disabled' : ''));
        var input = document.createElement('input'); input.type = type; input.name = name;
        if (o.id !== undefined) input.value = o.id;
        input.checked = !!o.checked; input.disabled = !!o.disabled;
        input.onchange = function () { onchange(type === 'radio' ? o.id : input.checked); };
        row.append(input, rowText(o.title, o.detail), el('span', o.value || '', 'setup-row-value'));
        return row;
    }
    function heading(title, intro) {
        // Homey's translation pass can run again after navigation. These are now dynamic.
        view.querySelector('.pair-hero-title').removeAttribute('data-i18n');
        view.querySelector('.pair-hero-sub').removeAttribute('data-i18n');
        Homey.setTitle(title);
        var target = view.querySelector('.pair-hero');
        target.tabIndex = -1;
        target.setAttribute('role', 'heading');
        target.setAttribute('aria-level', '1');
        target.setAttribute('aria-label', title);
        target.focus({preventScroll: true});
        view.scrollIntoView?.({block: 'start'});
        view.querySelector('.pair-hero-title').textContent = title;
        view.querySelector('.pair-hero-sub').textContent = intro || '';
    }
    function clear(title, intro) {
        generation++;
        navigation.inert = shell.inert = false;
        sections.forEach(function (s) { if (s.sources) parking.appendChild(s.sources); if (s.zones) parking.appendChild(s.zones); if (s.content) parking.appendChild(s.content); });
        if (options.consent) parking.appendChild(options.consent);
        placeNavigation(); navigation.replaceChildren(); navigation.hidden = false;
        shell.replaceChildren();
        shell.inert = false;
        shell.hidden = false;
        Array.from(form.children).forEach(function (n) { if (n !== shell) n.hidden = true; });
        view.querySelector('.pair-hero').classList.remove('setup-source-hero');
        view.querySelector('.pair-hero').classList.add('setup-hero');
        heading(title, intro);
        var hero = view.querySelector('.pair-hero');
        hero.tabIndex = -1;
        hero.focus({preventScroll: true});
        for (var node = hero.parentElement; node; node = node.parentElement) node.scrollTop = 0;
        error = el('p', '', 'setup-error'); error.setAttribute('role', 'alert'); shell.appendChild(error);
    }
    /** Which screen is open, for the anonymous usage data (lib/setup-run.ts has the names). */
    function viewed(screen, role) { Homey.emit('setup_screen', {screen: screen, role: role}, function () {}); }
    function fail(err) { error.textContent = err && err.message || String(err); }
    function emit(event, data) {
        return new Promise(function (resolve, reject) {
            var timeout = setTimeout(function () { reject(new Error(t('request_timeout'))); }, event === 'activate_indoor' ? 45000 : 20000);
            Homey.emit(event, data || {}, function (err, result) {
                clearTimeout(timeout); if (err) reject(err); else resolve(result);
            });
        });
    }
    function busy(b, job) {
        // Leave the form values enabled for selection serialization. Re-enabling all controls
        // after a read can also undo validation (e.g. a picker with no sensors selected).
        var previous = navigation.querySelector('button');
        if (previous) previous.disabled = true;
        b.disabled = true;
        shell.inert = true;
        var caption = b.textContent; var message = error;
        var old = generation;
        navigation.inert = shell.inert = true;
        b.textContent = t('checking'); message.textContent = '';
        return job().catch(function (err) {
            message.textContent = err && err.message || String(err);
            if (b.isConnected) { b.before(message); message.scrollIntoView?.({block: 'nearest'}); }
        }).finally(function () {
            if (previous) previous.disabled = false;
            if (generation === old) navigation.inert = shell.inert = false;
            b.disabled = false; b.textContent = b.dataset.caption || caption;
        });
    }
    function back(fn) {
        // "‹ Back" in Homey's title row (the label is CSS, from aria-label). Not Homey's button
        // class: its secondary style greyed the control out on the Homey.
        var b = el('button', undefined, 'setup-back hy-nostyle'); b.type = 'button'; b.onclick = function () { fn(); };
        b.setAttribute('aria-label', t('back')); b.title = t('back');
        b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5 8 12l6.5 6.5"/></svg>';
        navigation.appendChild(b);
        fitHeader();
    }
    // The title stays centred and clear of Back on both sides. When it would not fit beside
    // "‹ Back", Back keeps only its chevron, as on the iPhone; a title still too long shortens.
    function fitHeader() {
        var header = navigation.parentNode;
        var h1 = header && header.querySelector && header.querySelector('.homey-title');
        var span = document.getElementById('hy-header-title');
        if (!navigation.classList.contains('in-header') || !h1 || !span) return;
        navigation.classList.remove('is-short');
        for (var pass = 0; pass < 2; pass++) {
            var side = navigation.hidden || !navigation.firstChild ? '' : (navigation.offsetLeft + navigation.offsetWidth + 8) + 'px';
            h1.style.setProperty('padding-left', side, side ? 'important' : '');
            h1.style.setProperty('padding-right', side, side ? 'important' : '');
            if (!side || span.scrollWidth <= span.clientWidth || pass) break;
            navigation.classList.add('is-short');
        }
    }
    function draft() { return {sensors: selected.slice(), state: 'pending'}; }
    function key(s) { return s.deviceId + ':' + s.capabilityId; }
    /** The heat pump's own sensor, or Homey sensors sent to it as BT50. */
    function temperature() {
        clear(t('indoor_row'), '');
        viewed('heating_indoor', 'heating');
        indoorChoice(function (homey) {
            if (!homey && active) { handover(); return; }
            if (!homey) validated = false;
            useHomey = homey;
            discardPending = !homey && config?.state === 'pending' && options.mode === 'repair';
            temperature();
        });
        if (active) shell.appendChild(footnote(t(activeMessage)));
        if (discardPending) shell.appendChild(el('p', t('discard_pending'), 'setup-notice warning'));
        if (useHomey && !active && options.mode === 'pair') shell.appendChild(footnote(t('pending_hint')));
        if (options.mode === 'repair' && config) {
            var readings = shell.appendChild(el('div'));
            emit('indoor_status').then(function (status) {
                if (active && status.state) activeMessage = status.state === 'active' ? 'active_note' : 'retry_feed';
                readings.append(caption(t('on_pump')), card(
                    factRow('BT50', degrees(status.measured)),
                    // Register 116 describes climate system 1, independent of the thermostat zone.
                    status.zone != null && factRow(t('system_one_average'), degrees(status.zone))));
                if (activeMessage === 'retry_feed') readings.appendChild(footnote(t(activeMessage)));
                if (status.message) readings.appendChild(footnote(status.message));
            }).catch(function (err) { readings.appendChild(footnote(err.message || String(err))); });
        }
        if (config?.state === 'pending' && useHomey && options.mode === 'repair') {
            shell.appendChild(footnote(t('pending_note')));
            shell.appendChild(button(t('keep_pending'), function () {
                selected = config.sensors.slice();
                validated = true;
                finish(heating);
            }));
        }
        var go = button(!useHomey || options.mode === 'pair' ? t('save_section') : t('next'), function () {
            if (!useHomey) { finish(heating); return; }
            if (feedKept()) { validated = true; finish(heating); return; }
            busy(go, async function () {
                await checkSensors(selected);
                if (options.mode === 'pair') finish(heating); else prepare();
            });
        }, true);
        go.disabled = useHomey && !selected.length;
        shell.appendChild(go);
        back(heating.zones ? zones : returnToTasks);
    }
    /** The sensors already sent to the heat pump, unchanged: nothing to start again. */
    function feedKept() {
        return !!active && !!config && selected.length === config.sensors.length && selected.every(function (s) {
            return config.sensors.some(function (r) { return key(s) === key(r); });
        });
    }
    async function checkSensors(sensors) {
        var result = await emit('validate_indoor_sensors', {sensors: sensors.slice(), state: 'pending'});
        selected = sensors.slice(); validated = true; reviewedTemperature = result.value;
    }
    function readable(s) { return !!s && s.available && typeof s.value === 'number' && s.value >= 5 && s.value <= 40; }
    function notReadable(s) { return t(s.available && typeof s.value === 'number' ? 'outside_range' : 'unavailable'); }
    function sensorOf(ref) { return inventory.find(function (s) { return key(s) === key(ref); }); }
    function roomOf(s) { return s && s.room ? s.room.split(' / ').slice(-1)[0] : ''; }
    /** Homey sensors or the heat pump's own, and what the choice reads. */
    function indoorChoice(pick) {
        var own = pickRow('radio', 'temperature-mode', {id: 'homey', title: t('homey'), detail: t('homey_average'), checked: useHomey}, function () { pick(true); });
        var native = pickRow('radio', 'temperature-mode', {id: 'nibe', title: t('nibe'), checked: !useHomey}, function () { pick(false); });
        shell.appendChild(card(own, native));
        heating.sources.hidden = useHomey;
        heating.sources.classList.add('setup-native-detail');
        var prompt = heating.sources.querySelector('.register-sources > .register-desc');
        if (prompt && heating.sources.querySelector('input[data-source]')) prompt.textContent = t('nibe');
        shell.appendChild(heating.sources);
        if (!useHomey) return;
        var list = card();
        shell.append(caption(t('selected_sensors')), list);
        function draw() {
            list.replaceChildren();
            selected.forEach(function (ref) {
                var s = sensorOf(ref);
                if (s) list.appendChild(factRow(s.name, readable(s) ? degrees(s.value) : notReadable(s)));
                else list.appendChild(factRow(inventory.length ? t('missing') : t('checking')));
            });
            list.appendChild(navRow(t('choose_sensors'), picker));
            var values = selected.map(sensorOf);
            if (values.length && values.every(readable)) own.lastChild.textContent =
                degrees(Math.round(values.reduce(function (sum, s) { return sum + s.value; }, 0) / values.length * 10) / 10);
        }
        draw();
        if (selected.length) loadSensors().then(function () { if (list.isConnected) draw(); })
            .catch(function (err) { if (list.isConnected) fail(err); });
    }
    async function loadSensors() { inventory = await emit('get_indoor_sensors') || []; }
    // Which zone the thermostat sets: its own step, before the temperature source, and only on a
    // pump with two or more zones. Continue stays disabled until a zone is picked.
    function zones() {
        clear(t('zone_row'), '');
        viewed('heating_zone', 'heating');
        shell.append(heating.zones, footnote(t('thermostat_zone_intro')));
        var next = button(t('next'), temperature, true);
        var update = function () { next.disabled = !heating.zones.querySelector('input:checked'); };
        heating.zones.onchange = update; update();
        shell.appendChild(next);
        back(returnToTasks);
    }
    function zoneLabel() {
        var picked = heating && heating.zones && heating.zones.querySelector('input:checked');
        return picked ? picked.dataset.label : null;
    }
    /** Homey's temperature sensors with checkboxes. Those selected when it opens come first, and no
     *  row moves while ticking. Only Done keeps the choice. */
    function picker() {
        clear(t('choose_sensors'), '');
        viewed('heating_sensors', 'heating');
        var chosen = selected.slice(), first = selected.slice();
        var has = function (refs, s) { return refs.some(function (r) { return key(r) === key(s); }); };
        var search = document.createElement('input'); search.type = 'search'; search.placeholder = t('search');
        search.setAttribute('aria-label', t('search')); search.className = 'setup-search';
        var results = el('div'); results.setAttribute('aria-live', 'polite');
        var done = button(t('done'), function () { busy(done, async function () {
            await checkSensors(chosen); temperature();
        }); }, true);
        function normalized(text) { return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
        function sync() {
            done.disabled = !chosen.length;
            results.querySelectorAll('input').forEach(function (i) {
                i.disabled = !i.checked && (i.dataset.off === '1' || chosen.length >= 30);
                i.closest('.setup-row').classList.toggle('is-disabled', i.disabled);
            });
        }
        function row(s, ref) {
            var ok = readable(s);
            var node = pickRow('checkbox', 'indoor-sensor', {title: s ? s.name : t('missing'), detail: roomOf(s),
                checked: has(chosen, ref), value: ok ? degrees(s.value) : s ? notReadable(s) : ''},
                function (on) {
                    chosen = chosen.filter(function (r) { return key(r) !== key(ref); });
                    if (on) chosen.push({deviceId: ref.deviceId, capabilityId: ref.capabilityId});
                    sync();
                });
            node.querySelector('input').dataset.off = ok ? '' : '1';
            return node;
        }
        function draw() {
            var query = normalized(search.value.trim());
            var matches = function (s) { return !query || normalized([s.name, s.room, s.app].join(' ')).includes(query); };
            var top = first.filter(function (r) { var s = sensorOf(r); return s ? matches(s) : !query; });
            var rest = inventory.filter(function (s) { return !has(first, s) && matches(s); });
            results.replaceChildren();
            if (top.length) results.append(caption(t('selected')), card.apply(null, top.map(function (r) { return row(sensorOf(r), r); })));
            if (rest.length) {
                if (top.length) results.appendChild(caption(t('other_sensors')));
                results.appendChild(card.apply(null, rest.map(function (s) { return row(s, s); })));
            }
            if (!top.length && !rest.length) results.appendChild(footnote(t('no_sensors')));
            sync();
        }
        search.oninput = draw;
        shell.append(search, results, done); back(temperature);
        done.disabled = true;
        function load() {
            results.replaceChildren(footnote(t('checking')));
            loadSensors().then(function () { if (results.isConnected) draw(); }).catch(function (err) {
                if (!results.isConnected) return;
                fail(err);
                results.replaceChildren(smallAction(t('refresh'), function () { error.textContent = ''; load(); }));
            });
        }
        load();
    }
    function prepare() {
        clear(t('setup_pump'), '');
        viewed('heating_check', 'heating');
        var steps = el('ul', undefined, 'setup-card setup-checklist');
        steps.append(checkRow(null, t('enable_title'), t('enable_detail')), checkRow(null, t('zone_title'), t('zone_detail')),
            checkRow(null, t('control_title'), t('control_detail')));
        var verify;
        var recovery = el('details', undefined, 'setup-recovery');
        recovery.append(el('summary', t('if_readings_stop')), el('p', t('feed_recovery')));
        shell.append(caption(t('on_pump')), steps,
            card(pickRow('checkbox', 'zone-confirm', {title: t('zone_confirm')}, function (on) { verify.disabled = !on; })),
            footnote(t('feed_short')), recovery);
        var feedStatus = el('div', '', 'setup-feed-status'); feedStatus.setAttribute('aria-live', 'polite');
        shell.appendChild(feedStatus);
        verify = button(t('start_updates'), function () { busy(verify, async function () {
            feedStatus.replaceChildren();
            var result;
            try { result = await emit('activate_indoor', draft()); } catch (err) {
                var status = await emit('indoor_status').catch(function () { return null; });
                if (!status) {
                    feedStatus.textContent = t('unknown_state');
                } else if (status.config?.state === 'active') {
                    active = true;
                    config = status.config;
                    var same = selected.length === config.sensors.length && selected.every(function (s) {
                        return config.sensors.some(function (r) { return key(s) === key(r); });
                    });
                    activeMessage = status.state === 'active' ? 'active_note' : 'retry_feed';
                    feedStatus.textContent = same ? t(activeMessage) : t('previous_feed');
                    if (same) {
                        // The saved feed owns retries. Continue to review without
                        // resending the activation or claiming confirmed delivery.
                        verify.dataset.caption = t('next');
                        verify.onclick = function () { finish(heating); };
                    }
                } else {
                    config = status.config;
                    active = false;
                    throw err;
                }
                var details = el('details');
                details.append(el('summary', t('details')), el('div', err.message || String(err)));
                feedStatus.appendChild(details);
                feedStatus.scrollIntoView?.({block: 'nearest'});
                return;
            }
            activeMessage = 'active_note';
            active = true; config = draft(); config.state = 'active';
            clear(t('heating'), '');
            viewed('heating_checked', 'heating');
            var success = el('section', undefined, 'setup-success'); success.setAttribute('role', 'status');
            var check = el('div', '', 'setup-success-check'); check.setAttribute('aria-hidden', 'true');
            success.append(check, el('h2', t('success_title')), el('p', t('success_description')));
            var reading = el('div', undefined, 'setup-success-reading');
            reading.append(el('strong', degrees(result.measured)), el('span', t('success_received')));
            success.appendChild(reading);
            success.appendChild(el('p', selected.length === 1 ? t('success_one') : selected.length + ' ' + t('success_many'), 'setup-success-sensors'));
            shell.appendChild(success);
            shell.appendChild(button(t('next'), function () { finish(heating); }, true));
            navigation.hidden = true;
        }); }, true);
        verify.disabled = true;
        shell.appendChild(verify); back(temperature);
    }
    function handover() {
        clear(t('return_nibe'), t('handover_hint'));
        viewed('heating_handover', 'heating');
        var stop = button(t('verify'), function () { busy(stop, async function () {
            await emit('deactivate_indoor'); active = false; config = null; useHomey = false;
            var previous = heating.sources.querySelector('input[data-source][value="' + (options.indoorNativeAddress || 116) + '"]');
            if (!previous) {
                previous = document.createElement('input'); previous.type = 'radio'; previous.hidden = true;
                previous.name = 'source:measure_temperature'; previous.dataset.source = 'measure_temperature';
                previous.value = String(options.indoorNativeAddress || 116); heating.sources.appendChild(previous);
            }
            heating.sources.querySelectorAll('input[data-source]').forEach(function (r) { r.checked = r === previous; });
            temperature();
        }); }, true);
        var pause = button(t('pause_offline'), function () { busy(pause, async function () {
            await emit('pause_indoor');
            active = false;
            config.state = 'pending';
            Homey.done();
        }); });
        var hint = el('p', t('pause_hint'));
        stop.disabled = pause.disabled = true;
        pause.hidden = hint.hidden = true;
        shell.append(card(pickRow('checkbox', 'handover-confirm', {title: t('handover_confirm')},
            function (on) { stop.disabled = pause.disabled = !on; })), stop, hint, pause);
        emit('indoor_status').then(function (status) {
            stop.hidden = status.online === false;
            pause.hidden = hint.hidden = !stop.hidden;
        }).catch(fail);
        back(temperature);
    }
    function localNumber(v) { return String(Number(v.toFixed(2))).replace('.', t('decimal')); }
    function count(v) {
        try { return new Intl.NumberFormat(document.documentElement.lang || undefined).format(v); } catch (e) { return String(v); }
    }
    function checkRow(ok, title, detail, action) {
        var row = el('li', undefined, 'setup-check ' + (ok === true ? 'is-ok' : ok === false ? 'is-blocking' : 'is-info'));
        row.appendChild(el('span', ok === true ? '✓' : ok === false ? '!' : '·', 'setup-check-mark'));
        var copy = el('div'); copy.appendChild(el('strong', title));
        if (detail) copy.appendChild(el('p', detail));
        if (action) {
            action.setAttribute('aria-label', action.textContent + ' · ' + title);
            copy.appendChild(action);
        }
        row.appendChild(copy); return row;
    }
    /** A tank by its short name and size: "VPB 200 · 175 L". Null when none is picked. */
    function tankText(content) {
        var id = content.querySelector('select').value, litres = content.querySelector('.tank-litres').value;
        if (id === 'custom') return litres ? litres + ' L' : null;
        var tank = content.config.tanks.find(function (x) { return x.id === id; });
        return tank ? tankName(tank)[0].split(' / ')[0] + ' · ' + tank.litres + ' L' : null;
    }
    /** The catalogue's "NIBE VPBS 300 (solar)" as a name and what it says in brackets. */
    function tankName(tank) {
        var parts = /^(?:NIBE )?(.*?)(?: \((.*)\))?$/.exec(tank.name);
        return [parts[1], parts[2] ? parts[2].charAt(0).toUpperCase() + parts[2].slice(1) : ''];
    }
    /** The tanks as rows. The choice itself lives in the section's own block (tank.js), which the
     *  views read. */
    function tankRows(content, changed) {
        var select = content.querySelector('select'), litres = content.querySelector('.tank-litres'), limits = content.config;
        function row(id, title, detail, value) {
            return pickRow('radio', 'tank', {id: id, title: title, detail: detail, value: value, checked: select.value === id}, pick);
        }
        function pick(id) {
            select.value = id; select.onchange();
            size.hidden = id !== 'custom';
            changed();
        }
        var field = document.createElement('input'); field.type = 'number'; field.className = 'setup-row-field'; field.step = '1';
        field.min = limits.minLitres; field.max = limits.maxLitres; field.value = litres.value; field.required = true;
        field.setAttribute('aria-label', Homey.__('pair.tank.litres'));
        field.oninput = function () { litres.value = field.value; litres.oninput(); changed(); };
        var size = el('div', undefined, 'setup-row');
        size.append(rowText(Homey.__('pair.tank.litres')), field, el('span', 'L', 'setup-row-value'));
        size.hidden = select.value !== 'custom';
        var rows = limits.tanks.map(function (tank) {
            var name = tankName(tank);
            return row(tank.id, name[0], name[1], tank.litres + ' L');
        });
        rows.push(row('custom', Homey.__('pair.tank.custom'), t('tank_range').replace('__min__', count(limits.minLitres)).replace('__max__', count(limits.maxLitres))), size);
        shell.append(card.apply(null, rows),
            card(row('none', Homey.__('pair.tank.auto'))));
    }
    /** What Back on the tank screen puts back. */
    function keepTank(content) {
        var select = content.querySelector('select'), litres = content.querySelector('.tank-litres');
        var was = [select.value, litres.value];
        return function () { select.value = was[0]; litres.value = was[1]; select.onchange(); };
    }
    function selectedHeating() {
        return sections.find(function (s) { return s.role === 'heating'; });
    }
    function state(s) {
        if (s.content) return JSON.stringify(tankValue(s.content.dataset.tank));
        var sources = [s.zones, s.sources].map(function (node) {
            var picked = node && node.querySelector('input:checked');
            return picked && picked.value;
        });
        return JSON.stringify([sources, useHomey, useHomey && selected.map(key), active, discardPending]);
    }
    function valid(s) {
        if (s.content) return !s.content.querySelector('input:invalid');
        return (!s.zones || s.zones.querySelector('input:checked')) && (!useHomey || validated);
    }
    function complete(s) {
        return valid(s) && ready[s.id] === state(s);
    }
    function describe(s) {
        if (s.content) {
            return tankText(s.content) || Homey.__('pair.tank.auto');
        }
        var source = s.sources.querySelector('input:checked');
        var sensors = selected.map(function (ref) {
            var item = inventory.find(function (r) { return key(r) === key(ref); });
            return item && item.name;
        }).filter(Boolean);
        var nativeLabel = source ? source.closest('label')?.textContent.trim() || t('nibe')
            : s.sources.querySelector('.register-desc')?.textContent || t('nibe');
        return [zoneLabel() && t('thermostat_zone_review').replace('__zone__', zoneLabel()),
            useHomey ? sensors.join(', ') || t('homey') : nativeLabel].filter(Boolean).join(' · ');
    }
    function finish(s) {
        if (!valid(s)) {
            s.content?.querySelector('input:invalid')?.reportValidity();
            return;
        }
        ready[s.id] = state(s);
        if (sections.length === 1) review(); else hub();
    }
    function open(section) {
        if (section.role === 'heating') {
            heating = section;
            if (section.zones) zones(); else temperature();
            return;
        }
        clear(section.title, '');
        viewed('hotwater_tank', 'hotwater');
        var restore = keepTank(section.content);
        var save = button(t(options.mode === 'repair' ? 'review_changes' : 'save_section'), function () { finish(section); }, true);
        tankRows(section.content, function () { save.disabled = !valid(section); });
        shell.appendChild(save);
        back(function () { restore(); returnToTasks(); });
    }
    function selection() {
        shell.hidden = true; navigation.hidden = true;
        Array.from(form.children).forEach(function (n) {
            if (n !== shell && n !== parking) n.hidden = false;
        });
        if (options.consent) options.consent.hidden = true;
        generation++;
        view.querySelector('.pair-hero').classList.remove('setup-hero', 'setup-source-hero');
        heading(originalTitle, originalIntro);
        viewed(options.mode === 'pair' ? 'devices' : 'features');
        options.restore?.();
    }
    function returnToTasks() {
        if (sections.length > 1) hub(); else selection();
    }
    function sectionLink(section, subtitle, marker) {
        var menu = button('', function () { open(section); });
        menu.className = 'setup-menu';
        menu.dataset.role = section.role;
        var text = el('span');
        text.append(el('strong', section.title), el('small', subtitle));
        menu.append(nibeIcon(section.role), text, el('span', marker));
        shell.appendChild(menu);
    }
    function hub() {
        clear(t('title'), t('intro'));
        viewed('setup_tasks');
        sections.forEach(function (s) {
            var subtitle = complete(s) ? describe(s) : s.role === 'heating' ? t('source_homey_desc') : t('tank_detail');
            if (s.content && !valid(s)) subtitle = t('volume_range');
            sectionLink(s, subtitle, complete(s) ? t('ready') : t('needs_setup'));
        });
        var next = button(t('review'), review, true);
        next.disabled = !sections.every(complete);
        shell.appendChild(next);
        back(selection);
    }
    /** The last step: what saving does to the devices, grouped by why, from the same plan the
     *  devices follow (pairing: what gets added; Repair: what changes). */
    function review() {
        if (!sections.every(complete)) { hub(); return; }
        clear(t('review'), t('review_hint'));
        viewed('review');
        back(function () {
            if (sections.length === 1) open(sections[0]); else returnToTasks();
        });
        var summary = options.summary();
        summary.forEach(function (item) {
            var section = sections.find(function (s) { return s.role === item.role; });
            if (section) sectionLink(section, describe(section), '');
            else {
                var row = el('div', undefined, 'review-device');
                row.append(nibeIcon(item.role), el('strong', item.name));
                shell.appendChild(row);
            }
        });
        if (options.address) shell.appendChild(el('p', options.address, 'register-desc'));
        if (selectedHeating() && (useHomey || discardPending)) {
            var message = discardPending ? t('discard_pending') : active ? t(activeMessage) : options.mode === 'pair' ? t('pending_hint') : t('pending_note');
            shell.appendChild(el('p', message, 'setup-notice'));
        }
        if (options.consent) {
            options.consent.hidden = false;
            options.consent.style.display = 'block';
            shell.appendChild(options.consent);
        }
        if (options.mode === 'repair') {
            repairPreview();
            return;
        }
        var progress = el('div', '', 'setup-progress');
        progress.setAttribute('role', 'status');
        shell.appendChild(progress);
        var save = button(t('add_count') + ' (' + summary.length + ')', function () {
            busy(save, async function () {
                if (!sections.every(complete)) { hub(); return; }
                await options.commit(function (done, remaining) {
                    sections = sections.filter(function (section) {
                        return options.summary().some(function (current) { return current.role === section.role; });
                    });
                    shell.querySelectorAll('.setup-menu').forEach(function (menu) {
                        if (!sections.some(function (s) { return s.role === menu.dataset.role; })) {
                            menu.disabled = true;
                            menu.lastElementChild.textContent = t('added');
                        }
                    });
                    progress.textContent = t('added') + ' · ' + done.join(', ') + '. '
                        + t('remaining') + ' · ' + remaining.join(', ');
                    if (remaining.length) save.dataset.caption = t('add_remaining') + ' (' + remaining.length + ')';
                });
            });
        }, true);
        shell.appendChild(save);
    }
    function repairPreview() {
        var draft = options.choices();
        draft.discardPending = discardPending;
        var panel = el('section', undefined, 'setup-preview');
        panel.setAttribute('aria-live', 'polite');
        shell.appendChild(panel);
        var retry = button(Homey.__('pair.detect.retry'), repairPreviewRetry);
        shell.appendChild(retry);
        function repairPreviewRetry() { panel.remove(); retry.remove(); repairPreview(); }
        var viewId = generation;
        busy(retry, async function () {
            var plan = await emit('preview_selection', draft);
            if (viewId !== generation) return;
            retry.remove();
            var confirm;
            // The heat pump's own power limit has no history on the device to lose, so turning it off
            // is listed without the confirmation the device's features need.
            var power = options.powerLimitChange ? options.powerLimitChange() : null;
            if (power !== null) panel.appendChild(el('p', t(power ? 'additions' : 'removals') + ' · ' + Homey.__('pair.power_limit.title')));
            if (plan.add.length) panel.appendChild(el('p', t('additions') + ' · ' + plan.add.join(', ')));
            if (plan.remove.length) {
                panel.appendChild(el('p', t('removals') + ' · ' + plan.remove.join(', '), 'setup-notice warning'));
                panel.appendChild(el('p', Homey.__('pair.features.insights_note')));
                var label = el('label', undefined, 'setup-option');
                confirm = document.createElement('input'); confirm.type = 'checkbox';
                label.append(confirm, el('span', t('confirm_remove')));
                panel.appendChild(label);
            } else if (!plan.add.length && power === null) panel.appendChild(el('p', t('no_features')));
            var save = button(t(plan.unchanged && power === null ? 'done' : 'save_changes'), function () {
                busy(save, async function () {
                    try {
                        await options.commit(Object.assign({}, draft, {token: plan.token, confirmRemoval: !!confirm?.checked}));
                    } catch (err) {
                        // A partial apply can change the next plan. Never replay a stale confirmation.
                        save.remove();
                        panel.before(error);
                        error.scrollIntoView?.({block: 'nearest'});
                        panel.after(retry);
                        fail(err);
                    }
                });
            }, true);
            if (confirm) {
                save.disabled = true;
                confirm.onchange = function () { save.disabled = !confirm.checked; };
            }
            shell.appendChild(save);
        });
    }
    function park(s) {
        if (s.sources) parking.appendChild(s.sources);
        if (s.zones) parking.appendChild(s.zones);
        if (s.content) parking.appendChild(s.content);
    }
    api.mount = function (entries) { entries.forEach(park); };
    api.start = function (entries) {
        sections = entries;
        heating = selectedHeating();
        entries.forEach(park);
        if (!sections.length) review();
        else if (sections.length === 1) open(sections[0]);
        else hub();
    };
    api.indoorConfig = function () {
        if (!selectedHeating()) return null;
        return useHomey && validated ? draft() : null;
    };
}

// Zone cards for the thermostat target, or null when there is nothing to ask: one zone (or none)
// is not a choice. The radios carry data-source so the views' commit picks them up like any other
// source choice; `stored` preselects a zone the user already chose (Repair).
function nibeZoneCards(sources, options) {
    if (!sources || sources.length < 2) return null;
    var box = document.createElement('div');
    box.className = 'setup-card';
    var known = sources.some(function (s) { return s.address === options.stored; });
    sources.forEach(function (source) {
        var row = document.createElement('label'); row.className = 'setup-row is-pick';
        var radio = document.createElement('input'); radio.type = 'radio';
        radio.name = options.name; radio.value = String(source.address);
        radio.dataset.source = 'target_temperature'; radio.dataset.label = source.label;
        if (options.device !== undefined) radio.dataset.device = options.device;
        radio.checked = known && source.address === options.stored;
        var title = document.createElement('span'); title.className = 'setup-row-text'; title.textContent = source.label;
        var target = document.createElement('span'); target.className = 'setup-row-value';
        if (source.value !== undefined && source.value !== null)
            target.textContent = Homey.__('pair.setup.thermostat_zone_target').replace('__value__', source.value);
        row.append(radio, title, target); box.appendChild(row);
    });
    return box;
}

// A source's label in the user's language. The driver localises only en/sv, so the two families
// shown everywhere get keys of their own. A wireless slot is deliberately unnumbered: NIBE's slot
// order matches neither zones nor menu 5.4, so the reading beside it is what identifies it.
function nibeSourceLabel(source) {
    if (source.address === 116) return Homey.__('pair.setup.source_cs1');
    if (source.address >= 2800 && source.address <= 2878) return Homey.__('pair.setup.source_wireless');
    return source.label;
}
