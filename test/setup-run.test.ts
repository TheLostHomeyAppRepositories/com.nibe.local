// What a run of pairing or Repair reports, through the real drivers, with only Homey and the
// Amplitude client replaced.
import {beforeEach, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {CommandError} from '../lib/pump-command';

const sent: {name: string; properties: any; time?: number}[] = [];
const profiles: Record<string, any>[] = [];
const done = {promise: Promise.resolve({code: 200})};
const loader = Module as any;
const original = loader._load;
let analytics: typeof import('../lib/analytics');
let runs: typeof import('../lib/setup-run');
let DriverClass: any, SensorDriverClass: any, DeviceClass: any, PumpFlows: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        if (id === 'homey') return {Device: class {}, Driver: class {}};
        if (id === '@amplitude/analytics-node') return {
            Identify: class { values: any = {}; set(key: string, value: any) { this.values[key] = value; } },
            createInstance: () => ({
                init: () => done, setOptOut() {},
                track: (name: string, properties: any, options: any) => { sent.push({name, properties, time: options.time}); return done; },
                identify: (identity: any) => { profiles.push(identity.values); return done; }
            })
        };
        return original.call(this, id, ...args);
    };
    analytics = require('../lib/analytics');
    runs = require('../lib/setup-run');
    DriverClass = require('../lib/driver').NibePumpDriver;
    DeviceClass = require('../lib/device').NibePumpDevice;
    PumpFlows = require('../lib/pump-flows').PumpFlows;
    SensorDriverClass = require('../lib/sensor-driver').NibeSensorDriver;
} finally { loader._load = original; }

const settings = new Map<string, any>();
const homey: any = {
    settings: {get: (key: string) => settings.get(key) ?? null, set: (key: string, value: any) => settings.set(key, value)},
    manifest: {id: 'com.nibe.local', version: '1.9.0'}, __: (key: string) => key,
    i18n: {getLanguage: () => 'en'}, drivers: {getDrivers: () => ({})}, cloud: {getLocalAddress: async () => { throw new Error('192.0.2.1 is offline'); }}
};
beforeEach(() => {
    analytics.setAnalyticsConsent(homey, false);
    settings.clear(); sent.length = 0; profiles.length = 0;
});

function session() {
    const handlers: Record<string, (data?: any) => Promise<any>> = {};
    return {handlers, session: {setHandler: (name: string, fn: any) => { handlers[name] = fn; }, emit: async () => {}} as any};
}
async function pairing(id = 'nibe_s') {
    const {handlers, session: s} = session();
    const driver = Object.assign(new (id.endsWith('_sensor') ? SensorDriverClass : DriverClass)(),
        {id, profile: sProfile, homey, getDevices: () => [], log() {}, error() {}});
    await driver.onPair(s);
    return handlers;
}
const names = () => sent.map(e => e.name);
const ended = () => sent.filter(e => e.name === 'Ended Setup').map(e => e.properties);

test('a first pairing is held until the owner agrees, then sent with the times it happened', async () => {
    const h = await pairing();
    const before = Date.now();
    await h.setup_screen({screen: 'firmware'});
    await h.setup_screen({screen: 'ip_address'});
    await assert.rejects(h.ip_address_entered({ipaddress: 'my home'}));
    await h.setup_screen({screen: 'hotwater_tank', role: 'hotwater'});
    await h.setup_screen({screen: 'review'});
    assert.equal(sent.length, 0);
    const answered = Date.now();
    await h.set_analytics_consent(true);
    await h.track_ui({view: 'pair_devices', button: 'add'});
    await h.setup_progress({added: true});
    await h.setup_progress({finished: true});
    await h.disconnect();
    assert.deepEqual(names(), [...Array(4).fill('Viewed Setup Screen'), 'Clicked Button', 'Ended Setup']);
    assert.ok(sent.slice(0, 4).every(e => e.time! >= before && e.time! <= answered));
    assert.equal(sent[4].time, undefined);
    assert.deepEqual(sent[2].properties,
        {screen: 'hotwater_tank', mode: 'pair', driver_id: 'nibe_s', role: 'hotwater', app: 'com.nibe.local'});
    assert.deepEqual(ended(), [{mode: 'pair', driver_id: 'nibe_s', outcome: 'saved', last_screen: 'review',
        error_step: 'ip_address_entered', duration: 'under_1_min', app: 'com.nibe.local'}]);
    assert.doesNotMatch(JSON.stringify(sent), /my home/);
});

test('without consent nothing is sent, and only pairings nobody finished are counted', async () => {
    for (let i = 0; i < 2; i++) {
        const h = await pairing();
        await h.setup_screen({screen: 'ip_address'});
        await h.disconnect(); await h.disconnect();
    }
    assert.equal(settings.get(runs.UNFINISHED_SETTING), 2);
    await (await pairing('nibe_s_sensor')).disconnect();
    assert.equal(settings.get(runs.UNFINISHED_SETTING), 2, 'the Room sensor view never asks');

    const h = await pairing();
    await h.setup_screen({screen: 'review'});
    await h.set_analytics_consent(true);
    assert.deepEqual(sent.map(e => e.properties.screen), ['review'], 'earlier runs are gone');
    await h.setup_progress({added: true});
    await h.disconnect();
    assert.equal(ended()[0].unfinished_before, 2);
    assert.equal(settings.get(runs.UNFINISHED_SETTING), 0);
});

test('a pairing saved without consent sends nothing, also when consent is given later', async () => {
    const h = await pairing();
    await h.setup_screen({screen: 'review'});
    await h.set_analytics_consent(false);
    await h.setup_progress({added: true});
    analytics.setAnalyticsConsent(homey, true);
    await h.setup_screen({screen: 'devices'});
    analytics.setAnalyticsConsent(homey, false);
    await h.disconnect();
    assert.deepEqual(sent.map(e => e.properties.screen), ['devices']);
    assert.equal(settings.get(runs.UNFINISHED_SETTING), undefined);
});

test('a run ends as failed only while the error is the last thing the owner saw', async () => {
    analytics.setAnalyticsConsent(homey, true);
    const failed = await pairing('nibe_f');
    await failed.setup_screen({screen: 'ip_address'});
    await assert.rejects(failed.discover({}));
    await failed.setup_screen({screen: 'ip_address'});
    await failed.disconnect();
    const moved = await pairing();
    await moved.setup_screen({screen: 'ip_address'});
    await assert.rejects(moved.ip_address_entered({ipaddress: 'x'}));
    await moved.setup_screen({screen: 'detect'});
    await moved.disconnect();
    const retried = await pairing();
    await assert.rejects(retried.ip_address_entered({ipaddress: 'x'}));
    await retried.ip_address_entered({ipaddress: '192.0.2.1'});
    await retried.disconnect();
    const sensors = await pairing('nibe_s_sensor');
    await sensors.setup_screen({screen: 'sensors_list'});
    await sensors.setup_progress({failed: true});
    await sensors.disconnect();
    assert.deepEqual(ended().map(e => [e.driver_id, e.outcome, e.error_step]), [
        ['nibe_f', 'failed', 'discover'], ['nibe_s', 'closed', 'ip_address_entered'],
        ['nibe_s', 'closed', 'ip_address_entered'], ['nibe_s_sensor', 'failed', 'create_device']]);
    assert.equal(names().filter(n => n === 'Viewed Setup Screen').length, 4, 'a screen drawn again is one view');
    assert.doesNotMatch(JSON.stringify(sent), /192\.0\.2/);
});

test('Repair reports its device, and closes as saved only when something was', async () => {
    analytics.setAnalyticsConsent(homey, true);
    for (const save of [undefined, false, true]) {
        const {handlers, session: s} = session();
        const run = new runs.SetupRun(homey, 'repair', 'nibe_s', 'main', () => 0);
        const watched = run.watch(s);
        run.registerHandlers(watched, () => {});
        watched.setHandler('set_power_limit', async () => { throw new Error('refused'); });
        watched.setHandler('selection_done', async () => true);
        watched.setHandler('power_limit_status', async () => { throw new Error('no answer'); });
        watched.setHandler('disconnect', async () => {});
        await handlers.setup_screen({screen: 'features'});
        await assert.rejects(handlers.power_limit_status());
        if (save) await handlers.selection_done();
        else if (save === false) await assert.rejects(handlers.set_power_limit());
        await handlers.disconnect();
    }
    assert.deepEqual(ended().map(e => [e.mode, e.role, e.outcome, e.error_step]),
        [['repair', 'main', 'closed', undefined], ['repair', 'main', 'failed', 'set_power_limit'], ['repair', 'main', 'saved', undefined]]);
    assert.deepEqual([0, 60_000, 300_000, 900_000].map(runs.setupDuration), ['under_1_min', '1_5_min', '5_15_min', 'over_15_min']);
});

test('the views report every screen the app knows, and no other', async () => {
    const files = ['intro', 'backup', 'firmware', 'ip-address', 'detect', 'devices', 'features', 'setup', 'sensors'];
    const used = files.flatMap(file => {
        const source = readFileSync(`assets/pair/${file}.js`, 'utf8');
        return [...source.matchAll(/(?:viewed\(|setup_screen', \{screen: )([^;{}]*)/g)]
            .flatMap(m => [...m[1].replace(/^.*\?/, '').split(',')[0].matchAll(/'(\w+)'/g)].map(n => n[1]));
    });
    assert.deepEqual([...new Set(used)].sort(), [...runs.setupScreens].sort());
    const h = await pairing();
    analytics.setAnalyticsConsent(homey, true);
    await h.setup_screen({screen: 'Grandma’s room'});
    await h.setup_screen({screen: 'review', role: 'Grandma’s room'});
    assert.deepEqual(sent.map(e => [e.properties.screen, e.properties.role]), [['review', undefined]]);
});

test('the install profile names the features on each device and whether the power limit is set up', t => {
    t.mock.timers.enable({apis: ['setTimeout']} as any);
    const device = (role: string, capabilities: string[], setUp?: boolean) => ({
        getData: () => ({role}), getCapabilities: () => capabilities, getSettings: () => ({}), getStoreValue: () => null,
        powerLimitSetUp: () => setUp
    });
    let devices = [device('main', ['b', 'a']), device('heating', ['target_temperature'])];
    const driver = Object.assign(new DriverClass(), {profile: sProfile, homey: {...homey, clock: {getTimezone: () => 'Europe/Stockholm'},
        i18n: {getLanguage: () => 'en', getUnits: () => 'metric'}}, getDevices: () => devices});
    analytics.setAnalyticsConsent(homey, true);
    driver.syncInstallProfile(); t.mock.timers.tick(5000);
    assert.deepEqual(profiles[0].capabilities_main, ['a', 'b']);
    assert.deepEqual(profiles[0].capabilities_heating, ['target_temperature']);
    assert.equal('power_limit' in profiles[0], false, 'not known yet');
    devices = [device('heating', []), device('main', [], false)];
    driver.syncInstallProfile(); t.mock.timers.tick(5000);
    assert.equal(profiles[1].power_limit, false);
});

test('the install profile has the Heating and Hot water mode only while Autopilot runs them', t => {
    t.mock.timers.enable({apis: ['setTimeout']} as any);
    const device = (role: string, mode: string) => ({getData: () => ({role}), getSettings: () => ({}), getStoreValue: () => null,
        smartMode: () => mode, heatingRange: () => 'save', hotwaterComfort: () => 'balanced',
        houseFacts: () => ({heat_curve: 'auto', indoor_sensors: 1}), waterFacts: () => ({tank_size: '150-200', household_size: '3-4'})});
    let mode = 'off';
    const driver = Object.assign(new DriverClass(), {profile: sProfile, homey: {...homey, clock: {getTimezone: () => 'Europe/Stockholm'},
        i18n: {getLanguage: () => 'en', getUnits: () => 'metric'}}, getDevices: () => [device('heating', mode), device('hotwater', mode)]});
    analytics.setAnalyticsConsent(homey, true);
    driver.syncInstallProfile(); t.mock.timers.tick(5000);
    mode = 'autopilot';
    driver.syncInstallProfile(); t.mock.timers.tick(5000);
    assert.deepEqual(profiles.map(p => [p.heating_mode, p.hotwater_mode]), [[undefined, undefined], ['save', 'balanced']]);
    assert.deepEqual(profiles.map(p => [p.heat_curve, p.indoor_sensors, p.tank_size, p.household_size, p.days_off_count]),
        [[undefined, undefined, undefined, undefined, undefined], ['auto', 1, '150-200', '3-4', 2]]);
});

test('Autopilot cards are tracked: actions and conditions as every other card, triggers where a Flow starts', async () => {
    const run: Record<string, (args: any, state?: any) => Promise<any>> = {};
    const card = (id: string): any => {
        const c = {registerRunListener: (fn: any) => { run[id] = fn; return c; }, registerArgumentAutocompleteListener: () => c};
        return c;
    };
    const flow = {getActionCard: card, getConditionCard: card, getDeviceTriggerCard: card};
    const driver = Object.assign(new DriverClass(), {profile: sProfile, homey: {...homey, flow}, getDevices: () => [], log() {}, error() {}});
    driver.registerFlows();
    analytics.setAnalyticsConsent(homey, true);
    const device = {getData: () => ({role: 'hotwater'}), hotwaterComfortIs: (v: string) => v === 'save',
        setHotwaterComfort: async () => { throw new Error('Autopilot is off'); }};
    assert.equal(await run.autopilot_hotwater_comfort_is({device, comfort: 'save'}), true);
    await assert.rejects(run.autopilot_hotwater_set_comfort({device, comfort: 'save'}), /Autopilot is off/);
    assert.equal(await run.hotwater_charge_started({device}), true);
    assert.equal(await run.autopilot_heating_cheap_soon({device, minutes: 1}, {start: 0, now: 1}), false);
    assert.deepEqual(sent.map(e => [e.name, e.properties.card, e.properties.role, e.properties.ok, e.properties.result]), [
        ['Checked AND Card', 'autopilot_hotwater_comfort_is', 'hotwater', true, true],
        ['Ran THEN Card', 'autopilot_hotwater_set_comfort', 'hotwater', false, undefined],
        ['Fired WHEN Card', 'hotwater_charge_started', 'hotwater', undefined, undefined]]);
    // Every Autopilot card in the manifest has a listener, so none is left out of the figures.
    const {triggers, actions, conditions} = sProfile.compose as any;
    const own = [...triggers, ...actions, ...conditions].map((c: any) => c.id)
        .filter((id: string) => /^autopilot_|^hotwater_charge_|^set_day_type$|^set_away_until$|^back_home$/.test(id));
    assert.ok(own.length >= 14, String(own.length));
    assert.deepEqual(own.filter((id: string) => !run[id]), []);
});

test('a change by hand is reported as made or as failed, with the kind of failure and nothing else', async () => {
    analytics.setAnalyticsConsent(homey, true);
    sent.length = 0;
    const device = Object.assign(Object.create(DeviceClass.prototype), {role: 'heating'});
    await device.changeByHand('onoff.h181_enable_heating', async () => {});
    assert.deepEqual(sent.map(e => e.name), ['Changed Capability']);
    for (const [error, failure] of [
        [new CommandError('rejected', 'Illegal data value 21.5', true), 'refused'],
        [new CommandError('rejected', 'Value cannot be represented'), 'not_sent'],
        [new Error('Smart control has to be off'), 'not_sent'],
        [new CommandError('uncertain', 'The pump did not confirm'), 'not_confirmed'],
        [new CommandError('superseded', 'Connection changed'), 'superseded']] as const) {
        sent.length = 0;
        await assert.rejects(device.changeByHand('onoff.h181_enable_heating', async () => { throw error; }), error);
        assert.equal(sent[0].name, 'Failed Capability Change');
        assert.deepEqual(sent.map(({properties: {app, ...rest}}) => rest),
            [{capability: 'onoff.h181_enable_heating', role: 'heating', failure}]);
    }
    analytics.setAnalyticsConsent(homey, false);
});

test('a failed action card says what kind of failure, and a condition card does not', async () => {
    analytics.setAnalyticsConsent(homey, true);
    sent.length = 0;
    const flows: any = Object.assign(Object.create(PumpFlows.prototype), {log() {}});
    const args = {device: {getData: () => ({role: 'heating'})}};
    const fail = async () => { throw new CommandError('uncertain', 'No reply'); };
    await assert.rejects(flows.tracked('action', 'a', null, fail)(args, {}));
    await assert.rejects(flows.tracked('condition', 'c', null, fail)(args, {}));
    assert.deepEqual(sent.map(e => [e.name, e.properties.ok, e.properties.failure]),
        [['Ran THEN Card', false, 'not_confirmed'], ['Checked AND Card', false, undefined]]);
    analytics.setAnalyticsConsent(homey, false);
});
