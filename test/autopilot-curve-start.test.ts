/** The start recommendation: the curve offset that holds the thermostat, from the house model or
 *  a rough fit on the history, shown in Heating setup and set (or told) when Autopilot starts. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {DEFAULT_STEP_K, MAX_STEPS, OFFSET_RANGE, RECOMMEND_MIN_DAYS, REPEAT_DAYS, curveVerdict, readCurveStore, startFineTune,
    startRecommendation, trimShiftFor} from '../lib/autopilot/curve-advice';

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

const GAIN = 1.2;
const base = {offset: 3, curveGain: GAIN, stepK: DEFAULT_STEP_K, days: 14, ready: false};
/** The level that asks for `steps` offset steps. */
const levelFor = (steps: number) => steps * DEFAULT_STEP_K / GAIN;

test('a curve too low: the offset rises by the steps the level asks for', () => {
    const rec = startRecommendation({...base, level: levelFor(3)})!;
    assert.deepEqual([rec.from, rec.to], [3, 6]);
});

test('a curve that fits: the offset stays', () => {
    const rec = startRecommendation({...base, level: levelFor(0.3)})!;
    assert.equal(rec.to, rec.from);
});

test('a curve too high: the offset falls, at most MAX_STEPS and within the pump\'s range', () => {
    assert.equal(startRecommendation({...base, level: levelFor(-2)})!.to, 1);
    assert.equal(startRecommendation({...base, level: levelFor(-9)})!.to, 3 - MAX_STEPS);
    assert.equal(startRecommendation({...base, offset: 9, level: levelFor(3)})!.to, OFFSET_RANGE[1]);
});

test('too little history: no recommendation, unless the model is ready', () => {
    assert.equal(startRecommendation({...base, days: RECOMMEND_MIN_DAYS - 1, level: levelFor(3)}), undefined);
    assert.equal(startRecommendation({...base, days: RECOMMEND_MIN_DAYS, level: levelFor(3)})!.to, 6);
    assert.equal(startRecommendation({...base, days: 2, ready: true, level: levelFor(3)})!.to, 6);
    assert.equal(startRecommendation({...base, level: undefined}), undefined);
    assert.equal(startRecommendation({...base, curveGain: undefined, level: 2}), undefined);
});

test('the start\'s change may be fine-tuned within the month; another change may not', () => {
    const today = 20_000;
    const samples = [0, 1, 2].map((k) => ({day: today - k, level: levelFor(1), te: 0}));
    const input = {today, samples, readyDays: 10, offset: 6, curveGain: GAIN, stepK: DEFAULT_STEP_K, changed: today - 8, wrote: today - 8};
    assert.equal(curveVerdict(input), undefined, 'within REPEAT_DAYS of a write');
    const fromStart = readCurveStore({choice: 'auto', wrote: today - 8, adjusted: {day: today - 8, at: 0, from: 3, to: 6},
        start: {day: today - 8, from: 3, to: 6, applied: true}});
    assert.ok(startFineTune(fromStart));
    assert.equal(curveVerdict({...input, fineTune: startFineTune(fromStart)})!.to, 7);
    // Undone (adjusted cleared), or a later write of its own: the month's wait holds.
    assert.ok(!startFineTune({...fromStart, adjusted: undefined}));
    assert.ok(!startFineTune({...fromStart, wrote: today - 2, adjusted: {day: today - 2, at: 0, from: 6, to: 7}}));
    assert.ok(today - fromStart.wrote! < REPEAT_DAYS);
});

/** A Heating device with the pump faked at the register: the offset reads `offset`, a write reads
 *  itself back (`curveOffsetRead`), as setValue does. */
function heating(choice: 'auto' | 'self', stored: Record<string, any> = {}, estimate: any = {level: levelFor(3), te: 2, curveGain: GAIN,
    stepK: DEFAULT_STEP_K, days: 14, ready: false}) {
    const d = new DeviceClass();
    const store = new Map<string, any>([['autopilotHeatCurve', {choice, samples: []}], ...Object.entries(stored)]);
    const writes: [string, number][] = [];
    const notes: string[] = [];
    let offset = 3;
    Object.assign(d, {
        profile: sProfile, role: 'heating',
        autopilot: {curveEstimate: () => estimate ?? undefined, curveFacts: () => ({curveGain: GAIN, stepK: DEFAULT_STEP_K})},
        getCapabilityValue: (id: string) => (id === 'target_temperature' ? 22.5 : undefined),
        hasCapability: () => false,
        getStoreValue: (k: string) => store.get(k), setStoreValue: async (k: string, v: any) => { store.set(k, v); },
        unsetStoreValue: async (k: string) => { store.delete(k); },
        readNamed: async () => offset,
        writeRegister: async (register: any, value: number) => {
            writes.push([register.name, value]);
            offset = value;
            await d.curveOffsetRead(value);
        },
        homey: {__: (key: string, t: Record<string, string> = {}) => `${key} ${JSON.stringify(t)}`,
            notifications: {createNotification: async ({excerpt}: {excerpt: string}) => { notes.push(excerpt); }}},
        log: () => {}, error: (...args: any[]) => { throw new Error(args.join(' ')); },
    });
    return {d, store, writes, notes};
}

test('start with "auto": the offset is written once and the level is the estimate less what the curve now gives', async () => {
    const {d, store, writes, notes} = heating('auto');
    await d.applyStartCurve();
    assert.deepEqual(writes, [[sProfile.autopilotFeed!.curveOffset, 6]]);
    const curve = readCurveStore(store.get('autopilotHeatCurve'));
    assert.deepEqual(curve.start, {day: curve.wrote, from: 3, to: 6, applied: true});
    assert.deepEqual([curve.adjusted?.from, curve.adjusted?.to, curve.offset], [3, 6, 6], 'kept for Undo');
    // The estimate less the hand-over, once: the read-back sees the offset already stored.
    const expected = levelFor(3) + trimShiftFor(3, GAIN, DEFAULT_STEP_K);
    assert.ok(Math.abs(store.get('autopilotLevel').b - expected) < 1e-9, `${store.get('autopilotLevel').b} vs ${expected}`);
    assert.ok(Math.abs(store.get('autopilotLevel').b) < 0.2, 'about 0 left for the level');
    assert.equal(notes.length, 1);
    assert.match(notes[0], /curve\.adjusted/);
    // A second start within the month writes nothing.
    await d.applyStartCurve();
    assert.equal(writes.length, 1);
});

test('start with "auto" sets the level whatever the feed had stored', async () => {
    const {d, store} = heating('auto', {autopilotLevel: {b: 4, ring: []}});
    await d.applyStartCurve();
    assert.ok(Math.abs(store.get('autopilotLevel').b - (levelFor(3) + trimShiftFor(3, GAIN, DEFAULT_STEP_K))) < 1e-9);
});

test('start with "self": nothing is written, the owner is told and Setup keeps it; the level is the estimate', async () => {
    const {d, store, writes, notes} = heating('self');
    await d.applyStartCurve();
    assert.equal(writes.length, 0);
    assert.equal(store.get('autopilotLevel').b, levelFor(3));
    assert.deepEqual(readCurveStore(store.get('autopilotHeatCurve')).start?.applied, false);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /curve\.advise/);
});

test('start with a curve that fits, or too little history: nothing written or told', async () => {
    for (const estimate of [{level: 0.1, te: 2, curveGain: GAIN, days: 14, ready: false}, null]) {
        const {d, writes, notes} = heating('auto', {}, estimate);
        await d.applyStartCurve();
        assert.equal(writes.length + notes.length, 0);
    }
});

test('Heating setup gets the recommendation with the target and its window', () => {
    const {d} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}});
    assert.deepEqual(d.heatCurveStatus().recommend, {from: 3, to: 6, target: 22.5, days: 14});
    const none = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}}, null);
    assert.equal(none.d.heatCurveStatus().recommend, null);
});

test('a curve write the pump refuses at start stores nothing: offset, level and Setup as they were', async () => {
    const {d, store, notes} = heating('auto', {autopilotLevel: {b: 4, ring: []}});
    const before = JSON.parse(JSON.stringify([...store]));
    d.writeRegister = async () => { throw new Error('Not connected to your heat pump'); };
    await assert.rejects(d.applyStartCurve(), /Not connected/);
    assert.deepEqual(JSON.parse(JSON.stringify([...store])), before);
    assert.equal(notes.length, 0);
    // The next start tries again: nothing says it was written.
    const writes: number[] = [];
    d.writeRegister = async (_r: any, v: number) => { writes.push(v); await d.curveOffsetRead(v); };
    await d.applyStartCurve();
    assert.deepEqual(writes, [6]);
});
