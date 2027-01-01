import {test, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {Gateway, useGatewayForTests} from '../lib/gateway';

const loader = Module as any;
const originalLoad = loader._load;
let DeviceClass: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        return id === 'homey' ? {Device: class {}, Driver: class {}} : originalLoad.call(this, id, ...args);
    };
    DeviceClass = require('../lib/device').NibePumpDevice;
} finally { loader._load = originalLoad; }

const now = Date.parse('2026-12-16T10:00:00Z');
const ref = (deviceId: string) => ({deviceId, capabilityId: 'measure_temperature'});
afterEach(() => useGatewayForTests(undefined));

function setup(read: (id: string) => Promise<{t: string; v: number | null}[]>) {
    const device = new DeviceClass();
    const sensors = [ref('a')];
    const resolutions: string[] = [];
    let timeout: () => void;
    Object.assign(device, {
        homey: {clock: {getTimezone: () => 'Europe/Stockholm'}, setTimeout: (fn: () => void) => { timeout = fn; }},
        getStoreValue: (key: string) => key === 'indoorSensors' ? {sensors, state: 'read'} : undefined,
    });
    const api = {
        devices: {getDevices: async () => ({a: {zone: 'hall'}, b: {name: 'Kitchen'}})},
        zones: {getZones: async () => ({hall: {name: 'Hall'}})},
        insights: {getLogEntries: async ({resolution, id}: {resolution: string; id: string}) => {
            resolutions.push(resolution);
            return {values: await read(id)};
        }},
    };
    useGatewayForTests(new Gateway({createClient: async () => api, now: () => now, sleep: async () => {}, log: () => {}}));
    return {sensors, resolutions, expire: () => timeout(), month: (month = '2026-12') => device.monthFindings(month, now)};
}

test('a slow room log keeps loading and the next month request reuses the result', async () => {
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const t = '2026-12-14T12:00:00Z';
    const f = setup(async () => { await wait; return [{t, v: 20.3}]; });
    const first = f.month();
    f.expire();
    assert.equal((await first).coolestRoomStatus, 'loading');
    finish();
    const result = await f.month();
    assert.equal(result.coolestRoomStatus, 'ready');
    assert.deepEqual(result.coolestRoom, {name: 'Hall', c: 20.3, at: Date.parse(t)});
    assert.deepEqual(f.resolutions, ['last31Days']);
});

test('a previous month beyond 31 days uses longer logs and respects both local month boundaries', async () => {
    const t = '2026-10-31T23:00:00Z';
    const f = setup(async () => [
        {t: '2026-10-31T22:59:59Z', v: 15}, {t, v: 19.7},
        {t: '2026-11-07T12:00:00Z', v: null}, {t: '2026-11-30T23:00:00Z', v: 14},
    ]);
    const result = await f.month('2026-11');
    assert.deepEqual(result.coolestRoom, {name: 'Hall', c: 19.7, at: Date.parse(t)});
    assert.deepEqual(f.resolutions, ['last3Months']);
});

test('only an empty selection means no sensors, and changing the selection bypasses cached logs', async () => {
    const f = setup(async (id) => {
        if (id.includes(':a:')) throw new Error('log unavailable');
        return [{t: '2026-12-12T12:00:00Z', v: 21}];
    });
    f.sensors.length = 0;
    assert.equal((await f.month()).coolestRoomStatus, 'no_sensors');
    assert.deepEqual(f.resolutions, []);
    f.sensors.push(ref('a'));
    assert.equal((await f.month()).coolestRoomStatus, 'unavailable');
    f.sensors[0] = ref('b');
    assert.equal((await f.month()).coolestRoom.name, 'Kitchen');
    f.sensors.length = 0;
    assert.equal((await f.month()).coolestRoomStatus, 'no_sensors');
});
