/** The start recommendation: the curve offset that holds the thermostat, from the house model or
 *  a rough fit on the history, shown in Heating setup and set (or told) when Autopilot starts. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {sProfile} from '../drivers/nibe_s/profile';
import {dayNumber} from '../lib/hotwater';
import {DEFAULT_STEP_K, MAX_STEPS, OFFSET_RANGE, RECOMMEND_MIN_DAYS, REPEAT_DAYS, choiceAppliesStart, curveVerdict, readCurveStore, startFineTune,
    startCurve, startRecommendation, trimShiftFor} from '../lib/autopilot/curve-advice';

const loader = Module as any;
const originalLoad = loader._load;
class HomeyBase {}
let DeviceClass: any;
// Analytics with consent and only the Amplitude client replaced.
const sent: [string, any][] = [];
const done = {promise: Promise.resolve({code: 200})};
try {
    loader._load = function (id: string, ...args: any[]) {
        if (id === '@amplitude/analytics-node') return {Identify: class { set() {} }, createInstance: () => ({init: () => done, setOptOut() {}, identify: () => done,
            track: (name: string, {app, ...properties}: any) => { sent.push([name, properties]); return done; }})};
        return id === 'homey' ? {Device: HomeyBase, Driver: HomeyBase} : originalLoad.call(this, id, ...args);
    };
    const kept = new Map<string, any>();
    require('../lib/analytics').setAnalyticsConsent({settings: {get: (k: string) => kept.get(k) ?? null, set: (k: string, v: any) => kept.set(k, v)},
        manifest: {id: 'com.nibe.local', version: '1.9.0'}}, true);
    DeviceClass = require('../lib/device').NibePumpDevice;
} finally {
    loader._load = originalLoad;
}

const GAIN = 1.2;
const base = {offset: 3, curveGain: GAIN, stepK: DEFAULT_STEP_K, days: 14, ready: false};
/** The base offset that asks for `steps` offset steps. */
const baseOffsetFor = (steps: number) => steps * DEFAULT_STEP_K / GAIN;

test('a curve too low: the offset rises by the steps the base offset asks for', () => {
    const rec = startRecommendation({...base, baseOffset: baseOffsetFor(3)})!;
    assert.deepEqual([rec.from, rec.to], [3, 6]);
});

test('a curve that fits: the offset stays', () => {
    const rec = startRecommendation({...base, baseOffset: baseOffsetFor(0.3)})!;
    assert.equal(rec.to, rec.from);
});

test('a curve too high: the offset falls the whole way at the start, within the pump\'s range', () => {
    assert.equal(startRecommendation({...base, baseOffset: baseOffsetFor(-2)})!.to, 1);
    // No 3-step cap at the start: the owner is shown what the home needs (Curve check keeps it).
    assert.equal(startRecommendation({...base, baseOffset: baseOffsetFor(-9)})!.to, 3 - 9);
    assert.equal(startRecommendation({...base, baseOffset: baseOffsetFor(-20)})!.to, OFFSET_RANGE[0]);
    assert.equal(startRecommendation({...base, offset: 9, baseOffset: baseOffsetFor(3)})!.to, OFFSET_RANGE[1]);
});

test('too little history: no recommendation, unless the model is ready', () => {
    assert.equal(startRecommendation({...base, days: RECOMMEND_MIN_DAYS - 1, baseOffset: baseOffsetFor(3)}), undefined);
    assert.equal(startRecommendation({...base, days: RECOMMEND_MIN_DAYS, baseOffset: baseOffsetFor(3)})!.to, 6);
    assert.equal(startRecommendation({...base, days: 2, ready: true, baseOffset: baseOffsetFor(3)})!.to, 6);
    assert.equal(startRecommendation({...base, baseOffset: undefined}), undefined);
    assert.equal(startRecommendation({...base, curveGain: undefined, baseOffset: 2}), undefined);
});

test('the start\'s change may be fine-tuned within the month; another change may not', () => {
    const today = 20_000;
    const samples = [0, 1, 2].map((k) => ({day: today - k, level: baseOffsetFor(1), te: 0}));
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
function heating(choice: 'auto' | 'self', stored: Record<string, any> = {}, estimate: any = {baseOffset: baseOffsetFor(3), te: 2, curveGain: GAIN,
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
            await d.curveControl.curveOffsetRead(value);
        },
        homey: {__: (key: string, t: Record<string, string> = {}) => `${key} ${JSON.stringify(t)}`,
            notifications: {createNotification: async ({excerpt}: {excerpt: string}) => { notes.push(excerpt); }}},
        log: () => {}, error: (...args: any[]) => { throw new Error(args.join(' ')); },
    });
    return {d, store, writes, notes};
}

test('start with "auto": the offset is written once and the base offset is the estimate less what the curve now gives', async () => {
    const {d, store, writes, notes} = heating('auto');
    await d.curveControl.applyStartCurve();
    assert.deepEqual(writes, [[sProfile.autopilotFeed!.curveOffset, 6]]);
    const curve = readCurveStore(store.get('autopilotHeatCurve'));
    assert.deepEqual(curve.start, {day: curve.wrote, from: 3, to: 6, applied: true});
    assert.deepEqual([curve.adjusted?.from, curve.adjusted?.to, curve.offset], [3, 6, 6], 'kept for Undo');
    // The estimate less the hand-over, once: the read-back sees the offset already stored.
    const expected = baseOffsetFor(3) + trimShiftFor(3, GAIN, DEFAULT_STEP_K);
    assert.ok(Math.abs(store.get('autopilotLevel').b - expected) < 1e-9, `${store.get('autopilotLevel').b} vs ${expected}`);
    assert.ok(Math.abs(store.get('autopilotLevel').b) < 0.2, 'about 0 left for the base offset');
    assert.equal(notes.length, 1);
    assert.match(notes[0], /curve\.adjusted/);
    // A second start within the month writes nothing.
    await d.curveControl.applyStartCurve();
    assert.equal(writes.length, 1);
});

test('start with "auto" sets the base offset whatever the feed had stored', async () => {
    const {d, store} = heating('auto', {autopilotLevel: {b: 4, ring: []}});
    await d.curveControl.applyStartCurve();
    assert.ok(Math.abs(store.get('autopilotLevel').b - (baseOffsetFor(3) + trimShiftFor(3, GAIN, DEFAULT_STEP_K))) < 1e-9);
});

test('start with "self": nothing is written, the owner is told and Setup keeps it; the base offset is the estimate', async () => {
    const {d, store, writes, notes} = heating('self');
    await d.curveControl.applyStartCurve();
    assert.equal(writes.length, 0);
    assert.equal(store.get('autopilotLevel').b, baseOffsetFor(3));
    assert.deepEqual(readCurveStore(store.get('autopilotHeatCurve')).start?.applied, false);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /curve\.advise/);
});

test('start with a curve that fits, or too little history: nothing written or told', async () => {
    for (const estimate of [{baseOffset: 0.1, te: 2, curveGain: GAIN, days: 14, ready: false}, null]) {
        const {d, writes, notes} = heating('auto', {}, estimate);
        await d.curveControl.applyStartCurve();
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

test('a curve write the pump refuses at start stores nothing: offset, base offset and Setup as they were', async () => {
    const {d, store, notes} = heating('auto', {autopilotLevel: {b: 4, ring: []}});
    const before = JSON.parse(JSON.stringify([...store]));
    d.writeRegister = async () => { throw new Error('Not connected to your heat pump'); };
    await assert.rejects(d.curveControl.applyStartCurve(), /Not connected/);
    assert.deepEqual(JSON.parse(JSON.stringify([...store])), before);
    assert.equal(notes.length, 0);
    // The next start tries again: nothing says it was written.
    const writes: number[] = [];
    d.writeRegister = async (_r: any, v: number) => { writes.push(v); await d.curveControl.curveOffsetRead(v); };
    await d.curveControl.applyStartCurve();
    assert.deepEqual(writes, [6]);
});

test('a later start (re-Verify) leaves the curve and a learned base offset alone', async () => {
    // Started before: the flag, or a base offset that learned on live slots (a device from before the flag).
    const learned = {b: 4, ring: [{slot: 1, target: 22.5, b: 4, shift: 0, usable: true, ti: 22.4, busy: false}]};
    for (const stored of [{autopilotHeatingRan: true, autopilotLevel: {b: 4, ring: []}}, {autopilotLevel: learned}]) {
        const {d, store, writes, notes} = heating('auto', stored);
        await d.curveControl.applyStartCurve();
        assert.deepEqual([writes.length, notes.length, store.get('autopilotLevel').b], [0, 0, 4]);
    }
    // A first start that went through sets the flag; a Simulated ring (nothing usable) is no start.
    const sim = heating('self', {autopilotLevel: {b: 0, ring: [{slot: 1, target: 22.5, b: 0, shift: 0, usable: false}]}});
    await sim.d.curveControl.applyStartCurve();
    assert.equal(sim.store.get('autopilotHeatingRan'), true);
    assert.equal(sim.notes.length, 1);
});

test('"self" with the recommended offset already set: no raise again, the base offset only what is left', async () => {
    // The fit's curve ran at offset 3 and wants 6; the owner has set 6 since, before the start.
    const {d, store, writes, notes} = heating('self', {autopilotHeatCurve: {choice: 'self', samples: [], offset: 6}},
        {baseOffset: baseOffsetFor(3), te: 2, curveGain: GAIN, stepK: DEFAULT_STEP_K, fitOffset: 3, days: 14, ready: false}, 6);
    assert.deepEqual([d.heatCurveStatus().recommend.from, d.heatCurveStatus().recommend.to], [6, 6], 'Setup: the curve fits');
    await d.curveControl.applyStartCurve();
    assert.deepEqual([writes.length, notes.length], [0, 0]);
    assert.equal(readCurveStore(store.get('autopilotHeatCurve')).start, undefined, 'nothing stored to raise');
    // The base offset is the estimate handed over to the offset in force: about 0, not the estimate again.
    assert.ok(Math.abs(store.get('autopilotLevel').b) < 1e-9, `b ${store.get('autopilotLevel').b}`);
});

test('the start\'s steps and its hand-over use the same gain; no gain, no write', () => {
    const plan = startCurve({...base, baseOffset: baseOffsetFor(3), ranBefore: false, choice: 'auto', away: false, today: 100})!;
    assert.deepEqual([plan.write, plan.advice.to], [true, 6]);
    assert.ok(Math.abs(plan.baseOffset + plan.handOver - (baseOffsetFor(3) + trimShiftFor(3, GAIN, DEFAULT_STEP_K))) < 1e-9);
    assert.equal(startCurve({...base, baseOffset: baseOffsetFor(3), curveGain: undefined, ranBefore: false, choice: 'auto', away: false, today: 100}), undefined);
});

test('during Away: no recommendation in Setup, nothing at a start', async () => {
    const {d, store, writes, notes} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}});
    d.autopilotAway = () => true;
    assert.equal(d.heatCurveStatus().recommend, null);
    await d.curveControl.applyStartCurve();
    assert.deepEqual([writes.length, notes.length, store.get('autopilotLevel')], [0, 0, undefined]);
});

test('the start sets the curve on the owner\'s word even the day Autopilot last wrote it: the month\'s wait is Curve check\'s', () => {
    const at = {...base, baseOffset: baseOffsetFor(3), ranBefore: false, choice: 'auto' as const, away: false, today: 100};
    assert.equal(startCurve(at)!.write, true);
    assert.equal(startCurve({...at, choice: 'self'})!.write, false, '"Tell me" only tells');
});

test('Heating setup, a curve too low: what the recommendation stands on, recommended the whole way', () => {
    const stepK = 1.53;
    const {d} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 3}},
        {baseOffset: 6.2 / GAIN, te: 2, curveGain: GAIN, stepK, offsets: [5, 6, 7], days: 14, ready: false, readings: 1308, windowDays: 14, heatLoss: 271.6});
    const status = d.heatCurveStatus();
    assert.ok(Math.abs(status.recommend.supplyK - 6.2) < 1e-9);
    assert.deepEqual({...status.recommend, supplyK: undefined}, {from: 3, to: 7, target: 22.5, days: 14, needed: 7,
        supplyK: undefined, stepK, measured: true, offsets: [5, 6, 7], readings: 1308, heatLoss: 272});
    assert.equal(status.wait, null);
});

test('Heating setup, a curve that fits: needed and recommended are the offset in force; a step not measured is NIBE\'s', () => {
    const {d} = heating('auto', {autopilotHeatCurve: {choice: 'auto', samples: [], offset: 6}},
        {baseOffset: 0.3 / GAIN, te: 2, curveGain: GAIN, days: 9, ready: true, readings: 700, windowDays: 9}, 6);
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

test('the hourly check tells a steady base offset as a curve offset once, and keeps the warning', async () => {
    const today = dayNumber(Date.now());
    const samples = Array.from({length: 10}, (_, i) => ({day: today - 10 + i, level: 4, te: 2, target: 22.5}));
    const {d, store, writes} = heating('self', {autopilotSettling: {start: '2026-11-28', settled: '2026-12-02'}});
    store.set('autopilotHeatCurve', {...readCurveStore(store.get('autopilotHeatCurve')), samples});
    d.autopilot.curveFacts = () => ({curveGain: GAIN, stepK: DEFAULT_STEP_K, te: 2, readyAt: Date.now() - 30 * 86_400_000});
    const warnings: (string | undefined)[] = [];
    Object.assign(d.curveControl.hooks, {showAdviceWarning: async (w?: string) => { warnings.push(w); }});
    d.heatingMode = 'live';
    d.heatingFeed = {learnedBaseOffset: 4, baseOffsetGap: 0};
    assert.match(await d.curveControl.checkHeatCurve(), /curve\.advise/);
    assert.equal(await d.curveControl.checkHeatCurve(), undefined, 'told once');
    assert.deepEqual(warnings.map((w) => /warning_offset/.test(w ?? '')), [true, true]);
    assert.equal(writes.length, 0, 'the owner sets it');
});

test('analytics: each heat curve change once, by who made it, and what the owner is asked to do', async () => {
    const today = dayNumber(Date.now());
    sent.length = 0;
    const start = heating('auto');
    await start.d.curveControl.applyStartCurve();
    assert.deepEqual(sent, [['Changed Heat Curve', {changed_by: 'autopilot', curve_reason: 'start', curve_direction: 'up', curve_steps: 3}]]);

    // The hourly check's write reads itself back: still one event. Then someone else, then Undo.
    const samples = Array.from({length: 10}, (_, i) => ({day: today - 10 + i, level: baseOffsetFor(1), te: 2, target: 22.5}));
    const check = (choice: 'auto' | 'self') => {
        const h = heating(choice, {autopilotSettling: {start: '2026-11-28', settled: '2026-12-02'}, autopilotHeatCurve: {choice, samples, offset: 3}});
        h.d.autopilot.curveFacts = () => ({curveGain: GAIN, stepK: DEFAULT_STEP_K, te: 2, readyAt: Date.now() - 30 * 86_400_000});
        Object.assign(h.d.curveControl.hooks, {showAdviceWarning: async () => {}});
        h.d.heatingMode = 'live';
        h.d.heatingFeed = {learnedBaseOffset: baseOffsetFor(1), baseOffsetGap: 0, shiftBaseOffset() {}};
        return h;
    };
    sent.length = 0;
    const {d} = check('auto');
    await d.curveControl.checkHeatCurve();
    assert.deepEqual(sent, [['Changed Heat Curve', {changed_by: 'autopilot', curve_reason: 'check', curve_direction: 'up', curve_steps: 1}]]);
    sent.length = 0;
    await d.curveControl.undoCurveAdjust();
    assert.deepEqual(sent, [['Changed Heat Curve', {changed_by: 'undo', curve_direction: 'down', curve_steps: 1}]]);
    sent.length = 0;
    await d.curveControl.curveOffsetRead(5);
    assert.deepEqual(sent, [['Changed Heat Curve', {changed_by: 'other', curve_direction: 'up', curve_steps: 2}]]);
    sent.length = 0;
    d.heatingMode = 'off';
    await d.curveControl.curveOffsetRead(4);
    assert.deepEqual(sent, [], 'the curve is the owner\'s alone while Autopilot is off');
    await check('self').d.curveControl.checkHeatCurve();
    assert.deepEqual(sent, [['Suggested Heat Curve', {curve_reason: 'check', curve_direction: 'up', curve_steps: 1}]]);
});

test('analytics: the week and the milestones go out once, from the device\'s own stores', async t => {
    const at = (date: string) => Date.parse(`${date}T00:00:00Z`);
    let now = at('2026-12-30') + 3_600_000;
    t.mock.method(Date, 'now', () => now);
    const days = Array.from({length: 7}, (_, i) => ({date: `2026-12-${21 + i}`, tiers: [5, 3, 2], cost: 19, mean: 2, overMean: 0, live: 1}));
    const {d, store} = heating('auto', {autopilotSmartMode: 'autopilot', autopilotRange: 'save', autopilotSavingsDays: days,
        autopilotModeMarks: [{at: at('2026-12-19'), live: true}], autopilotChoiceMarks: [{at: at('2026-12-19'), mode: 'save'}],
        autopilotStarted: {on: at('2026-12-19'), told: []}, autopilotSettling: {start: '2026-12-22', days: [], settled: '2026-12-25'}});
    d.homey.clock = {getTimezone: () => 'UTC'};
    d.comfortLog = () => [];
    d.smartMode = () => 'autopilot';
    sent.length = 0;
    await d.reportResults();
    assert.deepEqual(sent, [], 'not before the house model is read after a start');
    d.autopilot.houseSummary = () => ({ready: true, missing: []});
    await d.reportResults();
    assert.deepEqual(sent, [
        ['Scored Autopilot Week', {role: 'heating', autopilot_mode: 'save', days_run: 7, learning_step: 'calibrating', days_compared: 7, saved_percent: 5}],
        ['Reached Autopilot Milestone', {role: 'heating', milestone: 'learned', days_since_start: 11}],
        ['Reached Autopilot Milestone', {role: 'heating', milestone: 'settled', days_since_start: 6}],
        ['Reached Autopilot Milestone', {role: 'heating', milestone: 'first_saving', days_since_start: 8}]]);
    sent.length = 0; now += 3_600_000;
    await d.reportResults();
    assert.deepEqual(sent, []);
    // The mode is kept over time as it changes, and a function that ran before has no start to count from.
    d.heatingRange = () => 'balanced';
    await d.noteMode();
    assert.deepEqual(store.get('autopilotChoiceMarks').map((m: any) => m.mode), ['save', 'balanced']);
    store.set('autopilotStarted', {told: []});
    await d.reportResults();
    assert.deepEqual(sent, []);
});

test('analytics: a day with a restart in it is still scored, once', () => {
    const slotAt = (iso: string) => Math.floor(Date.parse(iso) / 900_000);
    const first = slotAt('2026-12-30T00:00:00Z'), restart = first + 50;
    const store = new Map<string, any>();
    const device = () => Object.assign(heating('auto').d, {homey: {clock: {getTimezone: () => 'UTC'}},
        getStoreValue: (k: string) => store.get(k), setStoreValue: async (k: string, v: any) => { store.set(k, JSON.parse(JSON.stringify(v))); },
        heatingMode: 'autopilot', heatingRange: () => 'balanced', heatingLimits: () => ({lower: 1, upper: 1}),
        heatingTarget: () => 21, autopilotAway: () => false, expensiveAt: () => false});
    sent.length = 0;
    let d = device();
    for (let slot = first; slot <= restart; slot++) d.scoreHeatingSlot(slot, 19);
    d = device();
    for (let slot = restart; slot < first + 98; slot++) d.scoreHeatingSlot(slot, 21);
    // 51 slots below the range, 12.75 h; the slot of the restart counts once.
    assert.deepEqual(sent.filter(([name]) => name === 'Scored Autopilot Day').map(([, p]) => p),
        [{role: 'heating', indoor_off_target: '0.7-1.5', hours_outside_range: 13, simulation: false}]);
});
