import test, {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {Gateway, useGatewayForTests} from '../lib/gateway';
import {forgetReadings, indoorChoices, refusedDevices} from '../lib/indoor-sensors';

/** Homey's answer per device: there, refused (App Permissions), deleted, or not answering. */
type Answer = 'there' | 'refused' | 'deleted' | 'silent';
function home(ctx: TestContext, answers: Record<string, Answer>) {
    forgetReadings();
    const status = {refused: 403, deleted: 404, silent: 500};
    const api = {devices: {
        getDevice: async ({id}: {id: string}) => {
            const answer = answers[id];
            if (answer === 'there') return {id, name: id, capabilitiesObj: {}};
            throw Object.assign(new Error(answer), {statusCode: status[answer]});
        },
        getDevices: async () => ({}),
    }, zones: {getZones: async () => ({})}};
    useGatewayForTests(new Gateway({createClient: async () => api, now: Date.now, sleep: async () => undefined, log: () => undefined}));
    ctx.after(() => { useGatewayForTests(undefined); forgetReadings(); });
    return answers;
}

function heating(settings: Record<string, any>, stored: Record<string, any>, role = 'heating') {
    const loader = Module as any, original = loader._load;
    const shown: (string | null)[] = [], events: string[] = [];
    let NibePumpDevice: any;
    try {
        loader._load = function (id: string, ...args: any[]) {
            return id === 'homey' ? {Driver: class {}, Device: class {
                async setWarning(text: string | null) { shown.push(text); }
                // As Homey's own: it clears through setWarning, which the app overrides.
                async unsetWarning(): Promise<void> { return this.setWarning(null); }
            }} : id === './analytics' ? {...original.call(this, id, ...args), track: (name: string, p: any) => { events.push(`${name}: ${p.role} ${p.access_to}`); }}
                : original.call(this, id, ...args);
        };
        delete require.cache[require.resolve('../lib/device')];
        NibePumpDevice = require('../lib/device').NibePumpDevice;
    } finally { loader._load = original; delete require.cache[require.resolve('../lib/device')]; }
    const store = new Map<string, any>(Object.entries(stored));
    const device = Object.assign(new NibePumpDevice(), {role, log: () => undefined,
        homey: {__: (key: string) => key, settings: {get: (key: string) => settings[key]}, i18n: {getLanguage: () => 'en'}},
        smartMode: () => 'autopilot', smartModeOf: () => 'autopilot',
        getStoreValue: (key: string) => store.get(key), setStoreValue: async (key: string, v: unknown) => { store.set(key, v); },
        unsetStoreValue: async (key: string) => { store.delete(key); }});
    return {device, shown, store, events};
}
const indoor = {indoorSensors: {state: 'read', sensors: [{deviceId: 'hall', capabilityId: 'measure_temperature'}]}};
const outdoor = {autopilotOutdoorSensor: {deviceId: 'yard', capabilityId: 'measure_temperature'}};

test('only a refusal counts as no access, not a deleted or silent device', async (ctx) => {
    home(ctx, {a: 'there', b: 'refused', c: 'deleted', d: 'silent'});
    assert.deepEqual(await refusedDevices({}, ['a', 'b', 'c', 'd', 'b']), ['b']);
});

test('setup gets the chosen sensors it has no access to, next to the list', async (ctx) => {
    home(ctx, {hall: 'refused', yard: 'deleted'});
    const ref = (deviceId: string) => ({deviceId, capabilityId: 'measure_temperature'});
    assert.deepEqual(await indoorChoices({i18n: {getLanguage: () => 'en'}}, [ref('hall'), ref('yard')]), [{deviceId: 'hall', refused: true}]);
});

test('a chosen sensor the app may no longer read puts a warning on Heating, and giving access back clears it', async (ctx) => {
    const answers = home(ctx, {hall: 'refused', yard: 'there'});
    const first = heating(outdoor, indoor);
    await first.device.checkAccess();
    assert.deepEqual(first.shown, ['access.indoor']);
    await first.device.checkAccess();
    assert.equal(first.shown.length, 1, 'said once');
    // Giving access restarts the app: a new device, with Homey still showing the old warning.
    answers.hall = 'there';
    forgetReadings();
    const after = heating(outdoor, {...indoor, lostAccess: first.store.get('lostAccess')});
    await after.device.checkAccess();
    assert.deepEqual(after.shown, [null]);
    assert.equal(after.store.has('lostAccess'), false);
});

test('the outdoor sensor and the meter have their own warnings, the meter on one device only', async (ctx) => {
    home(ctx, {hall: 'there', yard: 'refused'});
    const sensor = heating(outdoor, indoor);
    await sensor.device.checkAccess();
    assert.deepEqual(sensor.shown, ['access.outdoor']);
    for (const [role, expected] of [['heating', ['access.meter']], ['hotwater', []]] as const) {
        const meter = heating({}, {}, role);
        meter.device.surplusService = {refused: true};
        await meter.device.checkAccess();
        assert.deepEqual(meter.shown, expected, role);
    }
});

test('the device\'s own warning waits behind lost access and is not lost', async (ctx) => {
    home(ctx, {hall: 'refused', yard: 'there'});
    const {device, shown, store} = heating(outdoor, indoor);
    await device.setWarning('no indoor temperature');
    await device.checkAccess();
    await device.setWarning('still no indoor temperature');
    store.delete('indoorSensors');
    await device.checkAccess();
    assert.deepEqual(shown, ['no indoor temperature', 'access.indoor', 'access.indoor', 'still no indoor temperature']);
});

test('a warning 1.9.0 left behind is cleared once, and one that still applies stays', async (ctx) => {
    home(ctx, {});
    const left = heating({}, {});
    await left.device.clearLeftWarning();
    await left.device.clearLeftWarning();
    assert.deepEqual(left.shown, [null]);
    for (const noted of [{indoorWarning: true}, {autopilotFeedWarning: true}, {lostAccess: ['indoor']}]) {
        const real = heating({}, noted);
        await real.device.clearLeftWarning();
        assert.deepEqual(real.shown, [], JSON.stringify(noted));
    }
});

test('analytics tells each loss once, over restarts and while Homey does not answer, and when it is over', async (ctx) => {
    const answers = home(ctx, {hall: 'refused', yard: 'refused'});
    let stored: Record<string, any> = indoor;
    const restart = async (refused?: boolean) => {
        forgetReadings();
        const {device, events, store} = heating(outdoor, stored);
        device.surplusService = {refused};
        await device.checkAccess();
        await device.checkAccess();
        stored = Object.fromEntries(store);
        return events;
    };
    assert.deepEqual(await restart(true), ['Lost Device Access: heating indoor', 'Lost Device Access: heating outdoor', 'Lost Device Access: heating meter']);
    assert.deepEqual(await restart(undefined), [], 'the meter not looked for yet');
    answers.hall = answers.yard = 'silent';
    assert.deepEqual(await restart(undefined), [], 'no answer is no news');
    answers.hall = answers.yard = 'there';
    assert.deepEqual(await restart(false), ['Restored Device Access: heating indoor', 'Restored Device Access: heating outdoor', 'Restored Device Access: heating meter']);
    assert.deepEqual(await restart(false), []);
});
