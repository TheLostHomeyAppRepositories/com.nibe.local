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
    var stepsBar = el('div', undefined, 'setup-steps'); stepsBar.hidden = true;
    view.querySelector('.pair-hero').prepend(stepsBar);
    var shell = document.createElement('div');
    shell.className = 'setup-shell';
    shell.hidden = true;
    form.appendChild(shell);
    var parking = document.createElement('div'); parking.hidden = true; form.appendChild(parking);
    var sections = [];
    var ready = {};
    var config = options.indoorSensors || null;
    var useHomey = !!config && config.state !== 'read';
    // Homey sensors only read, for Autopilot (indoor state `read`): never sent to the pump.
    var readHomey = !!config && config.state === 'read';
    var selected = (config && config.sensors || []).slice();
    var inventory = [], refused = [], sensorsRead = false;
    var validated = false;
    var reviewedTemperature;
    function degrees(value) {
        return typeof value === 'number' ? localNumber(value) + ' °C' : '—';
    }
    var heating;
    var active = config && config.state === 'active';
    if (readHomey) validated = true;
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
    var ROW_ICONS = {
        mode: '<path d="M12 3l1.900 5.100L19 10l-5.100 1.900L12 17l-1.900-5.100L5 10l5.100-1.900z"/><path d="M19 16v4M17 18h4"/>',
        thermometer: '<path d="M9.300 13.300V5a2.700 2.700 0 0 1 5.400 0v8.300a4.800 4.800 0 1 1-5.400 0Z"/><path d="M12 9.800v7.500"/>',
        curve: '<path d="M4 4v16h16"/><path d="M7 8c3 5 7 7 12 8"/>',
        home: '<path d="M4 11l8-7 8 7v9H4z"/><path d="M10 20v-6h4v6"/>',
        outdoor: '<circle cx="9" cy="8.500" r="3"/><path d="M9 2.500v1M3 8.500h1M4.800 4.300l.7.7M13.200 4.300l-.7.7"/><path d="M8 20h9a3.500 3.500 0 0 0 .3-7A5 5 0 0 0 8 14a3 3 0 0 0 0 6z"/>',
        zone: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M12 4v16M12 12h8"/>',
        calendar: '<rect x="4" y="5.500" width="16" height="14.500" rx="3"/><path d="M4 10h16M8.500 3.500v4M15.500 3.500v4"/>',
        sun: '<circle cx="12" cy="12" r="4.600"/><path d="M12 2v2.500M12 19.500V22M2 12h2.500M19.500 12H22M4.900 4.900l1.800 1.800M17.300 17.300l1.800 1.800M4.900 19.100l1.800-1.800M17.300 6.700l1.800-1.800"/>',
        tank: '<rect x="6" y="3" width="12" height="18" rx="4"/><path d="M6 9h12"/>',
        drop: '<path d="M12 3.500s6 6.400 6 10.700a6 6 0 0 1-12 0C6 9.900 12 3.500 12 3.500z"/>',
        people: '<circle cx="9" cy="8" r="3"/><path d="M3.500 19a5.500 5.500 0 0 1 11 0"/><circle cx="17" cy="9.500" r="2.300"/><path d="M17 14.500a4 4 0 0 1 3.800 4.500"/>',
        shield: '<path d="M12 3l7 3v5.500c0 4.500-3 7.600-7 9.500-4-1.900-7-5-7-9.500V6z"/><path d="M9 12l2.200 2.200L15.200 10"/>'
    };
    function card() {
        var node = el('div', undefined, 'setup-card');
        Array.from(arguments).forEach(function (row) { if (row) node.appendChild(row); });
        return node;
    }
    function caption(text) { return el('h3', text, 'setup-caption'); }
    function footnote(text) { return el('p', text, 'setup-foot'); }
    var HELP = 'https://lovethyresson.github.io/com.nibe.local/';
    /** A footnote that ends in a link to the help pages. */
    function helpNote(text, label, page) {
        var note = footnote(text + ' ');
        note.appendChild(helpLink(label, page, 'setup-foot-link'));
        return note;
    }
    function helpLink(label, page, className) {
        var url = HELP + page, link = el('a', label, className); link.href = url; link.target = '_blank'; link.rel = 'noopener';
        // Homey's way out of a setup view; the link alone does it in a plain browser.
        link.onclick = function (e) { if (Homey.popup) { e.preventDefault(); Homey.popup(url); } };
        return link;
    }
    /** Where the owner gives Nibe Live a device it cannot see. Always there, as a device left out looks the
     *  same as one that does not exist; not on a Homey too old to have App Permissions. */
    function accessNote(key) {
        if (!options.appPermissions) return '';
        var link = helpLink(t(key), 'troubleshooting.html#app-permissions', 'setup-access');
        link.addEventListener('click', function () { Homey.emit('track_ui', {view: 'setup', button: 'app_permissions'}, function () {}); });
        return link;
    }
    /** What Autopilot sets on the heat pump is explained on the help page, the same for heating and hot water. */
    function managedNote() { return helpNote(a('managed'), a('learn_more'), 'smart-mode.html#autopilot-settings'); }
    function rowText(title, detail) {
        var copy = el('span', undefined, 'setup-row-text');
        copy.appendChild(el('span', title, 'setup-row-title'));
        if (detail) copy.appendChild(el('span', detail, 'setup-row-detail'));
        return copy;
    }
    /** A setting with its value, which opens its own screen. */
    function navRow(iconName, title, value, go, link) {
        var row = el('button', undefined, 'setup-row is-nav hy-nostyle'); row.type = 'button';
        row.onclick = function () { go(); };
        if (iconName) {
            var art = el('span', undefined, 'setup-row-icon'); art.setAttribute('aria-hidden', 'true');
            art.innerHTML = '<svg viewBox="0 0 24 24">' + ROW_ICONS[iconName] + '</svg>';
            row.appendChild(art);
        } else if (link) row.classList.add('is-link'); else row.classList.add('is-plain');
        // "Name · detail" drops the detail, whole, where the row is too narrow for both (pair.css).
        var shown = el('span', undefined, 'setup-row-value'), at = (value || '').indexOf(' · ');
        if (at < 0) shown.textContent = value || '';
        else {
            shown.classList.add('is-split');
            shown.append(el('span', value.slice(0, at)), el('span', value.slice(at)));
        }
        row.append(rowText(title), shown);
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
    function dropdown(label, values, current, onchange) {
        var s = document.createElement('select'); s.setAttribute('aria-label', label); s.className = 'setup-row-select hy-nostyle';
        values.forEach(function (v) { s.add(new Option(v[1], String(v[0]))); });
        s.value = String(current);
        s.onchange = function () { onchange(Number(s.value)); };
        return s;
    }
    function chartLegend(keys) {
        var legend = el('div', undefined, 'setup-chart-legend');
        keys.forEach(function (k) { var item = el('span', a(k[1])); item.prepend(el('i', undefined, k[0])); legend.appendChild(item); });
        return legend;
    }
    function selectRow(title, values, current, onchange, detail) {
        var row = el('div', undefined, 'setup-row');
        row.append(rowText(title, detail), dropdown(title, values, current, onchange));
        return row;
    }
    /** Homey's title bar cuts off what is wider than about 15 letters: there these screens go by a shorter name. */
    var BAR_TITLES = {
        'pair.devices.title': 'pair.bar.devices',
        'pair.features.title': 'pair.bar.features',
        'pair.setup.title': 'pair.bar.setup',
        'pair.setup.heating': 'pair.intro.device_heating',
        'pair.setup.hotwater': 'pair.intro.device_hotwater',
        'pair.setup.pool': 'pair.intro.device_pool',
        'pair.setup.cooling': 'pair.intro.device_cooling',
        'pair.setup.main': 'pair.bar.main',
        'pair.setup.review': 'pair.bar.review',
        'pair.setup.choose_sensors': 'pair.bar.sensors',
        'pair.setup.setup_pump': 'pair.bar.pump',
        'pair.setup.return_nibe': 'pair.bar.nibe_sensor',
        'pair.setup.smart.row_indoor': 'pair.bar.indoor',
        'pair.setup.smart.row_outdoor': 'pair.bar.outdoor',
        'pair.setup.smart.row_zone': 'pair.bar.zone',
        'pair.setup.smart.range_title': 'pair.bar.mode',
        'pair.setup.smart.hw_row_comfort': 'pair.bar.hotwater_mode',
        'pair.setup.smart.cmp_title': 'pair.bar.modes',
        'pair.setup.smart.curve_based_on': 'pair.bar.calculation',
        'pair.setup.smart.curve_undo': 'pair.bar.undo',
        'pair.setup.smart.exp_title': 'pair.bar.expect',
        'pair.setup.smart.retry_check': 'pair.bar.retry',
        'pair.setup.smart.stop_live': 'pair.bar.stop',
    };
    function barTitle(title) {
        var key = Object.keys(BAR_TITLES).find(function (k) { return Homey.__(k) === title; });
        return key ? Homey.__(BAR_TITLES[key]) : title;
    }
    function heading(title, intro) {
        // Homey's translation pass can run again after navigation. These are now dynamic.
        view.querySelector('.pair-hero-title').removeAttribute('data-i18n');
        view.querySelector('.pair-hero-sub').removeAttribute('data-i18n');
        Homey.setTitle(barTitle(title));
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
        stepsBar.hidden = true;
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
    // Setup holds Heating drafts until the owner explicitly verifies. Summary edits save separately.
    function resetDraft(state) {
        state.picked = false;
        state.choice = state.status ? state.status.mode : 'off';
        state.range = state.saved && state.saved.range;
        state.expensive = state.saved && state.saved.expensive;
        state.curve = state.saved && state.saved.curve;
        state.home = state.saved && state.saved.home;
    }
    var LOCAL = {smart_choose: true, hotwater_household: true, hotwater_comfort: true, hotwater_legionella: true, heating_range: true, heating_curve: true, heating_home: true};
    function emit(event, data, commit) {
        // Pairing has no device, so no curve history: the status smart_status gave, if any.
        if (options.mode === 'pair' && event === 'heating_curve_status') return Promise.resolve(ap.status && ap.status.curve || null);
        if (event === 'solar_save' && !commit && options.mode === 'pair') {
            solarDraft.pending = true;
            return Promise.resolve(true);
        }
        if (event === 'days_off_save' && !commit && options.mode === 'pair') {
            daysDraft.pending = true;
            return Promise.resolve(true);
        }
        if (options.mode === 'pair' && LOCAL[event]) {
            var saved = ap.saved = ap.saved || {};
            if (event === 'smart_choose') saved.mode = data.value;
            else if (event === 'hotwater_household') saved.household = data;
            else if (event === 'heating_range') { saved.range = data.value; saved.expensive = data.expensive; }
            else if (event === 'heating_curve') saved.curve = data.value;
            else if (event === 'heating_home') saved.home = data;
            else if (event === 'hotwater_legionella') saved.legionella = data;
            else saved.comfort = data.value;
            return Promise.resolve(true);
        }
        return new Promise(function (resolve, reject) {
            var slow = event === 'expensive_prices' || event === 'activate_indoor' || event === 'activate_autopilot' || event === 'solar_scan' || event === 'hotwater_learned';
            var timeout = setTimeout(function () { reject(new Error(t('request_timeout'))); }, slow ? 45000 : 20000);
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
    /** The indoor temperature without Autopilot: the heat pump's own sensor, or Homey sensors sent to
     *  it as BT50. `ret`: opened from a row of the summary, which Back restores. */
    function temperature(ret, restore) {
        restore = ret ? restore || keepIndoor() : null;
        var again = function () { temperature(ret, restore); };
        clear(a('row_indoor'), '');
        viewed('heating_indoor', 'heating');
        indoorChoice('temperature-mode', useHomey, function (homey) {
            if (!homey && active) { handover(again); return; }
            if (!homey) validated = false;
            useHomey = homey;
            discardPending = !homey && config?.state === 'pending' && options.mode === 'repair';
            again();
        }, again);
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
        var go = button(!flowing() && (!useHomey || options.mode === 'pair') ? t('save_section') : t('next'), function () {
            if (!useHomey) {
                if (ret) ret(); else if (flowing()) pumpStep(); else finish(heating);
                return;
            }
            if (feedKept()) {
                validated = true;
                if (!flowing()) finish(heating);
                else if (ap.choice !== ap.status.mode) pumpStep();
                else summary();
                return;
            }
            busy(go, async function () {
                await checkSensors(selected);
                if (flowing()) pumpStep(); else if (options.mode === 'pair') finish(heating); else prepare();
            });
        }, true);
        go.disabled = useHomey && !selected.length;
        shell.appendChild(go);
        back(ret ? function () { restore(); ret(); }
            : flowing() ? function () { steer(heatingSet ? summary : undefined); } : heating.zones ? zones : returnToTasks);
    }
    /** The sensors already sent to the heat pump, unchanged: nothing to start again. */
    function feedKept() {
        return !!active && !!config && selected.length === config.sensors.length && selected.every(function (s) {
            return config.sensors.some(function (r) { return key(s) === key(r); });
        });
    }
    /** What Back on an indoor screen puts back. */
    function keepIndoor() {
        var was = {useHomey: useHomey, readHomey: readHomey, selected: selected.slice(), validated: validated, discard: discardPending,
            source: heating.sources.querySelector('input:checked')};
        return function () {
            useHomey = was.useHomey && (active || !config || config.state !== 'active');
            readHomey = was.readHomey; selected = was.selected.slice(); validated = was.validated; discardPending = was.discard;
            if (was.source) was.source.checked = true;
        };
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
    function indoorChoice(name, homey, pick, again) {
        var own = pickRow('radio', name, {id: 'homey', title: t('homey'), detail: a('indoor_homey_desc'), checked: homey}, function () { pick(true); });
        var native = pickRow('radio', name, {id: 'nibe', title: t('nibe'), checked: !homey,
            value: !homey && ap.status && Number.isFinite(ap.status.indoor) && !readsHomey() ? degrees(ap.status.indoor) : ''}, function () { pick(false); });
        shell.appendChild(card(own, native));
        heating.sources.hidden = homey;
        heating.sources.classList.add('setup-native-detail');
        var prompt = heating.sources.querySelector('.register-sources > .register-desc');
        if (prompt && heating.sources.querySelector('input[data-source]')) prompt.textContent = t('nibe');
        shell.appendChild(heating.sources);
        if (!homey) return native.lastChild;
        var list = card();
        shell.append(caption(t('selected_sensors')), list, accessNote('access_sensor'));
        function draw() {
            list.replaceChildren();
            selected.forEach(function (ref) {
                var s = sensorOf(ref);
                if (s) list.appendChild(factRow(s.name, readable(s) ? degrees(s.value) : notReadable(s)));
                else if (refused.indexOf(ref.deviceId) >= 0) list.appendChild(factRow(a('sensor'), t('no_access')));
                else list.appendChild(factRow(t(sensorsRead ? 'missing' : 'checking')));
            });
            list.appendChild(navRow('', t('choose_sensors'), '', function () { picker(again); }, true));
            var values = selected.map(sensorOf);
            if (values.length && values.every(readable)) own.lastChild.textContent =
                degrees(Math.round(values.reduce(function (sum, s) { return sum + s.value; }, 0) / values.length * 10) / 10);
        }
        draw();
        if (selected.length) loadSensors().then(function () { if (list.isConnected) draw(); })
            .catch(function (err) { if (list.isConnected) fail(err); });
        return native.lastChild;
    }
    /** Whether the reading in the status comes from Homey sensors as stored, before any edit here. */
    function readsHomey() { return !!config && (config.state === 'read' || config.state === 'active'); }
    async function loadSensors() {
        var all = await emit('get_indoor_sensors') || [];
        inventory = all.filter(function (s) { return !s.refused; });
        refused = all.filter(function (s) { return s.refused; }).map(function (s) { return s.deviceId; });
        sensorsRead = true;
    }
    // Which zone the thermostat sets: its own step, before the temperature source, and only on a
    // pump with two or more zones. Continue stays disabled until a zone is picked.
    function zones(ret) {
        clear(a('row_zone'), '');
        viewed('heating_zone', 'heating');
        shell.append(heating.zones, footnote(t('thermostat_zone_intro')));
        var next = button(ret ? a('done') : t('next'), function () { if (ret) ret(); else if (flowing()) steer(); else temperature(); }, true);
        var was = heating.zones.querySelector('input:checked');
        var update = function () { next.disabled = !heating.zones.querySelector('input:checked'); };
        heating.zones.onchange = update; update();
        shell.appendChild(next);
        back(ret ? function () { if (was) was.checked = true; ret(); } : returnToTasks);
    }
    function zoneLabel() {
        var picked = heating && heating.zones && heating.zones.querySelector('input:checked');
        return picked ? picked.dataset.label : null;
    }
    /** Homey's temperature sensors with checkboxes. Those selected when it opens come first, and no
     *  row moves while ticking. `then` gets back to the indoor screen; only Done keeps the choice. */
    function picker(then) {
        clear(t('choose_sensors'), '');
        viewed('heating_sensors', 'heating');
        var chosen = selected.slice(), first = selected.slice();
        var has = function (refs, s) { return refs.some(function (r) { return key(r) === key(s); }); };
        var search = document.createElement('input'); search.type = 'search'; search.placeholder = t('search');
        search.setAttribute('aria-label', t('search')); search.className = 'setup-search';
        var results = el('div'); results.setAttribute('aria-live', 'polite');
        var done = button(a('done'), function () { busy(done, async function () {
            await checkSensors(chosen); then();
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
            var ok = readable(s), hidden = !s && refused.indexOf(ref.deviceId) >= 0;
            var node = pickRow('checkbox', 'indoor-sensor', {title: s ? s.name : hidden ? a('sensor') : t('missing'), detail: roomOf(s),
                checked: has(chosen, ref), value: ok ? degrees(s.value) : s ? notReadable(s) : hidden ? t('no_access') : ''},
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
        shell.append(search, accessNote('access_sensor'), results, done); back(then);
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
        shell.appendChild(verify); back(function () { temperature(); });
    }
    function handover(then) {
        then = typeof then === 'function' ? then : temperature;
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
            then();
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
        back(then);
    }
    // ---- Heating Setup as one flow (Repair on Heating, where Smart mode is available): zone →
    // planner → comfort → readings and curve → pump check. Later visits open on the summary.
    function flowing() { return !!options.smart; }
    /** The indoor feed still has to be started: Homey sensors chosen and reviewed now. */
    function indoorPending() { return useHomey && validated && !(flowing() && apMode()); }
    /** The heating screens of a first start with Autopilot, in order. */
    var HEATING_STEPS = ['smart', 'home', 'comfort', 'curve', 'start'];
    // Heating was set up before this visit, or is by now: its screens return to the summary.
    var heatingSet = false;
    function heatingScreen(title, step) {
        clear(title, '');
        if (step) progress(HEATING_STEPS, step);
    }
    /** Smart mode for heating. `ret`: opened from the summary. */
    async function steer(ret) {
        useAp('heating');
        clear(a('row_smart'), '');
        viewed('heating_smart', 'heating');
        var loading = el('p', t('checking')); shell.appendChild(loading);
        back(ret ? function () { ap.picked = false; ret(); } : heating.zones ? zones : hub);
        try {
            var status = await smartStatus();
            if (!loading.isConnected) return;
            ap.status = status;
        } catch (err) { if (loading.isConnected) { loading.remove(); fail(err); } return; }
        loading.remove();
        var st = ap.status;
        if (!ap.picked) ap.choice = st.mode;
        shell.append(smartPicker(st, sync), card(navRow('', a('cmp_title'), '', function () { compare(function () { steer(ret); }); }, true)));
        var go = button('', function () {
            if (apMode() && startingHeating()) { carryFeed(); homeStep(); return; }
            if (ret && ap.choice === st.mode) { ap.picked = false; summary(); return; }
            if (st.mode === 'autopilot' && st.verified && !active && !readHomey) pumpStep();
            else temperature();
        }, true);
        shell.appendChild(go);
        function sync() {
            go.disabled = ap.choice === 'test';
            go.textContent = ret && ap.choice === st.mode && !startingHeating() ? a('save') : t('next');
            if (startingHeating()) progress(HEATING_STEPS, 1); else keepBar(st.mode !== 'autopilot', HEATING_STEPS);
        }
        sync();
    }
    function startingHeating() {
        return apMode() && !(ap.status && ap.status.mode === 'autopilot' && ap.status.verified);
    }
    /** Homey sensors sent to the heat pump as BT50 today: with Autopilot the same sensors are only read. */
    var carried = false;
    function carryFeed() {
        if (!active || carried) return;
        carried = true;
        readHomey = true; validated = true; selected = (config && config.sensors || []).slice();
    }
    /** Autopilot: which indoor temperature it holds at the thermostat. Read only either way. */
    function apIndoor(ret, restore) {
        carryFeed();
        restore = restore || keepIndoor();
        var again = function () { apIndoor(ret, restore); };
        clear(a('row_indoor'), '');
        viewed('heating_indoor', 'heating');
        var native = indoorChoice('ap-indoor', readHomey, function (homey) { readHomey = homey; again(); }, again);
        // The heat pump's own reading beside the sensors' average, where it is register 116 itself.
        if (options.mode === 'repair' && !native.textContent && !active && (options.indoorNativeAddress || 116) === 116)
            emit('indoor_status').then(function (status) { if (Number.isFinite(status.zone)) native.textContent = degrees(status.zone); })
                .catch(function () { /* The choice works without the reading. */ });
        var go = button(a('save'), function () { busy(go, async function () {
            if (readHomey && !validated) await checkSensors(selected);
            if (ret !== summary || options.mode === 'pair') { ret(); return; }
            await saveIndoor();
            ap.status = await smartStatus();
            summary(a('row_indoor'));
        }); }, true);
        go.disabled = readHomey && !selected.length;
        shell.appendChild(go);
        back(function () { restore(); ret(); });
    }
    /** Autopilot's indoor temperature, stored: Homey sensors read only, or the pump's own sensor. */
    async function saveIndoor() {
        if (readHomey) {
            if (!config || config.state !== 'read' || JSON.stringify(config.sensors) !== JSON.stringify(selected))
                await emit('read_indoor', {sensors: selected.slice()});
            active = false; config = {sensors: selected.slice(), state: 'read'};
        } else if (readsHomey()) { await emit('stop_reading_indoor'); config = null; active = false; useHomey = false; }
    }
    // Small stroke icons for the explainers, drawn in currentColor.
    var ICONS = {
        thermostat: '<circle cx="12" cy="12" r="8"/><path d="M12 12l3-3"/><path d="M12 4v2M20 12h-2M12 20v-2M4 12h2"/>',
        range: '<path d="M12 4v16"/><path d="M8 7l4-3 4 3M8 17l4 3 4-3"/>',
        away: '<path d="M4 11l8-6 8 6v8H4z"/><path d="M14 19v-5h-4v5"/><path d="M17 4l3 3"/>',
        off: '<path d="M12 4v8"/><path d="M7 7a7 7 0 1 0 10 0"/>',
    };
    function icon(name, cls) {
        var span = el('span', undefined, 'setup-icon' + (cls ? ' ' + cls : ''));
        span.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[name] + '</svg>';
        return span;
    }
    /** The modes side by side, for heating. */
    function compare(then) {
        clear(a('cmp_title'), '');
        viewed('heating_compare', 'heating');
        // Balanced against NIBE's own SPA pages (2025–2026): SPA uses next-day prices, and since menu
        // 4.2.5.2 the owner's own fees on top of them; it covers heating, hot water, pool and cooling.
        compareTable([
            ['row_cheaper', {auto: true, spa: true, off: false}],
            ['row_fees', {auto: 'fees_auto', spa: 'fees_spa', off: false}],
            ['row_forecast', {auto: true, spa: false, off: false}],
            ['row_learns', {auto: true, spa: false, off: false}],
            ['row_solar', {auto: true, spa: false, off: false}],
            ['row_starts', {auto: false, spa: true, off: true}],
            ['row_homey_off', {auto: false, spa: true, off: true}],
            ['row_covers', {auto: 'covers_auto', spa: 'covers_spa', off: false}],
        ]);
        back(then);
    }
    /** Autopilot, SPA (where the pump has it) and Off as columns; a string is what a mode does there. */
    function compareTable(rows) {
        var cols = [['auto', 'col_auto']];
        if (ap.status && ap.status.spa) cols.push(['spa', 'col_spa']);
        cols.push(['off', 'col_off']);
        var table = el('table', undefined, 'setup-compare');
        var head = el('tr'); head.appendChild(el('td'));
        cols.forEach(function (c) { var th = el('th', a(c[1])); th.scope = 'col'; head.appendChild(th); });
        table.appendChild(head);
        rows.forEach(function (r) {
            var line = el('tr'); var th = el('th', a(r[0])); th.scope = 'row'; line.appendChild(th);
            cols.forEach(function (c) {
                var v = r[1][c[0]], cell = el('td');
                if (typeof v === 'string') cell.textContent = a(v);
                else {
                    var mark = el('span', v ? '✓' : '–', v ? 'is-yes' : 'is-no');
                    mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', a(v ? 'yes' : 'no'));
                    cell.appendChild(mark);
                }
                line.appendChild(cell);
            });
            table.appendChild(line);
        });
        shell.appendChild(card(table));
        if (cols.length > 2) shell.appendChild(footnote(a('cmp_note')));
    }
    /** Before Autopilot's pump checklist: it learns first, then acts; and what stays the owner's. */
    function expect() {
        clear(a('exp_title'), '');
        viewed('heating_expect', 'heating');
        view.querySelector('.pair-hero-title').hidden = false;
        shell.appendChild(expectChart());
        // The Heat pump widget, and the daily timeline updates.
        var follow = el('div', undefined, 'setup-follow');
        var picture = document.createElement('picture');
        // Light or dark as Homey draws the page (scheme.js), not as the phone is set.
        var dark = document.documentElement.classList.contains('is-dark');
        var img = document.createElement('img');
        img.src = '../../../assets/pair/getting-started-' + (dark ? 'dark' : 'light') + '.png';
        img.alt = '';
        img.className = 'setup-follow-preview hy-nostyle';
        picture.append(img);
        var text = el('p', undefined, 'setup-follow-text');
        var parts = a('exp_follow').split('__widget__');
        text.append(document.createTextNode(parts[0]), el('strong', a('exp_widget')), document.createTextNode(parts[1] || ''));
        follow.append(picture, text);
        shell.appendChild(follow);
        shell.appendChild(el('h3', a('exp_control'), 'setup-tiles-title'));
        var tiles = el('div', undefined, 'setup-tiles');
        [['thermostat', 'ctl_thermostat'], ['range', 'ctl_range'], ['away', 'ctl_away'], ['off', 'ctl_off']].forEach(function (c) {
            var tile = el('div', undefined, 'setup-tile');
            tile.append(icon(c[0]), el('strong', a(c[1])));
            tiles.appendChild(tile);
        });
        shell.appendChild(tiles);
        shell.appendChild(button(a('done'), summary, true));
        back(summary);
    }
    /** The four steps of Getting started (lib/autopilot/settling.ts) as indoor temperature over
     *  them: flat while learning, climbing into the band around the owner's temperature while
     *  settling, then held there. Saving is a lane of its own: it starts where the line enters the
     *  comfort range, partway through settling, and dips for expensive hours from there.
     *  Illustrative: no numbers but the ±1 °C the owner may see while settling. */
    function expectChart() {
        var card = el('div', undefined, 'setup-expect');
        var names = ['exp_learning', 'exp_settling', 'exp_calibrating', 'exp_done'];
        var subs = ['exp_learning_sub', 'exp_settling_sub', 'exp_calibrating_sub', 'exp_done_sub'];
        var head = el('div', undefined, 'setup-expect-row');
        names.forEach(function (n) { head.appendChild(el('strong', a(n))); });
        var s = svgEl('svg', {viewBox: '0 0 300 120', class: 'setup-expect-chart', 'aria-hidden': 'true'});
        for (var i = 0; i < 4; i++) s.appendChild(svgEl('rect', {x: i * 75 + 1, y: 4, width: 73, height: 5, rx: 2.5, class: 'is-step'}));
        // The Saving lane, from where the line enters the band to the end.
        s.appendChild(svgEl('rect', {x: 124, y: 14, width: 176, height: 5, rx: 2.5, class: 'is-saving'}));
        s.appendChild(svgEl('text', {x: 124, y: 29, 'font-size': 9.5, 'font-weight': 600, class: 'setup-expect-blue'}, a('exp_saving')));
        s.appendChild(svgEl('rect', {x: 75, y: 34, width: 225, height: 36, rx: 4, class: 'setup-expect-band'}));
        s.appendChild(svgEl('line', {x1: 0, x2: 300, y1: 52, y2: 52, class: 'setup-expect-target'}));
        s.appendChild(svgEl('text', {x: 196, y: 84, 'text-anchor': 'middle', 'font-size': 9.5, class: 'setup-expect-blue'}, '± 1 °C'));
        for (var k = 1; k < 4; k++) s.appendChild(svgEl('line', {x1: k * 75, x2: k * 75, y1: 14, y2: 112, class: 'setup-expect-grid'}));
        s.appendChild(svgEl('path', {d: 'M2 94 C20 90 35 98 52 93 S70 92 76 92 C100 90 112 64 124 66', class: 'setup-expect-line'}));
        s.appendChild(svgEl('path', {d: 'M124 66 C140 62 146 56 156 58 S170 70 178 66 S196 48 210 52 S228 62 236 58 S250 44 262 46 S276 60 286 56 S296 52 298 52',
            class: 'setup-expect-saving'}));
        var foot = el('div', undefined, 'setup-expect-row is-sub');
        subs.forEach(function (n) { foot.appendChild(el('small', a(n))); });
        card.append(head, s, foot, el('p', a('exp_saving_note'), 'setup-expect-note'));
        return card;
    }
    // ---- Heating mode: one explained choice per range, with an example day. The numbers come
    // from the live planner's limits (smart_status `ranges`), so the text says what it will do.
    var RANGE_IDS = ['comfort', 'balanced', 'save'];
    /** An example day for a range: price (a cheap night, an expensive evening) and indoor moving
     *  within the range, as a share of it. Each day averages zero, as every range holds your
     *  temperature over the day: Comfort barely moves, Balanced about 1 °C each way (as its text
     *  says). Illustrative, and labelled so. Savings shows the home's own days (`expensiveDays`). */
    var EXAMPLE_PRICE = [1.0, 0.95, 0.92, 0.9, 0.92, 1.0, 1.3, 1.7, 1.8, 1.5, 1.4, 1.35, 1.4, 1.6, 1.9, 2.2, 2.5, 2.7, 2.6, 2.3, 2.0, 1.8, 1.6, 1.3];
    var EXAMPLE_MOVE = {
        comfort: [-0.18, -0.12, -0.05, 0.04, 0.13, 0.21, 0.26, 0.24, 0.18, 0.15, 0.13, 0.12, 0.15, 0.18, 0.17, 0.06, -0.07, -0.18, -0.27, -0.31, -0.29, -0.24, -0.18, -0.18],
        balanced: [-0.07, -0.02, 0.05, 0.13, 0.18, 0.23, 0.24, 0.2, 0.14, 0.1, 0.08, 0.1, 0.13, 0.15, 0.11, 0.01, -0.12, -0.23, -0.3, -0.33, -0.3, -0.23, -0.15, -0.09],
    };
    var SVG = 'http://www.w3.org/2000/svg';
    function svgEl(tag, attrs, text) {
        var n = document.createElementNS(SVG, tag);
        Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
        if (text !== undefined) n.textContent = text;
        return n;
    }
    /** A smooth path through points: monotone cubic, so it never overshoots a value it passes. */
    function smooth(pts) {
        var n = pts.length, d = 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1);
        if (n < 2) return d;
        var dx = [], m = [], t = [], i;
        for (i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i]; }
        t[0] = m[0]; t[n - 1] = m[n - 2];
        for (i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
        for (i = 0; i < n - 1; i++) {
            if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
            var p = t[i] / m[i], q = t[i + 1] / m[i], h = p * p + q * q;
            if (h > 9) { var k = 3 / Math.sqrt(h); t[i] = k * p * m[i]; t[i + 1] = k * q * m[i]; }
        }
        for (i = 0; i < n - 1; i++)
            d += 'C' + (pts[i][0] + dx[i] / 3).toFixed(1) + ' ' + (pts[i][1] + t[i] * dx[i] / 3).toFixed(1) + ' '
                + (pts[i + 1][0] - dx[i] / 3).toFixed(1) + ' ' + (pts[i + 1][1] - t[i + 1] * dx[i] / 3).toFixed(1) + ' '
                + pts[i + 1][0].toFixed(1) + ' ' + pts[i + 1][1].toFixed(1);
        return d;
    }
    /** Runs `frame` from 0 to 1 over about half a second, eased; with `ms` over that long at an even pace.
     *  At once with reduced motion. Returns the stop. */
    function glide(frame, ms) {
        var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (still || !window.requestAnimationFrame) { frame(1); return function () {}; }
        var start = null, MS = ms || 480, id = requestAnimationFrame(step);
        function step(now) {
            if (start === null) start = now;
            var t = Math.min(1, (now - start) / MS);
            id = t < 1 ? requestAnimationFrame(step) : 0;
            frame(ms ? t : t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
        }
        return function () { if (id) cancelAnimationFrame(id); id = 0; };
    }
    function mix(from, to, e) { return to.map(function (v, k) { return from[k] + (v - from[k]) * e; }); }
    /** The example-day chart, made once per step: `show` moves it to another range. The indoor
     *  curve morphs from the shape it shows to the new one (about half a second, eased); with
     *  reduced motion it switches at once. Each range is on its own scale, so the band fills the
     *  chart and the ± labels give its size. */
    function rangeChart() {
        // Indoor on top, the price in its own low lane under it, so the two lines never cross.
        var W = 327, L = 2, R = W - 45, T = 8, B = 104, mid = (T + B) / 2, PT = B + 18, PB = PT + 28, H = PB + 22;
        var svg = svgEl('svg', {viewBox: '0 0 ' + W + ' ' + H, 'class': 'setup-range-chart', role: 'img', 'aria-label': a('range_example')});
        var x = function (h) { return L + (R - L) * h / 23; };
        var yt = function (share) { return mid - share * (B - T) / 2 / 1.25; };
        var yp = function (p) { return PB - (PB - PT) * (p - 0.8) / 2; };
        svg.appendChild(svgEl('rect', {x: L, y: yt(1), width: R - L, height: yt(-1) - yt(1), rx: 4, 'class': 'setup-range-band'}));
        svg.appendChild(svgEl('line', {x1: L, x2: R, y1: mid, y2: mid, 'class': 'setup-range-target'}));
        var top = svg.appendChild(svgEl('text', {x: R + 6, y: yt(1) + 4, 'class': 'setup-range-edge'}, ''));
        var bottom = svg.appendChild(svgEl('text', {x: R + 6, y: yt(-1) + 4, 'class': 'setup-range-edge'}, ''));
        var price = smooth(EXAMPLE_PRICE.map(function (p, h) { return [x(h), yp(p)]; }));
        svg.appendChild(svgEl('path', {d: price + 'L' + x(23).toFixed(1) + ' ' + PB + 'L' + x(0).toFixed(1) + ' ' + PB + 'Z', 'class': 'setup-range-price-area'}));
        svg.appendChild(svgEl('path', {d: price, 'class': 'setup-range-price'}));
        svg.appendChild(svgEl('text', {x: R + 6, y: PB - 10}, a('range_key_price')));
        var indoor = svg.appendChild(svgEl('path', {d: '', 'class': 'setup-range-indoor'}));
        [0, 6, 12, 18].forEach(function (h) { svg.appendChild(svgEl('text', {x: x(h), y: H - 4, 'text-anchor': h ? 'middle' : 'start'}, (h < 10 ? '0' : '') + h + ':00')); });
        var drawn = null, stop = function () {};
        function draw(values) {
            drawn = values;
            indoor.setAttribute('d', smooth(values.map(function (v, h) { return [x(h), yt(v)]; })));
        }
        function show(id, band, target) {
            top.textContent = target > 0 ? localNumber(target + band) + ' °C' : '+' + localNumber(band);
            bottom.textContent = target > 0 ? localNumber(target - band) + ' °C' : '−' + localNumber(band);
            var to = EXAMPLE_MOVE[id];
            stop();
            if (!drawn) { draw(to); return; }
            var from = drawn.slice();
            stop = glide(function (e) { draw(mix(from, to, e)); });
        }
        return {svg: svg, show: show};
    }
    function rangeName(id) { return a('range_' + id); }
    /** A stored range as setup shows it: a Custom range saved before Custom was removed shows as Balanced. */
    function rangeOf(id) { return id === 'custom' ? 'balanced' : id; }
    function rangeText(id) {
        var st = ap.status || {}, fact = st.ranges && st.ranges[id];
        if (!fact || !Number.isFinite(fact.band)) return rangeName(id);
        var low = id === 'save' && expensiveOf();
        return (st.target > 0 ? localNumber((low ? Math.min(st.target, low.target) : st.target) - fact.band) + '–' + localNumber(st.target + fact.band)
            : '±' + localNumber(fact.band)) + ' °C';
    }
    /** A heating mode and the temperatures it plans within, once they are known: "Savings · 17.5–23.5 °C". */
    function modeText(id) {
        var st = ap.status || {};
        return rangeName(id) + (st.ranges && st.ranges[id] ? ' · ' + rangeText(id) : '');
    }
    /** Savings' price limit and target temperature on expensive days, as chosen here or stored. */
    function expensiveOf() { return ap.expensive || (ap.status && ap.status.expensive) || null; }
    function fixed(v, digits) { return v.toFixed(digits).replace('.', a('decimal')); }
    function legendItem(cls, text) { var item = el('span', text); item.prepend(el('i', undefined, cls)); return item; }
    /** Savings: the two settings, what they do on the days around the most expensive one, and
     *  over the last weeks (lib/expensive-setup.ts). `changed` runs with each new choice. */
    function expensiveDays(changed) {
        var st = ap.status || {}, home = st.target > 0 ? st.target : 0, band = ((st.ranges || {}).save || {}).band || 1.5;
        var root = el('div'), draft = expensiveOf(), facts = null, estimate = null, indoor = null, indoorOld = false, timer = 0, asked = 0;
        var redraw;
        function close() {
            if (!facts && !root.dataset.asked) return;
            clearTimeout(timer);
            delete root.dataset.asked;
            asked++;
            emit('expensive_cancel').catch(function () {});
        }
        function open() {
            if (redraw) { redraw(); return; }
            if (root.dataset.asked) return;
            error.textContent = '';
            root.dataset.asked = '1';
            var mine = ++asked;
            root.replaceChildren(el('p', t('checking'), 'setup-foot'));
            emit('expensive_prices').then(function (got) {
                if (mine !== asked || !root.isConnected) return;
                facts = got;
                var stored = expensiveOf();
                draft = {limit: stored ? stored.limit : got.limit, target: stored ? stored.target : got.target};
                build();
            }).catch(function (err) {
                if (mine !== asked) return;
                // A timeout can leave the price request running and cached for the next visit.
                close();
                if (!root.isConnected) return;
                fail(err);
                root.replaceChildren(button(Homey.__('pair.detect.retry'), open));
            });
        }
        function build() {
            var input = document.createElement('input');
            input.type = 'text'; input.inputMode = 'decimal'; input.autocomplete = 'off';
            input.setAttribute('aria-label', a('expensive_limit') + (facts.unit ? ', ' + facts.unit + '/kWh' : ''));
            var minus = el('button', '−', 'hy-nostyle'), plus = el('button', '+', 'hy-nostyle');
            minus.type = plus.type = 'button';
            minus.setAttribute('aria-label', a('expensive_lower')); plus.setAttribute('aria-label', a('expensive_raise'));
            var value = el('label', undefined, 'setup-limit-value'); value.append(input, el('span', facts.unit || ''));
            var stepper = el('div', undefined, 'setup-limit'); stepper.append(minus, value, plus);
            var limitRow = el('div', undefined, 'setup-row');
            limitRow.append(rowText(a('expensive_limit'), a(facts.costs ? 'expensive_limit_detail' : 'expensive_limit_spot')), stepper);
            var targetRow = el('div', undefined, 'setup-row'), targetText = rowText(a('expensive_target'), '\u00a0');
            targetRow.append(targetText, dropdown(a('expensive_target'), [21, 20, 19].map(function (v) { return [v, v + ' °C']; }), draft.target,
                function (v) { draft.target = v; update(); }));
            // A step goes to the next even one: 2.97 up is 3.00.
            function step(d) {
                var n = draft.limit / facts.step;
                draft.limit = (d > 0 ? Math.floor(n + 1e-6) + 1 : Math.ceil(n - 1e-6) - 1) * facts.step;
                commit();
            }
            function commit() { draft.limit = Math.min(99, Math.max(0.01, Math.round(draft.limit * 100) / 100)); update(); }
            minus.onclick = function () { step(-1); }; plus.onclick = function () { step(1); };
            input.onfocus = function () { input.select(); };
            // Enter would submit the form.
            input.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } };
            input.onblur = function () {
                var n = parseFloat(input.value.trim().replace(',', '.'));
                if (Number.isFinite(n) && n > 0) draft.limit = n;
                commit();
            };
            redraw = update;
            root.replaceChildren(caption(a('expensive_days')), card(limitRow, targetRow));
            if (!facts.costs) root.appendChild(footnote(a('expensive_no_costs')));
            if (!facts.dynamic) root.appendChild(footnote(a('prices_fixed')));
            var example = facts.example && home ? el('div', undefined, 'setup-chart') : null;
            if (example) root.append(caption(a('expensive_example', {dates: facts.example.title})), card(example));
            var days = facts.days.length ? el('div', undefined, 'setup-chart') : null;
            var above = factRow(a('expensive_above'), ''), mean = factRow(a('expensive_mean'), ''), saving = factRow(a('expensive_saving'), '', '\u00a0');
            var drawn = null, goal = null, stop = function () {};
            var note = footnote(''); note.setAttribute('aria-live', 'polite');
            // Without an estimate the card is the days alone.
            var period = caption(facts.title);
            if (days) root.append(period, card(days, above, mean, saving), note);
            update();

            function update() {
                minus.disabled = draft.limit <= 0.01 + 1e-9;
                input.value = fixed(draft.limit, 2);
                var low = home ? Math.min(home, draft.target) : draft.target;
                targetText.lastChild.textContent = a('expensive_range', {range: localNumber(low - band) + '–' + localNumber(low + band) + ' °C'});
                changed(draft);
                draw();
                if (!days || root.hidden) return;
                var n = facts.days.filter(function (d) { return d.average >= draft.limit - 1e-9; }).length;
                above.lastChild.textContent = a('expensive_of', {n: n, of: facts.days.length});
                note.textContent = !n ? a('expensive_none') : n >= facts.days.length * 0.3 ? a('expensive_many') : '';
                var mine = ++asked;
                indoorOld = true;
                clearTimeout(timer);
                timer = setTimeout(function () {
                    if (mine !== asked || !root.isConnected || root.hidden) return;
                    emit('expensive_estimate', {limit: draft.limit, target: draft.target}).catch(function () { return null; }).then(function (got) {
                        if (mine !== asked || !root.isConnected) return;
                        estimate = got; draw();
                    });
                    // The indoor line of the days as they were stays, faded, until the new one is planned.
                    if (example) emit('expensive_example', {limit: draft.limit, target: draft.target}).catch(function () { return null; }).then(function (got) {
                        if (mine !== asked || !root.isConnected) return;
                        indoor = got && got.indoor; indoorOld = false; draw();
                    });
                }, 150);
            }
            /** What the charts are drawn from: the limit, and the example days' target temperatures. */
            function choice() {
                var low = home ? Math.min(home, draft.target) : draft.target;
                return [draft.limit, low].concat(!example ? [] : facts.example.prices.map(function (_, d) {
                    return facts.days[facts.example.from + d].average >= draft.limit - 1e-9 ? low : home;
                }));
            }
            function charts(at) {
                drawn = at;
                if (example) example.replaceChildren(exampleChart(at), exampleLegend());
                if (days) days.replaceChildren(daysChart(at[0]));
            }
            function draw() {
                var from = drawn, to = choice();
                var differs = function (other) { return to.some(function (v, k) { return Math.abs(v - other[k]) > 1e-9; }); };
                if (!from || !differs(from)) { stop(); goal = null; charts(to); }
                // On its way there already: its next frame draws whatever else is new.
                else if (!goal || differs(goal)) {
                    stop();
                    stop = glide(function (e) { if (e === 1) goal = null; charts(mix(from, to, e)); });
                    if (drawn === from) goal = to;
                }
                if (!days) return;
                mean.hidden = saving.hidden = !estimate;
                period.textContent = estimate ? a('expensive_estimate', {dates: facts.title}) : facts.title;
                if (!estimate) return;
                mean.lastChild.textContent = fixed(estimate.mean, 1) + ' °C';
                saving.lastChild.textContent = estimate.saving;
                saving.querySelector('.setup-row-detail').textContent = a('range_balanced') + ': ' + estimate.balanced;
            }
            function exampleLegend() {
                var legend = el('div', undefined, 'setup-chart-legend');
                if (indoor) legend.appendChild(legendItem('is-indoor', a('expensive_key_indoor')));
                legend.append(legendItem('is-target', a('expensive_key_target')), legendItem('is-band', a('range_key_band')),
                    legendItem('is-average', a('expensive_key_average') + (facts.unit ? ', ' + facts.unit : '')));
                return legend;
            }
            function exampleChart(at) {
                var W = 292, B = 196, limit = at[0], low = at[1], target = at.slice(2), all = facts.example.prices, from = facts.example.from;
                var svg = svgEl('svg', {viewBox: '0 0 330 218', 'class': 'setup-days-chart', role: 'img', 'aria-label': a('expensive_example', {dates: facts.example.title})});
                var top = home + band + 0.3, bottom = low - band - 0.3, most = Math.max.apply(null, [limit * 0.5].concat([].concat.apply([], all)));
                var T = function (v) { return 8 + (top - v) * 118 / (top - bottom); }, Y = function (p) { return B - Math.max(0, p) / most * 46; };
                var wide = W / all.length;
                target.forEach(function (v, d) { svg.appendChild(svgEl('rect', {'class': 'setup-range-band', x: d * wide, width: wide, y: T(v + band), height: T(v - band) - T(v + band)})); });
                svg.appendChild(svgEl('path', {'class': 'setup-days-target', d: target.map(function (v, d) { return (d ? 'V' : 'M0 ') + T(v) + 'H' + (d + 1) * wide; }).join('')}));
                if (indoor) svg.appendChild(svgEl('path', {'class': 'setup-range-indoor' + (indoorOld ? ' is-old' : ''), d: smooth(indoor.map(function (v, k) {
                    return [(k + 0.5) * W / indoor.length, T(Math.max(bottom, Math.min(top, v)))];
                }))}));
                (low < home ? [home, low] : [home]).forEach(function (v) { svg.appendChild(svgEl('text', {x: W + 5, y: T(v) + 4}, localNumber(v) + ' °C')); });
                all.forEach(function (prices, d) {
                    var on = facts.days[from + d].average >= draft.limit - 1e-9, average = facts.days[from + d].average, w = wide / prices.length;
                    prices.forEach(function (p, h) { svg.appendChild(svgEl('rect', {'class': on ? 'is-high is-hour' : 'is-low', x: d * wide + h * w, width: w + 0.15, y: Y(p), height: B - Y(p)})); });
                    svg.appendChild(svgEl('line', {'class': 'setup-days-average', x1: d * wide + 2, x2: (d + 1) * wide - 2, y1: Y(average), y2: Y(average)}));
                    svg.appendChild(svgEl('text', {x: (d + 0.5) * wide, y: Y(Math.max.apply(null, prices)) - 5, 'text-anchor': 'middle'}, fixed(average, 2)));
                    if (d) svg.appendChild(svgEl('line', {'class': 'setup-days-split', x1: d * wide, x2: d * wide, y1: 4, y2: B}));
                    svg.appendChild(svgEl('text', {x: d * wide, y: 213}, facts.days[from + d].label));
                });
                return svg;
            }
            function daysChart(limit) {
                var W = 296, B = 106, list = facts.days, w = W / list.length;
                var most = Math.max.apply(null, list.map(function (d) { return d.average; })) * 1.08 || 1;
                var y = function (v) { return B - Math.max(0, Math.min(1, v / most)) * 96; };
                var svg = svgEl('svg', {viewBox: '0 0 330 128', 'class': 'setup-days-chart', role: 'img', 'aria-label': a('expensive_key_average')});
                list.forEach(function (d, k) {
                    svg.appendChild(svgEl('rect', {'class': d.average >= draft.limit - 1e-9 ? 'is-high' : 'is-low', rx: 2, x: k * w + 1, width: Math.max(1, w - 2), y: y(d.average), height: B - y(d.average)}));
                    if (k % 7 === 0 && k <= list.length - 4) svg.appendChild(svgEl('text', {x: k * w, y: 122}, d.label));
                });
                svg.appendChild(svgEl('line', {'class': 'setup-days-limit', x1: 0, x2: W, y1: y(limit), y2: y(limit)}));
                svg.appendChild(svgEl('text', {x: W + 4, y: y(limit) + 4}, fixed(draft.limit, 2)));
                return svg;
            }
        }
        return {root: root, open: open, close: close, draft: function () { return draft && {limit: draft.limit, target: draft.target}; }};
    }
    function localNumber(v) { return String(Number(v.toFixed(2))).replace('.', a('decimal')); }
    /** Questions about the home (autopilot/home.ts), none of them required: a tap on the chosen one clears it. */
    var HOME = {heat: ['radiators', 'underfloor', 'both'], built: ['before_1960', '1960_1979', '1980_1999', 'from_2000'],
        area: ['under_100', '100_149', '150_199', 'from_200'], type: ['detached', 'terraced', 'apartment'], fire: ['never', 'sometimes', 'often']};
    function homeAnswers() { return Object.assign({}, ap.home || (ap.status && ap.status.home)); }
    /** The row's value: what heats the home and when it was built, else the first other answers. */
    function homeText() {
        var home = homeAnswers();
        var known = ['heat', 'built', 'type'].filter(function (q) { return home[q]; }).map(function (q) { return a('home_' + q + '_' + home[q]); });
        if (!known.length && home.area) known = [a('home_area_' + home.area) + ' m²'];
        return known.slice(0, 2).join(' · ') || (home.fire ? a('home_fire') : '—');
    }
    function homeStep(ret) {
        var home = homeAnswers();
        heatingScreen(a('home_title'), ret ? 0 : 2);
        viewed('heating_home', 'heating');
        var go = button(ret ? a('save') : t('next'), function () {
            if (ret !== summary) { ap.home = home; if (ret) ret(); else rangeStep(); return; }
            busy(go, async function () {
                await emit('heating_home', home);
                ap.home = ap.status.home = home;
                if (options.mode === 'pair') summary(); else summary(a('saved_now', {name: a('home_title')}));
            });
        }, true);
        shell.append(card.apply(null, Object.keys(HOME).map(function (q) {
            return pillsRow(a('home_' + q), pillRow(HOME[q], function (id) { return a('home_' + q + '_' + id); },
                function (id) { return home[q] === id; }, function (id) { if (home[q] === id) delete home[q]; else home[q] = id; }));
        })), footnote(a('home_learns')), go);
        back(ret || function () { steer(heatingSet ? summary : undefined); });
    }
    function rangeStep(ret) {
        var st = ap.status || {};
        var facts = st.ranges || {};
        var stored = rangeOf(ap.range || st.range);
        var current = RANGE_IDS.indexOf(stored) >= 0 ? stored : 'comfort';
        heatingScreen(a('range_title'), ret ? 0 : 3);
        viewed('heating_mode', 'heating');
        // The chart is made once, so it can move between the ranges.
        var chart = rangeChart();
        var expensive = expensiveDays(function (draft) {
            go.disabled = false;
            // The row's range follows the choice before it is saved.
            var row = choices.querySelector('input[value=save]'), low = st.target > 0 ? Math.min(st.target, draft.target) : 0;
            if (row && low && facts.save) row.parentNode.querySelector('.setup-row-value').textContent =
                localNumber(low - facts.save.band) + '–' + localNumber(st.target + facts.save.band) + ' °C';
        });
        var example = el('div');
        function show(id) {
            current = id;
            error.textContent = '';
            var saves = id === 'save';
            example.hidden = saves; expensive.root.hidden = !saves;
            go.disabled = saves && !expensive.draft();
            if (saves) expensive.open();
            else { expensive.close(); chart.show(id, (facts[id] || {}).band || 0.5, st.target); }
        }
        /** Keep an existing choice even offline. New defaults must be shown before saving. */
        function settings() { return current === 'save' ? expensive.draft() || undefined : undefined; }
        var choices = radios('ap-range', RANGE_IDS.map(function (id) {
            return {id: id, title: rangeName(id), detail: a('range_' + id + '_desc'), value: facts[id] ? rangeText(id) : ''};
        }), current, show);
        var panel = el('div', undefined, 'setup-chart'); panel.append(chart.svg, chartLegend([['is-indoor', 'range_key_indoor'], ['is-band', 'range_key_band']]));
        var go = button(ret ? a('save') : t('next'), function () {
            var chosen = settings(), had = expensiveOf();
            if (current === 'save' && !chosen) return;
            expensive.close();
            if (options.mode === 'pair' && ret === summary) {
                ap.range = ap.saved.range = st.range = current;
                if (chosen) ap.expensive = ap.saved.expensive = chosen;
                ret(); return;
            }
            if (ret !== summary) {
                ap.range = current; if (chosen) ap.expensive = chosen;
                if (ret) ret(); else curveStep();
                return;
            }
            if (current === st.range && (!chosen || had && had.limit === chosen.limit && had.target === chosen.target)) { ret(); return; }
            busy(go, async function () {
                await emit('heating_range', chosen ? {value: current, expensive: chosen} : {value: current});
                st.range = current; ap.range = current;
                if (chosen) st.expensive = ap.expensive = chosen;
                summary(a('saved_range', {name: rangeName(current)}));
            });
        }, true);
        example.append(caption(a('range_example')), card(panel));
        shell.append(choices, example, expensive.root, go);
        show(current);
        back(function () { expensive.close(); if (ret) ret(); else homeStep(); });
    }
    function signed(v) { return v > 0 ? '+' + v : String(v); }
    /** Who changes the curve offset (curve-advice.ts): Autopilot, or the owner, told in the Timeline.
     *  `ret`: opened from a row; `draft`: the choice when coming back from the calculations. */
    function curveStep(ret, draft) {
        var st = ap.status || {};
        var editing = ret === summary && options.mode === 'repair';
        var stored = st.curve && st.curve.choice;
        var choice = draft || ap.curve || stored || 'self';
        heatingScreen(a('curve_title'), ret ? 0 : 4);
        viewed('heating_curve', 'heating');
        var facts = el('div'); facts.setAttribute('aria-live', 'polite');
        var curve = null;
        function show() {
            facts.replaceChildren();
            if (!curve) return;
            var rec = curve.recommend, change = curveChange(curve);
            // While Autopilot adjusts the curve itself, its next step is not the owner's to weigh.
            if (choice === 'auto' && stored === 'auto' && st.mode === 'autopilot') change = null;
            var list = card();
            if (change) {
                var big = el('div', undefined, 'setup-offset');
                var line = el('p'); line.append(el('span', signed(change.from)), el('span', '→'), el('strong', signed(change.to)));
                big.append(line, el('p', a(choice === 'auto' ? 'curve_by_autopilot' : 'curve_menu'), 'setup-row-detail'));
                list.appendChild(big);
            } else if (Number.isFinite(curve.offset))
                list.appendChild(factRow(a('curve_current'), signed(curve.offset), choice === 'self' && rec && rec.to === rec.from ? a('curve_no_change') : ''));
            if (curve.wait) list.appendChild(factRow(a('curve_rec_row'), inDays(Math.max(1, curve.wait.needed - curve.wait.days))));
            // Autopilot's change, while it is still the offset in force (a later change supersedes it).
            var adjusted = curve.adjusted && (curve.offset === null || curve.offset === undefined || curve.offset === curve.adjusted.to) ? curve.adjusted : null;
            if (adjusted && editing) {
                var latest = factRow(a('curve_latest'), '', signed(adjusted.from) + ' → ' + signed(adjusted.to));
                latest.lastChild.replaceWith(smallAction(a('curve_undo'), function () {
                    confirmChange(a('curve_undo'), a('saved_curve', {from: signed(adjusted.to), to: signed(adjusted.from)}), function () { curveStep(ret, choice); }, async function () {
                        st.curve = await emit('heating_curve_undo'); ap.curve = 'self';
                        summary(a('saved_curve_choice', {choice: a('curve_self')}));
                    });
                }));
                list.appendChild(latest);
            }
            if (rec || curve.wait) list.appendChild(navRow('', a('curve_based_on'), '', function () {
                curveFacts(curve, function () { curveStep(ret, choice); });
            }));
            if (list.childElementCount) facts.append(caption(a(change ? 'curve_rec_label' : 'curve_offset')), list);
        }
        var go = button(ret ? a('save') : t('next'), function () {
            if (!ret) { ap.curve = choice; pumpStep(); return; }
            if (!editing) {
                ap.curve = choice;
                if (ret === summary) ap.saved.curve = choice;
                ret(); return;
            }
            var apply = async function () {
                await emit('heating_curve', {value: choice});
                ap.curve = choice;
                if (st.curve) st.curve.choice = choice;
                summary(a('saved_curve_choice', {choice: a(choice === 'auto' ? 'curve_auto' : 'curve_self')}));
            };
            if (choice === stored) { ret(); return; }
            if (choice !== 'auto') { busy(go, apply); return; }
            busy(go, async function () {
                var move = await emit('heating_curve_preview', {value: choice});
                if (!move) { await apply(); return; }
                confirmChange(a('curve_title'), a('saved_curve', {from: signed(move.from), to: signed(move.to)}),
                    function () { curveStep(ret, choice); }, apply);
            });
        }, true);
        shell.append(radios('ap-curve', [
            {id: 'auto', title: a('curve_auto'), detail: a('curve_auto_desc')},
            {id: 'self', title: a('curve_self'), detail: a('curve_self_desc')},
        ], choice, function (v) { choice = v; show(); }), facts, go);
        back(ret || function () { rangeStep(); });
        emit('heating_curve_status').then(function (now) {
            if (now && ap.status) { ap.status.curve = now; stored = now.choice; }
            return now;
        }, function (err) { if (go.isConnected) fail(err); return st.curve; }).then(function (now) {
            if (go.isConnected) { curve = now || null; show(); }
        });
    }
    /** The offset the owner is told to set, or the one the readings point to; null when it fits. */
    function curveChange(curve) {
        if (curve.advice && curve.advice.to !== undefined && Number.isFinite(curve.offset) && curve.advice.to !== curve.offset)
            return {from: curve.offset, to: curve.advice.to};
        var rec = curve.recommend;
        return rec && rec.to !== rec.from ? {from: rec.from, to: rec.to} : null;
    }
    /** What a recommendation stands on, or how far the readings have come. */
    function curveFacts(curve, then) {
        clear(a('curve_based_on'), '');
        viewed('heating_curve_facts', 'heating');
        var rec = curve.recommend, list = card();
        var fact = function (label, value) { list.appendChild(factRow(label, '', value)); };
        if (rec) {
            var target = num(rec.target, 1) + ' °C';
            if (typeof rec.readings === 'number') fact(a('curve_fact_readings', {n: rec.days}), a('curve_fact_readings_value', {count: count(rec.readings)}));
            if (typeof rec.heatLoss === 'number') fact(a('curve_fact_heatloss'), a('curve_fact_heatloss_value', {w: count(rec.heatLoss)}));
            fact(!rec.measured ? a('curve_fact_step_default') : rec.offsets ? a('curve_fact_step_at', {offsets: offsetList(rec.offsets)}) : a('curve_fact_step_measured'),
                a('curve_fact_step_value', {k: num(rec.stepK, 1)}));
            fact(rec.needed === rec.from ? a('curve_fact_hold', {target: target})
                : a(rec.supplyK > 0 ? 'curve_fact_need_up' : 'curve_fact_need_down', {target: target, k: num(Math.abs(rec.supplyK), 1)}), signed(rec.needed));
        } else fact(a('curve_fact_history'), a('curve_fact_history_value', {days: curve.wait.days, needed: curve.wait.needed}));
        shell.appendChild(list);
        back(then);
    }
    function num(v, digits) { return Number(v).toFixed(digits).replace('.', a('decimal')); }
    function count(v) {
        try { return new Intl.NumberFormat(document.documentElement.lang || undefined).format(v); } catch (e) { return String(v); }
    }
    function offsetList(offsets) {
        var s = offsets.map(signed);
        return s.length < 2 ? s.join('') : s.slice(0, -1).join(', ') + ' ' + a('hw_and') + ' ' + s[s.length - 1];
    }
    function inDays(n) { return n === 1 ? a('curve_later_one') : a('curve_later', {n: n}); }
    function outdoorText(st) {
        return st.outdoorSensor ? st.outdoorName || a('sensor') : a('use_forecast');
    }
    function indoorText(homey) {
        return !homey ? t('nibe') : selected.length === 1 ? a('indoor_homey_one') : a('indoor_homey', {n: selected.length});
    }
    function curveText(curve, choice) {
        var change = choice === 'auto' ? null : curve && curveChange(curve);
        return a(choice === 'auto' ? 'curve_auto' : 'curve_self') + (change ? ' · ' + signed(change.from) + ' → ' + signed(change.to) : '');
    }
    /** Autopilot's own rows, on the summary and on the last step before it starts. */
    function autopilotRows(ret) {
        var st = ap.status || {}, range = rangeOf(ap.range || st.range);
        return card(
            navRow('thermometer', a('row_range'), RANGE_IDS.indexOf(range) < 0 ? '—' : modeText(range), function () { rangeStep(ret); }),
            navRow('home', a('home_title'), homeText(), function () { homeStep(ret); }),
            navRow('curve', a('row_curve'), curveText(st.curve, ap.curve || (st.curve && st.curve.choice) || 'self'), function () { curveStep(ret); }));
    }
    function sensorRows(ret) {
        var st = ap.status || {};
        return card(navRow('home', a('row_in'), indoorText(readHomey || active), function () { apIndoor(ret); }),
            navRow('outdoor', a('row_out'), outdoorText(st), function () { outdoorPicker(ret); }));
    }
    /** What the pump needs for this combination of indoor source and Smart mode. Starting Autopilot,
     *  it is also the last look at every setting. */
    function pumpStep() {
        var st = ap.status;
        var runs = apMode();
        var live = st.mode === 'autopilot' && st.verified;
        var verifyBt1 = runs && !live;
        var leaving = live && !runs;
        heatingScreen(leaving ? a('stop_live') : t('setup_pump'), verifyBt1 ? 5 : 0);
        viewed('heating_check', 'heating');
        if (verifyBt1) {
            shell.append(autopilotRows(pumpStep), caption(a('group_sensors')), sensorRows(pumpStep));
            if (!st.prices) shell.appendChild(footnote(a('prices_fixed')));
            if (st.spaOn) shell.appendChild(footnote(a('spa_note')));
            shell.appendChild(managedNote());
        }
        if (leaving) shell.append(card(factRow(a('row_smart'), apBadge({mode: ap.choice}))), footnote(a('return_reminder')));
        var onPump = el('ul', undefined, 'setup-card setup-checklist');
        if (indoorPending()) {
            onPump.appendChild(checkRow(null, t('enable_title'), t('enable_detail')));
            onPump.appendChild(checkRow(null, t('zone_title'), t('zone_detail')));
            onPump.appendChild(checkRow(null, t('control_title'), t('control_detail')));
        }
        var roomOk = st.roomControl === null || st.roomControl === undefined ? null : st.roomControl === 0;
        if (runs) onPump.appendChild(checkRow(roomOk, a('room_control'),
            a(roomOk === false ? 'room_control_on' : roomOk ? 'room_control_off' : 'room_control_unknown')));
        else if (!leaving) onPump.appendChild(checkRow(null, a('room_control'), a('room_control_optional')));
        if (runs) onPump.appendChild(checkRow(live ? true : null, a('bt1'), a('bt1_detail')));
        if (onPump.childElementCount) shell.append(caption(t('on_pump')), onPump);
        var blocked = runs && !roomOk;
        if (blocked) {
            var retry = button(a('retry_check'), function () {
                busy(retry, async function () { ap.status = await smartStatus(); pumpStep(); });
            }, true);
            shell.appendChild(retry);
        }
        var needsPump = indoorPending() || verifyBt1 || leaving;
        var confirmed = !needsPump;
        if (needsPump) shell.appendChild(card(pickRow('checkbox', 'pump-confirm',
            {title: a(verifyBt1 ? 'verify_confirm' : leaving && !indoorPending() ? 'bt1_off' : 'pump_confirm')},
            function (on) { confirmed = on; sync(); })));
        if (indoorPending()) shell.appendChild(footnote(t('feed_short')));
        if (verifyBt1 && options.mode === 'pair') shell.appendChild(footnote(a('pair_check')));
        var labelText = verifyBt1 ? a(options.mode === 'pair' ? 'check_pump' : 'start_live') :
            leaving ? a('stop_live') : needsPump ? t('verify') : t('save_section');
        var go = button(labelText, function () { busy(go, async function () {
            if (blocked || !confirmed) return;
            if (runs || leaving) {
                var fresh = await smartStatus();
                if ((runs && fresh.roomControl !== 0) || fresh.mode !== st.mode || fresh.verified !== st.verified) {
                    ap.status = fresh;
                    if (fresh.mode !== st.mode || fresh.verified !== st.verified) summary(); else pumpStep();
                    return;
                }
                st = fresh;
            }
            try { await applySetup(); } catch (err) {
                if (!verifyBt1 && !leaving) throw err;
                interrupted(err);
            }
        }); }, true);
        async function applySetup() {
            var results = [];
            if (runs && options.mode === 'repair') await saveIndoor();
            // No writes from browsing the example, changing planners or leaving setup.
            if (verifyBt1) {
                if (ap.range && (options.mode === 'pair' || st.range !== ap.range || ap.expensive))
                    await emit('heating_range', ap.range === 'save' && ap.expensive ? {value: ap.range, expensive: ap.expensive} : {value: ap.range});
                if (ap.home && (st.home || Object.keys(ap.home).length)) await emit('heating_home', ap.home);
                if (ap.curve && (options.mode === 'pair' || !st.curve || st.curve.choice !== ap.curve))
                    await emit('heating_curve', {value: ap.curve});
            }
            if (indoorPending()) {
                var indoor = await emit('activate_indoor', draft());
                active = true; config = draft(); config.state = 'active'; validated = false;
                results.push([degrees(indoor.measured), t('success_received')]);
            }
            if (verifyBt1) {
                var checked = await emit('activate_autopilot');
                if (checked && Number.isFinite(checked.fed)) results.push([degrees(checked.fed), a('outdoor') + ' · BT1']);
                // Pairing: verified on the pump now, saved on the new Heating device when it is added.
                if (options.mode === 'pair') { ap.saved = ap.saved || {}; ap.saved.mode = 'autopilot'; ap.saved.verified = true; }
            } else if (ap.choice !== st.mode) {
                await emit('smart_choose', {value: ap.choice});
            }
            ap.status = await smartStatus();
            if (ap.status.mode !== ap.choice || (verifyBt1 && !ap.status.verified)) throw new Error(a('unknown'));
            if (verifyBt1 && indoorReading(ap.status)) results.push(indoorReading(ap.status));
            ap.picked = false;
            finished(results, leaving, verifyBt1);
        }
        function sync() { go.disabled = blocked || !confirmed; }
        sync();
        shell.appendChild(go);
        back(verifyBt1 ? function () { curveStep(); }
            : leaving && !active && !readHomey ? function () { steer(summary); } : function () { temperature(); });
    }
    function interrupted(err) {
        clear(a('retry_check'), a('unknown'));
        viewed('heating_interrupted', 'heating');
        fail(err);
        var retry = button(a('retry_check'), function () {
            busy(retry, async function () {
                var st = await smartStatus();
                ap.status = st;
                var complete = st.mode === ap.choice && (!apMode() || st.verified), range = rangeOf(st.range);
                clear(t('heating'), '');
                shell.appendChild(card(factRow(a('row_smart'), apBadge(st)),
                    RANGE_IDS.includes(range) && factRow(a('row_range'), modeText(range)),
                    st.curve && factRow(a('row_curve'), a(st.curve.choice === 'auto' ? 'curve_auto' : 'curve_self'))));
                if (apMode() && !complete) shell.appendChild(footnote(a('return_reminder')));
                shell.appendChild(button(complete ? a('done') : t('setup_pump'), complete ? summary : pumpStep, true));
                back(hub);
            });
        }, true);
        shell.appendChild(retry); back(hub);
    }
    function finished(results, leftAutopilot, started) {
        clear(t('heating'), '');
        viewed('heating_checked', 'heating');
        var success = el('section', undefined, 'setup-success'); success.setAttribute('role', 'status');
        var check = el('div', '', 'setup-success-check'); check.setAttribute('aria-hidden', 'true');
        success.append(check, el('h2', started ? a(options.mode === 'pair' ? 'success_added' : 'success_title') : a('saved_setup')));
        results.forEach(function (r) {
            var reading = el('div', undefined, 'setup-success-reading');
            reading.append(el('strong', r[0]), el('span', r[1])); success.appendChild(reading);
        });
        if (started && options.mode === 'repair') {
            var range = rangeOf(ap.range || ap.status.range);
            if (RANGE_IDS.includes(range)) {
                var comfort = el('div', undefined, 'setup-success-reading');
                comfort.append(el('strong', rangeName(range)), el('span', a('row_range')));
                success.appendChild(comfort);
            }
            success.append(el('p', a('learning_next')),
                el('p', a('exp_follow', {widget: a('exp_widget')})), smallAction(a('exp_title'), expect));
        }
        if (leftAutopilot) success.appendChild(el('p', a('row_smart') + ' · ' + apBadge(ap.status)));
        shell.appendChild(success);
        shell.appendChild(button(t('next'), summary, true));
    }
    /** Heating Setup: every setting with its value, each opening its own screen. */
    function summary(receipt) {
        var st = ap.status || {};
        ap.choice = st.mode;
        ap.picked = false;
        heatingSet = true;
        clear(t('heating'), '');
        viewed('heating_summary', 'heating');
        if (typeof receipt === 'string') savedNote(receipt);
        // Autopilot's rows only while it runs; its answers are kept when it is off.
        var runs = st.mode === 'autopilot';
        shell.appendChild(card(navRow('mode', a('row_smart'), apBadge(st), function () { steer(summary); }),
            heating.zones && navRow('zone', a('row_zone'), zoneLabel() || '—', function () { zones(summary); })));
        if (runs && st.hotwaterSpa) shell.appendChild(footnote(a('hw_spa_note')));
        if (runs) shell.append(caption(a('group_autopilot')), autopilotRows(summary));
        shell.appendChild(caption(a('group_sensors')));
        var sensors = shell.appendChild(runs ? sensorRows(summary)
            : card(navRow('home', a('row_in'), indoorText(useHomey), function () { temperature(summary); })));
        if (runs) shell.appendChild(managedNote());
        shell.appendChild(finishButton(heating));
        back(hub);
        if (runs) homeRows(sensors, summary, homeSaveNow(summary)).catch(function () {});
    }
    /** Main Setup (Repair, while Autopilot runs): the settings every device with Autopilot shares. */
    function mainSetup(receipt) {
        clear(t('main'), '');
        viewed('home_summary');
        if (typeof receipt === 'string') savedNote(receipt);
        homeRows(shell.appendChild(el('div')), mainSetup, homeSaveNow(mainSetup)).catch(function (err) { fail(err); });
        shell.appendChild(finishButton(sections[0]));
        back(selection);
    }
    // ---- Smart mode (pairing and Repair, a step of its function's setup). Away is a capability on
    // the device, not a step here.
    // One Smart mode state per function: pairing sets up heating and hot water in one session.
    var aps = {};
    var ap = {status: null, choice: 'off'};
    function useAp(role) {
        ap = aps[role] = aps[role] || {status: null, choice: 'off', role: role};
        return ap;
    }
    async function smartStatus() {
        var state = ap;
        var st = await emit('smart_status', {role: state.role});
        if (!st) throw new Error(t('request_timeout'));
        if (options.mode === 'pair' && state.saved) {
            st = Object.assign({}, st);
            if (state.saved.mode) st.mode = state.saved.mode;
            if (state.saved.verified) st.verified = true;
            if (state.saved.home) st.home = state.saved.home;
            if (state.saved.household) st.household = state.saved.household;
            if (state.saved.comfort) st.comfort = state.saved.comfort;
            if (state.saved.legionella) st.legionella = state.saved.legionella;
        }
        return st;
    }
    // A previous test installation can be identified, never selected or silently promoted to live.
    function smartPicker(st, changed) {
        var choices = [];
        // Hot water is only planned by hourly prices. One already running keeps the choice: its card says what is missing.
        var priceless = ap.role === 'hotwater' && st.prices === false && st.mode !== 'autopilot';
        if (st.autopilot !== false) choices.push({id: 'autopilot', title: a('choose_on'), disabled: priceless,
            detail: priceless ? Homey.__('autopilot.energy.no_prices') : a('choose_on_desc_' + ap.role)});
        if (st.spa) choices.push({id: 'spa', title: a('choose_spa'), detail: a('choose_spa_desc')});
        choices.push({id: 'off', title: a('choose_off'), detail: a('choose_off_desc_' + ap.role)});
        return radios('smart-choice', choices, ap.choice, function (v) {
            ap.choice = v; ap.picked = true;
            if (changed) changed();
        });
    }
    /** Smart mode is a step of its function's setup, so its pages carry that setup's name. */
    function setupTitle() {
        var fn = ap.role || options.role;
        return t({heating: 'heating', hotwater: 'hotwater', pool: 'pool', cooling: 'cooling'}[fn] || 'title');
    }
    /** The indoor temperature now and the thermostat Autopilot steers it to, for the success screen. */
    function indoorReading(st) {
        if (!st || typeof st.indoor !== 'number') return null;
        return [degrees(st.indoor), typeof st.target === 'number' ? a('success_indoor', {target: localNumber(st.target)}) : a('success_indoor_now')];
    }
    function apMode() { return ap.choice === 'autopilot'; }
    function a(key, tokens) {
        var text = Homey.__('pair.setup.smart.' + key);
        Object.keys(tokens || {}).forEach(function (k) { text = text.split('__' + k + '__').join(tokens[k]); });
        return text;
    }
    function apBadge(status) {
        if (status.mode === 'autopilot') return a('choose_on');
        if (status.mode === 'test') return a('choose_on') + ' · ' + a('mode_simulated');
        return a(status.mode === 'spa' ? 'badge_spa' : 'badge_off');
    }
    /** One of several, as rows of one card. `values`: id, title, detail, value, disabled. */
    function radios(name, values, current, onchange) {
        return card.apply(null, values.map(function (v) {
            return pickRow('radio', name, Object.assign({}, v, {checked: v.id === current}), onchange);
        }));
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
    /** Smart mode for pool and cooling: a choice of its own, with nothing more to set up. */
    async function smart() {
        clear(setupTitle(), '');
        viewed('smart_mode', options.role);
        var loading = el('p', t('checking')); shell.appendChild(loading); back(hub);
        try {
            var status = await smartStatus();
            if (!loading.isConnected) return;
            ap.status = status;
        } catch (err) { if (loading.isConnected) { loading.remove(); fail(err); } return; }
        loading.remove();
        var st = ap.status;
        if (!ap.picked) ap.choice = st.mode;
        var save = button(a('save'), function () {
            if (ap.choice === 'test' || ap.choice === st.mode) { hub(); return; }
            busy(save, async function () {
                await emit('smart_choose', {value: ap.choice});
                ap.picked = false;
                done(a('saved'));
            });
        }, true);
        shell.append(smartPicker(st), save);
    }
    // ---- Hot water setup (pairing and Repair): Smart mode; for Autopilot then the tank, the
    // household and comfort, numbered, and a last step that turns it on. Settings with a good default
    // (legionella, solar) are not asked: the last step shows them with the rest. Later visits open
    // on the same settings. The answers wait in `ap.hw` until Turn on Autopilot saves them; once Autopilot runs,
    // a change from the summary saves at once. The tank is saved with the section (Save changes),
    // and goes with Turn on Autopilot too, which needs it.
    // Pairing has no device to ask: the same list as HOTWATER_COMFORTS (hotwater-comfort.ts).
    var HW_COMFORTS = ['comfort', 'balanced', 'save'];
    var LEGIONELLA_MIN = 55, LEGIONELLA_MAX = 70, LEGIONELLA_DAYS = [7, 14, 21, 28], LEGIONELLA_RECOMMENDED = {c: 65, days: 14};
    function hwSection() { return sections.filter(function (s) { return s.role === 'hotwater' && s.content; })[0] || null; }
    function hwSelect() { var s = hwSection(); return s && s.content.querySelector('select'); }
    function hwRuns() { return ap.status && ap.status.mode === 'autopilot'; }
    /** A tank Autopilot can plan with: picked, and a custom size in range. */
    function hwTankPicked() {
        var select = hwSelect();
        if (!select) return !!(ap.status && ap.status.tank);
        return select.value !== 'none' && !hwSection().content.querySelector('input:invalid');
    }
    function hwTankText() {
        var section = hwSection();
        return section ? tankText(section.content) || a('hw_tank_not_set') : null;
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
     *  views read. `required`: Autopilot plans in litres, so no estimate is no choice then. */
    function tankRows(content, required, changed) {
        var select = content.querySelector('select'), litres = content.querySelector('.tank-litres'), limits = content.config;
        function row(id, title, detail, value, disabled) {
            return pickRow('radio', 'tank', {id: id, title: title, detail: detail, value: value, checked: select.value === id && !disabled, disabled: disabled}, pick);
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
        rows.push(row('custom', Homey.__('pair.tank.custom'), a('hw_tank_range', {min: count(limits.minLitres), max: count(limits.maxLitres)})), size);
        shell.append(card.apply(null, rows),
            card(row('none', Homey.__('pair.tank.auto'), required ? a('hw_tank_required') : '', '', required)));
    }
    /** What Back on the tank screen puts back. */
    function keepTank(content) {
        var select = content.querySelector('select'), litres = content.querySelector('.tank-litres');
        var was = [select.value, litres.value];
        return function () { select.value = was[0]; litres.value = was[1]; select.onchange(); };
    }
    function hwTankChoice() {
        var select = hwSelect();
        if (!select) return undefined;
        return {tankId: select.value, litres: Number(hwSection().content.querySelector('.tank-litres').value) || null};
    }
    /** What the setup offers before it saves anything: the stored answers, else the defaults. */
    function hwDraft() {
        if (ap.hw) return ap.hw;
        var st = ap.status || {};
        var h = st.household;
        ap.hw = {
            household: {people: h ? h.people : 2, morningHour: h ? h.morningHour : 7, freeDay: h ? h.freeDay : 'evening',
                workShower: h && h.workShower ? h.workShower : 'both', busyEvenings: h && h.busyEvenings ? h.busyEvenings.slice() : []},
            fresh: !h,
            // A first run starts on Balanced.
            comfort: HW_COMFORTS.indexOf(st.comfort) >= 0 ? st.comfort : 'balanced',
            legionella: st.legionella || LEGIONELLA_RECOMMENDED,
            periodicStays: !!st.periodicStays,
            learned: null
        };
        return ap.hw;
    }
    function hwSteps() { return hwSection() ? ['smart', 'tank', 'household', 'comfort', 'review'] : ['smart', 'household', 'comfort', 'review']; }
    /** A hot water screen, and on the Autopilot path its step. */
    function hwScreen(title, step) {
        clear(title, '');
        if (step) hwStep(step);
    }
    /** "Step n of N" with a bar per step, above the heading: only on the Autopilot path. */
    function hwStep(step) {
        var all = hwSteps();
        progress(all, all.indexOf(step) + 1);
    }
    function progress(all, n) {
        stepsBar.replaceChildren();
        all.forEach(function (s, k) { stepsBar.appendChild(el('i', undefined, k < n ? 'is-on' : '')); });
        stepsBar.appendChild(el('span', a('hw_step', {n: n, total: all.length})));
        stepsBar.hidden = false; stepsBar.style.visibility = '';
    }
    /** Smart mode: the bar's room is kept while Autopilot can be chosen, so choosing it moves nothing. */
    function keepBar(keep, all) {
        if (!keep) { stepsBar.hidden = true; return; }
        progress(all, 1); stepsBar.style.visibility = 'hidden';
    }
    var hwCurrent = null;
    async function hwOpen(section) {
        hwCurrent = section;
        useAp('hotwater');
        hwScreen(t('hotwater'));
        var loading = el('p', t('checking')); shell.appendChild(loading); back(hub);
        try {
            // Household asks about the working days, so the days off are known first.
            var status = (await Promise.all([smartStatus(), loadDays().catch(function () {})]))[0];
            if (!loading.isConnected) return;
            ap.status = status;
        } catch (err) { if (loading.isConnected) { loading.remove(); fail(err); } return; }
        loading.remove();
        if (!ap.picked) ap.choice = ap.status.mode;
        var hw = hwDraft();
        // What Autopilot learned of the household (Repair): a household never answered starts from it.
        if (options.mode !== 'pair' && hw.learned === null) {
            hw.learned = false;
            emit('hotwater_learned', {}).then(function (l) {
                hw.learned = l || false;
                if (!l || !hw.fresh) return;
                if (l.work) { hw.household.morningHour = l.work.morningHour; hw.household.workShower = l.work.workShower; }
                if (l.busy) hw.household.busyEvenings = l.busy.days.slice();
                if (l.free) hw.household.freeDay = l.free.freeDay;
            }).catch(function () {});
        }
        // As Heating: later visits open on the settings.
        if (options.mode === 'pair' ? hwRuns() || ready[section.id] : ap.status.mode !== 'off') hwSummary(); else hwSmart();
    }
    /** Smart mode: Autopilot, Smart Price Adaption where the pump has it, or Off. */
    function hwSmart(ret) {
        var st = ap.status;
        hwScreen(a('row_smart'));
        viewed('hotwater_smart', 'hotwater');
        var go = button('', function () {
            if (ap.choice === 'autopilot') {
                if (hwRuns()) hwSummary(); else if (hwSection()) hwTank(); else hwHousehold();
                return;
            }
            if (ap.choice === st.mode) { ap.picked = false; hwSummary(); return; }
            async function change() {
                var was = st.mode;
                await emit('smart_choose', {value: ap.choice});
                ap.status = await smartStatus(); ap.picked = false;
                hwSummary(was === 'autopilot' ? a('hw_note_back') : '');
            }
            if (hwRuns() && options.mode === 'repair')
                confirmChange(a('stop_live'), a(ap.choice === 'spa' ? 'choose_spa_desc' : 'choose_off_desc_hotwater'),
                    function () { hwSmart(ret); }, change);
            else busy(go, change);
        }, true);
        function sync() {
            var starting = ap.choice === 'autopilot' && !hwRuns();
            if (starting) hwStep('smart'); else keepBar(!hwRuns() && st.prices !== false, hwSteps());
            go.textContent = starting ? t('next') :
                hwRuns() && ap.choice !== 'autopilot' && options.mode === 'repair' ? t('review_changes') : a('save');
        }
        shell.append(smartPicker(st, sync),
            card(navRow('', a('cmp_title'), '', function () { hwCompare(function () { hwSmart(ret); }); }, true)), go);
        sync();
        back(ret ? function () { ap.picked = false; ret(); } : hub);
    }
    /** The tank: required for Autopilot. */
    function hwTank(ret) {
        var content = hwSection().content, restore = keepTank(content);
        var required = ap.choice === 'autopilot';
        hwScreen(a('hw_row_tank'), ret ? null : 'tank');
        viewed('hotwater_tank', 'hotwater');
        var go = button(ret ? a('save') : t('next'), function () { if (ret) ret(); else hwHousehold(); }, true);
        function sync() { go.disabled = required ? !hwTankPicked() : !!content.querySelector('input:invalid'); }
        tankRows(content, required, sync);
        shell.appendChild(go);
        sync();
        back(function () { restore(); if (ret) ret(); else hwSmart(); });
    }
    /** A row of pills, one or several on: `on(id)` says which, `pick(id)` changes it. */
    function pillRow(ids, label, on, pick) {
        var row = el('div', undefined, 'hwp-chips');
        function show() {
            row.querySelectorAll('button').forEach(function (b) {
                var yes = on(b.dataset.id); b.classList.toggle('on', yes); b.setAttribute('aria-pressed', String(yes));
            });
        }
        ids.forEach(function (id) {
            var chip = el('button', label(id), 'hwp-chip hy-nostyle'); chip.type = 'button'; chip.dataset.id = String(id);
            chip.onclick = function (e) { e.preventDefault(); pick(id); show(); };
            row.appendChild(chip);
        });
        show();
        // A long translation wraps the row: then an even two-column grid, not one stretched pill.
        (window.requestAnimationFrame || setTimeout)(function () { if (row.lastChild.offsetTop > row.firstChild.offsetTop) row.classList.add('is-wrapped'); });
        return row;
    }
    /** A setting whose choices need the row's full width. */
    function pillsRow(title, pills) {
        var row = el('div', undefined, 'setup-row is-stacked');
        row.append(rowText(title), pills);
        return row;
    }
    function hwHour(h) { return (h < 10 ? '0' : '') + h + ':00'; }
    /** The household: who lives here and when they use hot water, Autopilot's start before it has learned. */
    function hwHousehold(ret) {
        var hw = hwDraft();
        var answers = JSON.parse(JSON.stringify(hw.household));
        hwScreen(a('hw_household'), ret ? null : 'household');
        viewed('hotwater_household', 'hotwater');
        var people = [1, 2, 3, 4, 5, 6, 7, 8].map(function (n) { return [n, String(n)]; });
        var hours = [4, 5, 6, 7, 8, 9, 10].map(function (h) { return [h, hwHour(h)]; });
        var morning = selectRow(a('hw_morning'), hours, answers.morningHour, function (v) { answers.morningHour = v; });
        // A day off has no working evening; an answer already given for it is kept.
        var working = WEEK.filter(function (d) { return days().indexOf(d) < 0; });
        function showMorning() { morning.hidden = answers.workShower !== 'morning' && answers.workShower !== 'both'; }
        shell.append(
            card(selectRow(a('hw_people'), people, answers.people, function (v) { answers.people = v; })),
            caption(a('hw_working_days')),
            card(pillsRow(a('hw_work'), pillRow(['morning', 'evening', 'both', 'varies'], function (id) { return a('hw_work_' + id); },
                function (id) { return answers.workShower === id; }, function (id) { answers.workShower = id; showMorning(); })),
            morning,
            working.length ? pillsRow(a('hw_busy'), pillRow(working, function (d) { return a('hw_busy_day_' + d); },
                function (d) { return answers.busyEvenings.indexOf(Number(d)) >= 0; },
                function (d) {
                    var k = answers.busyEvenings.indexOf(d);
                    if (k >= 0) answers.busyEvenings.splice(k, 1); else answers.busyEvenings.push(d);
                })) : null),
            caption(a('hw_days_off')),
            card(pillsRow(a('hw_free'), pillRow(['morning', 'daytime', 'evening'], function (id) { return a('hw_free_' + id); },
                function (id) { return answers.freeDay === id; }, function (id) { answers.freeDay = id; }))),
            footnote(a('hw_household_learns')));
        showMorning();
        var go = button(hwAction(ret), function () {
            hwSave(go, 'hotwater_household', answers, ret, function () { hw.household = answers; hw.fresh = false; }, hwComfort);
        }, true);
        shell.appendChild(go);
        back(ret || function () { if (hwSection()) hwTank(); else hwSmart(); });
    }
    /** On a screen opened from a row: from the summary, while Autopilot runs, it saves now; from the
     *  last step it only keeps the answer for Turn on Autopilot. Without `ret`, the next step. */
    function hwAction(ret) { return ret ? a('save') : t('next'); }
    function hwSave(b, event, data, ret, keep, next) {
        if (!ret) { keep(); next(); return; }
        if (ret !== hwSummary || !hwRuns()) { keep(); ret(); return; }
        busy(b, async function () {
            await emit(event, data);
            keep();
            if (options.mode === 'pair') { ret(); return; }
            var detail = {hotwater_household: hwHouseholdText(), hotwater_comfort: rangeName(hwDraft().comfort),
                hotwater_legionella: hwLegionellaText(), solar_save: a('hw_row_solar'), days_off_save: a('hw_days_off')};
            ret(a('saved_now', {name: detail[event]}));
        });
    }
    /** An example day from 06:00, the same for every home: the price by hour, and per mode the litres each
     *  half hour and when it heats. The planner's own starts (hotwater-layers.ts) on a made-up day with a
     *  shower it did not expect at 10:00 and one at 14:00. Drawn with lines that are level a little apart,
     *  and with the litres left where the app says 0 because they are under 40 °C. */
    var HW_FROM = 6, HW_LOW = 40, HW_CHEAP = 1.1;
    var HW_PRICES = [2.1, 2.9, 3, 2.6, 1.8, 1.1, 1.1, 1.1, 1.1, 1.1, 2.9, 3.6, 3.8, 3.4, 2.8, 2.3, 1.9, 1.8, 2, 1.8, 1, 0.8, 0.8, 1.7];
    var HW_DAY = {
        comfort: {heats: [[11, 11.75], [27, 27.75]], name: 220,
            litres: [221.2, 212.5, 197.7, 181.2, 169.1, 162.8, 158.9, 152.9, 145.7, 144.6, 157.1, 180.8, 204.4, 218.5, 222.2, 219.1, 212.4,
                205, 199.4, 196.8, 198.1, 202.6, 207, 208.7, 207.1, 202.6, 195, 185.4, 176.1, 169, 164.7, 162.6, 161.5, 160.7,
                159.9, 159.3, 158.6, 157.9, 157.2, 156.6, 156.8, 160.7, 171.9, 190.2, 208.6, 220, 223.9, 224.1, 223.7]},
        balanced: {heats: [[15.25, 16], [27.25, 27.75]], name: 122,
            litres: [198.1, 189.3, 174.5, 157.9, 145.7, 139.5, 135.6, 129.4, 119.4, 108.3, 100.1, 96.2, 94.9, 94.2, 92.6, 88.8, 83.9,
                84.2, 98.1, 127.1, 160.9, 186.2, 198.0, 200.5, 198.8, 194.3, 186.8, 177.2, 167.9, 160.8, 156.5, 154.3, 153.2, 152.4,
                151.7, 151, 150.3, 149.7, 149.0, 148.4, 148.6, 151.9, 160.9, 174.8, 188.6, 197.5, 200.7, 200.9, 200.5]},
        save: {heats: [[28, 29]], name: 76,
            litres: [189.9, 181.1, 166.2, 149.7, 137.5, 131.2, 127.3, 121.1, 111.1, 100, 91.9, 87.9, 86.6, 86.0, 84.4, 80.5, 75.3,
                70.7, 68.3, 67.4, 66.9, 66.6, 66.2, 65.7, 64.2, 60.3, 53.4, 44.3, 35.5, 28.7, 24.9, 23.2, 22.7, 22.5,
                22.3, 22.1, 21.9, 21.7, 21.5, 21.3, 21.1, 21.3, 24.8, 38.3, 68.3, 111.8, 154, 180.7, 190.5]}};
    /** The example day, `W` wide, with all three modes over the price. `show` marks one of them, `play`
     *  uncovers the day from the left once, and `stop` ends that with the whole day in view. */
    function hwChart(W) {
        var TOP = 18, PLOT_H = 130, BASE = TOP + PLOT_H, FULL = 268, PRICES = BASE + 36, PLAY_MS = 5000;
        var X = function (h) { return (h - HW_FROM) / 24 * W; }, Y = function (l) { return TOP + (FULL - l) / FULL * PLOT_H; };
        var svg = svgEl('svg', {viewBox: '0 0 ' + W + ' ' + (BASE + 58), class: 'hw-chart', role: 'img'});
        var add = function (name, at, text) { return svg.appendChild(svgEl(name, at, text)); };
        // What the day uncovers: each is cut off at its own width.
        var bands = add('svg', {height: BASE}), labels = add('g', {});
        add('line', {x1: 0, y1: Y(HW_LOW), x2: W, y2: Y(HW_LOW), class: 'hw-chart-low'});
        add('text', {x: 2, y: Y(HW_LOW) - 4, class: 'hw-chart-tick'}, a('hw_key_low'));
        var plot = add('svg', {height: BASE}), fill = plot.appendChild(svgEl('path', {class: 'hw-chart-fill'}));
        add('line', {x1: 0, y1: BASE, x2: W, y2: BASE, class: 'hw-chart-axis'});
        HW_PRICES.forEach(function (price, k) {
            add('rect', {x: X(HW_FROM + k) + .8, y: PRICES - price * 7.4, width: W / 24 - 1.6, height: price * 7.4, rx: 1.5,
                class: 'hw-chart-price' + (price <= HW_CHEAP ? ' is-heated' : '')});
        });
        // Each label centred on its hour; the ends held inside the chart.
        [6, 12, 18, 24, 30].forEach(function (h) {
            add('text', {x: X(h), y: BASE + 52, 'text-anchor': h === 6 ? 'start' : h === 30 ? 'end' : 'middle', class: 'hw-chart-tick'}, hwHour(h > 24 ? h - 24 : h));
        });
        var modes = HW_COMFORTS.map(function (id) {
            var m = HW_DAY[id], d = smooth(m.litres.map(function (l, k) { return [X(HW_FROM + k / 2), Y(l)]; }));
            return {id: id, d: d, litres: m.litres, line: plot.appendChild(svgEl('path', {d: d})), dot: add('circle', {r: 4, class: 'hw-chart-dot'}),
                name: add('text', {x: X(16.9), y: Y(m.name)}, rangeName(id))};
        });
        var heats = [], at = 24;
        // `hours` of the day in view.
        function draw(hours) {
            at = hours;
            var shown = function (from, over) { return Math.max(0, Math.min(1, (HW_FROM + hours - from) / over)); };
            [bands, plot].forEach(function (part) { part.setAttribute('width', X(HW_FROM + hours)); });
            modes.forEach(function (m) {
                var k = Math.min(m.litres.length - 2, Math.floor(hours * 2)), l = m.litres[k] + (m.litres[k + 1] - m.litres[k]) * (hours * 2 - k);
                m.dot.setAttribute('cx', X(HW_FROM + hours)); m.dot.setAttribute('cy', Y(l));
                m.dot.style.opacity = 1 - shown(HW_FROM + 23.2, .8);
                m.name.style.opacity = shown(16.9, 1.2);
            });
            heats.forEach(function (heat) { heat.label.style.opacity = shown(heat.from, 1.2); });
        }
        function show(id) {
            svg.setAttribute('aria-label', a('hw_comfort_example') + ', ' + rangeName(id) + ': ' + a('hw_comfort_line_' + id));
            modes.forEach(function (m) {
                var on = m.id === id ? ' is-mode' : '';
                m.line.setAttribute('class', 'hw-chart-line' + on); m.dot.setAttribute('class', 'hw-chart-dot' + on); m.name.setAttribute('class', 'hw-chart-name' + on);
                if (!on) return;
                fill.setAttribute('d', m.d + 'L' + W + ' ' + BASE + 'L0 ' + BASE + 'Z');
                // Over the other modes' lines.
                plot.append(m.line); svg.append(m.dot, m.name);
            });
            bands.replaceChildren(); labels.replaceChildren();
            heats = HW_DAY[id].heats.map(function (b) {
                bands.appendChild(svgEl('rect', {x: X(b[0]), y: TOP, width: X(b[1]) - X(b[0]), height: PLOT_H, class: 'hw-chart-band'}));
                // Near the right edge it ends there: the word is longer in some languages.
                var x = X((b[0] + b[1]) / 2), edge = x > W - 36;
                return {from: b[0], label: labels.appendChild(svgEl('text', {x: edge ? W : x, y: 12, 'text-anchor': edge ? 'end' : 'middle', class: 'hw-chart-label'}, a('hw_key_heats')))};
            });
            draw(at);
        }
        var end = function () {};
        return {svg: svg, show: show, stop: function () { end(); draw(24); },
            play: function () { end = glide(function (t) { if (t < 1 && !svg.isConnected) { end(); return; } draw(24 * t); }, PLAY_MS); }};
    }
    /** Hot water mode: how much hot water Autopilot keeps, with an example day. */
    function hwComfort(ret) {
        var hw = hwDraft();
        var current = hw.comfort;
        hwScreen(a('hw_row_comfort'), ret ? null : 'comfort');
        viewed('hotwater_mode', 'hotwater');
        var panel = el('div', undefined, 'setup-chart');
        var legend = chartLegend([['is-water', 'hw_key_water'], ['is-price', 'range_key_price'], ['is-cheap', 'hw_key_cheap']]);
        var chart = null;
        // Another mode only moves the marking: the day is not played again.
        function show(id) {
            if (current !== id) chart.stop();
            current = id;
            chart.show(id);
        }
        var go = button(hwAction(ret), function () {
            if (ret === hwSummary && current === hw.comfort) { ret(); return; }
            hwSave(go, 'hotwater_comfort', {value: current}, ret, function () { hw.comfort = current; }, hwReview);
        }, true);
        shell.append(radios('hw-comfort', HW_COMFORTS.map(function (id) {
            return {id: id, title: rangeName(id), detail: a('hw_comfort_line_' + id)};
        }), current, show), caption(a('hw_comfort_example')), card(panel), go);
        chart = hwChart(panel.clientWidth || 330);
        panel.append(chart.svg, legend);
        show(current);
        chart.play();
        back(ret || function () { hwHousehold(); });
    }
    /** Legionella: how hot, and the days between on average. */
    function hwLegionella(ret) {
        var hw = hwDraft(), value = {c: Math.round(hw.legionella.c), days: hw.legionella.days};
        hwScreen(a('hw_legionella_title'));
        viewed('hotwater_legionella', 'hotwater');
        var degreesList = [], days = function (d) { return a('hw_legionella_days', {n: d}); };
        for (var c = LEGIONELLA_MIN; c <= LEGIONELLA_MAX; c++) degreesList.push([c, c + ' °C']);
        var recommended = function (text) { return a('hw_legionella_recommended', {value: text}); };
        var go = button(hwAction(ret), function () {
            hwSave(go, 'hotwater_legionella', value, ret, function () { hw.legionella = value; });
        }, true);
        shell.append(card(
            selectRow(a('hw_legionella_temperature'), degreesList, value.c, function (v) { value.c = v; }, recommended(LEGIONELLA_RECOMMENDED.c + ' °C')),
            selectRow(a('hw_legionella_interval'), LEGIONELLA_DAYS.map(function (d) { return [d, days(d)]; }), value.days, function (v) { value.days = v; },
                recommended(days(LEGIONELLA_RECOMMENDED.days)))),
            footnote(a('hw_legionella_when')), footnote(a(hw.periodicStays ? 'hw_legionella_own' : 'hw_legionella_note')), go);
        back(ret);
    }
    function kw(w) { return w === null || w === undefined ? '' : num(w / 1000, 1).replace('-', '−') + ' kW'; }
    // Solar is the home's, not one device's (solar-surplus.ts): every device that uses Autopilot
    // shares one answer, so Hot water setup and Heating setup share this draft and one screen.
    var solarDraft = null, solarLoad = null;
    /** The home's energy meters, once a visit: Solar shows only where one is found, and an owner
     *  who never answered gets the default, solar excess on and tomorrow's sun off. */
    function solarScan() {
        if (solarLoad) return solarLoad;
        solarLoad = emit('solar_scan').catch(function () { return null; }).then(function (scan) {
            scan = scan && scan.meters ? scan : {meters: [], failed: true};
            var never = scan.live === null || scan.live === undefined;
            var solar = {live: never ? true : !!scan.live, forecast: never ? false : !!scan.forecast};
            if (scan.meter || scan.meters.length) solar.meter = scan.meter || scan.meters[0].id;
            solarDraft = {scan: scan, solar: solar, dirty: never};
            return solarDraft;
        });
        return solarLoad;
    }
    // The home's default days off, in week order (0 is Sunday), shared as solar is.
    var WEEK = [1, 2, 3, 4, 5, 6, 0];
    var daysDraft = null, daysLoad = null;
    function days() { return daysDraft ? daysDraft.days : [6, 0]; }
    function loadDays() {
        daysLoad = daysLoad || emit('days_off').then(function (home) {
            daysDraft = {days: home.days, flow: home.flow, dirty: false};
            return daysDraft;
        }).catch(function (err) { daysLoad = null; throw err; });
        return daysLoad;
    }
    function daysText() {
        return days().map(function (d) { return a('hw_busy_day_' + d); }).join(', ') || a('days_off_none');
    }
    // Pairing can be cancelled or a device deselected before Add. Only commit the
    // shared settings after the selected Autopilot devices have actually been added.
    // Any of them carries the settings: which one's setup they were changed in doesn't matter.
    function startsAutopilot(role) {
        var state = aps[role];
        return !!state && !!state.saved && state.saved.mode === 'autopilot';
    }
    function pendingHome(draft) {
        return !!draft && !!draft.pending && sections.some(function (s) { return startsAutopilot(fnOf(s)); });
    }
    api.applyHome = async function (created) {
        // Progress removes completed sections from the review. Only commit shared
        // settings for a device that actually made it to Homey, including retries.
        if (!Object.keys(aps).some(function (role) { return created.has(role) && startsAutopilot(role); })) return;
        async function apply(draft, event, data) {
            if (!draft || !draft.pending) return;
            await emit(event, data(), true);
            draft.pending = false;
        }
        await apply(solarDraft, 'solar_save', function () { return solarDraft.solar; });
        await apply(daysDraft, 'days_off_save', function () { return {days: daysDraft.days}; });
    };
    function solarFound() { return !!solarDraft && solarDraft.scan.meters.length > 0; }
    function solarText() {
        var s = solarDraft.solar;
        if (!solarFound()) return solarDraft.scan.refused ? t('no_access') : a('solar_no_meter');
        return [s.live && a('row_solar'), s.forecast && a('solar_row_forecast')].filter(Boolean).join(' · ') || a('badge_off');
    }
    /** Home settings: what every device that uses Autopilot shares. Days off, and solar,
     *  which without a meter says what it needs. `save(button, event, data, keep, name)` keeps a changed answer the way
     *  the setup it is opened from does. Settles when the days off are known. */
    function homeRows(after, ret, save) {
        var list = null;
        function add(row, first) {
            if (!after.isConnected) return;
            if (!list) { list = card(); after.after(caption(a('group_home')), list); }
            if (first) list.prepend(row); else list.appendChild(row);
        }
        solarScan().then(function () {
            if (!solarDraft.scan.failed) add(navRow('sun', a('hw_row_solar'), solarText(), function () { solarScreen(ret, save); }));
        });
        return loadDays().then(function () {
            add(navRow('calendar', a('hw_days_off'), daysText(), function () { daysScreen(ret, save); }), true);
        });
    }
    /** Saves a home setting at once, then `ret` with what was saved. */
    function homeSaveNow(ret) {
        return function (go, event, data, keep, name) {
            busy(go, async function () {
                await emit(event, data); keep(false);
                ret(options.mode === 'repair' ? name : undefined);
            });
        };
    }
    /** Days off: the weekdays that are days off when no Flow says otherwise. */
    function daysScreen(ret, save) {
        var picked = days().slice();
        clear(a('hw_days_off'), '');
        viewed('days_off');
        var pills = pillRow(WEEK, function (d) { return a('hw_busy_day_' + d); },
            function (d) { return picked.indexOf(Number(d)) >= 0; },
            function (d) { picked = WEEK.filter(function (x) { return (picked.indexOf(x) >= 0) !== (x === d); }); });
        pills.classList.add('is-week');
        var go = button(a('save'), function () {
            save(go, 'days_off_save', {days: picked}, function (dirty) { daysDraft.days = picked; daysDraft.dirty = dirty; }, a('hw_days_off'));
        }, true);
        shell.appendChild(card(pillsRow(a('days_off_default'), pills)));
        // The Flow card is on Main only while Autopilot runs hot water.
        if (daysDraft.flow || (aps.hotwater && aps.hotwater.choice === 'autopilot')) {
            shell.appendChild(helpNote(a('days_off_flow'), a('days_off_examples'), 'flows.html#day-type'));
        }
        shell.append(footnote(a('solar_intro')), go);
        back(ret);
    }
    /** Solar: the two switches, and the meter where there are several. `save` gets the button and
     *  the answer (`homeRows`). */
    function solarScreen(ret, save) {
        var d = solarDraft;
        var solar = {live: d.solar.live, forecast: d.solar.forecast, meter: d.solar.meter};
        clear(a('hw_row_solar'), '');
        viewed('solar');
        if (!solarFound()) {
            if (d.scan.refused) shell.appendChild(card(factRow(a('solar_meter'), t('no_access'))));
            shell.append(footnote(a('solar_needs')), accessNote('access_meter'));
            back(ret);
            return;
        }
        shell.appendChild(card(
            pickRow('checkbox', 'solar-live', {title: a('solar_live'), detail: a('solar_live_hint'), checked: solar.live}, function (v) { solar.live = v; }),
            pickRow('checkbox', 'solar-forecast', {title: a('solar_forecast'), detail: a('solar_forecast_hint'), checked: solar.forecast}, function (v) { solar.forecast = v; })));
        if (d.scan.meters.length > 1) shell.append(caption(a('solar_meter')), radios('solar-meter', d.scan.meters.map(function (m) {
            return {id: m.id, title: m.name, value: kw(m.w)};
        }), solar.meter, function (id) { solar.meter = id; }));
        var go = button(a('save'), function () {
            save(go, 'solar_save', solar, function (dirty) { d.solar = solar; d.dirty = dirty; }, a('hw_row_solar'));
        }, true);
        shell.append(footnote(a('solar_intro')), accessNote('access_meter'), go);
        back(ret);
    }
    /** Hot water's home settings: saved at once on the summary, else with Turn on Autopilot. */
    function hwSaveHome(ret) {
        return function (go, event, data, keep) {
            hwSave(go, event, data, ret, function () { keep(ret !== hwSummary || !hwRuns()); });
        };
    }
    function savedNote(text) {
        var note = el('p', '✓ ' + a('saved_now', {name: text}), 'hw-note ap-saved');
        note.setAttribute('role', 'status');
        shell.appendChild(note);
    }
    function confirmChange(title, detail, cancel, apply) {
        clear(title, detail);
        var save = button(a('save'), function () { busy(save, apply); }, true);
        shell.appendChild(save); back(cancel);
    }
    function finishButton(section) {
        var single = options.mode === 'repair' && sections.length === 1;
        var close = single && options.unchanged && options.unchanged();
        return button(single && !close ? t('review_changes') : a('done'), function () {
            ready[section.id] = true;
            if (close && options.unchanged()) Homey.done();
            else if (single) review();
            else hub();
        }, true);
    }
    function hwHouseholdText() {
        var n = hwDraft().household.people;
        return n === 1 ? a('hw_row_person') : a('hw_row_people', {n: n});
    }
    function hwLegionellaText() {
        var l = hwDraft().legionella;
        return a('hw_legionella_row', {c: l.c, n: l.days});
    }
    /** Autopilot's own rows, then Home settings. */
    function hwAutopilotRows(ret) {
        var list = card(
            navRow('drop', a('hw_row_comfort'), rangeName(hwDraft().comfort), function () { hwComfort(ret); }),
            navRow('people', a('hw_household'), hwHouseholdText(), function () { hwHousehold(ret); }),
            navRow('shield', a('hw_legionella_title'), hwLegionellaText(), function () { hwLegionella(ret); }));
        shell.append(caption(a('group_autopilot')), list);
        homeRows(list, ret, hwSaveHome(ret)).catch(function () {});
    }
    function hwTankRow(ret) {
        return hwSection() && navRow('tank', a('hw_row_tank'), hwTankText(), function () { hwTank(ret); });
    }
    /** Small's start or stop is not where Autopilot sets it (hotwater-takeover.ts): the heat pump may heat by itself. */
    function hwPumpWarning() {
        var st = ap.status || {}, small = st.small;
        if (options.mode !== 'repair' || !small || !small.own || small.low !== false) return;
        var note = el('div', undefined, 'setup-warn'), text = el('div'); note.setAttribute('role', 'status');
        note.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 2.8 20h18.4zM12 10v4.5M12 17.4v.1"/></svg>';
        text.append(el('strong', a('hw_small')), el('p', a('hw_small_changed', {start: degrees(small.startC), stop: degrees(small.stopC)})));
        note.appendChild(text);
        shell.appendChild(note);
    }
    /** The last step: everything Autopilot will run with, and Turn on Autopilot to save it all. */
    function hwReview() {
        hwScreen(t('hotwater'), 'review');
        viewed('hotwater_review', 'hotwater');
        var go = button(a(options.mode === 'pair' ? 'when_added' : 'hw_turn_on'), function () { busy(go, async function () {
            var hw = hwDraft();
            // Its default is part of what Turn on saves, so the meters must be known first.
            await solarScan();
            await emit('hotwater_household', hw.household);
            await emit('hotwater_comfort', {value: hw.comfort});
            await emit('hotwater_legionella', hw.legionella);
            if (solarFound() && solarDraft.dirty) { await emit('solar_save', solarDraft.solar); solarDraft.dirty = false; }
            if (daysDraft && daysDraft.dirty) { await emit('days_off_save', {days: daysDraft.days}); daysDraft.dirty = false; }
            await emit('smart_choose', {value: 'autopilot', tank: hwTankChoice()});
            hw.fresh = false;
            ap.status = await smartStatus(); ap.picked = false;
            // Pairing: every setting was just on screen, so back to the devices.
            if (options.mode !== 'pair') { hwSummary(); return; }
            ap.choice = ap.status.mode; ready[hwCurrent.id] = true;
            hub();
        }); }, true);
        // A custom size left out of range on the Tank screen is no tank.
        go.disabled = !hwTankPicked();
        shell.appendChild(card(navRow('mode', a('row_smart'), a('choose_on'), function () { hwSmart(); }), hwTankRow(hwReview)));
        hwAutopilotRows(hwReview);
        shell.append(managedNote(), go);
        back(function () { hwComfort(); });
    }
    /** Hot Water Setup: every setting with its value, each opening its own screen. */
    function hwSummary(note) {
        var st = ap.status || {};
        var mode = st.mode;
        ap.choice = mode; ap.picked = false;
        hwScreen(t('hotwater'));
        viewed('hotwater_summary', 'hotwater');
        if (note) {
            var message = el('p', note, 'hw-note ap-saved'); message.setAttribute('role', 'status'); shell.appendChild(message);
        }
        shell.appendChild(card(navRow('mode', a('row_smart'), apBadge(st), function () { hwSmart(hwSummary); }), hwTankRow(hwSummary)));
        // Heating plans around hot water only when Autopilot runs both.
        var heatingRuns = options.mode === 'pair' ? !!aps.heating && aps.heating.choice === 'autopilot' : !!st.heatingAutopilot;
        if (mode === 'spa' && heatingRuns) shell.appendChild(footnote(a('hw_spa_note')));
        if (mode === 'autopilot') { hwAutopilotRows(hwSummary); hwPumpWarning(); shell.appendChild(managedNote()); }
        shell.appendChild(finishButton(hwCurrent));
        back(hub);
    }
    /** The modes side by side, for hot water. */
    function hwCompare(then) {
        clear(a('cmp_title'), '');
        viewed('hotwater_compare', 'hotwater');
        compareTable([
            ['cmp_hw_cheap', {auto: true, spa: true, off: false}],
            ['cmp_hw_learns', {auto: true, spa: true, off: false}],
            ['row_fees', {auto: 'fees_auto', spa: 'fees_spa', off: false}],
            ['cmp_hw_heating', {auto: true, spa: false, off: false}],
            ['row_solar', {auto: true, spa: false, off: false}],
            ['row_homey_off', {auto: false, spa: true, off: true}],
        ]);
        back(then);
    }
    function done(message, detail) {
        clear(setupTitle(), '');
        var success = el('section', undefined, 'setup-success'); success.setAttribute('role', 'status');
        var check = el('div', '', 'setup-success-check'); check.setAttribute('aria-hidden', 'true');
        success.append(check, el('h2', message));
        if (detail) success.appendChild(el('p', detail));
        shell.appendChild(success);
        shell.appendChild(toHub());
    }
    /** Back to the hub with the Smart mode badge brought up to date. */
    function toHub() {
        var b = button(t('next'), function () { busy(b, async function () {
            ap.status = await smartStatus().catch(function () { return ap.status; }); hub();
        }); }, true);
        return b;
    }
    function outdoorPicker(then) {
        clear(a('row_outdoor'), '');
        viewed('heating_outdoor', 'heating');
        var current = ap.status && ap.status.outdoorSensor;
        var choice = current ? key(current) : 'forecast';
        var list = [], gone = null;
        var search = document.createElement('input'); search.type = 'search'; search.placeholder = t('search');
        search.setAttribute('aria-label', t('search')); search.className = 'setup-search'; search.hidden = true;
        var results = el('div'); results.setAttribute('aria-live', 'polite');
        var save = button(a('save'), function () { busy(save, async function () {
            if (choice === (current ? key(current) : 'forecast')) { then(); return; }
            var ref = choice === 'forecast' ? null : list.find(function (s) { return key(s) === choice; });
            if (!ref && choice !== 'forecast') throw new Error(t('unavailable'));
            await emit('set_outdoor_sensor', ref ? {deviceId: ref.deviceId, capabilityId: ref.capabilityId} : null);
            ap.status = await smartStatus(); then(then === summary ? a('row_outdoor') : undefined);
        }); }, true);
        function row(id, title, detail, value, enabled) {
            return pickRow('radio', 'outdoor', {id: id, title: title, detail: detail, value: value, checked: choice === id,
                disabled: !enabled && choice !== id}, function (v) { choice = v; });
        }
        shell.append(card(row('forecast', a('use_forecast'), a('use_forecast_desc'), '', true)), accessNote('access_sensor'), search, results, save); back(then);
        function draw() {
            var q = search.value.trim().toLowerCase();
            var found = list.filter(function (s) { return !q || [s.name, s.room, s.app].join(' ').toLowerCase().includes(q); });
            // The one in use first, so it is never past the end of a long list.
            found.sort(function (x, y) { return (current && key(y) === key(current)) - (current && key(x) === key(current)); });
            results.replaceChildren();
            if (gone && !q) results.append(caption(t('selected')), card(row(key(current), gone.refused ? a('sensor') : t('missing'), '', gone.refused ? t('no_access') : '', false)));
            if (found.length) results.append(caption(a('outdoor_sensors')), card.apply(null, found.slice(0, 30).map(function (s) {
                var valid = s.available && typeof s.value === 'number' && s.value >= -50 && s.value <= 50;
                return row(key(s), s.name, roomOf(s), valid ? degrees(s.value) : t('unavailable'), valid);
            })), footnote(a('outdoor_intro')));
            else if (q) results.appendChild(footnote(t('no_sensors')));
        }
        search.oninput = draw;
        emit('get_outdoor_sensors').then(function (all) {
            list = (all || []).filter(function (s) { return !s.refused; }); search.hidden = list.length < 9;
            if (current && !list.some(function (s) { return key(s) === key(current); })) gone = {refused: (all || []).some(function (s) { return s.refused; })};
            draw();
        }).catch(function (err) { if (results.isConnected) fail(err); });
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
        if (s.role === 'home') return true;
        if (fnOf(s)) return (!s.content || !s.content.querySelector('input:invalid')) && (!s.zones || s.zones.querySelector('input:checked'));
        if (s.content) return !s.content.querySelector('input:invalid');
        return (!s.zones || s.zones.querySelector('input:checked')) && (!useHomey || validated);
    }
    function complete(s) {
        return valid(s) && (s.role === 'home' || fnOf(s) ? !!ready[s.id] : ready[s.id] === state(s));
    }
    function describe(s) {
        if (fnOf(s)) {
            var mine = aps[fnOf(s)];
            return mine && mine.status ? apBadge(mine.status) : s.description;
        }
        if (s.content) {
            return tankText(s.content) || Homey.__('pair.tank.auto');
        }
        var source = s.sources.querySelector('input:checked');
        var sensors = selected.map(function (ref) {
            var item = inventory.find(function (r) { return key(r) === key(ref); });
            return item && item.name;
        }).filter(Boolean);
        var nativeLabel = source ? source.closest('label')?.textContent.trim() || t('nibe')
            : s.sources.querySelector('.register-desc')?.textContent.replace(Homey.__('pair.sources.using'), '').trim() || t('nibe');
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
        if (section.role === 'home') { mainSetup(); return; }
        if (fnOf(section) === 'hotwater') { hwOpen(section); return; }
        if (section.role === 'smart') { useAp(section.fn || options.role); smart(); return; }
        if (section.role === 'heating' && flowing()) {
            heating = section;
            useAp('heating');
            // A fast tap can beat the hub's background status request.
            if (flowing() && options.mode === 'repair' && !ap.status) {
                clear(t('heating'), t('checking'));
                var request = error;
                back(hub);
                smartStatus().then(function (st) {
                    if (request !== error) return;
                    ap.status = st;
                    ap.choice = st.mode;
                    open(section);
                }).catch(function (err) { if (request === error) fail(err); });
                return;
            }
            // Later visits open on the summary: in Repair once something is set, in pairing once done.
            var set = options.mode === 'repair' ? active || readHomey || (ap.status && ap.status.mode !== 'off') : ready[section.id];
            if (flowing() && set) { summary(); return; }
            if (heating.zones) zones(); else if (flowing()) steer(); else temperature(); return;
        }

        if (section.role === 'heating') {
            heating = section;
            if (section.zones) zones(); else temperature();
            return;
        }
        clear(section.title, '');
        viewed('hotwater_tank', 'hotwater');
        var restore = keepTank(section.content);
        var save = button(t(options.mode === 'repair' ? 'review_changes' : 'save_section'), function () { finish(section); }, true);
        tankRows(section.content, false, function () { save.disabled = !valid(section); });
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
    /** A section to open: what was chosen in it, at the end of the row or on one line under its name if
     *  it is long, else what is left to do. `hy-nostyle` keeps Homey's own button style off. */
    function sectionRow(section) {
        var row = el('button', undefined, 'setup-row is-nav is-section hy-nostyle'); row.type = 'button';
        row.onclick = function () { open(section); };
        row.dataset.role = section.role;
        var chosen = section.content && !valid(section) ? t('volume_range') : complete(section) ? describe(section) : '';
        var long = chosen.length > 16;
        row.append(nibeIcon(section.role), rowText(section.title, long && chosen),
            el('span', long ? '' : chosen || t('needs_setup'), 'setup-row-value'));
        return row;
    }
    function deviceRow(item) {
        var row = el('div', undefined, 'setup-row');
        row.append(nibeIcon(item.role), rowText(item.name));
        return row;
    }
    /** The function whose Smart mode a section sets up, if any: heating's is part of Heating setup,
     *  hot water's follows its tank (`smart` on the section) or is a section of its own. */
    function fnOf(section) {
        if (section.role === 'smart') return section.fn || options.role;
        if (section.role === 'heating' && flowing()) return 'heating';
        return section.smart || null;
    }
    function hub() {
        if (aps.heating) resetDraft(aps.heating);
        clear(t('title'), t('intro'));
        viewed('setup_tasks');
        shell.appendChild(card.apply(null, sections.map(sectionRow)));
        var next = button(t(options.mode === 'repair' && sections.some(fnOf) ? 'review_changes' : 'review'), review, true);
        next.disabled = !sections.every(complete);
        shell.appendChild(next);
        back(selection);
    }
    /** The last step: what saving does to the devices, grouped by why, from the same plan the
     *  devices follow (pairing: what gets added; Repair: what changes). */
    function review() {
        if (!sections.every(complete)) { hub(); return; }
        clear(t('review'), '');
        viewed('review');
        back(function () {
            if (sections.length === 1) open(sections[0]); else returnToTasks();
        });
        var summary = options.summary();
        shell.appendChild(card.apply(null, summary.map(function (item) {
            var section = sections.find(function (s) { return s.role === item.role; });
            return section ? sectionRow(section) : deviceRow(item);
        })));
        var home = options.mode !== 'pair' ? [] : [
            pendingHome(solarDraft) && factRow(a('hw_row_solar'), solarText()),
            pendingHome(daysDraft) && factRow(a('hw_days_off'), daysText())].filter(Boolean);
        if (home.length) shell.append(caption(a('group_home')), card.apply(null, home));
        // Tells two heat pumps apart. Repair was opened from the device, so it is known there.
        if (options.address && options.mode === 'pair') shell.appendChild(footnote(options.address));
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
                    shell.querySelectorAll('.is-section').forEach(function (menu) {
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
            // The heat pump's own power limit has no history on the device to lose, so turning it off
            // is listed without the confirmation the device's features need.
            var power = options.powerLimitChange ? options.powerLimitChange() : null;
            var limit = power === null ? [] : [Homey.__('pair.power_limit.title')];
            var list = function (key, names) {
                if (names.length) panel.append(caption(t(key)), card.apply(null, names.map(function (name) { return factRow(name); })));
            };
            list('additions', (power ? limit : []).concat(plan.add));
            list('removals', (power ? [] : limit).concat(plan.remove));
            if (plan.remove.length) {
                panel.appendChild(footnote(t('remove_note')));
            } else if (!plan.add.length && power === null) panel.appendChild(footnote(t('no_features')));
            var save = button(t(plan.remove.length ? 'remove_save' : plan.unchanged && power === null ? 'done' : 'save_changes'), function () {
                busy(save, async function () {
                    try {
                        await options.commit(Object.assign({}, draft, {token: plan.token, confirmRemoval: plan.remove.length > 0}));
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
            if (plan.remove.length) save.classList.add('is-danger');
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
        if (!entries.some(fnOf)) {
            entries.forEach(park);
            if (!sections.length) review();
            else if (sections.length === 1) open(sections[0]);
            else hub();
            return;
        }
        sections.forEach(function (s) { if (s.role === 'smart') ready[s.id] = true; });
        // Repair: Heating is already set up. Pairing: it is done when the owner has been through it.
        if (options.smart && options.mode === 'repair') sections.forEach(function (s) { if (s.role === 'heating') ready[s.id] = true; });
        if (sections.some(fnOf))
            sections.forEach(function (s) {
                var fn = fnOf(s);
                if (!fn) return;
                var mine = useAp(fn);
                smartStatus().then(function (st) {
                    if (!st || mine.status || mine.picked) return;
                    mine.status = st; mine.choice = st.mode;
                    if (options.mode === 'repair' && fn === 'hotwater' && st.tank) ready[s.id] = true;
                    if (!shell.querySelector('.is-section')) return;
                    if (options.mode === 'repair' && sections.length === 1 && st.mode === 'autopilot' &&
                        (fn === 'hotwater' || s.role === 'heating')) open(s);
                    else hub();
                }).catch(function () {});
            });
        sections.forEach(park);
        hub();
    };
    api.indoorConfig = function () {
        if (!selectedHeating()) return null;
        if (aps.heating && aps.heating.choice === 'autopilot' && flowing())
            return readHomey && validated ? {sensors: selected.slice(), state: 'read'} : null;
        return useHomey && validated ? draft() : null;
    };
    /** Pairing: each function's Smart mode and the answers that go with it, for the new devices. */
    api.choices = function () {
        var out = {};
        Object.keys(aps).forEach(function (fn) { if (aps[fn].saved) out[fn] = aps[fn].saved; });
        return out;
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
