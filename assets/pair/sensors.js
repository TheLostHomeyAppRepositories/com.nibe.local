/* Room sensor pairing (drivers/<model>_sensor/pair/sensors.html). Built from the pieces the pump's
 * setup views use (setup.js): the title in Homey's header, one intro line in .setup-hero, content
 * in .setup-shell, Back in .setup-navigation, Heating Setup's .setup-sensor rows and its
 * .setup-review-list. See docs/room-sensor-devices-plan.md. */
/* global Homey */

var root = document.getElementById('nibe-pair-sensors');
var navigation = root.querySelector('.setup-navigation');
var intro = root.querySelector('.pair-hero-sub');
var shell = root.querySelector('.setup-shell');
var pumps = [];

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
    shell.append(list, button(Homey.__('pair.setup.next'), function () { picker(explainer); }, true));
}

function picker(back) {
    screen(t('title'), t('intro'), back);
    var several = pumps.length > 1;
    var boxes = [];
    pumps.forEach(function (pump) {
        if (several) shell.appendChild(el('h3', pump.title));
        if (!pump.responding) {
            shell.appendChild(el('p', t('not_responding_short'), 'register-desc'));
            return;
        }
        if (several && !pump.sensors.length)
            shell.appendChild(el('p', pump.added ? t('all_added_short') : t('none_short'), 'register-desc'));
        pump.sensors.forEach(function (sensor) {
            var row = el('label', undefined, 'setup-sensor');
            var box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = true;
            boxes.push({box: box, sensor: sensor});
            var name = el('span', sensor.name);
            if (sensor.onHeating) name.appendChild(el('small', t('moves_from_heating')));
            row.append(box, name, el('span', reading(sensor)));
            shell.appendChild(row);
        });
    });
    var add = button(t('add'), function () {
        var chosen = boxes.filter(function (b) { return b.box.checked; });
        if (!chosen.length) { Homey.alert(Homey.__('pair.devices.select_one'), 'error'); return; }
        commit(add, chosen.map(function (b) { return b.sensor.device; }));
    }, true);
    shell.appendChild(add);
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
        shell.appendChild(button(Homey.__('pair.detect.retry'), load));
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
            shell.appendChild(button(Homey.__('pair.detect.retry'), load));
            return;
        }
        pumps = result || [];
        show();
    });
}

load();
