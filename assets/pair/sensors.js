/* Room sensor pairing (drivers/<model>_sensor/pair/sensors.html). The title sits in Homey's header,
 * one intro line in .setup-hero, content in .setup-shell, Back in .setup-navigation. The picker copies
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

function screen(title, line, back) {
    Homey.setTitle(title);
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
    screen(t('explainer_title'), moving === 1 ? t('explainer_intro_one') : t('explainer_intro_many', {count: moving}));
    var list = el('ul', undefined, 'setup-review-list');
    [['moves', 'moves_desc'], ['history', 'history_desc'], ['flows', 'flows_desc']].forEach(function (row) {
        var item = el('li', undefined, 'setup-review-row');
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
        screen(t('no_pump_title'), t('no_pump_intro'));
    } else if (!responding.length) {
        screen(t('not_responding_title'), t('not_responding_intro'));
        footer(button(Homey.__('pair.detect.retry'), load, true));
    } else if (!sensors.length) {
        var allAdded = responding.some(function (p) { return p.added > 0; });
        screen(allAdded ? t('all_added_title') : t('none_title'), allAdded ? t('all_added_intro') : t('none_intro'));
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
            screen(t('not_responding_title'), (err && err.message) || String(err));
            footer(button(Homey.__('pair.detect.retry'), load, true));
            return;
        }
        pumps = result || [];
        show();
    });
}

load();
