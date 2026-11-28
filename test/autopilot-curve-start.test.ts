/** The start recommendation: the curve offset that holds the thermostat, from the house model or
 *  a rough fit on the history, shown in Heating setup and set (or told) when Autopilot starts. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {DEFAULT_STEP_K, MAX_STEPS, OFFSET_RANGE, RECOMMEND_MIN_DAYS, REPEAT_DAYS, choiceAppliesStart, curveVerdict, ownerChangedSince, readCurveStore, startFineTune,
    startCurve, startRecommendation, trimShiftFor} from '../lib/autopilot/curve-advice';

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

test('a curve too high: the offset falls the whole way at the start, within the pump\'s range', () => {
    assert.equal(startRecommendation({...base, level: levelFor(-2)})!.to, 1);
    // No 3-step cap at the start: the owner is shown what the home needs (Curve check keeps it).
    assert.equal(startRecommendation({...base, level: levelFor(-9)})!.to, 3 - 9);
    assert.equal(startRecommendation({...base, level: levelFor(-20)})!.to, OFFSET_RANGE[0]);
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
    stepK: DEFAULT_STEP_K, days: 14, ready: false}, at = 3) {
    const d = new DeviceClass();
    const store = new Map<string, any>([['autopilotHeatCurve', {choice, samples: []}], ...Object.entries(stored)]);
    const writes: [string, number][] = [];
    const notes: string[] = [];
    let offset = at;
    Object.assign(d, {
        profile: sProfile, role: 'heating',
        autopilot: {curveEstimate: () => estimate ?? undefined, houseSummary: () => undefined, curveFacts: () => ({curveGain: GAIN, stepK: DEFAULT_STEP_K})},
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
    assert.deepEqual(d.heatCurveStatus().recommend, {from: 3, to: 6, target: 22.5, days: 14, needed: 6, supplyK: 3 * DEFAULT_STEP_K,
        stepK: DEFAULT_STEP_K, measured: true});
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

test('a later start (re-Verify) leaves the curve and a learned level alone', async () => {
    // Started before: the flag, or a level that learned on live slots (a device from before the flag).
    const learned = {b: 4, ring: [{slot: 1, target: 22.5, b: 4, shift: 0, usable: true, ti: 22.4, busy: false}]};
    for (const stored of [{autopilotHeatingRan: true, autopilotLevel: {b: 4, ring: []}}, {autopilotLevel: learned}]) {
        const {d, store, writes, notes} = heating('auto', stored);
        await d.applyStartCurve();
        assert.deepEqual([writes.length, notes.length, store.get('autopilotLevel').b], [0, 0, 4]);
    }
    // A first start that went through sets the flag; a Simulated ring (nothing usable) is no start.
    const sim = heating('self', {autopilotLevel: {b: 0, ring: [{slot: 1, target: 22.5, b: 0, shift: 0, usable: false}]}});
    await sim.d.applyStartCurve();
    assert.equal(sim.store.get('autopilotHeatingRan'), true);
    assert.equal(sim.notes.length, 1);
});

test('"self" with the recommended offset already set: no raise again, the level only what is left', async () => {
    // The fit's curve ran at offset 3 and wants 6; the owner has set 6 since, before the start.
    const {d, store, writes, notes} = heating('self', {autopilotHeatCurve: {choice: 'self', samples: [], offset: 6}},
        {level: levelFor(3), te: 2, curveGain: GAIN, stepK: DEFAULT_STEP_K, fitOffset: 3, days: 14, ready: false}, 6);
    assert.deepEqual([d.heatCurveStatus().recommend.from, d.heatCurveStatus().recommend.to], [6, 6], 'Setup: the curve fits');
    await d.applyStartCurve();
    assert.deepEqual([writes.length, notes.length], [0, 0]);
    assert.equal(readCurveStore(store.get('autopilotHeatCurve')).start, undefined, 'nothing stored to raise');
    // The level is the estimate handed over to the offset in force: about 0, not the estimate again.
    assert.ok(Math.abs(store.get('autopilotLevel').b) < 1e-9, `b ${store.get('autopilotLevel').b}`);
});

test('the start\'s steps and its hand-over use the same gain; no gain, no write', () => {
    const plan = startCurve({...base, level: levelFor(3), ranBefore: false, choice: 'auto', away: false, today: 100})!;
    assert.deepEqual([plan.write, plan.advice.to], [true, 6]);
    assert.ok(Math.abs(plan.level + plan.handOver - (levelFor(3) + trimShiftFor(3, GAIN, DEFAULT_STEP_K))) < 1e-9);
    assert.equal(startCurve({...base, level: levelFor(3), curveGain: undefined, ranBefore: false, choice: 'auto', away: false, today: 100}), undefined);
});

test('during Away: no recommendation in Setup, nothing at a start', async () => {
    const {d, store, writes, notes} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}, autopilotHome: 22.5});
    d.autopilotAway = () => true;
    assert.equal(d.heatCurveStatus().recommend, null);
    await d.applyStartCurve();
    assert.deepEqual([writes.length, notes.length, store.get('autopilotLevel')], [0, 0, undefined]);
});

test('the first start may set the curve when the owner changed it after Autopilot\'s last write', () => {
    const at = {...base, level: levelFor(3), ranBefore: false, choice: 'auto' as const, away: false, today: 100};
    // Autopilot wrote yesterday and nobody touched it since: the month's wait holds.
    assert.equal(startCurve({...at, wrote: 99, changed: 99})!.write, false);
    // The owner set it today, after that write: the start may set it again.
    assert.equal(startCurve({...at, wrote: 99, changed: 100})!.write, true);
});

test('an owner change the same day as Autopilot\'s write counts when it came after it', () => {
    const at = {...base, level: levelFor(3), ranBefore: false, choice: 'auto' as const, away: false, today: 100, wrote: 100, changed: 100};
    assert.equal(startCurve({...at, ownerSince: false})!.write, false);
    assert.equal(startCurve({...at, ownerSince: true})!.write, true);
});

test('Heating setup, a curve too low: what the recommendation stands on, recommended the whole way', () => {
    const stepK = 1.53;
    const {d} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}},
        {level: 6.2 / GAIN, te: 2, curveGain: GAIN, stepK, offsets: [5, 6, 7], days: 14, ready: false, readings: 1308, windowDays: 14, heatLoss: 271.6});
    const status = d.heatCurveStatus();
    assert.ok(Math.abs(status.recommend.supplyK - 6.2) < 1e-9);
    assert.deepEqual({...status.recommend, supplyK: undefined}, {from: 3, to: 7, target: 22.5, days: 14, needed: 7,
        supplyK: undefined, stepK, measured: true, offsets: [5, 6, 7], readings: 1308, heatLoss: 272});
    assert.equal(status.wait, null);
});

test('Heating setup, a curve that fits: needed and recommended are the offset in force; a step not measured is NIBE\'s', () => {
    const {d} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 6}},
        {level: 0.3 / GAIN, te: 2, curveGain: GAIN, days: 9, ready: true, readings: 700, windowDays: 9}, 6);
    const rec = d.heatCurveStatus().recommend;
    assert.deepEqual([rec.from, rec.to, rec.needed, rec.days, rec.readings], [6, 6, 6, 9, 700]);
    assert.deepEqual([rec.stepK, rec.measured], [DEFAULT_STEP_K, false]);
    // What the model does not have is left out, never filled in.
    assert.equal('offsets' in rec || 'heatLoss' in rec, false);
});

test('Heating setup with too little history: no recommendation, the days it has and needs', () => {
    const {d} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}}, null);
    const summary = {days: 2, ready: false};
    d.autopilot.houseSummary = () => summary;
    assert.deepEqual([d.heatCurveStatus().recommend, d.heatCurveStatus().wait], [null, {days: 2, needed: RECOMMEND_MIN_DAYS}]);
    // Enough days (or a ready model) without a recommendation, no model, or Away: nothing to count down.
    summary.days = RECOMMEND_MIN_DAYS;
    assert.equal(d.heatCurveStatus().wait, null);
    summary.days = 2;
    d.autopilotAway = () => true;
    assert.equal(d.heatCurveStatus().wait, null);
    d.autopilotAway = () => false;
    d.autopilot.houseSummary = () => undefined;
    assert.equal(d.heatCurveStatus().wait, null);
});

test('ownerChangedSince: the owner\'s change against Autopilot\'s last write, to the minute', () => {
    const base = readCurveStore(undefined);
    assert.equal(ownerChangedSince(base), undefined, 'no change on record says nothing');
    assert.equal(ownerChangedSince({...base, changedAt: 100}), true, 'a change with no write of Autopilot\'s is the owner\'s');
    assert.equal(ownerChangedSince({...base, changedAt: 100, wroteAt: 200}), false);
    assert.equal(ownerChangedSince({...base, changedAt: 300, wroteAt: 200}), true);
    // A store from before wroteAt: Autopilot's change still in force dates its write.
    assert.equal(ownerChangedSince({...base, changedAt: 100, adjusted: {day: 1, at: 200, from: 3, to: 7}}), false);
    assert.equal(ownerChangedSince({...base, changedAt: 300, adjusted: {day: 1, at: 200, from: 3, to: 7}}), true);
});

test('choiceAppliesStart: "Set it for me" applies the start only live, and only with none in force', () => {
    const base = readCurveStore(undefined);
    assert.equal(choiceAppliesStart(base, 'auto', true), true, 'no start yet');
    assert.equal(choiceAppliesStart(base, 'auto', false), false, 'not while Simulated or off');
    assert.equal(choiceAppliesStart(base, 'self', true), false);
    const told = {...base, offset: 3, start: {day: 1, from: 3, to: 7, applied: false}};
    assert.equal(choiceAppliesStart(told, 'auto', true), true, 'a start only told: Tell me to Set it for me applies it');
    const applied = {...base, offset: 7, start: {day: 1, from: 3, to: 7, applied: true}};
    assert.equal(choiceAppliesStart(applied, 'auto', true), false, 'the start in force: nothing again');
    assert.equal(choiceAppliesStart({...applied, offset: 3}, 'auto', true), true, 'the owner moved off it: setup redone applies it again');
});
