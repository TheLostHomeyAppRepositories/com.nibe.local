/* Room sensor pairing (drivers/<model>_sensor/pair/sensors.html). "Room sensors" sits in Homey's header;
 * the explainer and the state screens carry art, their own title and one intro line in .setup-hero, laid
 * out like the firmware step. Content goes in .setup-shell, Back in .setup-navigation. The picker copies
 * Homey's own list_devices screen (tiles with the device icon, a blue check when selected, Continue
 * pinned at the bottom) but adds each unit's reading, which list_devices cannot show and is the only
 * way to tell two units apart. The explainer reuses Heating Setup's .setup-review-list.
 * See docs/room-sensor-devices-plan.md. */
/* global Homey */

var root = document.getElementById('nibe-pair-sensors');
var navigation = root.querySelector('.setup-navigation');
var intro = root.querySelector('.pair-hero-sub');
var shell = root.querySelector('.setup-shell');
var pumps = [];

// drivers/<model>_sensor/assets/icon.svg, drawn in currentColor so it follows the theme.
var ICON = '<svg viewBox="0 0 100 100" aria-hidden="true">'
    + '<path d="M28 34 a8 8 0 0 1 16 0 v30 a14 14 0 1 1 -16 0 Z" fill="none" stroke="currentColor" stroke-width="5" stroke-linejoin="round"/>'
    + '<circle cx="36" cy="76" r="9.5" fill="currentColor"/><rect x="32" y="62" width="8" height="14" fill="currentColor"/>'
    + '<path d="M72 18 C80 32 84 39 84 44 A12 12 0 0 1 60 44 C60 39 64 32 72 18 Z" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linejoin="round"/></svg>';

// Scenes drawn like the firmware step's art (firmware.html): same heat pump, same badge size and place.
// Blue badges mean "has a device", as the picker's check does; the NIBE red badge asks for action.
var PUMP = '<rect class="fw-body" x="14" y="10" width="64" height="82" rx="8"/>'
    + '<rect class="fw-screen" x="24" y="20" width="44" height="26" rx="4"/>'
    + '<path class="fw-screen-lines" d="M31 29h18M31 37h28"/>'
    + '<path class="fw-vents" d="M28 60h36M28 68h36M28 76h36"/>';
var SENSOR = '<rect class="fw-body" x="14" y="18" width="64" height="64" rx="12"/>'
    + '<g class="sensor-art-icon" transform="translate(20 22) scale(.52)">'
    + '<path d="M28 34 a8 8 0 0 1 16 0 v30 a14 14 0 1 1 -16 0 Z"/><circle cx="36" cy="76" r="7" class="sensor-art-fill"/>'
    + '<path d="M72 18 C80 32 84 39 84 44 A12 12 0 0 1 60 44 C60 39 64 32 72 18 Z"/></g>';
var BADGE = {
    check: '<circle class="sensor-art-blue" cx="88" cy="70" r="20"/><path class="fw-arrow" d="M79 70l6 6 12-13"/>',
    alert: '<circle class="fw-badge" cx="88" cy="70" r="20"/><path class="fw-arrow" d="M88 60v11M88 80v.5"/>',
    plus: '<circle class="fw-badge" cx="88" cy="70" r="20"/><path class="fw-arrow" d="M88 60v20M78 70h20"/>'
};
function scene(parts) { return '<svg viewBox="0 0 120 100">' + parts + '</svg>'; }
var ART = {
    moves: '<svg viewBox="0 0 230 100">' + PUMP + '<path class="sensor-art-move" d="M92 51h30M114 43l8 8-8 8"/>'
        + '<g transform="translate(120 0)">' + SENSOR + BADGE.check + '</g></svg>',
    down: scene(PUMP + BADGE.alert),
    added: scene(SENSOR + BADGE.check),
    none: scene('<g class="sensor-art-ghost">' + SENSOR + '</g>' + BADGE.plus),
    nopump: scene('<g class="sensor-art-ghost">' + PUMP + '</g>')
};
// Row glyphs for the explainer, in .pump-glyph's line style.
var GLYPH = {
    moves: '<svg viewBox="0 0 100 100"><path d="M46 20H28a8 8 0 0 0-8 8v44a8 8 0 0 0 8 8h44a8 8 0 0 0 8-8V54"/><path d="M60 20h20v20M80 20L50 50"/></svg>',
    history: '<svg viewBox="0 0 100 100"><path d="M20 18v62h62"/><path d="M32 64l14-18 12 10 20-26"/></svg>',
    flows: '<svg viewBox="0 0 100 100"><rect x="14" y="18" width="34" height="24" rx="6"/><rect x="52" y="58" width="34" height="24" rx="6"/><path d="M31 42v8a8 8 0 0 0 8 8h13"/></svg>'
};

function t(key, tokens) { return Homey.__('pair.sensors.' + key, tokens); }

function el(tag, text, cls) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
}

function button(text, fn, primary) {
    var b = el('button', text, primary ? 'homey-button-primary-full' : 'homey-button-secondary');
    b.type = 'button'; b.onclick = fn; return b;
}

// The primary action, pinned to the bottom as on Homey's own pairing screens.
function footer(b) {
    var bar = el('div', undefined, 'sensor-footer');
    bar.appendChild(b);
    shell.appendChild(bar);
    return b;
}

var heroArt = root.querySelector('.pair-hero-icon');
var heroTitle = root.querySelector('.pair-hero-title');
heroArt.setAttribute('aria-hidden', 'true');

// Like the other pairing views: the flow's name in Homey's header, the screen's own title in the
// page under its art. The picker has no art and keeps Homey's list_devices look instead.
function screen(title, line, back, art) {
    Homey.setTitle(t('title'));
    heroArt.className = 'pair-hero-icon firmware-art' + (art === 'moves' ? ' sensor-art-wide' : '');
    heroArt.innerHTML = art ? ART[art] : '';
    heroTitle.textContent = art ? title : '';
    root.classList.toggle('has-art', !!art);
    intro.textContent = line || '';
    shell.replaceChildren();
    navigation.replaceChildren();
    navigation.hidden = !back;
    if (back) {
        var b = button(Homey.__('pair.setup.back'), back);
        b.classList.add('setup-back');
        navigation.appendChild(b);
    }
}

function reading(sensor) {
    var parts = [];
    if (typeof sensor.temperature === 'number') parts.push(sensor.temperature.toFixed(1) + ' °C');
    parts.push(Math.round(sensor.humidity) + ' %');
    return parts.join(' · ');
}

function allSensors() {
    return pumps.reduce(function (all, pump) { return all.concat(pump.sensors); }, []);
}

function explainer() {
    var moving = allSensors().filter(function (s) { return s.onHeating; }).length;
    screen(t('explainer_title'), moving === 1 ? t('explainer_intro_one') : t('explainer_intro_many', {count: moving}), undefined, 'moves');
    var list = el('ul', undefined, 'setup-review-list');
    [['moves', 'moves_desc'], ['history', 'history_desc'], ['flows', 'flows_desc']].forEach(function (row) {
        var item = el('li', undefined, 'setup-review-row');
        var glyph = el('span', undefined, 'pump-glyph sensor-row-glyph');
        glyph.innerHTML = GLYPH[row[0]];
        glyph.setAttribute('aria-hidden', 'true');
        item.appendChild(glyph);
        var copy = el('div', undefined, 'setup-review-copy');
        copy.append(el('strong', t(row[0])), el('span', t(row[1])));
        item.appendChild(copy);
        list.appendChild(item);
    });
    shell.appendChild(list);
    footer(button(Homey.__('pair.setup.next'), function () { picker(explainer); }, true));
}

function tile(sensor, boxes) {
    var item = el('label', undefined, 'sensor-tile is-selected');
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.className = 'sensor-tile-input';
    box.onchange = function () { item.classList.toggle('is-selected', box.checked); };
    boxes.push({box: box, sensor: sensor});
    var icon = el('span', undefined, 'sensor-tile-icon');
    icon.innerHTML = ICON;
    item.append(box, el('span', undefined, 'sensor-tile-check'), icon, el('span', sensor.name, 'sensor-tile-name'),
        el('small', reading(sensor)));
    if (sensor.onHeating) item.appendChild(el('small', t('moves_from_heating')));
    return item;
}

function picker(back) {
    screen(t('title'), t('intro'), back);
    var several = pumps.length > 1;
    var boxes = [];
    pumps.forEach(function (pump) {
        if (several) shell.appendChild(el('p', pump.title, 'sensor-section'));
        if (!pump.responding) {
            shell.appendChild(el('p', t('not_responding_short'), 'sensor-note'));
            return;
        }
        if (several && !pump.sensors.length)
            shell.appendChild(el('p', pump.added ? t('all_added_short') : t('none_short'), 'sensor-note'));
        if (!pump.sensors.length) return;
        var grid = el('div', undefined, 'sensor-tiles');
        pump.sensors.forEach(function (sensor) { grid.appendChild(tile(sensor, boxes)); });
        shell.appendChild(grid);
    });
    var add = footer(button(Homey.__('pair.setup.next'), function () {
        var chosen = boxes.filter(function (b) { return b.box.checked; });
        if (!chosen.length) { Homey.alert(Homey.__('pair.devices.select_one'), 'error'); return; }
        commit(add, chosen.map(function (b) { return b.sensor.device; }));
    }, true));
}

// Keep successful creations across a retry if a later device fails.
var created = {};
async function commit(add, devices) {
    add.disabled = true;
    Homey.showLoadingOverlay();
    try {
        for (var i = 0; i < devices.length; i++) {
            if (created[devices[i].data.id]) continue;
            await Homey.createDevice(devices[i]);
            created[devices[i].data.id] = true;
        }
        Homey.done();
    } catch (err) {
        Homey.alert((err && err.message) || String(err), 'error');
    } finally {
        Homey.hideLoadingOverlay();
        add.disabled = false;
    }
}

function show() {
    var sensors = allSensors();
    var responding = pumps.filter(function (p) { return p.responding; });
    if (!pumps.length) {
        screen(t('no_pump_title'), t('no_pump_intro'), undefined, 'nopump');
    } else if (!responding.length) {
        screen(t('not_responding_title'), t('not_responding_intro'), undefined, 'down');
        footer(button(Homey.__('pair.detect.retry'), load, true));
    } else if (!sensors.length) {
        var allAdded = responding.some(function (p) { return p.added > 0; });
        screen(allAdded ? t('all_added_title') : t('none_title'), allAdded ? t('all_added_intro') : t('none_intro'), undefined,
            allAdded ? 'added' : 'none');
    } else if (sensors.some(function (s) { return s.onHeating; })) {
        explainer();
    } else {
        picker();
    }
}

function load() {
    screen(t('title'), Homey.__('pair.setup.checking'));
    Homey.emit('get_sensors', {}, function (err, result) {
        if (err) {
            screen(t('not_responding_title'), (err && err.message) || String(err), undefined, 'down');
            footer(button(Homey.__('pair.detect.retry'), load, true));
            return;
        }
        pumps = result || [];
        show();
    });
}

load();
