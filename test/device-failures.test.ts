/// <reference lib="es2021.weakref" />
import {test, TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {deviceClass} from '../dev/qualification/homey';
import {sProfile} from '../drivers/nibe_s/profile';
import {existingConnection} from '../lib/connection';
import {sensorInventory} from '../lib/indoor-sensors';
import {tcpRuntime} from '../lib/pump-runtime';
import {withPump} from '../lib/pairing-pump';
import {observePoll} from '../lib/pump-observation';
import {heatingObservation} from '../lib/autopilot/observations';
import {pairingAnswers} from '../lib/autopilot/pairing-answers';
import {ManualClock} from './fixtures/pump-session';

const Device = deviceClass(path.resolve(__dirname, '..'));
const host = 'lifecycle.invalid';
const room = (id: string) => ({deviceId: id, capabilityId: 'measure_temperature'});

// Only the SDK and the TCP peer are simulated. Keep the actual device lifecycle,
// selection store calls, polling, command queue, BT50 confirmation and retry timers.
function house(t: TestContext) {
    const clock = new ManualClock();
    const writes: number[][] = [];
    const errors: string[] = [];
    const alerts: string[] = [];
    const temperatures = new Map<string, number | null>([['a', 20], ['b', 22]]);
    const store: Record<string, any> = {
        selection: {groups: {heating: true}, overrides: {measure_temperature: true},
            addresses: {measure_temperature: 26, target_temperature: 2507}},
        indoorNativeAddress: 111,
        indoorSensors: {state: 'active', sensors: [room('a'), room('b')]}
    };
    const settings = {address: host, pollInterval: 15, analyticsConsent: false};
    const values = new Map<string, unknown>();
    const options = new Map<string, unknown>();
    const devices = new Set<any>();
    let deviceClassName = 'other';
    let links = 0;
    let drop!: () => void;
    let effective = 190;
    const pump = {externalBt50: 1};
    const original = {...tcpRuntime};
    tcpRuntime.clock = clock;
    tcpRuntime.createLink = (address, _transport, _timeout, listener) => {
        assert.equal(address, host);
        const read = async (register: number, count: number) => {
            const value = register === 26 ? effective : register === 5986 ? pump.externalBt50 : register === 1028 ? 10 : 0;
            return [value, 0].slice(0, count);
        };
        return {
            connect() { links++; drop = () => this.destroy(); listener.connected(); },
            destroy() { links--; listener.closed(); },
            readInputRegisters: read, readHoldingRegisters: read,
            async writeSingleRegister(address, raw) {
                writes.push([address, raw]);
                if (address === 5987) effective = raw;
            },
            async writeMultipleRegisters() { throw new Error('Unexpected multi-word write'); }
        };
    };
    t.after(async () => {
        try {
            for (const d of devices) await d.onUninit();
            existingConnection(host)?.shutdown();
        } finally { Object.assign(tcpRuntime, original); }
    });

    const driver = {getDevices: () => [...devices]};
    async function boot() {
        const listeners = new Map<string, (value: unknown) => Promise<void>>();
        const d = Object.assign(new Device(), {
            // Simulate Homey's background services independently from the real
            // indoor feed, command queue, pump polling and lifecycle under test.
            startAutopilotHistory: async () => {},
            profile: sProfile, driver, listeners,
            getData: () => ({role: 'heating', id: host + '#heating'}), getName: () => 'Heating',
            getStoreValue: (key: string) => structuredClone(store[key]),
            setStoreValue: async (key: string, value: unknown) => { store[key] = structuredClone(value); },
            unsetStoreValue: async (key: string) => { delete store[key]; },
            getSettings: () => ({...settings}), setSettings: async (patch: object) => Object.assign(settings, patch),
            getClass: () => deviceClassName, setClass: async (name: string) => { deviceClassName = name; },
            hasCapability: (key: string) => values.has(key), getCapabilities: () => [...values.keys()],
            addCapability: async (key: string) => { values.set(key, null); },
            removeCapability: async (key: string) => { values.delete(key); options.delete(key); },
            getCapabilityOptions: (key: string) => options.get(key),
            setCapabilityOptions: async (key: string, value: unknown) => { options.set(key, value); },
            getCapabilityValue: (key: string) => values.get(key),
            setCapabilityValue: async (key: string, value: unknown) => { values.set(key, value); },
            registerCapabilityListener(key: string, handler: (value: unknown) => Promise<void>) {
                assert.ok(!listeners.has(key), 'duplicate listener ' + key);
                listeners.set(key, handler);
            },
            log() {}, error(...args: unknown[]) { errors.push(args.join(' ')); },
            async setAvailable() {}, async setUnavailable() {}, async setEnergy() {},
            async setWarning() {}, async unsetWarning() {},
            homey: {
                setTimeout: (callback: () => void, ms: number) => clock.after(ms, callback),
                clearTimeout: (cancel: () => void) => cancel(),
                settings: {get: () => false, set() {}, unset() {}}, drivers: {getDrivers: () => ({driver})},
                i18n: {getLanguage: () => 'en'}, __: (key: string) => key,
                clock: {getTimezone: () => 'Europe/Stockholm'},
                flow: {getDeviceTriggerCard: () => ({trigger: async () => {}})},
                notifications: {createNotification: async ({excerpt}: {excerpt: string}) => { alerts.push(excerpt); }}
            },
            // A long-unchanged temperature is still valid when Homey reports it available.
            readIndoorSensors: async () => sensorInventory(Object.fromEntries([...temperatures].map(([id, value]) =>
                [id, {id, available: value !== null, capabilitiesObj: {measure_temperature: {
                    value: value ?? 22, lastUpdated: '2021-01-01T00:00:00Z'
                }}}])), {})
        });
        d.feed.clock = clock;
        devices.add(d);
        await d.onInit();
        assert.equal(links, 1);
        assert.equal(existingConnection(host), d.connection);
        return d;
    }
    async function stop(d: any) {
        const connection = d.connection;
        await d.onUninit();
        devices.delete(d);
        await tick();
        assert.equal(connection.subscribers.size, 0);
        assert.equal(connection.commandPending(), false);
        assert.equal(existingConnection(host), undefined);
        assert.equal(links, 0);
        assert.equal(clock.tasks.size, 0);
    }
    return {pump, boot, stop, drop: () => drop(), clock, store, temperatures, writes, alerts, errors, values, options};
}

test('restarting Heating resumes one active feed and releases the session on every stop', async t => {
    const h = house(t);
    let listenerNames: string[] | undefined;
    for (let i = 0; i < 24; i++) {
        const d = await h.boot();
        const names = [...d.listeners.keys()].sort();
        assert.ok(names.length);
        listenerNames ??= names;
        assert.deepEqual(names, listenerNames);
        await h.clock.step(30_750);
        assert.equal(d.feed.status.state, 'active');
        assert.equal(h.writes.length, i + 1);
        assert.deepEqual(h.writes[i], [5987, 210]);
        await h.stop(d);
        await h.clock.step(60_000);
        assert.equal(h.writes.length, i + 1);
    }
    assert.deepEqual(h.errors, []);
});

test('missing or unavailable rooms suspend the entire average, alert once and recover', async t => {
    const h = house(t);
    const d = await h.boot();
    await h.clock.step(30_750);
    h.temperatures.delete('b');
    await h.clock.step(30_000);
    assert.equal(d.feed.status.state, 'error');
    h.temperatures.set('b', null);
    await h.clock.step(270_000);
    assert.equal(h.alerts.length, 0);
    await h.clock.step(90_000);
    assert.equal(h.alerts.length, 1);
    assert.deepEqual(h.writes, [[5987, 210]]);
    h.temperatures.set('b', 24);
    await h.clock.step(30_750);
    assert.equal(d.feed.status.state, 'active');
    assert.deepEqual(h.writes, [[5987, 210], [5987, 220]]);
    assert.deepEqual(h.errors, []);
    await h.stop(d);
});

test('Repair reports a failed option update and retries the saved choice', async t => {
    const h = house(t);
    const d = await h.boot();
    const key = 'target_temperature';
    const expected = h.options.get(key);
    assert.ok(expected);
    h.options.delete(key);
    const update = d.setCapabilityOptions;
    d.setCapabilityOptions = async () => { throw new Error('Homey options unavailable'); };
    await assert.rejects(d.applySelection(h.store.selection), /target_temperature/);
    assert.equal(h.options.has(key), false);
    d.setCapabilityOptions = update;
    await d.applySelection(h.store.selection);
    assert.deepEqual(h.options.get(key), expected);
    await h.stop(d);
});

test('a failed Repair store write leaves the old zone and capabilities intact', async t => {
    const h = house(t);
    const d = await h.boot();
    const before = structuredClone(h.store.selection);
    const keys = [...h.values.keys()];
    const change = {...before, addresses: {...before.addresses, target_temperature: 2505}};
    const save = d.setStoreValue;
    d.setStoreValue = async () => { throw new Error('Storage unavailable'); };
    await assert.rejects(d.applySelection(change), /Storage unavailable/);
    assert.deepEqual(h.store.selection, before);
    assert.deepEqual([...h.values.keys()], keys);
    d.setStoreValue = save;
    await d.applySelection(change);
    assert.deepEqual(h.store.selection, change);
    await h.stop(d);
    const restarted = await h.boot();
    assert.equal(restarted.wantedRegisters().find((r: any) => r.name === 'target_temperature').address, 2505);
    await h.stop(restarted);
});

test('restart completes a partially applied Repair without changing the saved feed', async t => {
    const h = house(t);
    const d = await h.boot();
    const selection = structuredClone(h.store.selection);
    const before = [...h.values.keys()].sort();
    await d.applySelection({...selection, overrides: {...selection.overrides, target_temperature: false}});
    assert.ok(!h.values.has('target_temperature'));
    const add = d.addCapability;
    d.addCapability = async (name: string) => {
        if (name === 'target_temperature') throw new Error('Homey unavailable');
        await add(name);
    };
    await assert.rejects(d.applySelection(selection), /target_temperature/);
    assert.deepEqual(h.store.selection, selection);
    assert.ok(!h.values.has('target_temperature'));
    await h.stop(d);
    const restarted = await h.boot();
    assert.deepEqual([...h.values.keys()].sort(), before);
    await h.clock.step(30_750);
    assert.deepEqual(h.writes, [[5987, 210]]);
    await h.stop(restarted);
});

test('stopping after a BT50 write abandons confirmation and the new instance resumes once', async t => {
    const h = house(t);
    const d = await h.boot();
    await h.clock.step(30_000);
    assert.equal(d.feed.busy, true);
    assert.equal(h.writes.length, 1);
    const stopping = h.stop(d);
    await h.clock.step(750);
    await stopping;
    assert.notEqual(d.feed.status.state, 'active');
    assert.equal(h.store.indoorSensors.state, 'active');
    const restarted = await h.boot();
    await h.clock.step(30_750);
    assert.deepEqual(h.writes, [[5987, 210], [5987, 210]]);
    assert.equal(restarted.feed.status.state, 'active');
    await h.stop(restarted);
});

test('an active feed retries a failed temperature capability installation after the store succeeds', async t => {
    const h = house(t);
    h.store.selection.overrides.measure_temperature = false;
    h.store.selection.addresses.measure_temperature = 111;
    const d = await h.boot();
    const add = d.addCapability;
    d.addCapability = async (name: string) => {
        if (name === 'measure_temperature') throw new Error('Homey unavailable');
        await add(name);
    };
    await h.clock.step(30_750);
    assert.equal(h.store.selection.addresses.measure_temperature, 26);
    assert.equal(d.feed.status.state, 'error');
    assert.ok(!h.values.has('measure_temperature'));
    d.addCapability = add;
    const update = d.setCapabilityOptions;
    d.setStoreValue = async () => { throw new Error('Retry must not rewrite the selection'); };
    d.setCapabilityOptions = async () => { throw new Error('Options still unavailable'); };
    await h.clock.step(30_750);
    assert.equal(d.feed.status.state, 'error');
    assert.ok(h.values.has('measure_temperature'));
    assert.ok(!h.options.has('measure_temperature'));
    d.setCapabilityOptions = update;
    await h.clock.step(30_750);
    assert.ok(h.options.has('measure_temperature'));
    assert.equal(d.feed.status.state, 'active');
    assert.ok(h.values.has('measure_temperature'));
    await h.stop(d);
});

test('a disconnect before BT50 confirmation preserves ownership until fresh sensor data is sent', async t => {
    const h = house(t);
    const d = await h.boot();
    await h.clock.step(30_000);
    assert.deepEqual(h.writes, [[5987, 210]]);
    h.drop();
    await h.clock.step(750);
    assert.equal(d.feed.status.state, 'error');
    await assert.rejects(d.writeRegister(sProfile.registerByName['external_temperature.h5987_bt50'], 25, 'flow'),
        /automatic indoor sensor/);
    h.temperatures.set('a', 24);
    await h.clock.step(30_750);
    assert.equal(d.feed.status.state, 'active');
    assert.deepEqual(h.writes, [[5987, 210], [5987, 230]]);
    assert.equal(d.feed.status.measured, 23);
    await h.stop(d);
});

// Run with --expose-gc for the longer heap check. The timer, link and subscriber
// assertions also run in normal CI without depending on garbage collection.
test('retired Heating devices and capability listeners can be collected after repeated restarts', async t => {
    const h = house(t);
    const retained: WeakRef<object>[] = [];
    async function cycle() {
        const d = await h.boot();
        retained.push(new WeakRef(d), new WeakRef(d.connection),
            ...[...d.listeners.values()].map(callback => new WeakRef(callback)));
        await h.clock.step(200);
        await h.stop(d);
    }
    const heap: number[] = [];
    for (let batch = 0; batch < (global.gc ? 6 : 1); batch++) {
        const prior = retained.length;
        for (let i = 0; i < 40; i++) await cycle();
        await tick();
        if (global.gc) {
            global.gc();
            await tick();
            global.gc();
            // V8 can keep recent frames alive through a GC. Check previous
            // batches after another 40 full lifecycles have replaced those frames.
            const live = retained.slice(0, prior).filter(ref => ref.deref()).length;
            t.diagnostic('Retained from previous batches: ' + live + ' of ' + prior);
            assert.equal(live, 0);
            heap.push(process.memoryUsage().heapUsed);
        }
    }
    if (heap.length) {
        t.diagnostic('Heap after each 40 restarts in bytes: ' + heap.join(', '));
        assert.ok(heap[heap.length - 1] - heap[0] < 8 * 1024 * 1024);
    }
    assert.deepEqual(h.errors, []);
});

for (const operation of ['addCapability', 'removeCapability', 'setCapabilityOptions', 'discardPendingIndoor']) {
    test(`Repair stays exclusive through ${operation} and allows a fresh retry`, async t => {
        const h = house(t);
        const d = await h.boot();
        const key = 'target_temperature';
        const keep = structuredClone(h.store.selection);
        const drop = {...keep, overrides: {...keep.overrides, [key]: false}};
        if (operation === 'addCapability') await d.applySelection(drop);
        if (operation === 'setCapabilityOptions') h.options.delete(key);
        const discard = operation === 'discardPendingIndoor';
        if (discard) h.store.indoorSensors.state = 'pending';
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const original = d[operation].bind(d);
        let blocked = false;
        d[operation] = async (...args: any[]) => {
            if (discard || args[0] === key) {
                blocked = true;
                await gate;
            }
            return original(...args);
        };
        const first = d.applySelection(operation === 'removeCapability' ? drop : keep, discard);
        await tick();
        try {
            assert.ok(blocked);
            await assert.rejects(d.applySelection(keep), /review_again/);
        } finally {
            release();
            await first;
        }
        assert.equal(d.savingSelection, false);
        if (discard) assert.equal(h.store.indoorSensors, undefined);
        await d.applySelection(keep);
        assert.ok(h.values.has(key));
        assert.deepEqual(h.store.selection, keep);
        await h.stop(d);
    });
}

test('AP reads the Homey average and only maintains BT50 while the pump requests it', async t => {
    const h = house(t);
    h.store.indoorSensors.state = 'read';
    h.store.selection.addresses.measure_temperature = 111;
    h.pump.externalBt50 = 0;
    const d = await h.boot();
    await h.clock.step(1000);
    assert.equal(d.feed.indoorNow, 21);
    assert.equal(h.values.get('measure_temperature'), 21);
    assert.deepEqual(h.writes, []);
    h.pump.externalBt50 = 1;
    h.temperatures.set('b', 24);
    await h.clock.step(60_000);
    assert.deepEqual(h.writes, [[5987, 220]]);
    assert.equal(d.feed.status.state, 'read');
    assert.equal(h.store.selection.addresses.measure_temperature, 111);
    await d.setValue(sProfile.registerByName.measure_temperature, 16);
    assert.equal(h.values.get('measure_temperature'), 22);
    await assert.rejects(d.writeRegister(sProfile.registerByName['external_temperature.h5987_bt50'], 25, 'flow'),
        /automatic indoor sensor/);
    h.pump.externalBt50 = 0;
    await h.clock.step(60_000);
    assert.equal(h.writes.length, 1);
    await h.stop(d);
    assert.equal(d.feed.indoorNow, undefined);
    h.pump.externalBt50 = 1;
    await h.boot();
    await h.clock.step(61_000);
    assert.deepEqual(h.writes, [[5987, 220], [5987, 220], [5987, 220]]);
});

test('AP expires a missing room average after ten minutes and never resends stale values', async t => {
    const h = house(t);
    h.store.indoorSensors.state = 'read';
    const d = await h.boot();
    await h.clock.step(1000);
    h.temperatures.delete('b');
    await h.clock.step(599_999);
    assert.equal(d.feed.indoorNow, 21);
    await h.clock.step(1);
    assert.equal(d.feed.indoorNow, undefined);
    assert.deepEqual(h.writes, [[5987, 210]]);
    assert.equal(h.alerts.length, 1);
    h.temperatures.set('b', 26);
    await h.clock.step(60_000);
    assert.equal(d.feed.indoorNow, 23);
    assert.deepEqual(h.writes, [[5987, 210], [5987, 230]]);
});

test('stopping AP with a queued BT50 update invalidates it before dispatch', async t => {
    const h = house(t);
    h.store.indoorSensors.state = 'read';
    const d = await h.boot();
    await h.clock.step(500);
    let release!: () => void;
    const blocker = d.connection.runCommand(() => new Promise<void>(resolve => { release = resolve; }));
    await h.clock.step(500);
    assert.equal(d.indoorBusy(), true);
    const stopping = d.feed.stop();
    release();
    await Promise.all([blocker, stopping]);
    await h.clock.step(120_000);
    assert.deepEqual(h.writes, []);
});

test('a tile failure cannot interrupt BT50 and an unknown BT50 setting cannot authorise a write', async t => {
    const h = house(t);
    h.store.indoorSensors.state = 'read';
    const d = await h.boot();
    const update = d.setCapabilityValue;
    d.setCapabilityValue = async (name: string, value: unknown) => {
        if (name === 'measure_temperature') throw new Error('Tile unavailable');
        return update(name, value);
    };
    await h.clock.step(1000);
    assert.deepEqual(h.writes, [[5987, 210]]);
    assert.equal(d.feed.status.state, 'error');
    d.setCapabilityValue = update;
    h.pump.externalBt50 = 0x8000;
    h.temperatures.set('b', 26);
    await h.clock.step(60_000);
    assert.equal(h.values.get('measure_temperature'), 23);
    assert.equal(d.feed.status.state, 'error');
    assert.equal(h.writes.length, 1);
    h.pump.externalBt50 = 1;
    await h.clock.step(60_000);
    assert.deepEqual(h.writes, [[5987, 210], [5987, 230]]);
    assert.equal(d.feed.status.state, 'read');
});

test('returning to the pump sensor cancels AP refresh and releases the mailbox', async t => {
    const h = house(t);
    h.store.indoorSensors.state = 'read';
    const d = await h.boot();
    await h.clock.step(1000);
    await assert.rejects(d.deactivateIndoor(), /disable external BT50/);
    assert.equal(d.feed.indoorNow, 21);
    h.pump.externalBt50 = 0;
    await d.deactivateIndoor();
    assert.equal(h.store.indoorSensors, undefined);
    assert.equal(d.feed.indoorNow, undefined);
    assert.equal(d.feed.manualAllowed(d.feed.version), true);
    assert.equal(h.store.selection.addresses.measure_temperature, 111);
    await h.clock.step(120_000);
    assert.deepEqual(h.writes, [[5987, 210]]);
});

test('AP observes one accepted poll and leaves gaps in indoor, power and priority data', () => {
    const {numeric, priority, immersion} = sProfile.autopilotHistory!;
    const sample = (pairs: [string,number][], read: boolean, indoorNow?: number) => {
        const poll = observePoll({generation: 1, configuration: 1, sequence: 2, completedAt: 50, priority: priority.heating},
            pairs.map(([name]) => sProfile.registerByName[name]), new Map(pairs), pairs.map(() => 45));
        return heatingObservation(sProfile, poll, {readsForAutopilot: read, indoorNow}).sample;
    };
    const accepted: [string,number][] = [[numeric.ti!, 207], [priority.register, priority.hotwater], [immersion, 0]];
    const s = sample(accepted, false);
    assert.equal(s.ti, 20.7);
    assert.equal(s.heat, false);
    assert.equal(s.dhw, true);
    assert.equal(s.aux, false);
    assert.equal(sample(accepted, true, 22.3).ti, 22.3);
    assert.equal(sample(accepted, true).ti, undefined);
    const gap = sample([], false);
    for (const value of [gap.dhw, gap.heat, gap.aux, gap.pw, gap.ti]) assert.equal(value, undefined);
});

test('pairing stores only verified AP answers and never accepts an injected verification flag', () => {
    const draft = {mode: 'autopilot', range: 'balanced', verified: true, smartMode: 'autopilot', pumpId: 'old'};
    assert.throws(() => pairingAnswers('heating', draft, false), /Verify/);
    assert.throws(() => pairingAnswers('hotwater', {mode: 'test'}, true), /Invalid/);
    assert.deepEqual(pairingAnswers('heating', draft, true), {
        pairedSmartMode: {mode: 'autopilot', range: 'balanced', verified: true, expensive: undefined, curve: undefined}});
    const saved = (expensive: unknown) => (pairingAnswers('heating', {...draft, range: 'save', expensive}, true) as any).pairedSmartMode.expensive;
    assert.deepEqual(saved({limit: 2.5, target: 20, other: 1}), {limit: 2.5, target: 20});
    assert.equal(saved({limit: 'x', target: 5}), undefined);
});

test('BT1 follows the shared command queue and loses authority while a write is waiting', async t => {
    const h = house(t);
    delete h.store.indoorSensors;
    const d = await h.boot();
    await h.clock.step(16_000);
    h.store.smartMode = 'autopilot';
    d.heatingFeed = {running: true, stop: async () => {}};
    await d.writeBt1(4.5, 'feed');
    assert.deepEqual(h.writes, [[5217,45]]);
    await assert.rejects(d.writeRegister(sProfile.registerByName[sProfile.autopilotFeed!.bt1], 6), /managed/);
    let release!: () => void;
    const held = d.connection.runCommand(() => new Promise<void>(resolve => { release = resolve; }));
    const queued = d.writeBt1(7, 'feed');
    const pairing = withPump(sProfile, host, sProfile.transport, pump => pump.read(sProfile.autopilotFeed!.outdoor));
    d.heatingFeed.running = false;
    release();
    await held;
    await assert.rejects(queued, /superseded|changed|cancel|valid/i);
    assert.equal(await pairing, 0);
    assert.deepEqual(h.writes, [[5217,45]]);
    await d.writeBt1(2.5, 'handback');
    assert.deepEqual(h.writes, [[5217,45],[5217,25]]);
    d.heatingFeed = null;
    await h.stop(d);
});
