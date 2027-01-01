/** The Hot water device taking over and giving back the pump's hot water settings, through the real
 *  writeRegister/readRegister and the S-series register encode/decode. Only the wire is faked: a
 *  holding-register map that can clamp, refuse or stop answering. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {observePoll} from '../lib/pump-observation';
import {CommandQueue} from '../lib/pump-command';
import {sProfile} from '../drivers/nibe_s/profile';
import {MAX_FAILURES} from '../lib/autopilot/hotwater-takeover';
import {MIN_HORIZON} from '../lib/autopilot/hotwater-plan';
import {HotwaterAutopilot, LEGIONELLA_STATE_KEY} from '../lib/autopilot/hotwater-controller';
import {slotOf} from '../lib/autopilot/prices';
import {createSocket} from 'node:dgram';
import {once} from 'node:events';
import {startDevSyslog, SYSLOG_SETTING} from '../lib/dev-syslog';
import {useGatewayForTests} from '../lib/gateway';

const loader = Module as any;
const originalLoad = loader._load;
class HomeyBase {}
let DeviceClass: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        return id === 'homey' ? {Device: HomeyBase, Driver: HomeyBase} : originalLoad.call(this, id, ...args);
    };
    DeviceClass = require('../lib/device').NibePumpDevice;
} finally {
    loader._load = originalLoad;
}

const DEMAND = 56, START = 60, STOP = 64, LARGE_START = 58, LARGE_STOP = 62, PERIODIC = 65, INTERVAL = 66, PERIODIC_STOP = 61;

/** A pump whose holding registers hold raw values. */
function pump(raw: Record<number, number>) {
    const holding = new Map(Object.entries(raw).map(([a, v]) => [Number(a), v]));
    const queue = new CommandQueue();
    const wire = {
        sessionGeneration: () => 1,
        runCommand: queue.submit.bind(queue),
        waitForReadback: async () => {},
        reachable: true,
        clamp: {} as Record<number, (raw: number) => number>,
        refuse: new Set<number>(),
        writes: [] as [number, number][],
        holding,
        /** Addresses the pump answers with exception 2, as a model without the setting does. */
        missing: new Set<number>(),
        lacks: (name: string) => wire.missing.has(sProfile.registerByName[name].address),
        readRegisterRaw: async (reg: any) => wire.reachable ? holding.get(reg.address) : undefined,
        writeRegisterValue: async (reg: any, value: number) => {
            if (!wire.reachable || wire.refuse.has(reg.address)) throw new Error('Modbus exception 2');
            wire.writes.push([reg.address, value]);
            holding.set(reg.address, wire.clamp[reg.address] ? wire.clamp[reg.address](value) : value);
            // As the pump does for Large: a start stays 3 K under its stop.
            if (holding.has(START) && holding.has(STOP)) holding.set(START, Math.min(holding.get(START)!, holding.get(STOP)! - 30));
        },
    };
    return wire;
}

function device(wire: ReturnType<typeof pump>, mode: string, stored: Record<string, any> = {}) {
    const d = new DeviceClass();
    const store = new Map<string, any>([['smartMode', mode], ...Object.entries(stored)]);
    const timers: number[] = [];
    const warnings: (string | undefined)[] = [];
    const notes: string[] = [];
    const errors: string[] = [];
    Object.assign(d, {
        profile: {...sProfile, writeReadbackIntervalMs: 1}, role: 'hotwater', connection: wire,
        hasCapability: () => false, getCapabilityValue: () => undefined, setCapabilityValue: async () => {},
        getStoreValue: (k: string) => store.get(k), setStoreValue: async (k: string, v: any) => { store.set(k, v); },
        unsetStoreValue: async (k: string) => { store.delete(k); },
        getSettings: () => ({address: 'pump'}), setSettings: async () => {},
        setWarning: async (text: string) => { warnings.push(text); }, unsetWarning: async () => { warnings.push(undefined); },
        getData: () => ({id: 'pump#hotwater'}), driver: {getDevices: () => [d]},
        log: () => {}, error: (...args: any[]) => { errors.push(args.join(' ')); },
        homey: {__: (k: string, tokens?: any) => tokens ? `${k} ${JSON.stringify(tokens)}` : k, i18n: {getLanguage: () => 'en'},
            setTimeout: (_fn: any, ms: number) => { timers.push(ms); return timers.length; }, clearTimeout: () => {},
            notifications: {createNotification: async (n: any) => { notes.push(n.excerpt); }}},
    });
    return {d, store, timers, warnings, notes, errors, sync: () => d.ownership.syncHotwaterTakeover(() => true)};
}

const OWNER = {[DEMAND]: 1, [START]: 420, [STOP]: 480, [PERIODIC]: 1, [LARGE_START]: 420, [LARGE_STOP]: 580, [INTERVAL]: 14, [PERIODIC_STOP]: 600,
    843: 0, 846: 0, 195: 1, 697: 0, 8: 440, 9: 380};

test('first live step cannot suppress native charging until valid prices, model and readings arrive', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    const d = f.d;
    d.homey.settings = {set: () => {}, get: () => undefined};
    d.homey.clock = {getTimezone: () => 'UTC'};
    d.solarSurplus = () => ({draw: () => {}});
    d.solarAllowed = () => false;
    const charges = [{at: 1, minutes: 60, kwh: 2}];
    f.store.set('autopilotRoundCharges', {charges});
    let savedRun: any;
    d.round = () => ({preheat: (_slot: number, saved: any) => { savedRun = saved; return undefined; }});
    d.tankConfig = () => ({litres: 176, inletC: 10});
    const spec = sProfile.autopilotHotwater!;
    const caps = new Map<string, number | null>([[spec.tank.top, 44], [spec.tank.charge!, 38],
        [spec.power, 0], [spec.tank.litres, null]]);
    d.hasCapability = (k: string) => caps.has(k);
    d.getCapabilityValue = (k: string) => caps.get(k);
    // Exercise the real startup wiring, without background jobs, notifications or file writes.
    const start = HotwaterAutopilot.prototype.start;
    try {
        HotwaterAutopilot.prototype.start = async () => {};
        await d.syncHotwaterAutopilot();
    } finally { HotwaterAutopilot.prototype.start = start; }
    const ap = d.hotwaterAutopilot;
    const skipped: string[] = [];
    ap.writeLine = (line: any) => skipped.push(line.skip);
    await ap.step();
    ap.model = {loss: {base: 0.03, perKwh: 0.01, samples: 30},
        charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50},
        profiles: {any: {days: 10, hours: Array(24).fill(0), p80: Array(24).fill(0), daily: 0, dailyP80: 0}}, days: 10, away: []};
    await ap.step();
    caps.set(spec.tank.litres, 90);
    const slot = slotOf(Date.now());
    for (let k = 0; k < MIN_HORIZON - 1; k++) ap.prices.set(slot + k, {price: 1});
    await ap.step();
    ap.prices.set(slot + MIN_HORIZON - 1, {price: NaN});
    await ap.step();
    ap.prices.set(slot + MIN_HORIZON - 1, {price: 1});
    caps.set(spec.power, 1200);
    await ap.step();
    caps.set(spec.power, 0);
    wire.reachable = false;
    await ap.step();
    assert.deepEqual(skipped, ['no model', 'no reading', 'no prices', 'no prices', 'pump busy', 'waiting for pump control']);
    assert.deepEqual(wire.writes, []);
    assert.deepEqual(savedRun, charges, 'the run planned before the start is known before the first plan');
    assert.equal(f.store.has('hotwaterOwnerSettings'), false);
    wire.reachable = true;
    // End the test at the first normal step after the handover.
    ap.watchDay = () => { throw new Error('control ready'); };
    await assert.rejects(ap.step(), /control ready/);
    assert.deepEqual(wire.writes, [[DEMAND, 0], [START, 50], [PERIODIC, 0], [STOP, 80]]);

    // Check the real hooks again between the target and the start command.
    await ap.hooks.write('stop', 55);
    for (const [address, value] of [[195, 0], [697, 2], [DEMAND, 4], [START, 300], [8, undefined]] as const) {
        const previous = wire.holding.get(address)!;
        if (value === undefined) wire.holding.delete(address);
        else wire.holding.set(address, value);
        await assert.rejects(ap.hooks.write('more', true), /control/);
        // More hot water already on is what an extension adds to, so only that one goes through.
        if (address !== 697) await assert.rejects(ap.hooks.write('boost', 3), /control/);
        wire.holding.set(address, previous);
    }
    assert.deepEqual(wire.writes.slice(4), [[LARGE_STOP, 550]]);
    await ap.hooks.write('more', true);
    assert.equal(wire.writes.at(-1)?.[0], 697);
    await ap.hooks.write('boost', 3);
    assert.deepEqual(wire.writes.at(-1), [697, 3], 'extended while it runs');
});

test('a queued retry, expired plan or stopped planner cannot take over a fresh installation', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.d.ownership.syncHotwaterTakeover();
    let active = true;
    await f.d.ownership.syncHotwaterTakeover(() => { const was = active; active = false; return was; });
    assert.deepEqual(wire.writes, []);
    assert.equal(f.store.has('hotwaterOwnerSettings'), false);
});

test('new takeover waits for known permission, idle pump, probes and restorable settings', async () => {
    for (const address of [195, 697, 8, 9, 58, 62, 64, 65, 66, 61, 56, 60, 843, 846]) {
        const wire = pump({...OWNER, 843: 1, 846: 1});
        wire.holding.delete(address);
        if (address !== 843 && address !== 846) wire.holding.set(843, 0);
        const f = device(wire, 'autopilot');
        await f.sync();
        assert.deepEqual(wire.writes, [], String(address));
        assert.equal(f.store.has('hotwaterOwnerSettings'), false);
    }
    for (const change of [{195: 0}, {697: 2}, {843: 1, 846: 1}, {[DEMAND]: 4}]) {
        const wire = pump({...OWNER, ...change});
        await device(wire, 'autopilot').sync();
        assert.deepEqual(wire.writes, []);
    }
});

const MODELS: Record<string, number[]> = {'S735 and S2125': [195], 'S320 and S325': [195, 846], 'S330 and S332': [195, 846, PERIODIC, INTERVAL, PERIODIC_STOP]};

/** A model that answers exception 2 for what NIBE's register list leaves out. */
function model(missing: number[], change: Record<number, number> = {}) {
    const wire = pump({...OWNER, ...change});
    for (const address of missing) { wire.holding.delete(address); wire.missing.add(address); wire.refuse.add(address); }
    return wire;
}

test('models without some hot water settings are taken over and given back', async () => {
    for (const [name, missing] of Object.entries(MODELS)) {
        const wire = model(missing);
        const f = device(wire, 'autopilot');
        await f.sync();
        const periodic = missing.includes(PERIODIC);
        assert.deepEqual(wire.writes, [[DEMAND, 0], [START, 50], ...periodic ? [] : [[PERIODIC, 0]], [STOP, 80]], name);
        assert.ok(f.d.ownership.legionellaRun(), 'Autopilot still heats against legionella');
        assert.equal((await f.d.ownership.smallStatus()).periodicStays, periodic);
        assert.equal(await f.d.ownership.setPeriodicBoost(true), !periodic, 'no write to a setting that is not there');
        f.store.set('smartMode', 'off');
        await f.sync();
        for (const address of [DEMAND, START, STOP, LARGE_STOP, ...periodic ? [] : [PERIODIC]])
            assert.equal(wire.holding.get(address), OWNER[address as keyof typeof OWNER], `${name} ${address}`);
        assert.deepEqual(f.errors, [], name);
        assert.equal(f.store.has('hotwaterOwnerSettings'), false);
    }
});

test('a lost reading is not a missing setting, and no hot water switch leaves it to the master', async () => {
    for (const missing of Object.values(MODELS)) {
        const lost = model(missing);
        lost.missing.clear();
        await device(lost, 'autopilot').sync();
        assert.deepEqual(lost.writes, [], 'no answer proves nothing');
        if (!missing.includes(846)) continue;
        const on = model(missing, {843: 1});
        await device(on, 'autopilot').sync();
        assert.deepEqual(on.writes, [], 'Smart price adaption on');
        const f = device(on, 'off');
        f.d.tankConfig = () => ({litres: 180, inletC: 10});
        await assert.rejects(f.d.chooseSmartMode('autopilot'), /spa_master/);
        assert.equal(f.store.get('smartMode'), 'off');
    }
});

test('failed owner snapshot or a corrupt previous record leaves all registers untouched', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    f.d.setStoreValue = async () => { throw new Error('store failure'); };
    await assert.rejects(f.sync(), /store failure/);
    f.store.set('hotwaterOwnerSettings', {unexpected: true});
    await assert.rejects(f.sync(), /unreadable/);
    assert.deepEqual(wire.writes, []);
});

test('a restart into off reconciles a write that landed before the readback was saved', async () => {
    for (const [actual, expected] of [[50, 420], [320, 320]]) {
        const wire = pump({...OWNER, [DEMAND]: 0, [START]: actual});
        const f = device(wire, 'off', {hotwaterOwnerSettings: {owner: {demandMode: 1, startSmallC: 42, periodic: true},
            wrote: {demandMode: 0}, pending: 'startSmallC', at: 1}});
        await f.sync();
        assert.equal(wire.holding.get(START), expected, 'a manual edit survives');
        assert.equal(wire.holding.get(DEMAND), 1);
        assert.equal(f.store.has('hotwaterOwnerSettings'), false);
    }
});

test('a failed ordinary handover never proceeds to disabling periodic heating', async () => {
    for (const key of [DEMAND, START]) {
        const wire = pump(OWNER);
        wire.refuse.add(key);
        const f = device(wire, 'autopilot');
        await f.sync();
        assert.equal(wire.holding.get(PERIODIC), 1);
        assert.equal(wire.holding.get(START), 420);
        wire.refuse.clear();
        await f.d.ownership.syncHotwaterTakeover();
        assert.equal(wire.holding.get(PERIODIC), 1, 'a retry without a fresh plan cannot take over');
        await f.sync();
        assert.equal(wire.holding.get(PERIODIC), 0);
    }
});

test('a takeover cut short by a restart is finished, and what was already done is only recorded', async () => {
    const wire = pump({...OWNER, [DEMAND]: 0, [START]: 50});
    // Saved before the restart: 56 confirmed; 60 written but not yet recorded; 65 never written.
    const f = device(wire, 'autopilot', {hotwaterOwnerSettings: {owner: {demandMode: 1, startSmallC: 42, stopSmallC: 48, periodic: true}, wrote: {demandMode: 0}, at: 1}});
    await f.sync();
    assert.deepEqual(wire.writes, [[PERIODIC, 0], [STOP, 80]], 'only 65 and 64 are written');
    assert.deepEqual(f.store.get('hotwaterOwnerSettings').wrote, {demandMode: 0, startSmallC: 5, periodic: false, stopSmallC: 8});
    assert.deepEqual(f.timers, [], 'nothing left to retry');
});

test('a fresh takeover keeps the owner values first, then writes and confirms each; going off puts them back', async () => {
    const wire = pump({...OWNER, [INTERVAL]: 27});
    const f = device(wire, 'autopilot');
    await f.sync();
    assert.deepEqual(wire.writes, [[DEMAND, 0], [START, 50], [PERIODIC, 0], [STOP, 80]]);
    assert.deepEqual(f.store.get('hotwaterOwnerSettings').owner,
        {demandMode: 1, startSmallC: 42, stopSmallC: 48, periodic: true, largeStopC: 58, largeStartC: 42, intervalDays: 27, periodicStopC: 60});
    assert.deepEqual(f.store.get(LEGIONELLA_STATE_KEY), {since: f.store.get('hotwaterOwnerSettings').at});
    f.store.set(LEGIONELLA_STATE_KEY, {since: 1, lastReachedAt: 2, runAt: 3, fallbackAt: 4});
    f.store.set('smartMode', 'test');
    await f.sync();
    assert.deepEqual(wire.writes.slice(4), [[STOP, 480], [DEMAND, 1], [START, 420], [PERIODIC, 1]]);
    assert.equal(f.store.get('hotwaterOwnerSettings'), undefined);
    assert.deepEqual(f.store.get(LEGIONELLA_STATE_KEY), {since: 1, lastReachedAt: 2, runAt: 3}, 'the interval is kept, the safety net ends');
    f.store.set('smartMode', 'autopilot');
    await f.sync();
    assert.deepEqual(f.store.get(LEGIONELLA_STATE_KEY), {since: 1, lastReachedAt: 2, runAt: 3}, 'live again: the interval carries on');
});

test('a clamped write is Autopilot\'s value, not an owner change: no retry, and the restore puts the owner\'s back', async () => {
    const wire = pump(OWNER);
    wire.clamp[START] = (raw) => Math.max(raw, 100); // this pump's Small start goes no lower than 10 °C
    const f = device(wire, 'autopilot');
    await f.sync();
    assert.equal(f.store.get('hotwaterOwnerSettings').wrote.startSmallC, 10);
    assert.deepEqual(f.timers, []);
    f.store.set('smartMode', 'off');
    await f.sync();
    assert.equal(wire.holding.get(START), 420);
});

test('an owner in Large gets Large\'s stop (62) back before Large itself, after Autopilot\'s charges moved it', async () => {
    const wire = pump({...OWNER, [DEMAND]: 2});
    const f = device(wire, 'autopilot');
    await f.sync();
    assert.equal(wire.holding.get(DEMAND), 0);
    wire.holding.set(LARGE_STOP, 650); // the lever's legionella run
    f.store.set('smartMode', 'off');
    const from = wire.writes.length;
    await f.sync();
    assert.deepEqual(wire.writes.slice(from, from + 3), [[LARGE_STOP, 580], [STOP, 480], [DEMAND, 2]]);
});

test('an owner in Medium gets their Large stop back too, and one the pump refuses never keeps Medium back', async () => {
    for (const refused of [false, true]) {
        const wire = pump(OWNER);
        const f = device(wire, 'autopilot');
        await f.sync();
        wire.holding.set(LARGE_STOP, 460);
        if (refused) wire.refuse.add(LARGE_STOP);
        f.store.set('smartMode', 'off');
        await f.sync();
        assert.equal(wire.holding.get(LARGE_STOP), refused ? 460 : 580);
        assert.deepEqual([DEMAND, START, STOP, PERIODIC].map((r) => wire.holding.get(r)), [1, 420, 480, 1]);
        assert.equal(f.store.has('hotwaterOwnerSettings'), refused, 'kept until the Large stop is back');
    }
});

test('a Large start the pump lowered under a stop Autopilot wrote goes back, after its stop', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    // A charge to 44 °C: the pump keeps the Large start 3 K under it (2026-12-08).
    wire.holding.set(LARGE_STOP, 440);
    wire.holding.set(LARGE_START, 410);
    f.store.set('smartMode', 'off');
    const from = wire.writes.length;
    await f.sync();
    assert.deepEqual(wire.writes.slice(from), [[LARGE_STOP, 580], [LARGE_START, 420], [STOP, 480], [DEMAND, 1], [START, 420], [PERIODIC, 1]]);
    assert.equal(f.store.get('hotwaterOwnerSettings'), undefined);
});

test('exhausting restoration attempts keeps the original value and the warning until verified', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    f.store.set('smartMode', 'off');
    wire.refuse.add(PERIODIC);
    for (let k = 0; k <= MAX_FAILURES; k++) await f.sync();
    assert.equal(f.store.get('hotwaterOwnerSettings').owner.periodic, true);
    assert.equal(wire.holding.get(PERIODIC), 0);
    assert.match(String(f.warnings.at(-1)), /gave_up/);
    wire.holding.set(PERIODIC, 1);
    await f.sync();
    assert.equal(f.store.has('hotwaterOwnerSettings'), false);
});

test('a setting the pump keeps refusing is tried with a back-off, then given up and named on the device', async () => {
    const wire = pump(OWNER);
    wire.refuse.add(PERIODIC);
    const f = device(wire, 'autopilot');
    for (let k = 0; k < MAX_FAILURES; k++) await f.sync();
    assert.equal(f.d.ownership.legionellaRun(), undefined, 'no second scheduler while native periodic boost remains on');
    assert.deepEqual(f.timers.map((ms) => ms / 60_000), [5, 30, 120, 360], 'the last one for the setting after it');
    assert.equal(f.store.get('hotwaterOwnerSettings').failures.periodic, MAX_FAILURES);
    assert.match(String(f.warnings.at(-1)), /hotwater_takeover\.gave_up .*Periodic hot water/, 'not overwritten for the setting not tried yet');
    await f.sync();
    assert.deepEqual(wire.writes.at(-1), [STOP, 80]);
    const writes = wire.writes.length;
    await f.sync();
    assert.equal(wire.writes.length, writes, 'no more writes');
    assert.equal(f.timers.length, 4, 'and no more tries');
});

test('deleting the device with the pump unreachable lists unresolved settings on the timeline', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    wire.reachable = false;
    f.d.removing = true;
    await f.sync();
    assert.ok(f.errors.some((e) => e.startsWith('AUTOPILOT HOT WATER: the device was deleted')), f.errors.join('\n'));
    assert.match(f.notes[0], /deleted_failed/);
    assert.deepEqual(f.timers, [], 'no retry for a deleted device');
});

test('the legionella boost counts as started when More hot water reads on, even if 697 reads back other hours', async () => {
    const wire = pump(OWNER);
    wire.clamp[697] = () => 5; // the pump reports hours left
    const f = device(wire, 'autopilot');
    await f.d.writeBoost(6);
    assert.deepEqual(wire.writes, [[697, 6]]);
    wire.clamp[697] = () => 0; // refused silently: still off
    await assert.rejects(f.d.writeBoost(6), /did not confirm/);
});

test('a setting the pump moves right after a Homey write is logged as its answer to that write, not a pump-side change', () => {
    const f = device(pump(OWNER), 'autopilot');
    const lines: string[] = [];
    f.d.log = (...args: any[]) => { lines.push(args.join(' ')); };
    const reg = (name: string) => sProfile.registerByName[name];
    f.d.recentWrites.set('target_temperature.h62_hotwater_stop_large', {value: 44, at: Date.now()});
    f.d.noteExternalChange(reg('target_temperature.h58_hotwater_start_large'), 42, 41);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^Heat pump adjusted: .*register 58\) went 42 -> 41 right after Homey wrote .* = 44\.$/);
    f.d.recentWrites.clear();
    f.d.noteExternalChange(reg('target_temperature.h60_hotwater_start_small'), 42, 41);
    assert.match(lines[1], /^Pump-side change:/);
});

const snapshot = 'hotwaterOwnerSettings';
const taken = [[DEMAND, 0], [START, 50], [PERIODIC, 0], [STOP, 80]];
const returned = [[STOP, 480], [DEMAND, 1], [START, 420], [PERIODIC, 1]];
/** What `written` takeover writes are answered with. */
const returnedOf = (written: number) => returned.filter(([address]) => taken.slice(0, written).some(([a]) => a === address));

// Recreate the device from only what survived a simulated process exit, including
// the case where persistence succeeded but Homey never returned to the caller.
function interrupt(f: ReturnType<typeof device>, cut: number, after: boolean) {
    let calls = 0;
    for (const method of ['setStoreValue', 'unsetStoreValue']) {
        const original = f.d[method];
        f.d[method] = async (...args: any[]) => {
            const stop = ++calls === cut;
            if (stop && !after) throw new Error('power loss');
            await original(...args);
            if (stop) throw new Error('power loss');
        };
    }
    return () => calls;
}

for (const phase of ['acquire', 'restore']) {
    test('restart before and after each store operation during ' + phase, async () => {
        for (const mode of phase === 'acquire' ? ['autopilot', 'off'] : ['off']) {
            for (const after of [false, true]) {
                for (let cut = 1; ; cut++) {
                    const wire = pump(OWNER);
                    const f = device(wire, 'autopilot');
                    if (phase === 'restore') {
                        await f.sync();
                        f.store.set('smartMode', 'off');
                    }
                    const count = interrupt(f, cut, after);
                    try {
                        await f.sync();
                        assert.equal(count(), cut - 1);
                        break;
                    } catch (error) { assert.match(String(error), /power loss/); }
                    const written = wire.writes.length;
                    const restart = device(wire, mode, {...Object.fromEntries(f.store), smartMode: mode});
                    await restart.sync();
                    if (mode === 'autopilot') {
                        assert.deepEqual(wire.writes, taken);
                        assert.deepEqual(restart.store.get(LEGIONELLA_STATE_KEY),
                            f.store.get(LEGIONELLA_STATE_KEY) ?? {since: restart.store.get(snapshot).at});
                        restart.store.set('smartMode', 'off');
                        await restart.sync();
                    }
                    const n = mode === 'autopilot' || phase === 'restore' ? taken.length : written;
                    assert.deepEqual(wire.writes, [...taken.slice(0, n), ...returnedOf(n)]);
                    assert.deepEqual(Object.fromEntries(wire.holding), OWNER);
                    assert.equal(restart.store.has(snapshot), false);
                }
            }
        }
    });
}

test('expiry, withdrawn permission and manual edits during persistence stop the next write', async () => {
    for (const change of ['expired', 'permission', 'manual', 'busy']) {
        for (let index = 0; index < taken.length; index++) {
            const wire = pump(OWNER);
            const f = device(wire, 'autopilot');
            let current = true;
            const persist = f.d.setStoreValue;
            f.d.setStoreValue = async (k: string, value: any) => {
                await persist(k, value);
                if (k !== snapshot || !value.pending || wire.writes.length !== index) return;
                if (change === 'expired') current = false;
                if (change === 'permission') wire.holding.set(195, 0);
                if (change === 'busy') wire.holding.set(697, 2);
                if (change === 'manual') wire.holding.set(DEMAND, 4);
            };
            await f.d.ownership.syncHotwaterTakeover(() => current);
            assert.deepEqual(wire.writes, taken.slice(0, index), change + index);
        }
    }
});

test('retry cannot turn off native periodic after Smart control or a manual change', async () => {
    for (const [address, value] of [[DEMAND, 4], [START, 300], [195, 0]]) {
        const wire = pump(OWNER);
        wire.refuse.add(PERIODIC);
        const f = device(wire, 'autopilot');
        await f.sync();
        wire.refuse.clear();
        wire.holding.set(address, value);
        await f.d.ownership.syncHotwaterTakeover();
        assert.equal(wire.holding.get(PERIODIC), 1);
    }
});

test('lost write acknowledgements are reconciled by reading the pump', async () => {
    const wire = pump(OWNER);
    const write = wire.writeRegisterValue;
    wire.writeRegisterValue = async (reg, v) => { await write(reg, v); throw new Error('lost acknowledgement'); };
    const f = device(wire, 'autopilot');
    await f.sync();
    f.store.set('smartMode', 'off');
    await f.sync();
    assert.deepEqual(wire.writes, [...taken, ...returned]);
    assert.equal(f.store.has(snapshot), false);
});

test('a final unconfirmed command that landed still gets a full restore budget', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    wire.refuse.add(PERIODIC);
    for (let i = 1; i < MAX_FAILURES; i++) await f.sync();
    wire.refuse.clear();
    const write = wire.writeRegisterValue;
    wire.writeRegisterValue = async (reg, v) => { await write(reg, v); wire.reachable = false; throw new Error('disconnected'); };
    await f.sync();
    assert.equal(wire.holding.get(PERIODIC), 0);
    wire.reachable = true;
    wire.writeRegisterValue = write;
    f.store.set('smartMode', 'off');
    await f.sync();
    assert.deepEqual(wire.writes, [...taken.slice(0, 3), ...returnedOf(3)]);
    assert.equal(f.store.has(snapshot), false);
});

test('deletion preserves a manual edit and never selects Large if its stop cannot be restored', async () => {
    const wire = pump({...OWNER, [DEMAND]: 2});
    const f = device(wire, 'autopilot');
    await f.sync();
    wire.holding.set(START, 320);
    wire.holding.set(LARGE_STOP, 440);
    wire.refuse.add(LARGE_STOP);
    f.d.removing = true;
    await f.sync();
    assert.equal(wire.holding.get(START), 320);
    assert.equal(wire.holding.get(DEMAND), 0);
    assert.equal(wire.holding.get(PERIODIC), 1);
    assert.match(f.notes[0], /deleted_failed/);
});

test('partial reads on release do not block independent restores or enable Large prematurely', async () => {
    const wire = pump({...OWNER, [DEMAND]: 2});
    const f = device(wire, 'autopilot');
    await f.sync();
    f.store.set('smartMode', 'off');
    wire.holding.delete(LARGE_STOP);
    await f.sync();
    assert.equal(wire.holding.get(DEMAND), 0);
    assert.equal(wire.holding.get(START), 420);
    assert.equal(wire.holding.get(PERIODIC), 1);
    assert.ok(f.store.has(snapshot));
    wire.holding.set(LARGE_STOP, 440);
    await f.sync();
    assert.deepEqual(wire.writes.slice(-2), [[LARGE_STOP, 580], [DEMAND, 2]]);
    assert.equal(f.store.has(snapshot), false);
});

test('a late periodic callback cannot undo Off or resurrect a released snapshot', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    await f.d.ownership.setPeriodicBoost(true);
    const read = wire.readRegisterRaw;
    let off: Promise<void> | undefined;
    wire.readRegisterRaw = async (reg) => {
        if (reg.address === PERIODIC && !off) {
            f.store.set('smartMode', 'off');
            off = f.sync();
        }
        return read(reg);
    };
    await assert.rejects(f.d.ownership.setPeriodicBoost(false), /periodic|released/);
    await off;
    assert.equal(f.store.has(snapshot), false);
    assert.equal(wire.holding.get(PERIODIC), 1);
});

test('a restart into Off recovers an interrupted periodic safety net change in either direction', async () => {
    for (const periodic of [0, 1]) {
        const wire = pump({...OWNER, [PERIODIC]: periodic});
        const f = device(wire, 'autopilot');
        await f.sync();
        if (periodic) await f.d.ownership.setPeriodicBoost(true);
        const persist = f.d.setStoreValue;
        const before = wire.writes.length;
        f.d.setStoreValue = async (key: string, value: any) => {
            if (wire.writes.length > before) throw new Error('power loss');
            await persist(key, value);
        };
        await assert.rejects(f.d.ownership.setPeriodicBoost(!periodic), /power loss/);
        const restart = device(wire, 'off', {...Object.fromEntries(f.store), smartMode: 'off'});
        await restart.sync();
        assert.equal(wire.holding.get(PERIODIC), periodic);
        assert.equal(restart.store.has(snapshot), false);
    }
});

test('malformed nested store values cannot authorize pump writes', async () => {
    const owner = {demandMode: 1, startSmallC: 42, periodic: true};
    for (const invalid of [{wrote: {startSmallC: null}}, {wrote: {periodic: 1}}, {failures: {invalid: 8}},
        {owner: {...owner, largeStopC: 'hot'}}, {owner: {...owner, demandMode: 4}}, {restoring: 'no'}]) {
        const wire = pump(OWNER);
        const f = device(wire, 'autopilot', {[snapshot]: {at: 1, owner, wrote: {}, ...invalid}});
        await assert.rejects(f.sync(), /unreadable/);
        assert.deepEqual(wire.writes, []);
    }
});

test('the last acquisition write can be verified after reconnect even at the retry limit', async () => {
    const wire = pump({...OWNER, [DEMAND]: 0, [START]: 50, [STOP]: 80, [PERIODIC]: 0});
    const f = device(wire, 'autopilot', {[snapshot]: {
        owner: {demandMode: 1, startSmallC: 42, stopSmallC: 48, periodic: true}, at: 1,
        wrote: {demandMode: 0, startSmallC: 5, stopSmallC: 8}, failures: {periodic: MAX_FAILURES}, pending: 'periodic',
    }});
    await f.sync();
    assert.ok(f.d.ownership.legionellaRun());
    assert.deepEqual(wire.writes, []);
});

test('cut after persisting the periodic intent but before the command preserves prior ownership', async () => {
    for (const periodic of [0, 1]) {
        const wire = pump({...OWNER, [PERIODIC]: periodic});
        const f = device(wire, 'autopilot');
        await f.sync();
        if (!periodic) await f.d.ownership.setPeriodicBoost(true);
        interrupt(f, 1, true);
        await assert.rejects(f.d.ownership.setPeriodicBoost(!!periodic), /power loss/);
        const restart = device(wire, 'off', {...Object.fromEntries(f.store), smartMode: 'off'});
        await restart.sync();
        assert.equal(wire.holding.get(PERIODIC), periodic);
        assert.equal(restart.store.has(snapshot), false);
    }
});

test('unread periodic intent stays outstanding even if native periodic was originally off', async () => {
    const wire = pump({...OWNER, [DEMAND]: 0, [START]: 50});
    wire.holding.delete(PERIODIC);
    const f = device(wire, 'off', {[snapshot]: {at: 1, owner: {demandMode: 1, startSmallC: 42, periodic: false},
        wrote: {demandMode: 0, startSmallC: 5}, pendingBoost: true}});
    await f.sync();
    assert.ok(f.store.has(snapshot));
    wire.holding.set(PERIODIC, 1);
    await f.sync();
    assert.equal(wire.holding.get(PERIODIC), 0);
    assert.equal(f.store.has(snapshot), false);
});

test('Small\'s stop goes down with its start and comes back before it, so the pump never clamps the owner\'s start', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    assert.deepEqual([wire.holding.get(START), wire.holding.get(STOP)], [50, 80]);
    f.store.set('smartMode', 'off');
    await f.sync();
    assert.deepEqual([wire.holding.get(START), wire.holding.get(STOP)], [420, 480]);
    // The stop refused on the way back: the start is clamped, and both are right once it is taken.
    f.store.set('smartMode', 'autopilot');
    await f.sync();
    f.store.set('smartMode', 'off');
    wire.refuse.add(STOP);
    await f.sync();
    assert.equal(wire.holding.get(START), 50);
    wire.refuse.clear();
    await f.sync();
    assert.deepEqual([wire.holding.get(START), wire.holding.get(STOP)], [420, 480]);
    assert.equal(f.store.has(snapshot), false);
});

test('a stop the pump refuses on the way back holds up neither the owner\'s demand nor, for good, the start', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    f.store.set('smartMode', 'off');
    wire.refuse.add(STOP);
    await f.sync();
    assert.equal(wire.holding.get(DEMAND), 1);
    assert.equal(wire.holding.get(PERIODIC), 1);
    wire.refuse.clear();
    // Unread for longer than the attempts last: the start is not spent on it.
    wire.holding.delete(STOP);
    for (let k = 0; k <= MAX_FAILURES; k++) await f.sync();
    wire.holding.set(STOP, 80);
    await f.sync();
    assert.deepEqual([wire.holding.get(START), wire.holding.get(STOP)], [420, 480]);
    assert.equal(f.store.has(snapshot), false);
});

test('Small\'s stop is left alone when the owner has it lower, or its start could not go low', async () => {
    const low = pump({...OWNER, [START]: 40, [STOP]: 70});
    await device(low, 'autopilot').sync();
    assert.equal(low.holding.get(STOP), 70);
    const wire = pump(OWNER);
    wire.clamp[START] = (raw) => Math.max(raw, 100);
    const f = device(wire, 'autopilot');
    await f.sync();
    assert.equal(wire.holding.get(STOP), 480);
    assert.deepEqual(f.timers, []);
});

test('a stop the pump will not take that low is kept as written, and the owner\'s comes back', async () => {
    const wire = pump(OWNER);
    wire.clamp[STOP] = (raw) => Math.max(raw, 200);
    const f = device(wire, 'autopilot');
    await f.sync();
    assert.equal(wire.holding.get(STOP), 200);
    assert.deepEqual(f.timers, []);
    const {small} = await f.d.ownership.smallStatus();
    assert.deepEqual(small, {startC: 5, stopC: 20, own: {startC: 42, stopC: 48}, low: false});
    f.store.set('smartMode', 'off');
    await f.sync();
    assert.deepEqual([wire.holding.get(START), wire.holding.get(STOP)], [420, 480]);
    assert.equal(f.store.has(snapshot), false);
});

test('a clamped restore stays unresolved until the pump actually accepts the original', async () => {
    const wire = pump(OWNER);
    const f = device(wire, 'autopilot');
    await f.sync();
    f.store.set('smartMode', 'off');
    wire.clamp[START] = () => 400;
    await f.sync();
    assert.equal(wire.holding.get(START), 400);
    delete wire.clamp[START];
    await f.sync();
    assert.equal(wire.holding.get(START), 420);
    assert.equal(f.store.has(snapshot), false);
});

test('a snapshot alone cannot undo a manual edit to Large', async () => {
    const wire = pump({...OWNER, [LARGE_START]: 410, [LARGE_STOP]: 480});
    const f = device(wire, 'off', {[snapshot]: {at: 1, owner: {demandMode: 1, startSmallC: 42, periodic: true,
        largeStartC: 42, largeStopC: 58}, wrote: {}}});
    await f.sync();
    assert.deepEqual(wire.writes, []);
});

test('restart on either side of every takeover and restore command never writes twice', async () => {
    for (const releasing of [false, true]) {
        for (const after of [false, true]) {
            for (const address of [DEMAND, START, PERIODIC, STOP]) {
                const wire = pump(OWNER);
                const f = device(wire, 'autopilot');
                if (releasing) {
                    await f.sync();
                    f.store.set('smartMode', 'off');
                }
                const command = f.d.ownership.writeTaken.bind(f.d.ownership);
                f.d.ownership.writeTaken = async (w: any) => {
                    if (f.d.register(f.d.ownership.takenRegister(w.key)).address !== address) return command(w);
                    if (after) await command(w);
                    throw new Error('power loss');
                };
                await assert.rejects(f.sync(), /power loss/);
                const restart = device(wire, 'off', Object.fromEntries(f.store));
                await restart.sync();
                if (!releasing) {
                    restart.store.set('smartMode', 'off');
                    await restart.sync();
                }
                assert.deepEqual(wire.writes, [...taken, ...returned]);
                assert.equal(restart.store.has(snapshot), false);
            }
        }
    }
});

test('development device sends no research topics, preserves the live plan and issues no commands', async t => {
    const receiver = createSocket('udp4');
    const original = {log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug};
    let address: string | undefined, close: ((key: string) => void) | undefined;
    const start = HotwaterAutopilot.prototype.start;
    try {
        receiver.bind(0, '127.0.0.1');
        try { await once(receiver, 'listening'); } catch (e: any) {
            if (e.code === 'EPERM') return t.skip('loopback sockets unavailable in sandbox');
            throw e;
        }
        address = '127.0.0.1:' + receiver.address().port;
        const seen = new Map<string, any>();
        receiver.on('message', raw => {
            const line = raw.toString();
            if (!line.includes('hw.')) return;
            const r = JSON.parse(JSON.parse(line.slice(line.indexOf('{'))).m);
            seen.set(r.topic, r.data);
        });
        useGatewayForTests({call: async () => undefined} as any);
        startDevSyslog({settings: {
            get: () => address, on: (_event, fn) => { close = fn; },
        }});
        await new Promise<void>(resolve => setImmediate(resolve));
        const wire = pump(OWNER);
        const {d, store} = device(wire, 'autopilot');
        d.homey.settings = {set: () => {}, get: () => undefined};
        d.homey.clock = {getTimezone: () => 'UTC'};
        d.homey.setTimeout = setTimeout;
        d.solarSurplus = () => ({draw: () => {}});
        d.tankConfig = () => ({litres: 176, inletC: 10});
        HotwaterAutopilot.prototype.start = async () => {};
        await d.syncHotwaterAutopilot();
        const published: any[] = [];
        d.publishCharges = (c: unknown) => published.push(c);
        d.connection.lastRawFor = () => 10;
        d.tankTopC = 44;
        d.tankLowerC = 38;
        d.lastProducedSeen = 120;
        for (const fn of ['updateHotwaterVolume', 'recordHotwaterRun', 'pollHotwaterCeiling', 'updateHeatRecovery']) d[fn] = () => {};
        const tank = sProfile.hotwaterTank!;
        const names = [tank.topRegister, tank.lowerRegister, sProfile.role.priorityRegisterName,
            sProfile.role.producedRegisterForRole.hotwater].filter((n): n is string => !!n);
        const now = Date.now();
        const poll = observePoll({generation: 1, configuration: 0, sequence: 1, completedAt: now},
            names.map(name => sProfile.registerByName[name]), new Map(names.map(name => [name, 10])), names.map(() => now));
        d.onPollComplete(poll);
        // The first plan after a start: two polls with the tank and the power, and heating's own plan.
        const {settled} = d.hotwaterAutopilot.hooks;
        const heating: any = {role: 'heating', heatingFeed: {state: undefined}, smartMode: () => 'autopilot', heatingRange: () => 'comfortable',
            autopilot: {houseSummary: () => ({ready: true})}};
        d.pumpDevices = () => [d, heating];
        d.onEnergy(0, 0);
        d.onPollComplete(poll);
        assert.equal(settled(), false, 'the poll without the power does not count');
        d.onPollComplete(poll);
        assert.equal(settled(), false, 'heating has not planned');
        heating.heatingFeed.state = {stopped: 'no_outdoor'};
        assert.equal(settled(), false);
        heating.heatingFeed.state = {stopped: 'no_model'};
        assert.equal(settled(), false, 'it is still reading what it knows of the house');
        heating.heatingFeed.state = {stopped: 'cooling'};
        assert.equal(settled(), true, 'heating will not plan');
        heating.heatingFeed.state = {};
        heating.widgetForecast = {slot: 1, kwh: []};
        assert.equal(settled(), true);
        const charges = [{reason: 'running'}];
        const hook = d.hotwaterAutopilot.hooks.replanned;
        hook(charges);
        await new Promise(resolve => setTimeout(resolve, 100));
        for (const topic of ['hw.demand', 'hw.adaptive', 'hw.optimiser', 'hw.shared']) assert.equal(seen.has(topic), false, topic);
        assert.deepEqual(published, [charges]);
        assert.equal(store.has('hotwaterShadowEvidenceV1'), false);
        assert.equal(store.has('hotwaterOwnerSettings'), false);
        assert.deepEqual(wire.writes, []);
    } finally {
        HotwaterAutopilot.prototype.start = start;
        address = undefined;
        close?.(SYSLOG_SETTING);
        Object.assign(console, original);
        useGatewayForTests(undefined);
        receiver.close();
    }
});

test('the hot water planner uses this allocation, including gaps, even if the Homey tile is stale', () => {
    const {d} = device(pump({...OWNER}), 'autopilot');
    const seen: (boolean | undefined)[] = [];
    d.hotwaterAutopilot = {poll: (reading: {charging?: boolean}) => seen.push(reading.charging)};
    d.hasCapability = () => true;
    d.getCapabilityValue = () => 1800;
    const poll = (priority?: number) => d.pollHotwaterCeiling(observePoll({
        generation: 1, configuration: 1, sequence: seen.length, completedAt: Date.now(), priority
    }, [], new Map(), []), 42);
    d.onEnergy(0, 900); poll(20);
    d.onEnergyUnavailable(); poll(20);
    d.onEnergy(0, 0); poll();
    d.onEnergy(0, 0); poll(30);
    assert.deepEqual(seen, [true, undefined, undefined, false]);
});

test('savings compare with the factory temperatures for the mode the owner had', async () => {
    const run = async (demandMode?: number, setting?: number) => {
        const saved = demandMode === undefined ? {} : {hotwaterOwnerSettings:
            {owner: {demandMode, startSmallC: 42, stopSmallC: 50, periodic: true}, wrote: {}, at: 1}};
        const {d} = device(pump({...OWNER, [DEMAND]: 4}), 'autopilot', saved);
        d.homey.settings = {get: () => setting};
        const {startC, stopC} = await d.ownership.factoryRun();
        return [startC, stopC];
    };
    assert.deepEqual(await run(0), [45, 48]);
    assert.deepEqual(await run(2), [53, 55]);
    assert.deepEqual(await run(0, 2), [53, 55], 'another mode by app setting');
    assert.deepEqual(await run(), [48, 51], 'Smart control counts as Medium');
});
