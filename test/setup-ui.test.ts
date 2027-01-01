import {pairingAnswers} from '../lib/autopilot/pairing-answers';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {capabilitySyncPlan, roleNames} from '../lib/roles';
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
        groups: [group], choices: i ? {} : heatingChoices, tanks: i ? tanks : null, smart: i ? extra.context?.pairSmart : extra.context?.heatingSmart}));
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
                Object.assign(template.store, pairingAnswers(data.role, data.smart, false));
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
    assert.ok(!body(f).includes(english.pair.setup.access_sensor), 'this Homey has no App Permissions');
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const ticks = async (n = 4) => { for (let k = 0; k < n; k++) await tick(); };
const DAYS = {days: [6, 0], flow: true};
const NO_SOLAR = {meters: [], meter: null, solar: [], followsSun: false, peakKw: null, live: null, forecast: null};
const P1 = {meters: [{id: 'p1', name: 'P1 Meter', w: -1200}], meter: 'p1', solar: [], followsSun: true, peakKw: 2.4, live: null, forecast: null};
const sm = english.pair.setup.smart;
/** Equal as JSON: objects made in the page are another realm's. */
const same = (actual: any, expected: any, message?: string) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);
/** Repair → Hot water setup on a hot water device whose Smart mode can be set; opens the section. */
async function hotwater(status: any = {}, results: any = {}, context: any = {}) {
    const f = fixture('repair', 'hotwater', 0, undefined, {context: {smart: true, ...context},
        results: {smart_status: {role: 'hotwater', mode: 'off', spa: true, spaOn: false, autopilot: true, tank: true, household: null,
            comfort: null, legionella: null, heatingAutopilot: false, ...status},
            hotwater_household: true, hotwater_comfort: true, hotwater_legionella: true, smart_choose: true,
            solar_scan: NO_SOLAR, solar_save: true, hotwater_learned: null, days_off: DAYS, days_off_save: true, ...results}});
    f.click('Continue'); f.menu(english.pair.setup.hotwater); await ticks();
    return f;
}
const pickMode = (f: any, value: string) => f.pick('smart-choice', value);
const body = (f: any) => f.win.document.body.textContent as string;
const heading = (f: any) => f.win.document.querySelector('#nibe-repair-setup .pair-hero-title, #nibe-pair-setup .pair-hero-title').textContent;
const steps = (f: any) => { const bar = f.win.document.querySelector('.setup-steps'); return bar.hidden || bar.style.visibility === 'hidden' ? null : bar.textContent; };
const sent = (f: any) => f.emitted.filter((e: any) => ['hotwater_household', 'hotwater_comfort', 'hotwater_legionella', 'solar_save', 'days_off_save', 'smart_choose'].includes(e.name));
const button = (f: any, text: string) => [...f.win.document.querySelectorAll('button')].find((b: any) => (b.textContent || b.getAttribute('aria-label')) === text && !b.closest('[hidden]')) as any;

test('hot water has no Simulated: Autopilot, Smart Price Adaption and Off, and a step indicator only for Autopilot', async () => {
    const f = await hotwater();
    assert.equal(heading(f), sm.row_smart);
    assert.deepEqual([...f.win.document.querySelectorAll('input[name="smart-choice"]')].map((r: any) => r.value), ['autopilot', 'spa', 'off']);
    assert.ok(!body(f).includes(sm.mode_simulated));
    assert.equal(steps(f), null, 'Off is picked: no steps');
    assert.equal(f.win.document.querySelector('.setup-steps').hidden, false, 'their room is kept: choosing Autopilot moves nothing');
    assert.ok(button(f, sm.save));
    pickMode(f, 'autopilot');
    assert.equal(steps(f), sm.hw_step.replace('__n__', '1').replace('__total__', '5'));
    assert.ok(button(f, 'Continue'));
    pickMode(f, 'spa');
    assert.equal(steps(f), null);
    f.dom.window.close();
});

test('hot water without hourly prices: Autopilot is shown but cannot be chosen, unless it already runs', async () => {
    const radio = (f: any) => f.win.document.querySelector('input[name="smart-choice"][value="autopilot"]');
    const fixed = await hotwater({prices: false});
    assert.equal(radio(fixed).disabled, true);
    assert.ok(body(fixed).includes(english.autopilot.energy.no_prices));
    assert.ok(!body(fixed).includes(sm.choose_on_desc_hotwater), 'the reason, in place of what it does');
    assert.equal(fixed.win.document.querySelector('.setup-steps').hidden, true, 'no room kept for steps that cannot come');
    fixed.dom.window.close();
    for (const status of [{prices: true}, {}]) {
        const f = await hotwater(status);
        assert.equal(radio(f).disabled, false, 'also when Homey did not say');
        f.dom.window.close();
    }
    const running = await hotwater({prices: false, mode: 'autopilot'});
    assert.ok(!radio(running)?.disabled);
    running.dom.window.close();
});

test('Homey\'s title bar gets the short name, the screen keeps the full one', async () => {
    const f = await hotwater(), titles: string[] = [];
    f.win.Homey.setTitle = (title: string) => titles.push(title);
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    assert.equal(heading(f), 'Hot Water Setup');
    assert.equal(titles.at(-1), 'Hot water');
    assert.ok(titles.includes(sm.hw_row_tank), 'other screens keep their title');
    f.dom.window.close();
    // Every title a setup screen passes to the bar, or its short name there, in letters: 15 is about what fits.
    const source = readFileSync('assets/pair/setup.js', 'utf8');
    const short = new Map([...source.matchAll(/'(pair\.[\w.]+)': '(pair\.[\w.]+)',/g)].map((m) => [m[1], m[2]]));
    const used = [...source.matchAll(/\b(?:clear|hwScreen|heatingScreen|confirmChange)\((?:leaving \? )?(a|t)\('(\w+)'\)/g)]
        .map((m) => (m[1] === 'a' ? 'pair.setup.smart.' : 'pair.setup.') + m[2]);
    assert.ok(short.size > 20 && used.length > 25);
    for (const lang of ['en', 'sv', 'nl', 'de', 'no', 'da']) {
        const strings = JSON.parse(readFileSync(`locales/${lang}.json`, 'utf8'));
        const text = (key: string) => key.split('.').reduce((o: any, k) => o?.[k], strings);
        for (const key of new Set([...short.keys(), ...used, 'pair.bar.detect', 'pair.bar.room_sensors'])) {
            const shown = text(short.get(key) ?? key);
            assert.ok(shown && shown.length <= 15, `${lang} ${key}: ${shown}`);
        }
        const full = [...short.keys()].map(text);
        assert.equal(new Set(full).size, full.length, `${lang}: two titles alike could get each other's short name`);
    }
});

test('Autopilot, first time: tank, household, comfort and Review, and Turn on Autopilot saves it all', async () => {
    const f = await hotwater();
    pickMode(f, 'autopilot'); f.click('Continue');
    assert.equal(heading(f), sm.hw_row_tank);
    assert.ok(steps(f)!.includes('2'));
    f.click('Continue');
    assert.equal(heading(f), sm.hw_household);
    assert.ok(body(f).includes(sm.hw_household_learns));
    const people = f.win.document.querySelector(`select[aria-label="${sm.hw_people}"]`);
    people.value = '4'; people.dispatchEvent(new f.win.Event('change'));
    const morning = f.win.document.querySelector(`select[aria-label="${sm.hw_morning}"]`).closest('.setup-row');
    assert.equal(morning.hidden, false, 'Both: the morning shower is asked');
    f.click(sm.hw_work_evening);
    assert.equal(morning.hidden, true, 'Evenings: no morning shower to ask about');
    f.click(sm.hw_busy_day_2); f.click(sm.hw_busy_day_4);
    f.click(sm.hw_free_daytime);
    const chips = [...f.win.document.querySelectorAll('.hwp-chip')] as any[];
    assert.ok(chips.length === 12 && chips.every((c) => c.classList.contains('hy-nostyle')), 'Homey styles every button without it');
    f.click('Continue');
    assert.equal(heading(f), sm.hw_row_comfort);
    f.pick('hw-comfort', 'comfort');
    f.click('Continue'); await ticks();
    assert.equal(heading(f), 'Hot Water Setup');
    assert.equal(steps(f), sm.hw_step.replace('__n__', '5').replace('__total__', '5'));
    assert.deepEqual(f.rows(), ['Smart mode|Autopilot', 'Tank|275 L', 'Hot water mode|Comfort', 'Household|4 people', 'Legionella|65 °C, every 14 days', 'Days off|Sat, Sun', 'Solar|No meter']);
    assert.equal(f.emitted.some((e: any) => e.name === 'hotwater_household'), false, 'nothing saved before Turn on Autopilot');
    f.click(sm.hw_turn_on); await ticks();
    assert.deepEqual(sent(f).map((e: any) => e.name), ['hotwater_household', 'hotwater_comfort', 'hotwater_legionella', 'smart_choose']);
    assert.equal(JSON.stringify(sent(f)[0].data), JSON.stringify({people: 4, morningHour: 7, freeDay: 'daytime', workShower: 'evening', busyEvenings: [2, 4]}));
    same(sent(f)[1].data, {value: 'comfort'});
    same(sent(f)[2].data, {c: 65, days: 14});
    same(sent(f)[3].data, {value: 'autopilot', tank: {tankId: 'custom', litres: 275}}, 'the tank goes with it');
    f.dom.window.close();
});

test('the hot water mode switches the example day; a first run starts on Balanced', async () => {
    const f = await hotwater();
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue');
    assert.equal(f.$('input[name="hw-comfort"]:checked').value, 'balanced');
    for (const id of ['comfort', 'balanced', 'save']) assert.ok(body(f).includes(sm['hw_comfort_line_' + id]), id);
    assert.deepEqual(f.captions(), [sm.hw_comfort_example]);
    const marked = new Set<string>(), chart = f.$('.hw-chart');
    for (const [id, heatings] of [['comfort', 2], ['balanced', 2], ['save', 1]] as const) {
        f.pick('hw-comfort', id);
        assert.equal(f.$$('.hw-chart-line').length, 3, 'every mode stays in view');
        assert.equal(f.$$('.is-mode').length, 3, 'one line, dot and name are marked');
        assert.equal(f.$('.hw-chart-name.is-mode').textContent, sm['range_' + id]);
        assert.equal(f.$$('.hw-chart-band').length, heatings, `${id}: only its own heatings`);
        assert.ok(chart.getAttribute('aria-label').includes(sm['hw_comfort_line_' + id]));
        assert.equal(f.$$('.hw-chart-price.is-heated').length, 8);
        assert.ok(f.$('.hw-chart-low'), 'the line for low');
        marked.add(f.$('.hw-chart-line.is-mode').getAttribute('d'));
    }
    assert.equal(marked.size, 3, 'each keeps its own amount of hot water');
    assert.equal(f.$('.hw-chart'), chart, 'the lines stay where they are');
    f.dom.window.close();
});

test('the example day plays once, and picking another mode shows all of it', async () => {
    const f = await hotwater();
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue');
    let frames: {id: number; cb: (t: number) => void}[] = [], id = 0, now = 0;
    f.win.requestAnimationFrame = (cb: any) => { frames.push({id: ++id, cb}); return id; };
    f.win.cancelAnimationFrame = (x: number) => { frames = frames.filter((q) => q.id !== x); };
    const run = (ms: number) => {
        const end = now + ms;
        while (now < end) { now += 16; const due = frames; frames = []; due.forEach((q) => q.cb(now)); }
    };
    const seen = () => Number(f.$('.hw-chart svg').getAttribute('width')), line = () => f.$('.hw-chart-line.is-mode').getAttribute('d');
    f.click('Continue');
    const drawn = line();
    run(2500);
    const half = seen();
    run(1000);
    const later = seen();
    assert.ok(later > half);
    assert.equal(line(), drawn, 'what is drawn never moves');
    f.pick('hw-comfort', 'save');
    const whole = seen();
    assert.ok(whole > later);
    assert.ok(half > whole * 0.4 && half < whole * 0.6, `half way: ${half} of ${whole}`);
    assert.equal(frames.length, 0, 'not played again');
    f.dom.window.close();
});

test('Continue stays off until a tank is picked on the Autopilot path; Off allows no estimate', async () => {
    const f = await hotwater({}, {}, {selection: {groups: {heating: true}}});
    pickMode(f, 'autopilot'); f.click('Continue');
    const none = () => f.$('input[name="tank"][value="none"]');
    assert.equal(none().disabled, true); assert.equal(none().checked, false);
    assert.ok(body(f).includes(sm.hw_tank_required));
    const go = button(f, 'Continue');
    assert.equal(go.disabled, true);
    f.pick('tank', 'vpb200');
    assert.equal(go.disabled, false);
    // Off: the tank is optional, from the Tank row. Back dropped the pick.
    f.click('Back'); f.click('Back'); await ticks();
    f.menu(english.pair.setup.hotwater); await ticks();
    pickMode(f, 'off'); f.click(sm.save); await ticks();
    f.row('Tank');
    assert.equal(none().disabled, false); assert.equal(none().checked, true);
    assert.equal(steps(f), null);
    f.dom.window.close();
});

test('Off and Smart Price Adaption show only Smart mode and Tank; the SPA note shows only while heating runs Autopilot', async () => {
    let f = await hotwater({mode: 'spa', heatingAutopilot: true});
    assert.equal(heading(f), 'Hot Water Setup');
    assert.ok(body(f).includes(sm.hw_spa_note));
    assert.deepEqual(f.rows(), ['Smart mode|Smart Price Adaption', 'Tank|275 L']);
    f.dom.window.close();
    f = await hotwater({mode: 'spa', heatingAutopilot: false});
    f.row('Smart mode');
    pickMode(f, 'off'); f.click(sm.save); await ticks();
    assert.deepEqual(sent(f).map((e: any) => [e.name, e.data.value]), [['smart_choose', 'off']]);
    assert.ok(!body(f).includes(sm.hw_spa_note));
    let closed = false;
    f.win.Homey.done = () => { closed = true; };
    f.click(sm.done);
    assert.ok(closed, 'no second save when only the planner changed');
    f.dom.window.close();
});

test('Repair with Autopilot on opens on the settings; a change there saves at once, and Off says what came back', async () => {
    const f = await hotwater({mode: 'autopilot', comfort: 'save', household: {people: 2, morningHour: 7, freeDay: 'evening'},
        legionella: {c: 60, days: 21}}, {solar_scan: {...P1, live: true, forecast: true}});
    await ticks();
    assert.equal(heading(f), 'Hot Water Setup');
    assert.deepEqual(f.rows(), ['Smart mode|Autopilot', 'Tank|275 L', 'Hot water mode|Savings', 'Household|2 people', 'Legionella|60 °C, every 21 days', 'Days off|Sat, Sun', 'Solar|Solar excess · Forecast']);
    assert.deepEqual(f.captions(), [sm.group_autopilot, sm.group_home]);
    // Hot water mode from its row saves now and returns.
    f.row('Hot water mode');
    assert.equal(steps(f), null, 'no steps from a row');
    f.pick('hw-comfort', 'balanced'); f.click(sm.save); await ticks();
    assert.deepEqual(sent(f).map((e: any) => [e.name, e.data.value]), [['hotwater_comfort', 'balanced']]);
    assert.equal(heading(f), 'Hot Water Setup');
    assert.ok(f.rows().includes('Hot water mode|Balanced'));
    // Smart mode → Off requires a separate confirmation.
    f.row('Smart mode');
    pickMode(f, 'off'); f.click(english.pair.setup.review_changes);
    assert.equal(sent(f).length, 1, 'no switch before confirmation');
    f.click(sm.save); await ticks();
    same(sent(f).at(-1).data, {value: 'off'});
    assert.ok(body(f).includes(sm.hw_note_back));
    f.dom.window.close();
});

test('Days off: from Hot Water Setup it saves at once, and Household asks only about working evenings', async () => {
    const f = await hotwater({mode: 'autopilot', household: {people: 2, morningHour: 7, freeDay: 'evening', busyEvenings: [5]}});
    await ticks();
    f.row('Days off');
    const on = () => f.$$('.hwp-chip.on').map((c: any) => c.textContent);
    assert.deepEqual(f.$$('.hwp-chip').map((c: any) => c.textContent), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.deepEqual(on(), ['Sat', 'Sun']);
    let opened = ''; f.win.Homey.popup = (url: string) => { opened = url; };
    f.$('.setup-foot-link').click();
    assert.ok(opened.endsWith('/flows.html#day-type'));
    f.click('Fri'); f.click('Sat'); f.click(sm.save); await ticks();
    same(sent(f), [{name: 'days_off_save', data: {days: [5, 0]}}]);
    assert.ok(f.rows().includes('Days off|Fri, Sun'));
    assert.ok(body(f).includes(sm.saved_now.replace('__name__', 'Days off')));
    f.row('Household');
    const busy = f.$$('.setup-row').find((r: any) => r.textContent.startsWith(sm.hw_busy));
    assert.deepEqual([...busy.querySelectorAll('.hwp-chip')].map((c: any) => c.textContent), ['Mon', 'Tue', 'Wed', 'Thu', 'Sat']);
    f.click(sm.save); await ticks();
    same(sent(f).at(-1).data.busyEvenings, [5], 'the answer for a day now off is kept');
    f.dom.window.close();
});

test('Days off: on the way to Turn on Autopilot a change waits for it', async () => {
    const f = await hotwater();
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    f.row('Days off'); f.click('Sat'); f.click('Sun'); f.click(sm.save); await ticks();
    assert.ok(f.rows().includes('Days off|None'));
    assert.equal(sent(f).length, 0);
    f.click(sm.hw_turn_on); await ticks();
    assert.deepEqual(sent(f).map((e: any) => e.name), ['hotwater_household', 'hotwater_comfort', 'hotwater_legionella', 'days_off_save', 'smart_choose']);
    same(sent(f)[3].data, {days: []});
    f.dom.window.close();
});

test('Days off: changed in Heating Setup while pairing, saved with Hot Water when Heating is left out', async () => {
    const f = fixture('pair', 'hotwater', 0, undefined, {context: {pairSmart: true, heatingSmart: true}, results: {solar_scan: NO_SOLAR, days_off: DAYS,
        smart_status: {mode: 'off', spa: false, autopilot: true, tank: true, household: null, comfort: null, legionella: null,
            prices: true, indoor: 21, roomControl: 0, status: null, outdoorSensor: null, outdoorName: null, verified: true}}});
    f.click('Device Setup (2)'); f.menu(english.pair.setup.hotwater); await ticks();
    pickMode(f, 'autopilot'); f.click('Continue'); f.pick('tank', 'vpb200');
    f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    f.click(sm.when_added); await ticks();
    f.menu(english.pair.setup.heating); await ticks();
    pickMode(f, 'autopilot');
    for (let i = 0; i < 4; i++) { f.click('Continue'); await ticks(); }
    f.$('.setup-shell input[type=checkbox]').click(); f.click('Check the heat pump'); await ticks(); f.click('Continue'); await ticks();
    f.row('Days off'); f.click('Fri'); f.click(sm.save); await ticks();
    assert.ok(f.rows().includes('Days off|Fri, Sat, Sun'));
    f.click(sm.done); f.click('Back');
    f.win.document.querySelector('#devices input[data-index="0"]').click();
    f.click('Device Setup (1)'); await ticks();
    if (button(f, sm.done)) f.click(sm.done);
    if (button(f, 'Review setup')) f.click('Review setup');
    await ticks();
    assert.ok(body(f).includes('Home settingsDays offFri, Sat, Sun'));
    assert.equal(f.emitted.some((e: any) => e.name === 'days_off_save'), false, 'not before Add');
    f.click('Add to Homey (1)'); await ticks();
    assert.deepEqual(f.created.map((d: any) => d.data.role), ['hotwater']);
    same(f.emitted.filter((e: any) => e.name === 'days_off_save').map((e: any) => e.data), [{days: [5, 6, 0]}]);
    f.dom.window.close();
});

test('Main Setup: the home settings after Select features, only while Autopilot runs', async () => {
    const main = (home: boolean, days: any = DAYS) => fixture('repair', 'main', 0, undefined, {context: {home}, results: {days_off: days, days_off_save: true, solar_scan: {...P1, live: true, forecast: false},
        preview_selection: {token: 'fixture', remove: [], add: []}}});
    const f = main(true);
    f.click('Continue'); await ticks();
    assert.equal(heading(f), 'Main Setup');
    assert.deepEqual(f.rows(), ['Days off|Sat, Sun', 'Solar|Solar excess']);
    f.row('Days off'); f.click('Mon'); f.click(sm.save); await ticks();
    assert.equal(heading(f), 'Main Setup');
    assert.ok(f.rows().includes('Days off|Mon, Sat, Sun'));
    let closed = false; f.win.Homey.done = () => { closed = true; };
    f.click(sm.done);
    assert.ok(closed, 'nothing else changed: no review');
    f.dom.window.close();
    const heatingOnly = main(true, {days: [6, 0], flow: false});
    heatingOnly.click('Continue'); await ticks(); heatingOnly.row('Days off');
    assert.equal(heatingOnly.$('.setup-foot-link'), null, 'no Set day type card to point at');
    heatingOnly.dom.window.close();
    const off = main(false);
    off.click('Continue'); await ticks();
    assert.equal(heading(off), english.pair.setup.review);
    off.dom.window.close();
});

test('Solar without a meter says what it needs and, on a Homey with App Permissions, where to give access', async () => {
    const note = english.pair.setup.access_meter;
    for (const appPermissions of [true, false]) {
        const f = await hotwater({}, {}, {appPermissions});
        pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
        f.row('Solar');
        assert.ok(body(f).includes(sm.solar_needs));
        assert.equal(body(f).includes(note), appPermissions);
        assert.equal(f.$('input[name="solar-live"]'), null, 'nothing to switch on without a meter');
        f.dom.window.close();
    }
    const failed = await hotwater({}, {solar_scan: null});
    pickMode(failed, 'autopilot'); failed.click('Continue'); failed.click('Continue'); failed.click('Continue'); failed.click('Continue'); await ticks();
    assert.ok(!failed.rows().some((r: string) => r.startsWith('Solar')), 'a failed read is not "No meter"');
    failed.dom.window.close();
});

test('First start: solar where a meter is found, on for solar excess and off for the forecast; a change is kept until Turn on', async () => {
    const f = await hotwater({}, {solar_scan: {...P1, meters: [...P1.meters, {id: 'b', name: 'Home', w: 300}]}});
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    assert.ok(f.rows().includes('Solar|Solar excess'));
    assert.deepEqual(f.captions(), [sm.group_autopilot, sm.group_home]);
    // Several meters, a pick; Save returns without saving.
    f.row('Solar');
    assert.deepEqual(f.captions(), [sm.solar_meter]);
    f.pick('solar-meter', 'b');
    assert.ok(body(f).includes(sm.solar_intro), 'says it is shared');
    f.click(sm.save); await ticks();
    // Legionella: their own temperature and interval.
    f.row('Legionella');
    for (const [label, was, value] of [[sm.hw_legionella_temperature, '65', '68'], [sm.hw_legionella_interval, '14', '28']]) {
        const list = f.$(`select[aria-label="${label}"]`);
        assert.equal(list.value, was, 'the recommended one until changed');
        list.value = value; list.dispatchEvent(new f.win.Event('change'));
    }
    f.click(sm.save); await ticks();
    assert.equal(heading(f), 'Hot Water Setup');
    assert.ok(f.rows().includes('Legionella|68 °C, every 28 days'));
    assert.equal(sent(f).length, 0, 'nothing saved before Turn on Autopilot');
    f.click(sm.hw_turn_on); await ticks();
    assert.deepEqual(sent(f).map((e: any) => e.name), ['hotwater_household', 'hotwater_comfort', 'hotwater_legionella', 'solar_save', 'smart_choose']);
    same(sent(f)[2].data, {c: 68, days: 28});
    same(sent(f)[3].data, {live: true, forecast: false, meter: 'b'}, 'never answered: the default, saved');
    f.dom.window.close();
});

test('First start: a tank size out of range cannot be kept', async () => {
    const f = await hotwater();
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    assert.equal(button(f, sm.hw_turn_on).disabled, false);
    f.row('Tank');
    const litres = f.$('.setup-row-field');
    litres.value = '5'; litres.dispatchEvent(new f.win.Event('input'));
    assert.equal(button(f, sm.save).disabled, true);
    f.click('Back'); await ticks();
    assert.ok(f.rows().includes('Tank|275 L'), 'Back restores the size');
    assert.equal(button(f, sm.hw_turn_on).disabled, false);
    f.dom.window.close();
});

test('a solar answer already given is kept, not saved again', async () => {
    const f = await hotwater({}, {solar_scan: {...P1, live: false, forecast: false}});
    pickMode(f, 'autopilot'); f.click('Continue'); f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    assert.ok(f.rows().includes('Solar|Off'));
    f.click(sm.hw_turn_on); await ticks();
    assert.equal(sent(f).some((e: any) => e.name === 'solar_save'), false);
    f.dom.window.close();
});

test('Hot Water Setup warns when Small\'s start or stop is not where Autopilot sets it, only then', async () => {
    const own = {startC: 42, stopC: 48};
    const warning = (f: any) => f.$('.setup-warn')?.textContent as string | undefined;
    for (const [small, shown] of [
        [{startC: 40, stopC: 43, own, low: false}, true],
        [{startC: 5, stopC: 8, own, low: true}, false],
        [{...own, own: null, low: false}, false],
        [{startC: null, stopC: 8, own, low: null}, false],
    ] as [any, boolean][]) {
        const f = await hotwater({mode: 'autopilot', comfort: 'balanced', small});
        assert.equal(!!warning(f), shown, JSON.stringify(small));
        if (shown) assert.ok(warning(f)!.includes(sm.hw_small) && warning(f)!.includes('Now 40 °C and 43 °C'), warning(f));
        f.dom.window.close();
    }
});

test('both setups say Autopilot manages settings, with a link to the help section, while it runs or is about to', async () => {
    const page = '/smart-mode.html#autopilot-settings';
    const link = (f: any) => [...f.dom.window.document.querySelectorAll('.setup-foot-link')].find((l: any) => l.href.endsWith(page)) as any;
    assert.ok(readFileSync('help/smart-mode.html', 'utf8').includes('id="autopilot-settings"'));
    const on = await hotwater({mode: 'autopilot', comfort: 'balanced'});
    let opened = ''; on.win.Homey.popup = (url: string) => { opened = url; };
    assert.ok(link(on).parentElement.textContent.startsWith(sm.managed));
    link(on).click();
    assert.ok(opened.endsWith(page));
    on.dom.window.close();
    const off = await hotwater();
    assert.equal(link(off), undefined, 'not with Autopilot off');
    pickMode(off, 'autopilot'); for (let i = 0; i < 4; i++) off.click('Continue');
    await ticks();
    assert.ok(link(off), 'before Turn on Autopilot');
    off.dom.window.close();
});

test('pairing: hot water on Autopilot is kept for the new device, with its answers', async () => {
    const f = fixture('pair', 'hotwater', 0, undefined, {context: {pairSmart: true},
        results: {smart_status: {role: 'hotwater', mode: 'off', spa: false, spaOn: false, autopilot: true, tank: true, household: null,
            comfort: null, legionella: null}, solar_scan: P1}});
    f.click('Device Setup (2)'); f.menu(english.pair.setup.hotwater); await ticks();
    pickMode(f, 'autopilot'); f.click('Continue');
    f.pick('tank', 'vpb200');
    f.click('Continue'); f.click('Continue'); f.click('Continue'); await ticks();
    assert.ok(f.rows().includes('Tank|VPB 200 · 175 L'));
    f.click(sm.when_added); await ticks();
    assert.equal(heading(f), 'Device Setup', 'back to the devices: the settings were just on screen');
    assert.equal(f.emitted.some((e: any) => ['hotwater_household', 'smart_choose', 'hotwater_comfort'].includes(e.name)), false, 'pairing keeps them for the device');
    f.menu(english.pair.setup.heating); f.click('Save setup'); f.click('Review setup');
    assert.equal(f.emitted.some(e => e.name === 'solar_save'), false, 'no shared changes before Add');
    await tick(); f.click('Add to Homey (2)'); await ticks();
    assert.equal(f.emitted.filter(e => e.name === 'solar_save').length, 1);
    const device = f.created.find((d: any) => d.data.role === 'hotwater');
    assert.equal(device.store.pairedSmartMode.mode, 'autopilot');
    assert.equal(device.store.autopilotHotwaterComfort, 'balanced');
    same(device.store.autopilotLegionella, {c: 65, days: 14});
    assert.equal(device.store.autopilotHotwaterHousehold.people, 2);
    assert.equal(device.store.selection.hotwater.tankId, 'vpb200');
    assert.equal('autopilotReserve' in device.store, false);
    f.dom.window.close();
});

test('Autopilot with Homey sensors sent as BT50: the same sensors, only read, and no BT50 steps', async () => {
    const s = english.pair.setup;
    const f = fixture('repair', 'heating', 0, undefined, {
        context: {smart: true, indoorSensors: {sensors: [{deviceId: 'sensor1', capabilityId: 'measure_temperature'}], state: 'active'}},
        results: {smart_status: {role: 'heating', mode: 'autopilot', spa: true, spaOn: false, autopilot: true, verified: true, roomControl: 0,
            indoor: 21.3, prices: true, status: null, outdoorSensor: null, outdoorName: null}, read_indoor: {value: 21}}});
    f.click('Continue'); f.menu(english.pair.setup.heating); await tick();
    assert.ok(f.$('.setup-foot-link').href.endsWith('/smart-mode.html#autopilot-settings'));
    assert.ok(f.rows().includes('Indoor|1 Homey sensor'));
    f.row('Indoor'); await tick();
    assert.deepEqual(f.rows().slice(2), ['Sensor 1|20.1 °C', 'Choose sensors|']);
    f.click(s.smart.save); await tick(); await tick();
    const after = f.win.document.body.textContent;
    assert.ok(!after.includes(s.enable_title) && !after.includes(s.control_title), 'no BT50 steps on the Autopilot path');
    assert.equal(f.emitted.find((e) => e.name === 'read_indoor')?.data?.sensors?.[0]?.deviceId, 'sensor1');
    assert.equal(f.emitted.some((e) => e.name === 'activate_indoor'), false);
    f.dom.window.close();
});

test('First days, after Autopilot starts, shows text and never a string\'s key', async () => {
    const status = {role: 'heating', mode: 'off', spa: true, spaOn: false, autopilot: true, verified: false, roomControl: 0, indoor: 21.3,
        prices: true, range: 'balanced', target: 22, ranges: {comfort: {band: 0.5}, balanced: {band: 1.5}, save: {band: 1.5}}};
    const results: any = {smart_status: status, heating_range: true, heating_curve: {applied: null}, heating_curve_preview: null, activate_autopilot: {fed: 4.2}};
    const f = fixture('repair', 'heating', 0, undefined, {context: {smart: true}, results});
    const emit = f.win.Homey.emit;
    f.win.Homey.emit = (name: string, ...rest: any[]) => {
        if (name === 'activate_autopilot') results.smart_status = {...status, mode: 'autopilot', verified: true};
        return emit(name, ...rest);
    };
    f.click('Continue'); f.menu(english.pair.setup.heating); await ticks();
    f.pick('smart-choice', 'autopilot');
    for (let i = 0; i < 6 && !f.$('.setup-shell input[type="checkbox"]'); i++) { f.click('Continue'); await ticks(); }
    f.$('.setup-shell input[type="checkbox"]').click();
    f.$('.setup-shell .homey-button-primary-full').click(); await ticks(8);
    f.click(sm.exp_title);
    assert.equal(f.title(), sm.exp_title);
    assert.deepEqual(f.$$('.setup-tile').map((n) => n.textContent), [sm.ctl_thermostat, sm.ctl_range, sm.ctl_away, sm.ctl_off]);
    assert.doesNotMatch(f.$('.setup-shell').textContent, /pair\.setup/);
    f.dom.window.close();
});

test('the Heating curve step\'s strings exist in all six languages, with the same keys in each', () => {
    const js = readFileSync('assets/pair/setup.js', 'utf8');
    const step = js.slice(js.indexOf('function curveStep('), js.indexOf('function pumpStep('));
    const used = new Set([...step.matchAll(/'((?:curve_|saved_curve|hw_and|decimal)[a-z_]*)'/g)].map((m) => m[1]));
    for (const key of ['curve_rec_label', 'curve_fact_step_at', 'curve_undo', 'hw_and']) assert.ok(used.has(key), key);
    const smart = (lang: string) => JSON.parse(readFileSync(`locales/${lang}.json`, 'utf8')).pair.setup.smart;
    const curveKeys = (o: any) => Object.keys(o).filter((k) => k.startsWith('curve_')).sort();
    for (const lang of ['en', 'sv', 'nl', 'de', 'no', 'da']) {
        const strings = smart(lang);
        assert.deepEqual([...used].filter((k) => typeof strings[k] !== 'string' || !strings[k]), [], `${lang} is missing curve step strings`);
        assert.deepEqual(curveKeys(strings), curveKeys(smart('en')), `${lang} curve keys`);
    }
    // Keys the step no longer uses are gone.
    for (const dead of ['curve_fact_now', 'curve_fact_holds']) assert.equal(smart('en')[dead], undefined, dead);
});

const EXPENSIVE = {dynamic: true, unit: 'kr', step: 0.1, limit: 3, target: 20, costs: true, title: '1–6 December',
    days: [2.5, 2.6, 3.2, 5.03, 3, 2.8].map((average, k) => ({label: `${k + 1} Dec`, average})),
    example: {from: 1, title: '2–5 December', prices: [2.6, 3.2, 5.03, 3].map((p) => new Array(24).fill(p))}};
const wait = (ms: number) => new Promise((r) => { setTimeout(r, ms); });
const savings = (expensive: any = {}, status: any = {}, estimate: any = {mean: 21.5, saving: '105 kr (4.7%)', balanced: '72 kr (3.2%)'}) =>
    fixture('repair', 'heating', 0, undefined, {context: {smart: true}, results: {
        smart_status: {role: 'heating', mode: 'autopilot', spa: true, autopilot: true, verified: true, roomControl: 0, indoor: 21.3, prices: true,
            range: 'balanced', target: 22, ranges: {comfort: {band: 0.5}, balanced: {band: 1.5}, save: {band: 1.5}}, ...status},
        expensive_prices: {...EXPENSIVE, ...expensive}, expensive_estimate: estimate,
        expensive_example: estimate && {indoor: new Array(96).fill(21)}}});

test('Prioritize savings asks for a price limit and a target temperature, and saves them with the range', async () => {
    const f = savings();
    f.click('Continue'); await ticks(); await ticks();
    f.row('Heating mode');
    assert.equal(f.emitted.some((e) => e.name === 'expensive_prices'), false, 'asked for only with Prioritize savings');
    f.pick('ap-range', 'save'); await ticks(); await wait(170);
    assert.deepEqual(f.captions().slice(-3), ['Expensive days', 'Example, 2–5 December', 'Estimate, 1–6 December']);
    for (const row of ['Savings|18.5–23.5 °C', 'Days above price limit|3 of 6', 'Average indoor temperature|21.5 °C', 'Estimated saving|105 kr (4.7%)'])
        assert.ok(f.rows().includes(row), row);
    const input = f.$('.setup-limit input');
    const [minus, plus] = f.$$('.setup-limit button');
    minus.click(); assert.equal(input.value, '2.90');
    const type = (v: string) => { input.value = v; input.dispatchEvent(new f.win.Event('blur')); return input.value; };
    assert.equal(type('2,97'), '2.97');
    plus.click(); assert.equal(input.value, '3.00', 'to the next even step');
    assert.equal(type('none'), '3.00');
    assert.equal(type(''), '3.00');
    type('3,1');
    assert.ok(f.rows().includes('Days above price limit|2 of 6'));
    const target = f.$('.setup-shell select'); target.value = '19'; target.dispatchEvent(new f.win.Event('change'));
    assert.ok(f.rows().includes('Savings|17.5–23.5 °C'));
    f.click(sm.save); await ticks();
    assert.deepEqual(JSON.parse(JSON.stringify(f.emitted.filter((e) => e.name === 'heating_range').map((e) => e.data))), [{value: 'save', expensive: {limit: 3.1, target: 19}}]);
    assert.ok(f.rows().includes('Heating mode|Savings · 17.5–23.5 °C'));
    f.dom.window.close();
});

test('the price limit chart moves to the new limit, lets a move finish, and takes a limit left and picked again', async () => {
    const f = savings({}, {range: 'save'});
    f.click('Continue'); await ticks(); await ticks();
    f.row('Heating mode'); await ticks(); await wait(170);
    let frames: {id: number; cb: (t: number) => void}[] = [], id = 0, now = 0;
    f.win.requestAnimationFrame = (cb: any) => { frames.push({id: ++id, cb}); return id; };
    f.win.cancelAnimationFrame = (x: number) => { frames = frames.filter((q) => q.id !== x); };
    const run = (ms: number) => {
        const end = now + ms;
        while (now < end) { now += 16; const due = frames; frames = []; due.forEach((q) => q.cb(now)); }
    };
    const line = () => Number(f.$('.setup-days-limit').getAttribute('y1'));
    const [minus, plus] = f.$$('.setup-limit button'), before = line();
    plus.click(); run(250);
    const half = line();
    assert.ok(half < before, 'on its way');
    await wait(170); await ticks(); // the estimate arrives and draws again
    run(280);
    const there = line();
    assert.ok(there < half);
    assert.equal(frames.length, 0, 'done in the time of one move');
    minus.click(); plus.click(); minus.click(); run(600);
    assert.equal(line(), before);
    f.dom.window.close();
});

test('Expensive days says when fees are missing and when no day reached the limit, and shows no estimate without one', async () => {
    const f = savings({costs: false, limit: 9}, {range: 'save'}, null);
    f.click('Continue'); await ticks(); await ticks();
    f.row('Heating mode'); await ticks(); await wait(170);
    const text = f.$('.setup-shell').textContent;
    for (const key of ['expensive_limit_spot', 'expensive_no_costs', 'expensive_none']) assert.ok(text.includes(sm[key]), key);
    assert.ok(!f.$$('.setup-chart-legend').some((n) => n.textContent.includes(sm.expensive_key_indoor)));
    assert.equal(f.$$('.setup-row[hidden]').length, 2, 'no indoor or saving figure');
    assert.equal(f.captions().at(-1), '1–6 December', 'nothing called an estimate');
    f.dom.window.close();
});

test('Heating Repair saves only the range and previews a curve adjustment before applying it', async () => {
    const f = fixture('repair', 'heating', 0, undefined, {
        context: {smart: true},
        results: {smart_status: {role: 'heating', mode: 'autopilot', spa: true, autopilot: true, verified: true, roomControl: 0,
            indoor: 21.3, prices: true, range: 'balanced', target: 21, ranges: {comfort: {band: 0.5}, balanced: {band: 1.5}}},
        heating_curve_status: {wait: {days: 4, needed: 7}}, heating_curve_preview: {from: 3, to: 7}}});
    f.click('Continue'); await ticks(); await ticks();
    f.row('Heating mode');
    assert.deepEqual(f.rows(), ['Comfort|20.5–21.5 °C', 'Balanced|19.5–22.5 °C', 'Savings|']);
    f.pick('ap-range', 'comfort');
    f.click(sm.save); await ticks();
    assert.equal(f.emitted.filter(e => e.name === 'heating_range').length, 1);
    assert.ok(f.rows().includes('Heating mode|Comfort · 20.5–21.5 °C'));
    f.row('Heating curve'); await ticks();
    assert.ok(f.rows().includes('Next recommendation|In 3 days'));
    f.row(sm.curve_based_on);
    assert.ok(body(f).includes(sm.curve_fact_history));
    f.click('Back');
    assert.equal(button(f, sm.save).disabled, false);
    f.pick('ap-curve', 'auto');
    f.click(sm.save); await ticks();
    assert.ok(body(f).includes(sm.saved_curve.replace('__from__', '+3').replace('__to__', '+7')));
    assert.equal(f.emitted.some(e => e.name === 'heating_curve'), false);
    f.click(sm.save); await ticks();
    assert.equal(f.emitted.filter(e => e.name === 'heating_curve').length, 1);
    assert.equal(f.emitted.some(e => e.name === 'selection_done'), false);
    f.dom.window.close();
});

test('With Autopilot on: Smart mode, Autopilot, then the temperature sensors', async () => {
    const s = english.pair.setup;
    const f = fixture('repair', 'heating', 0, undefined, {
        context: {smart: true},
        results: {smart_status: {role: 'heating', mode: 'autopilot', spa: false, spaOn: false, autopilot: true, verified: true, roomControl: 0,
            indoor: 21.3, prices: true, status: null, outdoorSensor: null, outdoorName: null, range: 'comfort'},
        heating_curve_status: null}});
    f.click('Continue'); await ticks(); await ticks();
    assert.deepEqual(f.captions(), [s.smart.group_autopilot, s.smart.group_sensors]);
    assert.deepEqual(f.rows().map((r) => r.split('|')[0]), ['Smart mode', 'Heating mode', 'Home', 'Heating curve', 'Indoor', 'Outdoor']);
    for (const lang of ['en', 'sv', 'nl', 'de', 'no', 'da']) {
        const smart = JSON.parse(readFileSync(`locales/${lang}.json`, 'utf8')).pair.setup.smart;
        assert.ok(smart.group_sensors && smart.group_autopilot, lang);
    }
    f.dom.window.close();
});

test('The home questions: a step of the first start, none required, and a row that saves at once', async () => {
    const status = {role: 'heating', mode: 'off', spa: true, spaOn: false, autopilot: true, verified: false, roomControl: 0, indoor: 21.3,
        prices: true, range: 'balanced', target: 22, home: null, ranges: {comfort: {band: 0.5}, balanced: {band: 1.5}, save: {band: 1.5}}};
    const results: any = {smart_status: status, heating_range: true, heating_home: true, heating_curve: {applied: null}, heating_curve_preview: null,
        heating_curve_status: null, activate_autopilot: {fed: 4.2}};
    const f = fixture('repair', 'heating', 0, undefined, {context: {smart: true}, results});
    const emit = f.win.Homey.emit;
    f.win.Homey.emit = (name: string, data: any, ...rest: any[]) => {
        if (name === 'heating_home') results.smart_status = {...results.smart_status, home: data};
        if (name === 'activate_autopilot') results.smart_status = {...results.smart_status, mode: 'autopilot', verified: true};
        return emit(name, data, ...rest);
    };
    const saved = () => f.emitted.filter((e) => e.name === 'heating_home').map((e) => e.data);
    const chosen = () => f.$$('[aria-pressed=true]').map((n) => n.textContent);
    f.click('Continue'); f.menu(english.pair.setup.heating); await ticks();
    f.pick('smart-choice', 'autopilot'); f.click('Continue'); await ticks();
    assert.equal(f.title(), sm.home_title);
    assert.match(body(f), /Step 2 of 5/);
    assert.deepEqual(chosen(), [], 'nothing chosen for the owner');
    f.click(sm.home_heat_underfloor); f.click(sm.home_heat_radiators); f.click(sm.home_fire_often); f.click(sm.home_fire_often);
    assert.deepEqual(chosen(), ['Radiators'], 'one per question, and a second tap clears it');
    f.click('Continue'); await ticks();
    assert.equal(f.title(), sm.range_title);
    f.click('Back'); await ticks();
    assert.deepEqual(chosen(), ['Radiators'], 'kept when going back');
    for (let i = 0; i < 3; i++) { f.click('Continue'); await ticks(); }
    assert.ok(f.rows().includes('Home|Radiators'));
    same(saved(), []);
    f.$('.setup-shell input[type="checkbox"]').click();
    f.$('.setup-shell .homey-button-primary-full').click(); await ticks(8);
    same(saved(), [{heat: 'radiators'}]);
    f.dom.window.close();

    const g = fixture('repair', 'heating', 0, undefined, {context: {smart: true}, results: {...results,
        smart_status: {...status, mode: 'autopilot', verified: true, home: {area: '150_199'}}}});
    g.click('Continue'); await ticks(); await ticks();
    assert.ok(g.rows().includes('Home|150–199 m²'));
    g.row('Home'); g.click(sm.home_built_1980_1999); g.click(sm.save); await ticks();
    same(g.emitted.filter((e) => e.name === 'heating_home').map((e) => e.data), [{area: '150_199', built: '1980_1999'}]);
    assert.ok(g.rows().includes('Home|1980–99'));
    g.dom.window.close();
});

test('Heating setup shares Solar with hot water: under Home settings, saved at once', async () => {
    const s = english.pair.setup;
    const f = fixture('repair', 'heating', 0, undefined, {
        context: {smart: true},
        results: {smart_status: {role: 'heating', mode: 'autopilot', spa: false, spaOn: false, autopilot: true, verified: true, roomControl: 0,
            indoor: 21.3, prices: true, status: null, outdoorSensor: null, outdoorName: null, range: 'comfort'},
        heating_curve_status: null, solar_scan: {...P1, live: true, forecast: false, functions: ['hotwater', 'heating']}}});
    f.click('Continue'); await ticks(); await ticks();
    assert.deepEqual(f.captions(), [s.smart.group_autopilot, s.smart.group_sensors, s.smart.group_home]);
    f.row('Solar'); await tick();
    assert.ok(body(f).includes(s.smart.solar_intro));
    // Solar saves at once.
    f.click(sm.save); await tick(); await tick();
    assert.ok(f.emitted.some((e: any) => e.name === 'solar_save' && e.data.live === true && e.data.forecast === false));
    f.dom.window.close();
});

test('With Autopilot off only Smart mode and the indoor sensor are left', async () => {
    const s = english.pair.setup;
    const f = fixture('repair', 'heating', 0, undefined, {
        // Homey sensors in use, so Repair opens on the summary with Autopilot off.
        context: {smart: true, indoorSensors: {sensors: [{deviceId: 'sensor1', capabilityId: 'measure_temperature'}], state: 'active'}},
        results: {smart_status: {role: 'heating', mode: 'off', spa: false, spaOn: false, autopilot: true, verified: true, roomControl: 0,
            indoor: 21.3, prices: true, status: null, outdoorSensor: null, outdoorName: null, }}});
    f.click('Continue'); await tick(); await tick(); f.menu(english.pair.setup.heating); await tick();
    assert.deepEqual(f.rows(), ['Smart mode|Off', 'Indoor|1 Homey sensor']);
    f.dom.window.close();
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
    assert.deepEqual(f.captions(), ['Added features']);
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

test('Select features shows access, missing data and what Autopilot disables, and keeps a mixed feature mixed', t => {
    const f = fixture('repair', 'pool', 0, undefined, undefined, {
        get_context: {role: 'pool', installed: ['spa'], groups: [
            {id: 'empty', name: 'Empty', registers: [{name: 'gone', title: 'Gone', description: 'Never read'}]},
            {id: 'pool', name: 'Pool', registers: [
                {name: 'read', title: 'Circulation', description: 'Circulation'},
                {name: 'spa', title: 'SPA', description: 'SPA for pool.', adjustable: true, autopilotDisables: true},
                {name: 'reset', title: 'Reset', description: 'Resets', adjustable: true, writeOnly: true}]}]},
        get_detection: {unsupported: ['gone', 'read'], choices: {}, recommendations: {
            empty: {recommended: false, evidence: 'none'}, pool: {recommended: true, evidence: 'plausible'}}}});
    t.after(() => f.dom.window.close());
    const doc = f.win.document;
    const row = (name: string) => doc.querySelector(`[data-register="${name}"]`).closest('.register-label');
    const descriptions = (name: string) => Array.from(row(name).querySelectorAll('.register-desc'), (n: any) => n.textContent);
    assert.deepEqual(['read', 'spa', 'reset'].map((n) => row(n).querySelector('.access').textContent), ['R', 'R/W', 'W']);
    assert.deepEqual(descriptions('read'), ['No data from your heat pump'], 'a description equal to the title is not repeated');
    assert.deepEqual(descriptions('spa'), ['SPA for pool. Automatically disabled with Autopilot']);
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

test('Select features marks SPA only on the devices Autopilot can run', () => {
    const driver = new DriverClass();
    Object.assign(driver, {profile: sProfile, homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}});
    const marked = (role: string) => driver.groupInfo(role).flatMap((g: any) => g.registers)
        .filter((r: any) => r.autopilotDisables).map((r: any) => r.name).sort();
    // The level has no row of its own: it follows the switch's.
    assert.deepEqual(marked('heating'), sProfile.spaSwitches!.controls.heating!.filter((name) => !sProfile.pickerPrimary[name]).sort());
    assert.deepEqual(marked('hotwater'), [...sProfile.spaSwitches!.controls.hotwater!].sort());
    assert.deepEqual([...marked('pool'), ...marked('cooling')], []);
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

test('S-series pairing opens with the intro: five pages, Skip on all but the last, both lead to the software step', () => {
    const compose = JSON.parse(readFileSync('drivers/nibe_s/driver.compose.json', 'utf8'));
    assert.deepEqual(compose.pair.map((v: any) => v.id).slice(0, 2), ['intro', 'firmware']);
    const open = () => {
        const dom = new JSDOM(readFileSync('drivers/nibe_s/pair/intro.html', 'utf8'), {runScripts: 'outside-only'});
        const win: any = dom.window; const visits: string[] = [];
        win.Homey = {__: (key: string) => key.split('.').reduce((o: any, k: string) => o?.[k], english) ?? 'MISSING ' + key,
            setTitle() {}, emit() {}, showView: (view: string) => visits.push(view)};
        for (const file of ['language', 'setup', 'intro']) win.eval(readFileSync('assets/pair/' + file + '.js', 'utf8'));
        return {win, visits, next: win.document.getElementById('intro-next'), skip: win.document.getElementById('intro-skip')};
    };
    const f = open(); const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
        seen.push(f.win.document.querySelector('.intro-text h2').textContent);
        assert.doesNotMatch(f.win.document.body.textContent, /MISSING|__|undefined|NaN/);
        assert.equal(f.skip.style.visibility, i === 4 ? 'hidden' : '');
        assert.deepEqual(f.visits, []);
        f.next.click();
    }
    assert.deepEqual(seen, ['Separate devices', 'Dashboard widgets', 'Energy per device', 'Flows', 'Autopilot']);
    assert.deepEqual(f.visits, ['firmware']);
    const skipped = open(); skipped.skip.click();
    assert.deepEqual(skipped.visits, ['firmware']);

    // A swipe turns the page and stops at the first one.
    const g = open(); const area = g.win.document.getElementById('intro');
    const swipe = (x: number) => {
        const touch = (type: string, field: string, at: number) =>
            area.dispatchEvent(Object.assign(new g.win.Event(type), {[field]: [{clientX: at, clientY: 0}]}));
        touch('touchstart', 'touches', 200); touch('touchend', 'changedTouches', 200 + x);
    };
    const heading = () => g.win.document.querySelector('.intro-text h2').textContent;
    swipe(-20); assert.equal(heading(), 'Separate devices');
    swipe(-120); assert.equal(heading(), 'Dashboard widgets');
    swipe(120); swipe(120); assert.equal(heading(), 'Separate devices');
});

test('the intro names devices and Flow cards as the app does, in every language', () => {
    const flow = JSON.parse(readFileSync('drivers/nibe_s/driver.flow.compose.json', 'utf8'));
    const card = (cards: any[], id: string) => cards.find((c: any) => c.id === id);
    const keys = Object.keys(english.pair.intro);
    for (const lang of ['en', 'sv', 'de', 'nl', 'no', 'da']) {
        const intro = JSON.parse(readFileSync(`locales/${lang}.json`, 'utf8')).pair.intro;
        assert.deepEqual(Object.keys(intro), keys);
        for (const [role, names] of Object.entries(roleNames))
            assert.equal(intro['device_' + role].toLowerCase(), names[lang].replace('Nibe ', '').toLowerCase());
        assert.equal(intro.flow_low, card(flow.triggers, 'hotwater_volume_dropped_below').titleFormatted[lang].replace('[[litres]]', '__litres__'));
        assert.equal(intro.flow_more, card(flow.actions, 'boolean_NIBE.h697_more_hotwater.onoff').title[lang]);
    }
});

// Homey keeps every view it has shown in the document, hidden, so a lookup by id finds the earliest one.
test('each pairing and repair page finds its own buttons while the earlier pages are still in the document', () => {
    for (const driver of ['nibe_s', 'nibe_f', 'nibe_s_sensor']) {
        const compose = JSON.parse(readFileSync(`drivers/${driver}/driver.compose.json`, 'utf8'));
        for (const kind of ['pair', 'repair']) {
            const seen = new Map<string, string>();
            for (const {id: view} of compose[kind] ?? [])
                for (const [, id] of readFileSync(`drivers/${driver}/${kind}/${view}.html`, 'utf8').matchAll(/\bid="([^"]+)"/g)) {
                    assert.equal(seen.get(id), undefined, `${driver} ${kind}: #${id} is in both ${seen.get(id)} and ${view}`);
                    seen.set(id, view);
                }
        }
    }
});

test('the button stays at the bottom of the page on screen, not of one shown before it', () => {
    const dom = new JSDOM('<body style="margin:0"><div class="hy-view"><button class="homey-button-primary-full" id="old"></button></div>'
        + '<div class="hy-view visible"><button class="homey-button-primary-full" id="new"></button></div>', {runScripts: 'outside-only'});
    const win: any = dom.window;
    let frames: (() => void)[] = [];
    win.requestAnimationFrame = (run: () => void) => frames.push(run);
    Object.defineProperty(win.HTMLElement.prototype, 'offsetParent', {get() { return win.document.body; }});
    win.Element.prototype.getBoundingClientRect = () => ({top: 52, bottom: 100});
    const pin = readFileSync('assets/pair/pin.js', 'utf8');
    win.eval(pin); win.eval(pin); // each view loads it again
    assert.equal(frames.length, 1, 'one copy does the work');
    frames.splice(0).forEach(run => run());
    assert.equal(win.document.getElementById('old').style.marginTop, '');
    assert.equal(win.document.getElementById('new').style.marginTop, win.innerHeight - 100 + 'px');
    win.close();
});

test('the button gives its space back when a section on the page opens, also on a scrolled page', async () => {
    const dom = new JSDOM('<body style="margin:0"><div class="hy-view visible"><details><summary></summary></details>'
        + '<button class="homey-button-primary-full"></button></div>', {runScripts: 'outside-only'});
    const win: any = dom.window, doc = win.document;
    let frames: (() => void)[] = [];
    win.requestAnimationFrame = (run: () => void) => frames.push(run);
    const view = doc.querySelector('.hy-view'), button = doc.querySelector('button'), details = doc.querySelector('details');
    Object.defineProperty(win.HTMLElement.prototype, 'offsetParent', {get() { return doc.body; }});
    // The section is 200 px tall when open; the button follows it, 100 px down without its margin.
    win.Element.prototype.getBoundingClientRect = () => {
        const bottom = 100 + (details.open ? 200 : 0) + (parseFloat(button.style.marginTop) || 0) - view.scrollTop;
        return {top: bottom - 48, bottom};
    };
    const draw = async () => { await ticks(); frames.splice(0).forEach(run => run()); };
    win.eval(readFileSync('assets/pair/pin.js', 'utf8'));
    await draw();
    assert.equal(button.style.marginTop, win.innerHeight - 100 + 'px');
    details.open = true;
    await draw();
    assert.equal(button.style.marginTop, win.innerHeight - 300 + 'px');
    view.scrollTop = 50; view.className += ' moved';
    await draw();
    assert.equal(button.style.marginTop, win.innerHeight - 300 + 'px');
    details.open = false;
    await draw();
    assert.equal(button.style.marginTop, win.innerHeight - 100 + 'px');
    win.close();
});

test('S-series offers the optional backup before discovery, F-series goes straight to the gateway', () => {
    for (const series of ['s','f']) {
        const pages = series === 's' ? ['firmware','backup'] : ['firmware'];
        const visits: string[] = [];
        for (const page of pages) {
            const dom = new JSDOM(readFileSync('drivers/nibe_' + series + '/pair/' + page + '.html', 'utf8'),
                {runScripts: 'outside-only'});
            const win = dom.window;
            win.Homey = {__: (key: string) => key, setTitle() {}, emit() {}, showView: (next: string) => visits.push(next)};
            win.eval(readFileSync('assets/pair/' + page + '.js', 'utf8'));
            win.document.getElementById(page + '-continue')!.click();
            if (page === 'backup') win.document.getElementById('backup-skip')!.click();
            win.close();
        }
        assert.deepEqual(visits, series === 's' ? ['backup', 'ip_address', 'ip_address'] : ['ip_address']);
    }
});

test('a late price reply cannot save unseen defaults or start work after leaving Savings', async () => {
    const f = savings();
    f.click('Continue'); await ticks(); await ticks();
    f.row('Heating mode');
    const emit = f.win.Homey.emit;
    let reply: any;
    f.win.Homey.emit = (name: string, data: any, cb: any) => {
        if (name === 'expensive_prices') reply = cb;
        else emit(name, data, cb);
    };
    f.pick('ap-range', 'save');
    const save = f.$$('button').find((b: any) => b.textContent === sm.save);
    assert.ok(save.disabled);
    save.click();
    assert.ok(!f.emitted.some(e => e.name === 'heating_range'));
    f.pick('ap-range', 'balanced');
    assert.ok(!save.disabled);
    assert.ok(f.emitted.some(e => e.name === 'expensive_cancel'));
    reply(null, EXPENSIVE);
    await ticks(); await wait(170);
    assert.ok(!f.emitted.some(e => e.name === 'expensive_example' || e.name === 'expensive_estimate'));
    f.dom.window.close();
});

for (const timeout of [false, true]) {
    test(`Savings can retry a price ${timeout ? 'timeout' : 'error'} without saving unseen defaults`, async () => {
        const f = savings();
        f.click('Continue'); await ticks(); await ticks();
        f.row('Heating mode');
        const {emit} = f.win.Homey;
        const schedule = f.win.setTimeout;
        let late: any;
        f.win.setTimeout = (fn: any, ms: number) => schedule(fn, ms === 45000 ? 0 : ms);
        f.win.Homey.emit = (name: string, data: any, cb: any) => {
            if (name !== 'expensive_prices') return emit(name, data, cb);
            late = cb;
            if (!timeout) cb(new Error('Prices unavailable'));
        };
        f.pick('ap-range', 'save'); await wait(20);
        assert.ok(button(f, sm.save).disabled);
        f.win.Homey.emit = emit;
        f.win.setTimeout = schedule;
        f.click(english.pair.detect.retry); await ticks();
        late(null, {...EXPENSIVE, limit: 9}); await ticks();
        assert.equal(f.$('.setup-limit input').value, '3.00');
        assert.ok(!button(f, sm.save).disabled);
        f.click(sm.save); await ticks();
        assert.equal(f.emitted.find(e => e.name === 'heating_range')?.data.expensive.limit, 3);
        f.dom.window.close();
    });
}

test('a price failure keeps saved Savings settings available without overwriting them', async () => {
    const f = savings({}, {range: 'save', expensive: {limit: 4.5, target: 19}});
    f.click('Continue'); await ticks(); await ticks();
    const {emit} = f.win.Homey;
    f.win.Homey.emit = (name: string, data: any, cb: any) => {
        if (name === 'expensive_prices') cb(new Error('Prices unavailable'));
        else emit(name, data, cb);
    };
    f.row('Heating mode'); await ticks();
    f.click(sm.save); await ticks();
    assert.ok(!f.emitted.some(e => e.name === 'heating_range'));
    assert.ok(f.rows().includes('Heating mode|Savings · 17.5–23.5 °C'));
    f.dom.window.close();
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
    assert.equal(previewText(f), 'Added featuresPower limit');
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
        assert.equal(previewText(f), off ? 'Removed featuresPower limit' : 'No features will be added or removed.');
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
        driver: {getDevices: () => []}, getSettings: () => ({}), getData: () => ({}),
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

test('the shortcut past the review closes only when no power limit change and no New mark is waiting', async t => {
    for (const [change, isNew, button] of [[false, false, 'Done'], [true, false, 'Review changes'], [false, true, 'Review changes']] as const) {
        const f = mainRepair({setUp: false, reason: 'not_used'}, {get_context: {role: 'main', installed: [], home: true,
            groups: [{id: 'energy', name: 'Energy', registers: [{name: 'power', title: 'Compressor power'}]}], powerLimit: {isNew}}});
        t.after(() => f.dom.window.close());
        if (change) f.win.document.querySelector('#power-limit').click();
        f.click('Continue'); await ticks();
        assert.ok(f.$$('button').some((b: any) => b.textContent === button), button);
    }
});
