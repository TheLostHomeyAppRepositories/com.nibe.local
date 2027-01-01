import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const APP = 'homey:app:com.nibe.local:nibe_s';

/** Real devices of one pump on a stand-in SDK, which gives their ids unless `sdkId` is false. */
function pump(roles: Record<string, string[]>, sdkId = true) {
    const loader = Module as any, original = loader._load;
    let NibePumpDevice: any;
    try {
        loader._load = function (id: string, ...args: any[]) {
            return id === 'homey' ? {Device: class {}, Driver: class {}} : original.call(this, id, ...args);
        };
        NibePumpDevice = require('../lib/device').NibePumpDevice;
    } finally { loader._load = original; }
    const devices: any[] = Object.entries(roles).map(([role, capabilities]) => {
        const store = new Map<string, any>();
        return Object.assign(new NibePumpDevice(), {role, homey: {manifest: {id: 'com.nibe.local'}},
            ...(sdkId ? {getId: () => `id-${role}`} : {}),
            getData: () => ({id: `pump#${role}`, role}), getSettings: () => ({address: 'pump'}), getCapabilities: () => capabilities,
            getStoreValue: (key: string) => store.get(key), setStoreValue: async (key: string, value: unknown) => { store.set(key, value); }});
    });
    for (const device of devices) device.driver = {getDevices: () => devices};
    return devices;
}

test('a device knows its Homey id without asking for the home\'s devices', async () => {
    const [heating] = pump({heating: ['measure_temperature'], main: ['measure_temperature.i1_outside']});
    const refused = {devices: {getDevices: async () => { throw new Error('asked for the list'); }}};
    assert.equal(await heating.homeyDeviceId(refused), 'id-heating');
    assert.deepEqual(await heating.pumpDevicesById(refused), {
        'id-heating': {capabilities: ['measure_temperature']}, 'id-main': {capabilities: ['measure_temperature.i1_outside']},
    });
});

test('where the SDK gives no id, the list is asked once and the id kept', async () => {
    const [heating] = pump({heating: []}, false);
    let asked = 0;
    const api = {devices: {getDevices: async () => { asked++; return {found: {driverId: APP, data: {id: 'pump#heating'}}}; }}};
    assert.equal(await heating.homeyDeviceId(api), 'found');
    assert.equal(await heating.homeyDeviceId(api), 'found');
    assert.equal(asked, 1);
});

test('a device hidden from the app, with no id from the SDK, is left out', async () => {
    const [heating] = pump({heating: []}, false);
    assert.deepEqual(await heating.pumpDevicesById({devices: {getDevices: async () => ({})}}), {});
});
