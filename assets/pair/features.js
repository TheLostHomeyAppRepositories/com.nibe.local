/* Used by repair/features.html only — pairing picks features per device in the
 * device picker (devices.js) instead.
 * Renders the feature-group checklist (with per-capability overrides) and applies
 * the final selection to the device being repaired. */
/* global Homey */

Homey.setTitle(Homey.__('pair.bar.features'));
Homey.emit('setup_screen', {screen: 'features'}, function () {});

var context = null;
var detection = null;
var setup;
var setupSections = [];
// The power limit as the heat pump has it: a feature of the heat pump, not of its device. Null when
// it is not offered. See lib/power-limit.ts.
var powerLimit = null;
// Whether the advanced readings the owner has not selected are listed.
var showAdvanced = false;

function groupChecked(group) {
    // Repair: start from the current selection. Pair with detection: start
    // from the recommendation. Otherwise (detection skipped): everything on.
    if (context.selection && context.selection.groups)
        return context.selection.groups[group.id] !== false;
    if (detection && detection.recommendations && detection.recommendations[group.id])
        return detection.recommendations[group.id].recommended;
    return true;
}

function unsupported(register) {
    return !!(detection && detection.unsupported
        && detection.unsupported.indexOf(register.name) !== -1);
}

function registerChecked(group, register, checked) {
    var overrides = context.selection && context.selection.overrides;
    // A missed scan is evidence, not consent to remove an existing capability.
    if (context.installed?.includes(register.name)) return true;
    if (overrides && typeof overrides[register.name] === 'boolean'
        && (overrides[register.name] || !register.optIn))
        return overrides[register.name];
    if (register.advanced || (checked && unsupported(register)))
        return false;
    // Opt-in registers (wireless sensor slots) are off unless this detection pass read them.
    if (register.optIn)
        return checked && !!(detection && detection.samples && detection.samples[register.name]
            && detection.samples[register.name].read);
    return checked;
}

// The candidates detection found alive for a register, or null when it declares none.
function sourcesFor(register) {
    var choices = detection && detection.choices;
    var sources = choices && choices[register.name];
    return (sources && sources.length) ? sources : null;
}

// Which candidate starts selected: the address this device already reads, if it is still one of
// the offered candidates, otherwise the first live one. A stored address that is no longer
// offered means the pump changed under the device, and falling back beats preselecting nothing.
function selectedSource(register, sources) {
    var addresses = context.selection && context.selection.addresses;
    var stored = addresses && addresses[register.name];
    if (context.indoorSensors && stored === 26) stored = context.indoorNativeAddress;
    for (var i = 0; i < sources.length; i++)
        if (sources[i].address === stored)
            return stored;
    return sources[0].address;
}

// What sensor this capability is actually reading. With one live candidate that is a statement
// ("Using: climate system 1 average — 23.5"); with several it becomes a radio group, because
// they are different quantities and only the user knows which one they mean. Either way the
// sensor is named — "Indoor temperature" alone tells you nothing about where it comes from,
// which is what made pairing confusing.
function renderSources(register, parent) {
    var sources = sourcesFor(register);
    if (!sources)
        return;
    var chosen = selectedSource(register, sources);

    var box = document.createElement('div');
    box.className = 'register-sources';

    if (sources.length === 1) {
        var saved = context.selection?.addresses?.[register.name];
        // With no picker the resolver keeps an existing source, even if a different one answered.
        if (context.indoorSensors && saved === 26) saved = context.indoorNativeAddress;
        if (saved && saved !== sources[0].address) return;
        var only = document.createElement('div');
        only.className = 'register-desc';
        only.textContent = Homey.__('pair.sources.using') + ' ' + nibeSourceLabel(sources[0])
            + (sources[0].value === undefined || sources[0].value === null
                ? '' : ' · ' + sources[0].value + ' °C');
        box.appendChild(only);
        parent.appendChild(box);
        return;
    }

    var prompt = document.createElement('div');
    prompt.className = 'register-desc';
    prompt.textContent = Homey.__('pair.sources.prompt');
    box.appendChild(prompt);

    sources.forEach(function (source) {
        var option = document.createElement('label');
        option.className = 'source-option';
        var radio = document.createElement('input');
        radio.type = 'radio';
        // One radio group per register, keyed by name so several can coexist on the page.
        radio.name = 'source:' + register.name;
        radio.value = String(source.address);
        radio.checked = source.address === chosen;
        radio.dataset.source = register.name;
        option.appendChild(radio);

        var text = ' ' + nibeSourceLabel(source);
        if (source.value !== undefined && source.value !== null)
            text += ' — ' + source.value + ' °C';
        option.appendChild(document.createTextNode(text));
        box.appendChild(option);
    });
    parent.appendChild(box);
}

// An advanced reading is listed when the scan found it or it is selected already. Without a scan
// nothing is known, so all of them can be chosen. The scan cannot vouch for a manual-only one, so it is
// listed where the rest of its feature has data. A calculated one has no reading of its own: it is there when
// the scan read what it is calculated from.
function listed(group, register) {
    return !register.advanced || !detection || registerChecked(group, register, false)
        || (register.manualOnly && !withoutEvidence(group))
        || (register.calculated && !unsupported(register))
        || !!(detection.samples && detection.samples[register.name] && detection.samples[register.name].read);
}

function advancedIn(group) {
    return group.registers.filter(function (r) { return r.advanced && listed(group, r); });
}

function withoutEvidence(group) {
    var found = detection && detection.recommendations && detection.recommendations[group.id];
    return !!found && (found.evidence === 'none' || found.evidence === 'unsupported');
}

// Detection ran and nothing in this group answered.
function withoutData(group) {
    return !advancedIn(group).length && withoutEvidence(group);
}

function caption(text, className) {
    var line = document.createElement('p');
    line.className = className;
    line.textContent = text;
    return line;
}

function newMark() {
    var mark = document.createElement('span');
    mark.className = 'feature-new';
    mark.textContent = Homey.__('pair.features.new');
    return mark;
}

// Added to the app since the owner last saved this device, and there for them to select. Only a scan
// tells whether the heat pump has it, so nothing is marked without one. A setting can answer on a heat
// pump that lacks the equipment, so its group has to have data too.
function isNew(register, group) {
    return !!(register.isNew && detection && !withoutData(group) && !unsupported(register));
}

// Off unless it is in use already: selecting it changes a setting on the heat pump.
function powerLimitRow() {
    var taken = powerLimit.reason === 'other_function';
    var label = document.createElement('label');
    label.className = 'register-label';
    var toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.id = 'power-limit';
    toggle.checked = powerLimit.setUp;
    toggle.disabled = taken;
    // Not one of the group's capabilities, so it does not count toward the group's own checkbox.
    toggle.onchange = function (e) { e.stopPropagation(); };
    var text = document.createElement('span');
    text.className = 'register-text';
    var title = document.createElement('span');
    title.className = 'register-title';
    title.textContent = Homey.__('pair.power_limit.title');
    if (context.powerLimit.isNew && detection && !powerLimit.setUp) title.appendChild(newMark());
    text.append(title, caption(Homey.__('pair.power_limit.' + (taken ? 'other_function' : 'detail')).replace(/\.$/, ''), 'register-desc'));
    var access = document.createElement('span');
    access.className = 'access access-write';
    access.textContent = 'R/W';
    label.append(toggle, text, access);
    return label;
}

// Shown only when there is something to show. The number is what the scan found, selected or not.
function advancedSwitch(changed) {
    var all = context.groups.reduce(function (list, group) { return list.concat(advancedIn(group)); }, []);
    if (!all.length) return null;
    var count = all.filter(function (r) { return !r.manualOnly; }).length;
    var label = document.createElement('label');
    label.className = 'advanced-switch';
    var text = document.createElement('span');
    text.className = 'register-text';
    var title = document.createElement('span');
    title.className = 'register-title';
    title.textContent = Homey.__('pair.features.show_advanced');
    text.appendChild(title);
    if (detection && count) text.appendChild(caption(Homey.__('pair.features.advanced_found', {count: count}), 'register-desc'));
    var toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.id = 'show-advanced';
    toggle.setAttribute('role', 'switch');
    toggle.checked = showAdvanced;
    toggle.onchange = function () {
        showAdvanced = toggle.checked;
        changed();
        if (showAdvanced) Homey.emit('track_ui', {view: 'repair_features', button: 'show_advanced'}, function () {});
    };
    label.append(text, toggle);
    return label;
}

// Whether Repair turns the power limit on (true) or off (false). Null leaves it as it is.
function powerLimitChange() {
    var toggle = document.getElementById('power-limit');
    return toggle && toggle.checked !== powerLimit.setUp ? toggle.checked : null;
}

function render() {
    var list = document.getElementById('groups');
    var intro = document.querySelector('#nibe-repair-setup .pair-hero-sub');
    if (!detection) {
        intro.removeAttribute('data-i18n');
        intro.textContent = Homey.__('pair.setup.skipped_repair');
    }
    list.innerHTML = '';
    var refreshers = [];
    var advanced = advancedSwitch(function () { refreshers.forEach(function (refresh) { refresh(); }); });
    if (advanced) list.appendChild(advanced);
    var found = context.groups.filter(function (g) { return !withoutData(g); });
    var empty = context.groups.filter(withoutData);
    found.concat(empty).forEach(function (group, index) {
        if (group === empty[0])
            list.appendChild(caption(Homey.__('pair.features.no_data'), 'feature-caption'));
        var checked = groupChecked(group);

        var item = document.createElement('div');
        item.className = 'feature-group';

        var row = document.createElement('div');
        row.className = 'feature-row';

        var label = document.createElement('label');
        label.className = 'feature-label';
        var toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = checked;
        toggle.dataset.group = group.id;
        label.appendChild(toggle);
        var name = document.createElement('span');
        name.textContent = group.name;
        label.appendChild(name);
        row.appendChild(label);

        item.appendChild(row);

        var details = document.createElement('div');
        details.className = 'registers';
        var extra = advancedIn(group);
        var divider = caption(Homey.__('pair.features.advanced'), 'advanced-divider');
        // One already on the device keeps its place there.
        var hint = extra.some(function (r) { return r.hiddenOnDevice && !context.installed?.includes(r.name); })
            && caption(Homey.__('pair.features.advanced_hint'), 'register-desc advanced-hint');
        group.registers.filter(function (r) { return !r.advanced; }).concat(extra).forEach(function (register) {
            if (register === extra[0]) details.append(divider, hint || '');
            // A retired register (Heating's old room sensor rows) is shown only while it is on,
            // so it can be switched off; it is never offered again.
            var overrides = context.selection && context.selection.overrides;
            if (register.retired && !(overrides && overrides[register.name] === true))
                return;
            var regLabel = document.createElement('label');
            regLabel.className = 'register-label';
            var regBox = document.createElement('input');
            regBox.type = 'checkbox';
            regBox.checked = registerChecked(group, register, checked);
            regBox.dataset.register = register.name;
            var text = document.createElement('span');
            text.className = 'register-text';
            var title = document.createElement('span');
            title.className = 'register-title';
            title.textContent = register.title;
            if (isNew(register, group)) title.appendChild(newMark());
            text.appendChild(title);
            // The F-series table describes most registers with their own title.
            var description = [register.description !== register.title && register.description,
                register.autopilotDisables && Homey.__('pair.features.autopilot_disables')]
                .filter(Boolean).map(function (part) { return part.replace(/\.$/, ''); }).join('. ');
            var value = detection && detection.values && detection.values[register.name];
            if (value) {
                var line = caption(description ? ' · ' + description : '', 'register-desc');
                var reading = document.createElement('span');
                reading.className = 'register-value';
                reading.textContent = value;
                line.prepend(reading);
                text.appendChild(line);
            } else if (description) text.appendChild(caption(description, 'register-desc'));
            // Under a group with no data the caption above already says it.
            if (unsupported(register) && !withoutData(group))
                text.appendChild(caption(Homey.__('pair.features.no_data'), 'register-desc register-missing'));

            var access = document.createElement('span');
            access.className = 'access' + (register.adjustable ? ' access-write' : '');
            access.textContent = register.writeOnly ? 'W' : register.adjustable ? 'R/W' : 'R';
            regLabel.append(regBox, text, access);
            details.appendChild(regLabel);
        });
        item.appendChild(details);

        row.appendChild(nibeDisclosure(group.name, 'repair-registers-' + index, details, function () {
            Homey.emit('track_ui', {view: 'repair_features', button: 'expand_group'}, function () {});
        }));

        // The advanced ones do not count toward the group's own checkbox: selecting the group leaves
        // them alone, and clearing it clears them too, so nothing stays on under an empty checkbox.
        var isExtra = function (b) { return extra.some(function (r) { return r.name === b.dataset.register; }); };
        var all = Array.from(details.querySelectorAll('input'));
        var boxes = all.filter(function (b) { return !isExtra(b); });
        var extraBoxes = all.filter(isExtra);
        var extraCount = caption(Homey.__('pair.features.advanced_count', {count: extra.length}), 'advanced-count');
        if (extra.length) name.appendChild(extraCount);
        var previous;
        function update() {
            var count = boxes.filter(function (b) { return b.checked; }).length;
            var extras = extraBoxes.filter(function (b) { return b.checked; }).length;
            toggle.indeterminate = (count > 0 && count < boxes.length) || (!count && extras > 0);
        }
        // A selected one stays in the list when the others are hidden.
        function refresh() {
            var first = extraBoxes.find(function (b) { return showAdvanced || b.checked; });
            extraBoxes.forEach(function (b) {
                var row = b.closest('.register-label');
                row.hidden = !showAdvanced && !b.checked;
                row.classList.toggle('advanced-first', b === first);
            });
            divider.hidden = !first;
            if (hint) hint.hidden = !showAdvanced;
            extraCount.hidden = !showAdvanced;
        }
        refreshers.push(refresh);
        // Keep the group's enabled flag distinct from its individual overrides.
        // A mixed checkbox may be backed by either flag. A round trip restores all exceptions.
        toggle.onchange = function () {
            if (previous && previous.enabled === toggle.checked) {
                all.forEach(function (b, i) { b.checked = previous.values[i]; });
                previous = null;
            } else {
                previous = {enabled: !toggle.checked, values: all.map(function (b) { return b.checked; })};
                boxes.forEach(function (b) { b.checked = toggle.checked; });
                if (!toggle.checked) extraBoxes.forEach(function (b) { b.checked = false; });
            }
            update();
        };
        details.onchange = function () { previous = null; update(); };
        update();
        refresh();
        // After the boxes above are collected: selecting all of Energy must not change the heat pump.
        if (group.id === 'energy' && powerLimit) details.appendChild(powerLimitRow());
        if (details.querySelector('.feature-new')) label.appendChild(newMark());
        list.appendChild(item);
    });
    if (context.tanks) setupSections.push({id: 'hotwater', role: 'hotwater',
        title: Homey.__('pair.setup.hotwater'), description: Homey.__('pair.tank.hint'),
        content: tankBlock(context.tanks, context.selection && context.selection.hotwater, 'repair')});
    if (context.role === 'heating' && context.indoorSupported !== false) {
        var sources = document.createElement('div');
        context.groups.forEach(function (g) { g.registers.forEach(function (r) {
            if (r.name === 'measure_temperature') renderSources(r, sources);
        }); });
        if (!sources.childNodes.length) sources.textContent = Homey.__('pair.setup.no_nibe_sources');
        // Repair preselects the zone stored by an earlier choice; a device that never chose has none.
        var stored = context.selection && context.selection.addresses && context.selection.addresses.target_temperature;
        var zones = nibeZoneCards(detection && detection.choices && detection.choices.target_temperature,
            {name: 'source:target_temperature', stored: stored});
        setupSections.push({id: 'heating', role: 'heating', title: Homey.__('pair.setup.heating'),
            description: Homey.__('pair.setup.heating_intro'), sources: sources, zones: zones});
    }
    var heatingFlow = context.smart && context.role === 'heating' && setupSections.some(function (s) { return s.role === 'heating'; });
    var tankSection = setupSections.find(function (s) { return s.role === 'hotwater'; });
    if (context.smart && context.role === 'hotwater' && tankSection) tankSection.smart = 'hotwater';
    else if (context.smart && !heatingFlow) setupSections.push({id: 'smart', role: 'smart', title: Homey.__('pair.setup.' + context.role),
        description: Homey.__('pair.setup.smart.section_' + context.role)});
    if (context.home) setupSections.push({id: 'home', role: 'home', title: Homey.__('pair.setup.main'), description: ''});
    var initialSelection;
    setup = new NibeSetup({mode: 'repair', appPermissions: context.appPermissions, role: context.role, smart: heatingFlow, indoorSensors: context.indoorSensors, indoorNativeAddress: context.indoorNativeAddress,
        powerLimitChange: powerLimitChange, unchanged: function () {
            // A New mark counts as something to save: saving is what records that it has been seen.
            return powerLimitChange() === null && !document.querySelector('.feature-new')
                && initialSelection === JSON.stringify(featureChoices());
        },
        summary: function () { return [{role: context.role, name: context.deviceName || context.role}]; },
        intro: intro.textContent, address: context.address, choices: featureChoices, commit: commitFeatures});
    setup.mount(setupSections);
    initialSelection = JSON.stringify(featureChoices());
    document.getElementById('save').textContent = Homey.__('pair.setup.next');
    document.getElementById('save').style.display = 'block';
}

function featureChoices() {
    var selection = {groups: {}, overrides: {}};
    document.querySelectorAll('input[data-group]').forEach(function (toggle) {
        selection.groups[toggle.dataset.group] = toggle.checked;
    });
    document.querySelectorAll('input[data-register]').forEach(function (box) {
        selection.overrides[box.dataset.register] = box.checked;
    });
    selection.sources = {};
    document.querySelectorAll('input[data-source]:checked').forEach(function (radio) {
        selection.sources[radio.dataset.source] = Number(radio.value);
    });
    var tank = tankValue('repair');
    if (tank)
        selection.hotwater = tank;
    return selection;
}

function commitFeatures(selection) {
    Homey.showLoadingOverlay();
    Homey.emit('track_ui', {view: 'repair_features', button: 'save'}, function () {});
    // This view is used by the repair flow only (pairing uses the device picker);
    // applying the selection to the device is all that's left.
    function save() {
        return new Promise(function (resolve, reject) {
            Homey.emit('selection_done', selection, function (err) {
                if (err) reject(err); else resolve();
            });
        });
    }
    // First, because the heat pump can refuse it.
    var limit = powerLimitChange();
    var first = limit !== null && new Promise(function (resolve, reject) {
        Homey.emit('track_ui', {view: 'repair_power_limit', button: limit ? 'on' : 'off'}, function () {});
        Homey.emit('set_power_limit', {on: limit}, function (err, status) {
            if (err) { reject(err); return; }
            powerLimit = status; resolve();
        });
    });
    return (first ? first.then(save) : save()).then(function () { Homey.hideLoadingOverlay(); Homey.done(); }, function (err) {
        Homey.hideLoadingOverlay();
        throw err;
    });
};

document.getElementById('save').onclick = function (e) {
    e.preventDefault(); setup.start(setupSections);
};

// A failed lookup must leave the user a way to retry without starting Repair over.
function loadFeatures() {
    Homey.showLoadingOverlay();
    function failed(err) {
        Homey.hideLoadingOverlay();
        var retry = document.createElement('button');
        retry.type = 'button'; retry.className = 'homey-button-secondary';
        retry.textContent = Homey.__('pair.detect.retry'); retry.onclick = loadFeatures;
        document.getElementById('groups').replaceChildren(
            document.createTextNode(err?.message || String(err || Homey.__('pair.setup.request_timeout'))), retry);
    }
    Homey.emit('get_context', {}, function (err, ctx) {
        if (err || !ctx) { failed(err); return; }
        context = ctx;
        Homey.emit('get_detection', {}, function (err2, det) {
            if (err2) { failed(err2); return; }
            detection = det || null;
            var show = function () { render(); Homey.hideLoadingOverlay(); };
            if (!ctx.powerLimit) { show(); return; }
            // Read from the heat pump, so it is right after a skipped scan too. Without an answer the
            // row is left out and the rest of Repair works as usual.
            Homey.emit('power_limit_status', {}, function (err3, status) {
                powerLimit = !err3 && status && status.reason !== 'not_offered' ? status : null;
                show();
            });
        });
    });
}
loadFeatures();
