// What a restart tells about heating's status: Flow cards, the timeline and analytics (lib/device.ts
// showHeatingStatus). Nothing, unless the status differs once heating is going again.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {SLOT_MS} from '../lib/autopilot/prices';

/** A Heating device just started on what `store` holds; `told` is everything it told, in order. */
function started(store: Map<string, any>) {
    const loader = Module as any, original = loader._load;
    const told: string[] = [];
    let NibePumpDevice: any;
    try {
        loader._load = function (id: string, ...args: any[]) {
            return id === 'homey' ? {Driver: class {}, Device: class {}}
                : id === './analytics' ? {...original.call(this, id, ...args),
                    track: (_name: string, p: any) => { told.push(p.blocked_by ? `blocked ${p.blocked_by}` : `state ${p.state}`); }}
                    : original.call(this, id, ...args);
        };
        delete require.cache[require.resolve('../lib/device')];
        NibePumpDevice = require('../lib/device').NibePumpDevice;
    } finally { loader._load = original; delete require.cache[require.resolve('../lib/device')]; }
    const caps = new Map<string, any>([['target_temperature', 21.5]]);
    let house: any = {days: 30, needed: 7, ready: true, missing: []};
    const device = Object.assign(new NibePumpDevice(), {profile: sProfile, role: 'heating', smartMode: () => 'autopilot', heatingMode: 'live',
        indoorForecast: {predict: () => {}}, autopilot: {houseSummary: () => house}, log: () => {}, error: (e: any) => { throw e; },
        hasCapability: () => true, getCapabilityValue: (n: string) => caps.get(n), setCapabilityValue: async (n: string, v: any) => { caps.set(n, v); },
        getStoreValue: (n: string) => store.get(n), setStoreValue: async (n: string, v: any) => { store.set(n, v); },
        homey: {__: (k: string) => k, i18n: {getLanguage: () => 'en', getUnits: () => 'metric'}, clock: {getTimezone: () => 'Europe/Stockholm'},
            flow: {getDeviceTriggerCard: (id: string) => ({trigger: async () => { told.push(`flow ${id.replace('autopilot_heating_', '')}`); }})},
            notifications: {createNotification: async ({excerpt}: any) => { told.push(excerpt.replace('autopilot.heating.', '')); }}}});
    const show = async (state: any) => { device.heatingFeed = {state: {mode: 'live', bias: 0, target: 0, ...state}}; await device.showHeatingStatus(); };
    return {device, caps, told, show, house: (h: any) => { house = h; }};
}
const slot = Math.floor(Date.now() / SLOT_MS);
const plan = (k: number) => ({slot, biases: Array(8).fill(k), bias: k, target: k, started: true, forecast: Array(8).fill({te: 0, sun: 0, price: 1})});
const coasting = plan(-3), boosting = plan(3);
const noOutdoor = {stopped: 'no_outdoor', startingUp: true};

test('a restart with the same status tells nothing but the state to analytics', async () => {
    const store = new Map<string, any>([['autopilotHeatingStatus', 'easing_off']]);
    const {told, show, caps} = started(store);
    // The order a real restart gave: it ran the Flow cards five times and counted two blocks.
    for (const state of [noOutdoor, coasting, noOutdoor, coasting]) await show(state);
    assert.equal(caps.get('autopilot_status_NIBE'), 'easing_off');
    assert.deepEqual(told, ['state easing_off']);
});

test('a status that did change over the restart is told once', async () => {
    const store = new Map<string, any>([['autopilotHeatingStatus', 'easing_off']]);
    const {told, show} = started(store);
    for (const state of [noOutdoor, boosting, noOutdoor, boosting]) await show(state);
    assert.deepEqual(told, ['state preheating', 'flow status_changed', 'flow preheating_started']);
    assert.equal(store.get('autopilotHeatingStatus'), 'preheating');
});

test('the app stopping is not Autopilot being turned off', async () => {
    const store = new Map<string, any>();
    const {device, told, show} = started(store);
    await show(coasting);
    told.length = 0;
    device.shuttingDown = true;
    await show({mode: 'off', stopped: 'mode_off'});
    assert.deepEqual(told, []);
    assert.equal(store.get('autopilotHeatingStatus'), 'easing_off');
});

test('while learning, a restart never says it has learned', async () => {
    const store = new Map<string, any>([['autopilotHeatingStatus', 'learning']]);
    const {told, show, house} = started(store);
    house(undefined); // the model is not read yet
    await show({stopped: 'no_model'});
    house({days: 3, needed: 7, ready: false, missing: ['days']});
    await show({learning: true});
    assert.deepEqual(told, ['state learning']);
    house({days: 7, needed: 7, ready: true, missing: []});
    await show(coasting);
    assert.ok(told.includes('timeline.learned'), 'a real end of learning still is');
});

test('waiting for the heat pump, the forecast or indoor just after a start is not a change either', async () => {
    const store = new Map<string, any>([['autopilotHeatingStatus', 'easing_off']]);
    const {told, show} = started(store);
    for (const state of [{}, {baseOffsetOnly: true}, {noIndoor: true}, {stopped: 'no_model'}]) await show(state);
    assert.deepEqual(told, []);
    await show({noIndoor: true, started: true});
    assert.deepEqual(told, ['state holding', 'flow status_changed'], 'still none once the start is over');
});

test('a pause after the start counts, and its end is told after another restart', async () => {
    const store = new Map<string, any>([['autopilotHeatingStatus', 'easing_off']]);
    const first = started(store);
    await first.show(noOutdoor);
    for (let i = 0; i < 2; i++) await first.show({stopped: 'no_outdoor'});
    assert.deepEqual(first.told, ['state paused', 'blocked no_outdoor', 'flow status_changed', 'timeline.paused']);
    const second = started(store);
    await second.show(noOutdoor);
    await second.show(coasting);
    assert.deepEqual(second.told, ['state easing_off', 'flow status_changed', 'flow easing_off_started', 'timeline.resumed']);
});
