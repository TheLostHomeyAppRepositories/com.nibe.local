/* Pairing device picker. Lists main + function devices; each expands to its feature
 * groups (with per-group toggles) and the capabilities in them, each flagged by
 * whether detection found data. Creates the checked devices, honouring the toggles. */
/* global Homey */

Homey.setTitle(Homey.__('pair.bar.devices'));
Homey.emit('setup_screen', {screen: 'devices'}, function () {});

var candidates = [];
var setup;
var setupSections = {};

function groupChecked(deviceIndex, groupId) {
    var box = document.querySelector('input[data-device="' + deviceIndex + '"][data-group="' + groupId + '"]');
    return box ? box.checked : true;
}

// Keep a device's feature-group checkboxes in step with its own checkbox: unchecked device →
// every group off and disabled; checked device → groups restored to their recommended state
// (core fixed-on). Feature groups are never checked while the device itself isn't.
function syncGroups(deviceIndex, deviceChecked) {
    document.querySelectorAll('input[data-device="' + deviceIndex + '"][data-group]').forEach(function (box) {
        var fixed = box.dataset.fixed === '1';
        if (deviceChecked) {
            box.checked = fixed || (box.dataset.draft ?? box.dataset.recommended) === '1';
            box.disabled = fixed;
        } else {
            box.dataset.draft = box.checked ? '1' : '';
            box.checked = false;
            box.disabled = true;
        }
    });
}

// A radio group for a capability whose value can come from several live registers that mean
// different things (indoor temperature is the case: climate-system average vs a single sensor).
// Detection only reports a register here when two or more candidates answered plausibly, so an
// entry always represents a real question. Each option shows what that address actually read —
// without the numbers there is no way to tell the candidates apart.
function renderSources(deviceIndex, candidate, capName, parent) {
    var choices = candidate.choices || {};
    var sources = choices[capName];
    if (!sources || !sources.length)
        return;
    // One live candidate is not a choice — but it is still worth naming, so "Indoor temperature"
    // doesn't leave you guessing which sensor the pump is regulating on.
    if (sources.length === 1) {
        var only = document.createElement('div');
        only.className = 'register-sources';
        var text = document.createElement('div');
        text.className = 'register-desc';
        text.textContent = Homey.__('pair.sources.using') + ' ' + nibeSourceLabel(sources[0])
            + (sources[0].value === undefined || sources[0].value === null
                ? '' : ' · ' + sources[0].value + ' °C');
        only.appendChild(text);
        parent.appendChild(only);
        return;
    }
    // The device template already carries detection's default (the first live candidate), so
    // preselect that rather than assuming index 0 twice over.
    var selection = candidate.device && candidate.device.store && candidate.device.store.selection;
    var stored = selection && selection.addresses && selection.addresses[capName];

    var box = document.createElement('div');
    box.className = 'register-sources';

    var prompt = document.createElement('div');
    prompt.className = 'register-desc';
    prompt.textContent = Homey.__('pair.sources.prompt');
    box.appendChild(prompt);

    var matched = sources.some(function (s) { return s.address === stored; });
    sources.forEach(function (source, i) {
        var option = document.createElement('label');
        option.className = 'source-option';
        var radio = document.createElement('input');
        radio.type = 'radio';
        // Scoped by device index as well as name: the same register can appear under more than
        // one candidate device on the page, and they must not share a radio group.
        radio.name = 'source:' + deviceIndex + ':' + capName;
        radio.value = String(source.address);
        radio.checked = matched ? source.address === stored : i === 0;
        radio.dataset.device = deviceIndex;
        radio.dataset.source = capName;
        option.appendChild(radio);
        var text = ' ' + nibeSourceLabel(source);
        if (source.value !== undefined && source.value !== null)
            text += ' — ' + source.value + ' °C';
        option.appendChild(document.createTextNode(text));
        box.appendChild(option);
    });
    parent.appendChild(box);
}

function renderGroup(deviceIndex, candidate, group, deviceChecked) {
    var wrap = document.createElement('div');
    wrap.className = 'feature-subgroup';

    var head = document.createElement('label');
    head.className = 'subgroup-head';
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.device = deviceIndex;
    box.dataset.group = group.id;
    box.dataset.recommended = group.selected ? '1' : '';
    box.dataset.fixed = group.fixed ? '1' : '';
    // A feature group is only ever checked when its device is checked (core is then fixed-on).
    // Toggling the device box syncs these (see syncGroups).
    box.checked = deviceChecked && (group.selected || group.fixed);
    box.disabled = group.fixed || !deviceChecked;
    head.appendChild(box);
    head.appendChild(document.createTextNode(' ' + group.name));
    wrap.appendChild(head);

    group.caps.forEach(function (c) {
        var line = document.createElement('div');
        line.className = 'register-line';
        var dot = document.createElement('span');
        dot.className = 'reg-dot ' + (c.detected ? 'reg-dot-on' : 'reg-dot-off');
        dot.setAttribute('role', 'img');
        dot.setAttribute('aria-label', Homey.__(c.detected ? 'pair.devices.detected' : 'pair.devices.notdetected'));
        if (candidate.checkedByScan !== false) line.appendChild(dot);
        line.appendChild(document.createTextNode(' ' + c.title));
        wrap.appendChild(line);
        // Temperature sources live in Heating Setup.
    });
    return wrap;
}

function render() {
    var list = document.getElementById('devices');
    list.innerHTML = '';
    setupSections = {};
    var intro = document.querySelector('#nibe-pair-setup .pair-hero-sub');
    if (!candidates.length || candidates[0].checkedByScan === false) {
        intro.removeAttribute('data-i18n');
        intro.textContent = candidates.length ? Homey.__('pair.setup.skipped') : '';
    }
    if (!candidates.length) {
        var empty = document.createElement('p');
        empty.textContent = Homey.__('pair.setup.all_added');
        var done = document.createElement('button');
        done.type = 'button'; done.className = 'homey-button-primary-full';
        done.textContent = Homey.__('pair.setup.done'); done.onclick = function () { Homey.done(); };
        list.append(empty, done);
        return;
    }
    candidates.forEach(function (candidate, index) {
        var item = document.createElement('div');
        item.className = 'feature-group';

        var row = document.createElement('div');
        row.className = 'feature-row';

        var label = document.createElement('label');
        label.className = 'feature-label';
        var toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = candidate.detected; // pre-check the devices we saw data for
        toggle.dataset.index = index;
        // The device's groups follow its checkbox: never checked while the device isn't.
        toggle.onchange = function () {
            syncGroups(index, toggle.checked);
            updateAdd();
        };
        label.append(toggle, nibeIcon(candidate.role));
        label.appendChild(document.createTextNode(' ' + candidate.name));
        row.appendChild(label);

        var badge = document.createElement('span');
        badge.className = 'badge ' + (candidate.detected ? 'badge-detected' : 'badge-nodata');
        if (candidate.checkedByScan === false) {
            badge.className = 'badge badge-nodata';
            badge.textContent = Homey.__('pair.setup.unchecked');
        } else badge.textContent = Homey.__(candidate.detected ? 'pair.devices.detected' : 'pair.devices.notdetected');
        row.appendChild(badge);

        var groups = candidate.groups || [];
        item.appendChild(row);

        if (candidate.description && candidate.role === 'main') {
            var desc = document.createElement('div');
            desc.className = 'register-desc';
            desc.textContent = candidate.description;
            item.appendChild(desc);
        }

        if (candidate.tanks) {
            setupSections[index] = {id: String(index), role: candidate.role,
                title: Homey.__('pair.setup.hotwater'), description: candidate.description,
                content: tankBlock(candidate.tanks, null, 'pair' + index)};
        }
        if (candidate.role === 'hotwater' && candidate.smart) {
            if (setupSections[index]) setupSections[index].smart = 'hotwater';
            else setupSections[index] = {id: String(index), role: 'smart', fn: 'hotwater',
                title: Homey.__('pair.setup.hotwater'), description: Homey.__('pair.setup.smart.section_hotwater')};
        }
        if (candidate.role === 'heating' && candidate.indoorSupported !== false) {
            var sources = document.createElement('div');
            renderSources(index, candidate, 'measure_temperature', sources);
            if (!sources.childNodes.length) sources.textContent = Homey.__('pair.setup.no_nibe_sources');
            // Never preselected when pairing: zone 1 is only detection's default, and on a pump
            // whose zone 1 merely displays, a silent default is exactly the wrong thermostat.
            var zones = nibeZoneCards((candidate.choices || {}).target_temperature,
                {name: 'source:' + index + ':target_temperature', device: index});
            setupSections[index] = {id: String(index), role: candidate.role,
                title: Homey.__('pair.setup.heating'), description: candidate.description, sources: sources, zones: zones};
        }

        if (groups.length) {
            var details = document.createElement('div');
            details.className = 'registers';
            row.appendChild(nibeDisclosure(candidate.name, 'pair-groups-' + index, details));
            groups.forEach(function (g) {
                details.appendChild(renderGroup(index, candidate, g, candidate.detected));
            });
            item.appendChild(details);
        }

        list.appendChild(item);
    });
    document.getElementById('add').style.display = 'block';
    document.getElementById('consent-row').hidden = true;
    updateAdd();
}

function selectedDevices() {
    return Array.from(document.querySelectorAll('#devices input[data-index]:checked'))
        .map(function (box) { return candidates[box.dataset.index]; })
        .filter(function (candidate) { return !createdIds.has(candidate.role); });
}

function updateAdd() {
    var chosen = selectedDevices();
    var add = document.getElementById('add');
    var tasks = chosen.some(function (c) { return setupSections[candidates.indexOf(c)]; });
    add.textContent = Homey.__(tasks ? 'pair.setup.title' : 'pair.setup.review') + ' (' + chosen.length + ')';
    add.disabled = !chosen.length;
    if (createdIds.size && !document.getElementById('finish-partial')) {
        var finish = document.createElement('button');
        finish.type = 'button'; finish.id = 'finish-partial'; finish.className = 'homey-button-secondary';
        finish.textContent = Homey.__('pair.setup.done');
        finish.onclick = function () { progressed({finished: true}); Homey.done(); };
        add.before(finish);
    }
}

// Only choices cross the RPC boundary. The driver owns detection, device class,
// capabilities, addresses, defaults and validation.
function deviceChoices(candidate, index) {
    var choices = {role: candidate.role, groups: {}, sources: {}};
    (candidate.groups || []).forEach(function (g) {
        if (g.id !== 'core') choices.groups[g.id] = groupChecked(index, g.id);
    });
    document.querySelectorAll('input[data-source]:checked').forEach(function (radio) {
        if (Number(radio.dataset.device) === Number(index))
            choices.sources[radio.dataset.source] = Number(radio.value);
    });
    if (candidate.tanks) choices.hotwater = tankValue('pair' + index);
    if (candidate.role === 'heating') choices.indoorSensors = setup.indoorConfig();
    if (candidate.smart) choices.smart = setup.choices()[candidate.role];
    return choices;
}

// Keep successful creations across a retry if one later device fails.
var createdIds = new Set();
async function commitDevices(progress) {
    var chosen = selectedDevices().map(function (candidate) {
        return deviceChoices(candidate, candidates.indexOf(candidate));
    });
    if (!chosen.length && !createdIds.size) throw new Error(Homey.__('pair.devices.select_one'));
    Homey.showLoadingOverlay();
    try {
        var consent = document.getElementById('analytics-consent').checked;
        if (consent !== initialConsent) await new Promise(function (resolve, reject) {
            Homey.emit('set_analytics_consent', consent, function (err) { if (err) reject(err); else resolve(); });
        });
        initialConsent = consent;
        if (consent) Homey.emit('track_ui', {view: 'pair_devices', button: 'add'}, function () {});
        for (var choices of chosen) {
            if (createdIds.has(choices.role)) continue;
            var current = candidates.find(function (c) { return c.role === choices.role; });
            await new Promise(function (resolve, reject) {
                Homey.emit('resolve_pairing_device', choices, function (err, result) {
                    if (err) reject(err); else resolve(result);
                });
            }).then(function (device) {
                return Homey.createDevice(device).catch(function (err) { progressed({failed: true}); throw err; });
            }).catch(function (err) {
                throw new Error(Homey.__('pair.setup.failed') + ' · ' + current.name + '. ' + (err.message || String(err)));
            });
            createdIds.add(choices.role);
            progressed({added: true});
            var done = [];
            candidates.forEach(function (c, i) {
                if (!createdIds.has(c.role)) return;
                done.push(c.name);
                var input = document.querySelector('#devices input[data-index="' + i + '"]');
                var item = input.closest('.feature-group');
                item.querySelectorAll('input, button').forEach(function (b) { b.disabled = true; });
                item.querySelector('.badge').textContent = Homey.__('pair.setup.added');
            });
            progress(done, selectedDevices().map(function (c) { return c.name; }));
        }
        await setup.applyHome(createdIds);
        progressed({finished: true});
        Homey.done();
    } finally { Homey.hideLoadingOverlay(); }
}

// Homey itself adds the device, so only this view knows how that went.
function progressed(what) { Homey.emit('setup_progress', what, function () {}); }

var initialConsent;
document.getElementById('add').onclick = function (e) {
    e.preventDefault();
    var entries = [];
    var count = 0;
    document.querySelectorAll('input[data-index]').forEach(function (box) {
        if (!box.checked || createdIds.has(candidates[box.dataset.index].role)) return;
        count++;
        if (setupSections[box.dataset.index]) entries.push(setupSections[box.dataset.index]);
    });
    if (!count) { Homey.alert(Homey.__('pair.devices.select_one'), 'error'); return; }
    setup.start(entries);
};

// Wait for the saved preference before making the form interactive. Ignore
// late responses after a timeout so a retry cannot overwrite a user's edit.
function loadDevices() {
    var list = document.getElementById('devices');
    list.replaceChildren();
    Homey.showLoadingOverlay();
    function failed(message) {
        Homey.hideLoadingOverlay();
        var error = document.createElement('p');
        error.setAttribute('role', 'alert');
        error.textContent = message;
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'homey-button-secondary';
        retry.textContent = Homey.__('pair.detect.retry');
        retry.onclick = loadDevices;
        list.replaceChildren(error, retry);
        retry.focus();
    }
    function request(event, callback) {
        var pending = true;
        var timer = setTimeout(function () {
            pending = false;
            failed(Homey.__('pair.setup.request_timeout'));
        }, 20000);
        Homey.emit(event, {}, function (err, result) {
            if (!pending) return;
            pending = false;
            clearTimeout(timer);
            callback(err, result);
        });
    }
    request('get_context', function (err, ctx) {
        if (err || !ctx || typeof ctx.analyticsConsent !== 'boolean') {
            failed(Homey.__('pair.setup.analytics_load_failed'));
            return;
        }
        initialConsent = ctx.analyticsConsent;
        document.getElementById('analytics-consent').checked = initialConsent;
        request('get_pairing_devices', function (error, result) {
            if (error) { failed(error.message || String(error)); return; }
            candidates = result || [];
            var endpoint = [ctx.address, ctx.addressLabel, ctx.port && Homey.__('pair.gateway.port') + ' ' + ctx.port,
                ctx.unitId && Homey.__('pair.gateway.unit') + ' ' + ctx.unitId].filter(Boolean).join(' · ');
            setup = new NibeSetup({mode: 'pair', appPermissions: ctx.appPermissions, smart: candidates.some(function (c) { return c.role === 'heating' && c.smart; }), consent: document.getElementById('consent-row'),
                intro: candidates[0]?.checkedByScan === false ? Homey.__('pair.setup.skipped') : null,
                address: endpoint, summary: selectedDevices, restore: updateAdd, commit: commitDevices});
            render();
            Homey.hideLoadingOverlay();
        });
    });
}
loadDevices();
