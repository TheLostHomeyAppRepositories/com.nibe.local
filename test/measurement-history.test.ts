import test from 'node:test';
import assert from 'node:assert/strict';
import {READING_SLOTS, updateReadings} from '../lib/autopilot/store-file';
import {promises as fs} from 'node:fs';
import {useGatewayForTests} from '../lib/gateway';
import {forgetReadings} from '../lib/indoor-sensors';
import {AutopilotCollector} from '../lib/autopilot/collector';
import {pointsFromLog} from '../lib/autopilot/hotwater-plan';
import {HotwaterAutopilot} from '../lib/autopilot/hotwater-controller';
import {FLAG} from '../lib/autopilot/history';
import {loadReadings} from '../lib/autopilot/store-file';
import {timelineForDay} from '../lib/companion-timeline';
import {SLOT_MS} from '../lib/autopilot/prices';

test('model history replaces duplicate quarters and expires readings across gaps', () => {
    const row = (slot: number, top = 40) => ({slot, top});
    const rows = updateReadings([row(0), row(1), row(2)], row(READING_SLOTS));
    assert.deepEqual(rows, [row(1), row(2), row(READING_SLOTS)]);
    const revised = updateReadings(rows, row(READING_SLOTS, 45));
    assert.deepEqual(revised, [row(1), row(2), row(READING_SLOTS, 45)]);
    assert.deepEqual(updateReadings(revised, row(0)), revised);
    assert.deepEqual(updateReadings(revised, row(3 * READING_SLOTS)), [row(3 * READING_SLOTS)]);
});

test('legacy quarters and new measurements feed learning and the timeline without saving planner traces', async t => {
    const disk = new Map<string, string>();
    const old = JSON.stringify({slot: 1, at: new Date(SLOT_MS).toISOString(), top: 40, litres: 100, produced: 70});
    const writes: string[] = [];
    t.mock.method(fs, 'open', async (file: string) => ({
        readLines: () => file.endsWith('/water.shadow.jsonl') ? [old, '{'] : [], close: async () => {},
    }));
    t.mock.method(fs, 'readFile', async (file: string) => disk.get(file) ?? '[]');
    t.mock.method(fs, 'writeFile', async (file: string, value: string) => { writes.push(file); disk.set(file, value); });
    t.mock.method(fs, 'rename', async (from: string, to: string) => { disk.set(to, disk.get(from)!); disk.delete(from); });
    t.mock.method(fs, 'appendFile', async (file: string) => { writes.push(file); });
    const heating = new AutopilotCollector({}, 'heat.bin', () => {});
    heating.recordLive({slot: 2, phase: 'holding', planned: [2, 99], bias: 8, clamped: ['private'], expected: 22});
    (heating as any).closeSlot(2, {});
    const tank = new HotwaterAutopilot({}, 'tank', 'water.bin', {} as any, () => ({now: {}} as any), () => {}, {} as any);
    for (const slot of [2, 3]) (tank as any).writeLine({
        slot, at: new Date(slot * SLOT_MS).toISOString(), litres: 101, produced: 72,
        top: 40 + slot, charging: slot === 2, ctx: {secret: 1}, cost: 5, action: 'running',
    });
    const readings = await loadReadings<{slot: number; at: string; litres: number; produced: number}>('water.bin', 1, 4);
    assert.deepEqual(pointsFromLog(readings).map(p => p.litres), [100, 101, 101]);
    const rows = await timelineForDay([1, 2], 4 * SLOT_MS, () => ({flags: FLAG.fedOutdoor} as any), 'heat.bin', 'water.bin');
    assert.equal(rows[1].phase, 'holding');
    assert.equal(rows[1].expected, 22);
    assert.equal(rows[1].water?.top, 42);
    assert.equal(rows[1].water?.endTop, 43);
    assert.equal(writes.length, 3);
    assert.ok(writes.every(file => file.endsWith('.readings.json.tmp')));
    assert.doesNotMatch([...disk.values()].join(''), /private|99|secret|cost|action|bias/);
    // The plan card's past: a shift of unknown parts stays unknown, learning's is never for the price.
    const kept = (entry: any) => { heating.recordLive({slot: 9, bias: 0, clamped: [], ...entry}); (heating as any).closeSlot(9, {}); return heating.recent(9, 1)[0].shift; };
    assert.equal(kept({planned: [8]}), undefined);
    assert.equal(kept({planned: [2], reason: 'learning'}), 0);
    assert.equal(kept({planned: [0]}), 0);
    assert.equal(kept({planned: [5], phase: 'preheating', shift: 3}), 3);
});

test('a chosen outdoor sensor counts as lost after an hour without a reading, a missing choice never does', async t => {
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    t.after(() => { useGatewayForTests(undefined); forgetReadings(); });
    forgetReadings();
    let ref: any = {deviceId: 'out', capabilityId: 'measure_temperature'};
    let available = true;
    const getDevice = async () => ({id: 'out', name: 'Out', available, capabilitiesObj: {
        measure_temperature: {value: 4, units: '°C', lastUpdated: new Date(Date.now()).toISOString()}}});
    useGatewayForTests({call: (fn: any) => fn({devices: {getDevice}})} as any);
    const collector: any = new AutopilotCollector({settings: {get: () => ref}, clock: {getTimezone: () => 'UTC'}}, 'x.bin', () => {});
    const after = async (minutes: number) => {
        now += minutes * 60_000;
        await collector.readOutdoorSensor();
        return collector.outdoorNow();
    };
    const {sensor, sensorLost} = await after(120);
    assert.deepEqual([sensor, sensorLost], [4, false]);
    available = false;
    assert.equal((await after(59)).sensorLost, false, 'a short gap is not told');
    assert.equal((await after(2)).sensorLost, true);
    available = true;
    assert.equal((await after(1)).sensorLost, false);
    ref = null;
    assert.equal((await after(600)).sensorLost, false, 'the forecast by choice');
});

test('after a restart the day keeps its own quarter-hour tank readings, not Insights\' hourly means', async t => {
    const now = Date.parse('2026-12-16T21:00:00Z'), H = 3_600_000;
    t.mock.method(Date, 'now', () => now);
    // A shower at 19:15 takes the tank under its minimum for half an hour.
    const litresAt = (ms: number) => { const h = (ms - now) / H + 21; return h >= 19.25 && h < 19.75 ? 27 : 130; };
    const rows = Array.from({length: 40}, (_, k) => now - (40 - k) * SLOT_MS)
        .map(at => ({slot: at / SLOT_MS, at: new Date(at).toISOString(), litres: litresAt(at), produced: 70, top: 45}));
    t.mock.method(fs, 'readFile', async (file: string) => file.endsWith('dip.bin.readings.json') ? JSON.stringify(rows) : '[]');
    t.mock.method(fs, 'open', async () => ({readLines: () => [], close: async () => {}}));
    t.mock.method(fs, 'writeFile', async () => {});
    t.mock.method(fs, 'rename', async () => {});
    const hourly = (v: number) => ({step: H, values: Array.from({length: 96}, (_, k) => ({t: new Date(now - (96 - k) * H).toISOString(), v}))});
    const api = {insights: {getLogEntries: async ({id, resolution}: any) => resolution !== 'last14Days' ? {} : hourly(id.endsWith(':l') ? 110 : id.endsWith(':t') ? 45 : 70)}};
    useGatewayForTests({call: async (use: any) => use(api)} as any);
    t.after(() => useGatewayForTests(undefined));
    const homey = {clock: {getTimezone: () => 'UTC'}, setTimeout: (f: () => void) => f()};
    const tank: any = new HotwaterAutopilot(homey, 'tank', 'dip.bin', {litres: 'l', produced: 'p', top: 't'} as any, () => ({now: {}} as any), () => {},
        {homeyId: async () => 'device', dayType: () => ({type: 'working', log: [], away: []}), household: () => undefined,
            store: {get: () => undefined, set: async () => {}}} as any);
    assert.equal(await tank.learn(), true);
    const evening = tank.history.filter((p: any) => p.t >= now - 2 * H).map((p: any) => p.litres);
    assert.deepEqual(evening, [130, 27, 27, 130, 130, 130, 130, 130]);
    assert.ok(tank.history.some((p: any) => p.litres === 110), 'Insights before its own readings began');
    // Insights is read at once only when the plan or the card waits for it.
    const asked: number[] = [];
    useGatewayForTests({call: async (use: any, priority: number) => { asked.push(priority); return use(api); }} as any);
    const reads = async (model: any, kept: any[]) => {
        const timers: (() => void)[] = [], jobs: (() => Promise<number>)[] = [];
        const next: any = new HotwaterAutopilot({...homey, setTimeout: (f: () => void) => timers.push(f), clearTimeout() {}}, 'tank', 'dip.bin', {litres: 'l', produced: 'p', top: 't'} as any,
            () => ({now: {}} as any), () => {}, {homeyId: async () => 'device', dayType: () => ({type: 'working', log: [], away: []}), household: () => undefined,
                mode: () => 'live', store: {get: () => undefined, set: async () => {}}} as any);
        next.loop = (job: () => Promise<number>) => jobs.push(job);
        await next.start();
        await new Promise(r => setImmediate(r));
        Object.assign(next, {model, kept});
        await jobs[1]();
        next.stop();
        return asked.splice(0);
    };
    const whole = Array.from({length: 21}, (_, h) => ({t: now - (21 - h) * H, litres: 130, produced: 70}));
    assert.deepEqual(await reads(tank.model, whole), [3], 'the day is known: in the background');
    assert.deepEqual(await reads(tank.model, whole.filter((_, h) => h < 12 || h > 14)), [2], 'the app was off for hours today');
    assert.deepEqual(await reads(undefined, whole), [2], 'nothing learned yet');
});
