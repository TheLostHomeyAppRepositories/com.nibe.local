import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {capabilitySyncPlan} from '../lib/roles';
import {addedAfter} from '../lib/registers';
import {buildDetectionResult} from '../lib/detection';
import {keepInstalled, resolveSetup} from '../lib/pump-setup';
const {JSDOM} = require('jsdom');
// The real driver, with only the Homey runtime boundary replaced, so a test can hand the view
// what pairing actually sends it.
const loader = Module as any;
const originalLoad = loader._load;
let DriverClass: any, DeviceClass: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        return id === 'homey' ? {Device: class {}, Driver: class {}} : originalLoad.call(this, id, ...args);
    };
    DriverClass = require('../lib/driver').NibePumpDriver;
    DeviceClass = require('../lib/device').NibePumpDevice;
} finally {
    loader._load = originalLoad;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const english = JSON.parse(readFileSync('locales/en.json', 'utf8'));
function fixture(mode = 'pair', role = 'hotwater', zoneCount = 0, storedZone?: number, settings: {context?: any; results?: any; pairing?: any[]; answers?: Record<string, any>} | any[] = {}, answers: Record<string, any> = {}) {
    const extra = Array.isArray(settings) ? {pairing: settings, answers} : {...settings, answers: settings.answers ?? answers};
    const dom = new JSDOM(readFileSync(mode === 'pair' ? 'drivers/nibe_s/pair/devices.html' : 'drivers/nibe_s/repair/features.html', 'utf8'), {runScripts: 'outside-only'});
    const win = dom.window;
    const created: any[] = []; const emitted: any[] = [];
    const sources = [{address: 116, label: 'Climate system 1', value: 22}, {address: 26, label: 'BT50', value: 21}];
    const tanks = {minLitres: 20, maxLitres: 1000, tanks: [{id: 'vpb200', litres: 175, name: 'VPB 200'}]};
    const zones = Array.from({length: zoneCount}, (_, i) => ({address: 2505 + 2 * i, label: 'Zone ' + (i + 1), value: 20 + i}));
    const group = {id: 'heating', name: 'Heating', selected: true,
        caps: [{name: 'measure_temperature', title: 'Indoor temperature', detected: true},
            {name: 'target_temperature', title: 'Target temperature', detected: true}],
        registers: [{name: 'measure_temperature', title: 'Indoor temperature'}, {name: 'target_temperature', title: 'Target temperature'}]};
    const heatingChoices = zoneCount ? {measure_temperature: sources, target_temperature: zones} : {measure_temperature: sources};
    const candidates = ['heating', 'hotwater'].map((role, i) => ({role, name: role, description: role + ' description', detected: true,
        device: {name: role, data: {id: role}, store: {selection: {addresses: {measure_temperature: 116}}}},
        groups: [group], choices: i ? {} : heatingChoices, tanks: i ? tanks : null}));
    win.Homey = {__: (key: string, tokens: Record<string, unknown> = {}) => {
            const text = key.split('.').reduce((o: any, k: string) => o?.[k], english) ?? key;
            return Object.entries(tokens).reduce((out, [name, value]) => out.replace(`__${name}__`, String(value)), text);
        },
        setTitle() {}, showLoadingOverlay() {}, hideLoadingOverlay() {}, done() {}, alert(message: string) { throw new Error(message); },
        createDevice: async (d: any) => { created.push(d); },
        emit(name: string, data: any, callback: any) {
            emitted.push({name, data});
            if (name === 'resolve_pairing_device') {
                const driver = new DriverClass();
                Object.assign(driver, {profile: sProfile, getDevices: () => [], log: () => {},
                    homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}});
                const template = driver.deviceTemplate('10.0.0.5', data.role, {}, {}, {}, {measure_temperature: 116}, data);
                callback(null, template);
                return;
            }
            const results: any = {...extra.results, get_context: {mode, role, analyticsConsent: false, groups: [group], tanks: role === 'hotwater' ? tanks : null,
                selection: {groups: {heating: true}, hotwater: {tankId: 'custom', litres: 275, inletC: 9},
                    addresses: storedZone ? {target_temperature: storedZone} : {}}, ...extra.context},
                get_indoor_sensors: Array.from({length: 30}, (_, i) => ({deviceId: 'sensor' + i, capabilityId: 'measure_temperature', name: 'Sensor ' + i, room: i < 15 ? 'Home / Ground floor' : 'Home / Upstairs', type: 'sensor', app: 'test', value: 20 + i / 10, available: true, updatedAt: Date.now()})),
                activate_indoor: {measured: 21},
                preview_selection: {token: 'fixture', remove: [], add: []},
                validate_indoor_sensors: {config: {...data, state: 'pending'}, value: 21},
                get_pairing_devices: extra.pairing ?? candidates, get_detection: {choices: heatingChoices}};
            callback(null, extra.answers && name in extra.answers ? extra.answers[name] : results[name]);
        }};
    win.document.querySelectorAll('[data-i18n]').forEach((n: any) => { n.textContent = win.Homey.__(n.dataset.i18n); });
    const previousView = win.document.createElement('div'); previousView.hidden = true;
    previousView.innerHTML = '<div class="pair-hero"><div class="pair-hero-title">Previous view</div><p class="pair-hero-sub">Previous intro</p></div><form></form>';
    win.document.body.prepend(previousView);
    for (const file of ['setup', 'tank', mode === 'pair' ? 'devices' : 'features'])
        win.eval(readFileSync('assets/pair/' + file + '.js', 'utf8'));
    const click = (text: string) => {
        const b = [...win.document.querySelectorAll('button')].find((n: any) => (n.textContent || n.getAttribute('aria-label')) === text && !n.closest('[hidden]') && n.style.display !== 'none') as any;
        assert.ok(b, 'Visible button: ' + text); assert.equal(b.disabled, false, text + ' should be enabled'); b.click();
    };
    const menu = (text: string) => {
        const b = [...win.document.querySelectorAll('.is-section')].find((n: any) => n.textContent.includes(text)) as any;
        assert.ok(b); b.click();
    };
    /** The view in use: the hidden previous one keeps its own. */
    const $ = (sel: string) => win.document.querySelector('#nibe-' + mode + '-setup').querySelector(sel) as any;
    const $$ = (sel: string) => [...win.document.querySelector('#nibe-' + mode + '-setup').querySelectorAll('.setup-shell ' + sel)] as any[];
    /** A row that opens a screen, by its title. */
    const row = (title: string) => {
        const found = $$('.setup-row.is-nav').find((n) => n.querySelector('.setup-row-title').textContent === title);
        assert.ok(found, 'Row: ' + title); found.click();
    };
    const pick = (name: string, value: string) => { const input = $(`.setup-shell input[name="${name}"][value="${value}"]`); assert.ok(input, name + ' ' + value); input.click(); };
    /** Every row on the screen, "title|value". */
    const rows = () => $$('.setup-row').filter((n) => !n.closest('[hidden]') && n.querySelector('.setup-row-title'))
        .map((n) => n.querySelector('.setup-row-title').textContent + '|' + (n.querySelector('.setup-row-value')?.textContent ?? ''));
    const captions = () => $$('.setup-caption').map((n) => n.textContent);
    const title = () => $('.pair-hero-title').textContent;
    return {win, dom, click, menu, created, emitted, $, $$, row, pick, rows, captions, title};
}
const button = (f: any, text: string) => [...f.win.document.querySelectorAll('button')].find((b: any) => (b.textContent || b.getAttribute('aria-label')) === text && !b.closest('[hidden]')) as any;
test('pairing preserves native source and custom tank through overview and Back, commits only at final review', async () => {
    const f = fixture(); const {win, click, menu} = f;
    click('Device Setup (2)'); menu('Heating Setup');
    const source = win.document.querySelector('input[data-source][value="26"]'); source.checked = true;
    click('Save setup'); menu(english.pair.setup.hotwater);
    const tank = win.document.querySelector('#pair1-tank');
    assert.ok(f.rows().includes('VPB 200|175 L'));
    f.pick('tank', 'custom');
    assert.equal(tank.value, 'custom');
    const litres = f.$('.setup-row-field'); litres.value = '275'; litres.dispatchEvent(new win.Event('input'));
    click('Save setup'); click('Back');
    assert.equal(f.created.length, 0);
    click('Device Setup (2)'); menu('Hot Water Setup');
    assert.equal(win.document.querySelector('#pair1-litres').value, '275');
    click('Save setup'); click('Review setup');
    assert.equal(win.document.querySelectorAll('#analytics-consent').length, 1);
    click('Add to Homey (2)'); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.created.length, 2);
    assert.equal(f.created[0].store.selection.addresses.measure_temperature, 26);
    assert.equal(f.created[1].store.selection.hotwater.litres, 275);
    assert.equal(f.emitted.some(e => e.name === 'activate_indoor'), false);
    f.dom.window.close();
});
test('hot water Repair retains catalogue and custom tank without saving when navigating', async () => {
    const f = fixture('repair'); f.click('Continue');
    assert.equal(f.win.document.querySelector('#repair-tank').value, 'custom');
    assert.equal(f.win.document.querySelector('#repair-litres').value, '275');
    f.click('Back'); assert.equal(f.emitted.some(e => e.name === 'selection_done'), false);
    f.click('Continue'); f.click('Review changes'); await new Promise(resolve => setImmediate(resolve)); f.click('Save changes');
    const saved = f.emitted.find(e => e.name === 'selection_done');
    assert.ok(saved); assert.equal(saved.data.hotwater.litres, 275);
    f.dom.window.close();
});

const search = (f: any, text: string) => {
    const field = f.$('input[type=search]'); field.value = text; field.dispatchEvent(new f.win.Event('input'));
};
/** Indoor temperature on Homey sensors, with the first sensor of the list ticked and kept. */
async function firstSensor(f: any) {
    f.pick('temperature-mode', 'homey'); f.row('Choose sensors'); await settle();
    f.$('input[name="indoor-sensor"]').click();
}

test('Homey picker lists every sensor, preserves selections across searches, and pairs a pending feed without writes', async () => {
    const f = fixture(); const {click, menu} = f;
    click('Device Setup (2)'); menu('Heating Setup');
    await firstSensor(f);
    assert.equal(f.title(), 'Choose sensors');
    assert.equal(f.$$('input[name="indoor-sensor"]').length, 30);
    assert.equal(f.rows()[0], 'Sensor 0|20 °C');
    search(f, 'Sensor 29');
    assert.equal(f.$$('input[name="indoor-sensor"]').length, 1);
    f.$('input[name="indoor-sensor"]').click();
    search(f, '');
    assert.deepEqual(f.$$('input[name="indoor-sensor"]').map((i) => i.checked).flatMap((on, i) => on ? [i] : []), [0, 29]);
    click('Done'); await settle();
    assert.equal(f.title(), 'Indoor temperature');
    assert.ok(f.rows().includes('Sensor 29|22.9 °C'));
    click('Save setup'); await settle(); menu('Hot Water Setup'); click('Save setup'); click('Review setup');
    click('Add to Homey (2)'); await settle();
    assert.equal(f.created[0].store.indoorSensors.state, 'pending');
    assert.deepEqual(Array.from(f.created[0].store.indoorSensors.sensors, (s: any) => s.deviceId), ['sensor0', 'sensor29']);
    assert.equal(f.emitted.some(e => e.name === 'activate_indoor'), false);
    f.dom.window.close();
});

test('Back in the sensor picker keeps the sensors chosen before, and a sensor without a reading cannot be ticked', async () => {
    const f = fixture('pair', 'hotwater', 0, undefined, {answers: {get_indoor_sensors: [
        {deviceId: 'a', capabilityId: 'measure_temperature', name: 'Kitchen', room: 'Home / Kitchen', value: 21, available: true},
        {deviceId: 'b', capabilityId: 'measure_temperature', name: 'Freezer', room: 'Home / Garage', value: -18, available: true},
        {deviceId: 'c', capabilityId: 'measure_temperature', name: 'Hall', room: 'Home / Hall', value: null, available: false}]}});
    f.click('Device Setup (2)'); f.menu('Heating Setup');
    await firstSensor(f);
    assert.deepEqual(f.$$('input[name="indoor-sensor"]').map((i) => i.disabled), [false, true, true]);
    const details = f.$$('.setup-row-detail').map((n) => n.textContent);
    assert.deepEqual(details, ['Kitchen', 'Garage', 'Hall']);
    assert.deepEqual(f.rows(), ['Kitchen|21 °C', 'Freezer|Outside 5–40 °C', 'Hall|Unavailable']);
    f.click('Back');
    assert.equal(f.title(), 'Indoor temperature');
    assert.equal(button(f, 'Save setup').disabled, true, 'nothing chosen yet');
    f.dom.window.close();
});

test('the indoor temperature comes from Homey sensors or the heat pump', () => {
    const f = fixture(); f.click('Device Setup (2)'); f.menu('Heating Setup');
    assert.equal(f.title(), 'Indoor temperature');
    assert.deepEqual(f.$$('input[name="temperature-mode"]').map((i) => i.value), ['homey', 'nibe']);
    assert.deepEqual(f.rows(), ['Homey sensors|', 'Heat pump sensor|']);
    assert.ok(f.$('.setup-shell input[data-source][value="26"]'), 'the heat pump sensors it can read');
    f.pick('temperature-mode', 'homey');
    assert.deepEqual(f.captions(), ['Selected sensors']);
    f.dom.window.close();
});

test('review failures appear beside the action and leave a working retry button', async () => {
    const f = fixture(); f.click('Device Setup (2)'); f.menu('Heating Setup');
    await firstSensor(f);
    const originalEmit = f.win.Homey.emit;
    f.win.Homey.emit = (name: string, data: any, callback: any) => {
        if (name === 'validate_indoor_sensors') callback({message: 'A selected sensor is unavailable.'});
        else originalEmit(name, data, callback);
    };
    f.click('Done'); await settle();
    const error = f.$('.setup-error');
    assert.match(error.textContent, /unavailable/);
    assert.equal(error.nextElementSibling.textContent, 'Done');
    assert.equal(error.nextElementSibling.disabled, false);
    f.win.Homey.emit = originalEmit;
    f.click('Done'); await settle();
    assert.equal(f.title(), 'Indoor temperature');
    f.dom.window.close();
});

test('pump instructions are grouped and successful verification celebrates confirmed receipt', async () => {
    const f = fixture('repair', 'heating'); f.click('Continue');
    await firstSensor(f); f.click('Done'); await settle();
    f.click('Continue'); await settle();
    assert.equal(f.title(), 'Set up your heat pump');
    assert.equal(f.$$('.setup-checklist li strong').length, 3);
    assert.equal(f.$('.setup-recovery').open, false);
    assert.equal(button(f, 'Start updates and verify').disabled, true);
    f.$('input[name="zone-confirm"]').click(); f.click('Start updates and verify'); await settle();
    const success = f.$('.setup-success');
    assert.ok(success); assert.match(success.textContent, /Temperature updates are active/);
    assert.match(success.textContent, /21 °C/); assert.match(success.textContent, /1 sensor connected/);
    f.click('Continue'); assert.ok(f.win.document.querySelector('.is-section'));
    f.dom.window.close();
});

test('pairing asks for the thermostat zone as its own step, with nothing preselected', async () => {
    const f = fixture('pair', 'hotwater', 2); const {win, click, menu} = f;
    click('Device Setup (2)'); menu('Heating Setup');
    const doc = win.document.getElementById('nibe-pair-setup');
    assert.equal(f.title(), 'Thermostat zone');
    const cards = doc.querySelectorAll('.setup-shell .setup-row');
    assert.equal(cards.length, 2);
    assert.match(cards[1].textContent, /Zone 2.*Target 21 °C/);
    assert.equal(doc.querySelector('input[data-source="target_temperature"]:checked'), null, 'no silent zone 1 default');
    const next = [...doc.querySelectorAll('.setup-shell button')].find((b: any) => b.textContent === 'Continue') as any;
    assert.equal(next.disabled, true);
    const zone2 = doc.querySelector('input[data-source="target_temperature"][value="2507"]');
    zone2.click();
    assert.equal(next.disabled, false);
    click('Continue');
    assert.equal(f.title(), 'Indoor temperature');
    assert.equal(doc.querySelector('.setup-shell input[data-source="target_temperature"]'), null, 'zone not repeated');
    click('Back');
    assert.equal(doc.querySelector('input[data-source="target_temperature"]:checked').value, '2507', 'Back keeps the pick');
    click('Continue'); click('Save setup'); menu('Hot Water Setup'); click('Save setup'); click('Review setup');
    assert.match(doc.querySelector('.setup-shell').textContent, /the thermostat sets Zone 2/);
    click('Add to Homey (2)'); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.created[0].store.selection.addresses.target_temperature, 2507);
    f.dom.window.close();
});

test('Repair preselects the stored zone and saves a new pick; a single zone skips the step', async () => {
    const f = fixture('repair', 'heating', 3);
    f.click('Continue');
    const doc = f.win.document.getElementById('nibe-repair-setup');
    assert.equal(f.title(), 'Thermostat zone');
    doc.querySelector('input[data-source="target_temperature"][value="2509"]').click();
    f.click('Continue'); f.click('Save setup'); await new Promise(resolve => setImmediate(resolve)); f.click('Save changes');
    const saved = f.emitted.find(e => e.name === 'selection_done');
    assert.equal(saved.data.sources.target_temperature, 2509);
    f.dom.window.close();

    const again = fixture('repair', 'heating', 3, 2507);
    again.click('Continue');
    assert.equal(again.win.document.querySelector('input[data-source="target_temperature"]:checked').value, '2507');
    again.dom.window.close();

    const one = fixture('repair', 'heating', 1); one.click('Continue');
    assert.equal(one.title(), 'Indoor temperature');
    assert.equal(one.win.document.querySelector('input[data-source="target_temperature"]'), null);
    one.dom.window.close();
});

test('skipping detection pairs each device with everything its role carries', () => {
    const driver = new DriverClass();
    Object.assign(driver, {profile: sProfile, getDevices: () => [], log: () => {}, error: () => {},
        homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}});
    const offered = driver.pairingCandidates('10.0.0.5', null, {});
    assert.equal(offered.length, 6);
    const f = fixture('pair', 'hotwater', 0, undefined, {pairing: offered});
    offered.forEach((candidate: any, index: number) => {
        const box = f.win.document.querySelector(`input[data-index="${index}"]`);
        if (!box.checked) box.click();
        const choices = JSON.parse(f.win.eval(`JSON.stringify(deviceChoices(candidates[${index}], ${index}))`));
        const built = driver.deviceTemplate('10.0.0.5', candidate.role, {}, {}, {}, {}, choices);
        const selection = built.store.selection;
        // Nothing may be stored as switched off except what is off by default anyway.
        const off = Object.keys(selection.overrides).filter((name) => selection.overrides[name] === false);
        assert.deepEqual(off.filter((name) => !sProfile.registerByName[name]?.optIn), [], candidate.role);
        // The device ends up carrying what a device with no stored selection carries.
        const plan = capabilitySyncPlan(sProfile, candidate.role, selection, built.capabilities);
        const everything = capabilitySyncPlan(sProfile, candidate.role, null, []).wanted;
        assert.deepEqual([...plan.wanted].sort(), [...everything].sort(), candidate.role);
        assert.ok(built.capabilities.length >= plan.registers.length, candidate.role);
    });
    f.dom.window.close();
});

// Detection found an ERS: all four air temperatures answer. The pairing view rebuilds
// the selection from its checkboxes, and an opt-in register is off without an explicit "on", so the
// rebuilt selection has to carry the ones detection read or the device's first init removes them.
test('pairing keeps the opt-in sensors detection read, and the ERS efficiency rides them', () => {
    const driver = new DriverClass();
    Object.assign(driver, {profile: sProfile, getDevices: () => [], log: () => {}, error: () => {},
        homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}});
    const ers = ['measure_temperature.i42_ers_supply_air', 'measure_temperature.i107_ers_outdoor_air'];
    const samples: Record<string, any> = {};
    for (const register of sProfile.registers)
        samples[register.name] = {read: !register.optIn || ers.includes(register.name), moved: false, value: 20};
    const recommendations = {ventilation: {recommended: true, evidence: 'plausible'}};
    const offered = driver.pairingCandidates('10.0.0.5', {recommendations, samples, addresses: {}, choices: {}}, {});
    const index = offered.findIndex((candidate: any) => candidate.role === 'main');
    const f = fixture('pair', 'hotwater', 0, undefined, {pairing: offered});
    const box = f.win.document.querySelector(`input[data-index="${index}"]`);
    if (!box.checked) box.click();
    const choices = JSON.parse(f.win.eval(`JSON.stringify(deviceChoices(candidates[${index}], ${index}))`));
    const built = driver.deviceTemplate('10.0.0.5', 'main', recommendations, samples, {}, {}, choices);
    const plan = capabilitySyncPlan(sProfile, 'main', built.store.selection, built.capabilities);
    for (const name of [...ers, 'measure_percentage_NIBE.heat_recovery']) {
        assert.ok(built.capabilities.includes(name), `${name} is on the created device`);
        assert.ok(plan.wanted.includes(name), `${name} survives the first init`);
    }
    assert.deepEqual(plan.toRemove, []);
    // The efficiency figure sits with the ventilation sensors, not appended after everything else.
    assert.ok(built.capabilities.indexOf('measure_percentage_NIBE.heat_recovery')
        < built.capabilities.length - 1);
    f.dom.window.close();
});

test('Repair ticks an opt-in row detection now reads, whatever "off" pairing stored for it', () => {
    const rows = [{name: 'fan', title: 'Fan', optIn: true}, {name: 'supply', title: 'Supply air', optIn: true},
        {name: 'slot', title: 'Empty slot', optIn: true}, {name: 'plain', title: 'Plain', optIn: false}];
    const f = fixture('repair', 'main', 0, undefined, {answers: {
        get_context: {mode: 'repair', role: 'main', tanks: null,
            groups: [{id: 'ventilation', name: 'Ventilation', registers: rows}],
            // Pairing stored "off" for the fan and the empty slot (neither read then); the owner
            // ticked supply air and unticked the plain register themselves.
            selection: {groups: {ventilation: true}, overrides: {fan: false, supply: true, slot: false, plain: false}}},
        get_detection: {unsupported: [], choices: {},
            samples: {fan: {read: true}, supply: {read: false}, slot: {read: false}, plain: {read: true}}}}});
    const ticked = (name: string) => (f.win.document.querySelector(`input[data-register="${name}"]`) as any).checked;
    assert.equal(ticked('fan'), true, 'read now, so the stale "off" from pairing does not hold it back');
    assert.equal(ticked('supply'), true, 'a stored "on" is kept even when this pass missed it');
    assert.equal(ticked('slot'), false, 'still not read');
    assert.equal(ticked('plain'), false, 'an ordinary register keeps the owner\'s "off"');
    f.dom.window.close();
});

test('pairing stores no "off" for the ERS efficiency figure, which has no switch of its own', () => {
    const driver = new DriverClass();
    Object.assign(driver, {profile: sProfile, getDevices: () => [], log: () => {}, error: () => {},
        homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}});
    const samples: Record<string, any> = {};
    for (const register of sProfile.registers)
        samples[register.name] = {read: !register.optIn, moved: false, value: 20};
    const recommendations = {ventilation: {recommended: true, evidence: 'plausible'}};
    const detection = {recommendations, samples, addresses: {}, choices: {}};
    const main = driver.pairingCandidates('10.0.0.5', detection, {}).find((candidate: any) => candidate.role === 'main');
    assert.ok(!('measure_percentage_NIBE.heat_recovery' in main.device.store.selection.overrides));
    assert.ok(!driver.unsupportedCapabilities('main', detection).includes('measure_percentage_NIBE.heat_recovery'));
});


for (const mode of ['pair', 'repair']) {
    test(mode + ' disclosures are labelled, preserve selections and never submit the form', t => {
        const {dom, win, emitted, created} = fixture(mode);
        t.after(() => dom.window.close());
        const buttons = [...win.document.querySelectorAll('button.expand')];
        assert.equal(buttons.length, mode === 'pair' ? 2 : 1);
        const ids = new Set<string>();
        const choices = () => [...win.document.querySelectorAll('input[type=checkbox]')].map((c: any) => c.checked);
        const initial = choices();
        for (const button of buttons) {
            assert.equal(button.type, 'button');
            assert.equal(button.getAttribute('aria-label'), button.parentElement!.querySelector('label')!.textContent!.trim());
            const id = button.getAttribute('aria-controls')!;
            assert.ok(id && !ids.has(id));
            ids.add(id);
            const panel = win.document.getElementById(id);
            assert.equal(panel, button.closest('.feature-group')!.querySelector('.registers'));
            assert.equal(panel.hidden, true);
            assert.equal(button.getAttribute('aria-expanded'), 'false');
            button.click();
            assert.equal(panel.hidden, false);
            assert.equal(button.getAttribute('aria-expanded'), 'true');
            button.click();
            assert.equal(panel.hidden, true);
            assert.equal(button.getAttribute('aria-expanded'), 'false');
        }
        assert.deepEqual(choices(), initial);
        assert.equal(created.length, 0);
        assert.equal(emitted.some(event => event.name === 'selection_done'), false);
        assert.equal(emitted.filter(event => event.data?.button === 'expand_group').length, mode === 'repair' ? 1 : 0);
    });
}

test('Repair keeps installed readings selected after a missed probe and retains exceptions across group toggles', t => {
    const f = fixture('repair', 'pool', 0, undefined, undefined, {
        get_context: {mode: 'repair', role: 'pool', installed: ['circulation'],
            groups: [{id: 'pool', name: 'Pool', registers: [
                {name: 'circulation', title: 'Circulation'}, {name: 'new', title: 'Unused'}]}],
            selection: {groups: {pool: true}, overrides: {}}},
        get_detection: {unsupported: ['circulation', 'new']}});
    t.after(() => f.dom.window.close());
    const doc = f.win.document;
    const pool = doc.querySelector('[data-group="pool"]');
    const choices = () => [...doc.querySelectorAll('[data-register]')].map((r: any) => r.checked);
    assert.deepEqual(choices(), [true, false]);
    assert.ok(pool.indeterminate);
    pool.click(); pool.click();
    assert.deepEqual(choices(), [true, false]);
});

test('editing a valid tank then backing out cannot submit an invalid draft', t => {
    const f = fixture();
    t.after(() => f.dom.window.close());
    f.click('Device Setup (2)'); f.menu('Heating Setup'); f.click('Save setup');
    f.menu('Hot Water Setup');
    const size = (value: string) => { const field = f.$('.setup-row-field'); field.value = value; field.dispatchEvent(new f.win.Event('input')); };
    f.pick('tank', 'custom'); size('275'); f.click('Save setup');
    f.menu('Hot Water Setup'); size('2');
    assert.equal(button(f, 'Save setup').disabled, true);
    f.click('Back');
    assert.equal(button(f, 'Review setup').disabled, false, 'Back restored the valid size');
    assert.equal(f.created.length, 0);
    f.menu('Hot Water Setup');
    assert.equal(f.$('.setup-row-field').value, '275');
    f.click('Save setup'); f.click('Review setup');
});

test('the room sensor migration explanation preserves the owner’s exclusions', t => {
    const dom = new JSDOM(readFileSync('drivers/nibe_s_sensor/pair/sensors.html', 'utf8'), {runScripts: 'outside-only'});
    t.after(() => dom.window.close());
    const win: any = dom.window;
    win.Homey = {__: (key: string) => key.split('.').reduce((o: any,k: string) => o?.[k], english) || key,
        setTitle() {}, emit(_key: string, _args: any, cb: any) {
            cb(null, [{responding: true, sensors: ['one','two'].map(name =>
                ({name, humidity: 45, onHeating: name === 'one', device: {data: {id: name}}}))}]);
        }};
    win.eval(readFileSync('assets/pair/sensors.js', 'utf8'));
    const click = (sel: string) => win.document.querySelector(sel).click();
    click('.sensor-footer button'); click('.sensor-tile-input'); click('.setup-back'); click('.sensor-footer button');
    assert.deepEqual([...win.document.querySelectorAll('.sensor-tile-input')].map((n: any) => n.checked), [false, true]);
});

test('Repair says what a removal deletes, on the page and on the button that confirms it', async t => {
    const f = fixture('repair', 'pool', 0, undefined, undefined,
        {preview_selection: {token: 'pool-review', remove: ['Pool circulation'], add: []}});
    t.after(() => f.dom.window.close());
    f.click('Continue'); await settle();
    const doc = f.win.document;
    assert.match(doc.querySelector('.setup-preview').textContent, /Insights history is deleted/);
    assert.match(doc.querySelector('.setup-preview').textContent, /Pool circulation/);
    assert.equal(doc.querySelector('.setup-preview input'), null);
    f.click('Remove and save'); await settle();
    const save = f.emitted.find(e => e.name === 'selection_done')!;
    assert.equal(save.data.token, 'pool-review');
    assert.equal(save.data.confirmRemoval, true);
});

test('the review lists each change on a row of its own, and no row takes the button style of Homey', async t => {
    const f = fixture('repair', 'hotwater', 0, undefined, {context: {address: '192.0.2.10'}, answers:
        {preview_selection: {token: 'r', add: ['Compressor runtime', 'Valve to hot water (QN10)'], remove: []}}});
    t.after(() => f.dom.window.close());
    f.click('Continue'); await settle();
    f.click('Review changes'); await settle();
    assert.equal(f.title(), 'Review setup');
    assert.deepEqual(f.captions(), ['Features to add']);
    assert.deepEqual(f.rows().slice(-2), ['Compressor runtime|', 'Valve to hot water (QN10)|']);
    assert.ok(f.$$('button.setup-row').length);
    assert.ok(f.$$('button.setup-row').every((n: any) => n.classList.contains('hy-nostyle')));
    assert.doesNotMatch(f.$('.setup-shell').textContent, /192\.0\.2\.10/);
});

test('zero tasks lead to review, partial retry excludes added roles and retains the consent choice', async t => {
    const choices = ['main', 'pool', 'solar'].map(role => ({name: role, role, groups: [], detected: true, checkedByScan: false}));
    const f = fixture('pair', 'main', 0, undefined, choices);
    t.after(() => f.dom.window.close());
    const doc = f.win.document;
    assert.deepEqual(Array.from(doc.querySelectorAll('.badge'), (b: any) => b.textContent), Array(3).fill('Not checked'));
    const attempts: string[] = [];
    f.win.Homey.createDevice = async (device: any) => {
        attempts.push(device.data.role);
        if (attempts.length === 2) throw Error('Disconnected');
    };
    f.click('Review setup (3)');
    doc.querySelector('#analytics-consent').click();
    f.click('Add to Homey (3)'); await settle();
    assert.match(doc.querySelector('.setup-progress').textContent, /Added · main.*Remaining · pool, solar/);
    assert.match(doc.querySelector('.setup-error').textContent, /pool.*Disconnected/);
    f.click('Add remaining (2)'); await settle();
    assert.deepEqual(attempts, ['main','pool','pool','solar']);
    assert.deepEqual(f.emitted.filter(e => e.name === 'set_analytics_consent').map(e => e.data), [true]);
    assert.deepEqual(f.emitted.filter(e => e.name === 'setup_screen').map(e => e.data.screen), ['devices', 'review']);
    assert.deepEqual(f.emitted.filter(e => e.name === 'setup_progress').map(e => Object.keys(e.data)[0]),
        ['added', 'failed', 'added', 'added', 'finished']);
});

test('a removed heating role is absent from both review and creation', async t => {
    const f = fixture('pair', 'heating', 2);
    t.after(() => f.dom.window.close());
    const doc = f.win.document;
    f.click('Device Setup (2)'); f.menu('Heating Setup');
    doc.querySelector('input[value="2507"]').click(); f.click('Continue'); f.click('Save setup');
    f.click('Back'); doc.querySelector('input[data-index="0"]').click();
    f.click('Device Setup (1)'); f.click('Save setup');
    assert.doesNotMatch(doc.querySelector('.setup-shell').textContent, /Zone 2|Heating Setup/);
    f.click('Add to Homey (1)'); await settle();
    assert.deepEqual(f.created.map(d => d.data.role), ['hotwater']);
});

test('failed alarm clear keeps the list, expanded state and a usable retry', t => {
    const dom = new JSDOM(readFileSync('settings/index.html', 'utf8'), {runScripts: 'outside-only'});
    t.after(() => dom.window.close());
    const win = dom.window;
    const doc = win.document;
    const alerts: string[] = [];
    win.eval([...doc.scripts].at(-1).textContent);
    win.onHomeyReady({ready() {}, on() {}, getLanguage: () => 'en',
        get: (name: string, cb: any) => cb(null, name === 'alarmHistory' ? [{text:'Offline', t:Date.now()}] : false),
        confirm: (_: string, __: null, cb: any) => cb(null,true),
        set: (_: string, __: any, cb: any) => cb('Storage unavailable'), alert: (msg: string) => alerts.push(msg)});
    const alarm = doc.querySelector('button.head');
    alarm.click(); doc.querySelector('#clear').click();
    assert.equal(alarm.getAttribute('aria-expanded'), 'true');
    assert.equal(doc.querySelector('#clear').disabled, false);
    assert.match(doc.querySelector('#list').textContent, /Offline/);
    assert.deepEqual(alerts, ['Storage unavailable']);
});

test('late results from an old gateway scan cannot populate an edited connection', t => {
    const dom = new JSDOM(readFileSync('drivers/nibe_f/pair/ip_address.html', 'utf8'), {runScripts: 'outside-only'});
    t.after(() => dom.window.close());
    const win = dom.window;
    const doc = win.document;
    const scans: any[] = [];
    const submissions: any[] = [];
    win.Homey = {setTitle() {}, showLoadingOverlay() {}, hideLoadingOverlay() {}, on() {}, __: (k: string) => k,
        emit(name: string, data: any, cb: any) {
            if (name === 'get_connection_options') cb(null, {addressModes: {first:{label:'40025'}, second:{label:'24'}, third:{label:'25'}}});
            if (name === 'discover') scans.push({data, cb});
            if (name === 'ip_address_entered') submissions.push(data);
        }};
    win.eval(readFileSync('assets/pair/ip-address.js', 'utf8'));
    const select = doc.querySelector('#gateway-type');
    for (const id of ['second','third']) { select.value = id; select.dispatchEvent(new win.Event('change')); }
    assert.deepEqual(scans.map(s => s.data.addressMode), ['first', 'second', 'third']);
    scans[2].cb(new Error('gateway error'));
    assert.equal(doc.querySelector('#discovery-status').textContent, 'pair.setup.scan_failed');
    const diagnostics = doc.querySelector('.discovery-details');
    assert.equal(diagnostics.open, false);
    assert.match(diagnostics.textContent, /gateway error/);
    doc.querySelector('#refresh').click();
    assert.equal(diagnostics.hidden, true);
    scans[3].cb(null, [{address:'192.0.2.3'}]);
    scans[1].cb(null, [{address:'192.0.2.2'}]);
    assert.match(doc.querySelector('#pump-list').textContent, /192\.0\.2\.3/);
    const port = doc.querySelector('#gateway-port');
    port.value = '1502'; port.dispatchEvent(new win.Event('input'));
    scans[0].cb(null, [{address:'192.0.2.1'}]);
    assert.equal(doc.querySelector('#pump-list').textContent, '');
    doc.querySelector('#ipaddress').value = ' 192.0.2.10 ';
    doc.querySelector('form').dispatchEvent(new win.Event('submit'));
    assert.equal(submissions[0].ipaddress, '192.0.2.10');
    assert.equal(submissions[0].port, 1502);
});

for (const path of ['continue', 'back']) test(`an interrupted verification keeps the live owner on ${path}`, async t => {
    const f = fixture('repair', 'heating');
    t.after(() => f.dom.window.close());
    const doc = f.win.document;
    f.click('Continue');
    await firstSensor(f); f.click('Done'); await settle();
    f.click('Continue'); await settle();
    const original = f.win.Homey.emit;
    let active: any;
    let starts = 0;
    f.win.Homey.emit = (name: string, data: any, cb: any) => {
        if (name === 'activate_indoor') { starts++; active = {...data, state:'active'}; cb(Error('No response')); }
        else if (name === 'indoor_status') cb(null, {config:active, state:'error', online:true});
        else original(name,data,cb);
    };
    f.$('input[name="zone-confirm"]').click();
    f.click('Start updates and verify'); await settle();
    assert.match(doc.querySelector('.setup-feed-status').textContent, /Waiting for the pump.*retry/);
    assert.equal(doc.querySelector('.setup-feed-status details').open, false);
    assert.match(doc.querySelector('.setup-feed-status details').textContent, /No response/);
    assert.equal(doc.querySelector('.setup-success'), null);
    if (path === 'continue') {
        f.click('Continue'); await settle();
    } else {
        f.click('Back'); await settle(); f.click('Continue'); await settle();
    }
    assert.equal(starts, 1);
    assert.match(doc.querySelector('.setup-notice').textContent, /Waiting for the pump/);
    assert.equal(f.emitted.some(e => e.name === 'selection_done'), false);
});

test('failed context lookup has a retry and cannot change consent or add anything', t => {
    const f = fixture('pair', 'main', 0, undefined, [], {get_context: false});
    t.after(() => f.dom.window.close());
    f.click('Retry');
    assert.deepEqual(f.emitted.map(e => e.name), ['setup_screen','get_context','get_context']);
    assert.equal(f.created.length, 0);
});

test('Select features shows access, and missing data, and keeps a mixed feature mixed', t => {
    const f = fixture('repair', 'pool', 0, undefined, undefined, {
        get_context: {role: 'pool', installed: ['spa'], groups: [
            {id: 'empty', name: 'Empty', registers: [{name: 'gone', title: 'Gone', description: 'Never read'}]},
            {id: 'pool', name: 'Pool', registers: [
                {name: 'read', title: 'Circulation', description: 'Circulation'},
                {name: 'spa', title: 'SPA', description: 'SPA for pool.', adjustable: true},
                {name: 'reset', title: 'Reset', description: 'Resets', adjustable: true, writeOnly: true}]}]},
        get_detection: {unsupported: ['gone', 'read'], choices: {}, recommendations: {
            empty: {recommended: false, evidence: 'none'}, pool: {recommended: true, evidence: 'plausible'}}}});
    t.after(() => f.dom.window.close());
    const doc = f.win.document;
    const row = (name: string) => doc.querySelector(`[data-register="${name}"]`).closest('.register-label');
    const descriptions = (name: string) => Array.from(row(name).querySelectorAll('.register-desc'), (n: any) => n.textContent);
    assert.deepEqual(['read', 'spa', 'reset'].map((n) => row(n).querySelector('.access').textContent), ['R', 'R/W', 'W']);
    assert.deepEqual(descriptions('read'), ['No data from your heat pump'], 'a description equal to the title is not repeated');
    assert.deepEqual(descriptions('spa'), ['SPA for pool']);
    // Features without data come last, under one caption instead of a note on every reading.
    assert.deepEqual(Array.from(doc.querySelector('#groups').children, (n: any) => n.className),
        ['feature-group', 'feature-caption', 'feature-group']);
    assert.deepEqual(descriptions('gone'), ['Never read']);
    const pool = doc.querySelector('[data-group="pool"]');
    assert.equal(pool.indeterminate, true);
    pool.click();
    assert.equal(pool.indeterminate, false);
    pool.click();
    assert.equal(pool.indeterminate, true, 'a round trip brings the exceptions back');
    assert.equal(doc.querySelector('[data-register="read"]').checked, false);
});

test('Heating labels register 116 independently of the selected thermostat zone', async t => {
    const f = fixture('repair', 'heating', 2, 2507, undefined, {
        get_context: {mode: 'repair', role: 'heating', groups: [], selection: {groups: {}, addresses: {target_temperature: 2507}},
            indoorSensors: {state: 'pending', sensors: []}},
        indoor_status: {measured: 21, zone: 18}
    });
    t.after(() => f.dom.window.close());
    f.click('Continue'); f.click('Continue'); await settle();
    const text = f.win.document.querySelector('.setup-shell').textContent;
    assert.ok(f.rows().includes('Climate system 1 average|18 °C'));
    assert.doesNotMatch(text, /Zone temperature/);
});

test('a partially added room sensor is complete and only the remaining sensor is retried', async t => {
    const dom = new JSDOM(readFileSync('drivers/nibe_s_sensor/pair/sensors.html', 'utf8'), {runScripts: 'outside-only'});
    t.after(() => dom.window.close());
    const win: any = dom.window;
    const attempts: string[] = [];
    win.Homey = {
        __: (key: string) => key.split('.').reduce((o: any,k: string) => o?.[k], english) || key,
        setTitle() {}, showLoadingOverlay() {}, hideLoadingOverlay() {}, done() {}, alert() {},
        emit(_key: string, _args: any, cb: any) {
            cb(null, [{responding: true, sensors: ['one','two'].map(name =>
                ({name, humidity: 45, device: {data: {id: name}}}))}]);
        },
        async createDevice(device: any) {
            attempts.push(device.data.id);
            if (attempts.length === 2) throw Error('interrupted');
        }
    };
    win.eval(readFileSync('assets/pair/sensors.js', 'utf8'));
    const action = () => win.document.querySelector('.sensor-footer .homey-button-primary-full');
    action().click(); await settle();
    const completed = win.document.querySelector('.sensor-tile.is-added');
    assert.ok(completed.querySelector('input:disabled'));
    assert.equal(completed.querySelector('input').checked, false);
    assert.equal(win.document.querySelectorAll('.sensor-tile.is-selected').length, 1);
    assert.equal(action().textContent, 'Retry 1 sensor');
    action().click(); await settle();
    assert.deepEqual(attempts, ['one', 'two', 'two']);
});

// ---- Power limit: a feature of Main that the heat pump itself has ----
const mainRepair = (status: any, results: Record<string, any> = {}) => fixture('repair', 'main', 0, undefined, undefined, {
    get_context: {role: 'main', installed: [], groups: [{id: 'energy', name: 'Energy', registers: [
        {name: 'power', title: 'Compressor power'}]}], powerLimit: {isNew: true}},
    power_limit_status: status, set_power_limit: {setUp: true, on: false, watts: 4200},
    preview_selection: {token: 'fixture', remove: [], add: [], unchanged: true}, ...results});
const previewText = (f: any) => f.$('.setup-preview').textContent;

test('Power limit is offered unselected, and selecting it changes the heat pump only when saved', async t => {
    const f = mainRepair({setUp: false, reason: 'not_used'});
    t.after(() => f.dom.window.close());
    const toggle = f.win.document.querySelector('#power-limit');
    assert.equal(toggle.checked, false);
    toggle.click(); f.click('Continue'); await settle();
    assert.equal(previewText(f), 'Features to addPower limit');
    assert.equal(f.emitted.some(e => e.name === 'set_power_limit'), false);
    f.click('Save changes'); await settle();
    const names = f.emitted.map(e => e.name);
    assert.equal(f.emitted.find(e => e.name === 'set_power_limit').data.on, true);
    assert.ok(names.indexOf('set_power_limit') < names.indexOf('selection_done'));
});

test('a power limit in use is selected, left alone by a Repair that does not touch it, and can be turned off', async t => {
    for (const off of [false, true]) {
        const f = mainRepair({setUp: true, on: true, watts: 1400}, {set_power_limit: {setUp: false, reason: 'not_used'}});
        t.after(() => f.dom.window.close());
        const toggle = f.win.document.querySelector('#power-limit');
        assert.equal(toggle.checked, true);
        if (off) toggle.click();
        f.click('Continue'); await settle();
        assert.equal(previewText(f), off ? 'Features to removePower limit' : 'No features will be added or removed.');
        f.click(off ? 'Save changes' : 'Done'); await settle();
        assert.equal(f.emitted.find(e => e.name === 'set_power_limit')?.data.on, off ? false : undefined);
        assert.ok(f.emitted.some(e => e.name === 'selection_done'));
    }
});

test('Power limit is not listed without the function, and says so when the input is taken', t => {
    const none = mainRepair({setUp: false, reason: 'not_offered'});
    const taken = mainRepair({setUp: false, reason: 'other_function'});
    t.after(() => { none.dom.window.close(); taken.dom.window.close(); });
    assert.equal(none.win.document.querySelector('#power-limit'), null);
    const toggle = taken.win.document.querySelector('#power-limit');
    assert.equal(toggle.disabled, true);
    assert.match(toggle.closest('.feature-group').textContent, /used for another function/);
});

test('a power limit the heat pump refuses is reported and nothing else is saved', async t => {
    const f = mainRepair({setUp: false, reason: 'not_used'});
    t.after(() => f.dom.window.close());
    const emit = f.win.Homey.emit;
    f.win.Homey.emit = (name: string, data: any, cb: any) => name === 'set_power_limit'
        ? cb(new Error('Not offered')) : emit(name, data, cb);
    f.win.document.querySelector('#power-limit').click(); f.click('Continue'); await settle();
    f.click('Save changes'); await settle();
    assert.match(f.$('.setup-error').textContent, /Not offered/);
    assert.equal(f.emitted.some(e => e.name === 'selection_done'), false);
});

const marked = (f: any) => [...f.win.document.querySelectorAll('.feature-new')].map((n: any) =>
    n.parentElement.firstChild.textContent.trim() || n.parentElement.textContent.replace(/New$/, '').trim());

test('selecting all of Energy leaves the power limit alone', async t => {
    const f = mainRepair({setUp: false, reason: 'not_used'});
    t.after(() => f.dom.window.close());
    const energy = f.win.document.querySelector('[data-group="energy"]');
    energy.click(); energy.click();
    assert.equal(f.win.document.querySelector('#power-limit').checked, false);
    f.win.document.querySelector('#power-limit').click();
    assert.equal(energy.indeterminate, false);
});

test('Repair marks what is new, on its row and its group, only when the heat pump has it', t => {
    const register = (name: string, isNew: boolean) => ({name, title: name, isNew});
    const context = {get_context: {role: 'main', installed: [], powerLimit: {isNew: true}, groups: [
        {id: 'ventilation', name: 'Ventilation', registers: [register('fan', true), register('missing', true), register('old', false)]},
        {id: 'energy', name: 'Energy', registers: [register('power', false)]}]}};
    const seen = mainRepair({setUp: false, reason: 'not_used'}, {...context, get_detection: {unsupported: ['missing']}});
    const inUse = mainRepair({setUp: true, on: false}, {...context, get_detection: {unsupported: ['missing', 'fan']}});
    const without = mainRepair({setUp: true, on: false}, {...context, get_detection: {unsupported: [],
        recommendations: {ventilation: {recommended: false, evidence: 'none'}}}});
    const skipped = mainRepair({setUp: false, reason: 'not_used'}, {...context, get_detection: null});
    t.after(() => [seen, inUse, without, skipped].forEach(f => f.dom.window.close()));
    assert.deepEqual(marked(without), []);
    assert.deepEqual(marked(skipped), []);
    assert.deepEqual(marked(seen), ['Ventilation', 'fan', 'Energy', 'Power limit']);
    assert.deepEqual(marked(inUse), []);
});

// The real driver's groups and a scan of a heat pump with an outdoor unit, or of a ground-source one.
function advancedContext(sampled: Record<number, number>, role = 'main') {
    const driver = new DriverClass();
    const manifest = JSON.parse(readFileSync('app.json', 'utf8'));
    Object.assign(driver, {profile: sProfile, getDevices: () => [], log: () => {}, error: () => {},
        manifest: manifest.drivers.find((d: any) => d.id === 'nibe_s'),
        homey: {manifest, i18n: {getLanguage: () => 'en'},
            __: (key: string) => key.split('.').reduce((o: any, k: string) => o?.[k], english) ?? key}});
    const probes = Object.fromEntries(sProfile.registers.map(r => [r.name,
        r.direction === 0 && r.address in sampled ? {reads: 5, moved: true, last: sampled[r.address]} : {reads: 0, moved: false}]));
    const result = buildDetectionResult(sProfile, probes);
    return {context: {role, installed: [], groups: driver.groupInfo(role),
        selection: {groups: {alarm: true, diagnostics: true, statistics: true, energy: true}, overrides: {}}},
        answers: {get_detection: {...result, choices: {}, unsupported: driver.unsupportedCapabilities(role, result),
            values: driver.foundValues(role, result)}}};
}
const outdoorUnit = {1046: 32.9, 1100: 1, 13: 61.8, 14: 33, 16: 1.2, 1047: 31.4,
    140: 33, 1805: 0, 401: 520, 1478: 36.9, 1475: 31.7, 1622: -2.6};
const advancedNames = sProfile.registers.filter(r => r.advanced && r.group === 'diagnostics').map(r => r.name);
const shown = (f: any, name: string) => { const row = f.$(`input[data-register="${name}"]`)?.closest('.register-label'); return !!row && !row.hidden; };

test('Repair offers the advanced readings it found behind a switch, none of them selected', async t => {
    const f = fixture('repair', 'main', 0, undefined, advancedContext(outdoorUnit));
    t.after(() => f.dom.window.close());
    assert.match(f.$('.advanced-switch').textContent, /Show advanced9 found on your heat pump/);
    assert.deepEqual(advancedNames.filter(name => shown(f, name)), []);
    f.$('#show-advanced').click();
    assert.deepEqual(advancedNames.filter(name => shown(f, name)), advancedNames);
    assert.ok(advancedNames.every(name => !f.$(`input[data-register="${name}"]`).checked));
    const text = (name: string) => f.$(`input[data-register="${name}"]`).closest('.register-label').textContent;
    assert.match(text('measure_temperature.i1478_outdoor_supply'), /36\.9 °C · Water leaving/);
    assert.match(text('measure_count_NIBE.i401_outdoor_fan'), /520 rpm/);
    assert.match(text('status_NIBE.i1805_defrosting'), /No · /);
    assert.match(text('measure_frequency.i1046_compressor'), /32\.9 Hz · /);
    assert.equal(f.$('input[data-register="status_NIBE.i1805_defrosting"]').checked, true, 'an outdoor unit defrosts');
    const hint = f.$('[data-group="diagnostics"]').closest('.feature-group').querySelector('.advanced-hint');
    assert.match(hint.textContent, /show in Insights/);
    assert.equal(hint.hidden, false);

    const [chosen] = advancedNames;
    f.$(`input[data-register="${chosen}"]`).click();
    f.$('#show-advanced').click();
    assert.deepEqual(advancedNames.filter(name => shown(f, name)), [chosen], 'a selected one stays listed');
    f.click('Continue'); await settle(); f.click('Save changes'); await settle();
    const saved = f.emitted.find((e: any) => e.name === 'selection_done').data;
    assert.deepEqual(advancedNames.filter(name => saved.overrides[name]), [chosen]);
});

test('a feature checkbox never selects its advanced readings, and clearing it clears them', t => {
    const f = fixture('repair', 'main', 0, undefined, advancedContext(outdoorUnit));
    t.after(() => f.dom.window.close());
    const group = f.$('input[data-group="diagnostics"]');
    const picked = () => advancedNames.filter(name => f.$(`input[data-register="${name}"]`).checked);
    assert.equal(group.checked, true); assert.equal(group.indeterminate, false);
    f.$('#show-advanced').click();
    f.$(`input[data-register="${advancedNames[0]}"]`).click();
    assert.equal(group.indeterminate, false, 'an advanced one does not make a full feature mixed');
    group.click();
    assert.deepEqual(picked(), []);
    group.click();
    assert.deepEqual(picked(), [advancedNames[0]], 'changing your mind restores them');
    group.click();
    f.$(`input[data-register="${advancedNames[1]}"]`).click();
    assert.equal(group.indeterminate, true, 'one selected under a cleared feature shows as mixed');
});

test('a ground-source heat pump is offered no outdoor unit readings, and an empty scan no switch', t => {
    // 1805 answers a flat 0 on an S1155, which has no outdoor unit to defrost.
    const f = fixture('repair', 'main', 0, undefined, advancedContext({1046: 32.9, 140: 33, 1805: 0}));
    t.after(() => f.dom.window.close());
    f.$('#show-advanced').click();
    assert.deepEqual(advancedNames.filter(name => shown(f, name)), ['measure_frequency.i140_requested_compressor']);
    assert.match(f.$('.advanced-switch').textContent, /1 found/);
    const none = fixture('repair', 'main', 0, undefined, advancedContext({1046: 32.9}));
    t.after(() => none.dom.window.close());
    assert.equal(none.$('.advanced-switch'), null);
});

test('Repair offers the learned cold water temperature where the scan read what it is learned from', t => {
    const inlet = 'measure_temperature.hotwater_inlet';
    const open = (sampled: Record<number, number>) => {
        const f = fixture('repair', 'hotwater', 0, undefined, advancedContext(sampled, 'hotwater'));
        t.after(() => f.dom.window.close());
        f.$('#show-advanced')?.click();
        return f;
    };
    const f = open({8: 50, 9: 40, 1575: 2000});
    assert.ok(shown(f, inlet) && !f.$(`input[data-register="${inlet}"]`).checked);
    assert.equal(shown(open({8: 50}), inlet), false);
});

test('a skipped scan lists every advanced reading without claiming any was found', t => {
    const settings: any = advancedContext(outdoorUnit);
    settings.answers.get_detection = null;
    const f = fixture('repair', 'main', 0, undefined, settings);
    t.after(() => f.dom.window.close());
    assert.equal(f.$('.advanced-switch').textContent, 'Show advanced');
    f.$('#show-advanced').click();
    assert.deepEqual(advancedNames.filter(name => shown(f, name)), advancedNames);
});

test('advanced readings are never part of pairing, and only their own choice turns them on', () => {
    const samples = Object.fromEntries(sProfile.registers.map(r => [r.name, {read: true, moved: true, value: 1}]));
    const names = sProfile.registers.filter(r => r.advanced).map(r => r.name);
    for (const role of ['main', 'hotwater'] as const) {
        const paired = resolveSetup(sProfile, role, {mode: 'pair', samples, recommendations: {}});
        const wanted = (selection: any) => capabilitySyncPlan(sProfile, role, selection, []).wanted.filter(n => names.includes(n));
        assert.deepEqual(wanted(paired), []);
        assert.deepEqual(wanted(null), [], 'nor do devices that never stored a selection get them');
        const mine = sProfile.registers.find(r => r.advanced && r.group === (role === 'main' ? 'diagnostics' : 'hotwater'))!;
        const repaired = resolveSetup(sProfile, role, {mode: 'repair', stored: paired, samples,
            choices: {groups: {...paired.groups, [mine.group]: false}, overrides: {[mine.name]: true}}});
        assert.deepEqual(wanted(repaired), [mine.name]);
    }
});

test('an update keeps the advanced readings a device already has, and adds none', () => {
    const had = ['measure_temperature.i13_discharge', 'fuse_NIBE.h103_fuse', 'measure_temperature.i10_source_in'];
    const wanted = (selection: any) => capabilitySyncPlan(sProfile, 'main', selection, had);
    const stored = {groups: {diagnostics: true, electrical: false, groundsource: true}, overrides: {}};
    const kept = keepInstalled(sProfile, stored, had)!;
    assert.deepEqual(kept.overrides, {'measure_temperature.i13_discharge': true, 'fuse_NIBE.h103_fuse': true});
    assert.deepEqual(wanted(kept).toRemove, []);
    assert.equal(wanted(kept).wanted.includes('measure_temperature.i14_liquid_line'), false);
    assert.equal(keepInstalled(sProfile, kept, had), kept, 'and stores nothing the next time');
    // A device from before selections were stored has everything on, and stays that way.
    const legacy = keepInstalled(sProfile, null, had)!;
    assert.deepEqual(wanted(legacy).toRemove, []);
    assert.ok(wanted(legacy).wanted.includes('measure_temperature.i19_return_air'));
    assert.equal(keepInstalled(sProfile, null, []), null);
});

test('an advanced reading or setting is off the device view when added, and one from before stays', async () => {
    const d = new DeviceClass();
    const options: Record<string, any> = {'measure_temperature.i14_liquid_line': {title: {}}};
    Object.assign(d, {profile: sProfile, role: 'main', log: () => {}, error: () => {}, debug: () => {},
        getCapabilities: () => Object.keys(options), hasCapability: (name: string) => name in options,
        addCapability: async (name: string) => { options[name] = {}; },
        removeCapability: async (name: string) => { delete options[name]; },
        getCapabilityOptions: (name: string) => options[name],
        setCapabilityOptions: async (name: string, value: any) => { options[name] = value; },
        getStoreValue: () => ({groups: {}, overrides: Object.fromEntries(['measure_temperature.i13_discharge',
            'measure_temperature.i14_liquid_line', 'fuse_NIBE.h103_fuse', 'boolean_NIBE.h4089_bypass_during_heating']
            .map(name => [name, true]))})});
    for (let start = 0; start < 2; start++) {
        await d.syncCapabilities();
        assert.equal(options['measure_temperature.i13_discharge'].uiComponent, null);
        assert.equal(options['measure_temperature.i13_discharge'].title.en, 'Discharge (BT14)');
        assert.notEqual(options['measure_temperature.i14_liquid_line'].uiComponent, null);
        assert.notEqual(options['fuse_NIBE.h103_fuse'].uiComponent, null, 'no log, so it stays in view');
    }
    const heating = (adding: boolean) => (d as any).registerOptions(sProfile.registerByName['measure_minute_NIBE.h93_periodtime_heating'], adding);
    options['measure_minute_NIBE.h93_periodtime_heating'] = {title: {}};
    assert.equal(heating(true).uiComponent, null);
    assert.notEqual(heating(false).uiComponent, null);
});

test('a feature is new when it arrived after the version last saved', () => {
    assert.equal(addedAfter('1.6.4', '1.6.3'), true);
    assert.equal(addedAfter('1.10.0', '1.9.9'), true);
    assert.equal(addedAfter('1.6.4', '1.6.4'), false);
    assert.equal(addedAfter('1.6.4', '1.7.0'), false);
    assert.equal(addedAfter('1.2.0', undefined), true);
    assert.equal(addedAfter(undefined, undefined), false);
});
