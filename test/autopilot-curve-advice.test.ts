import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_STEP_K, MAX_STEPS, OWNER_SETTLE_DAYS, READY_DAYS_BEFORE, REPEAT_DAYS, CurveSample, addSample, curveVerdict, isNews, readCurveStore,
    trimShiftFor, noteDay} from '../lib/autopilot/curve-advice';

/** The verdict where it asks for a change. */
const curveAdvice = (input: Parameters<typeof curveVerdict>[0]) => {
    const verdict = curveVerdict(input);
    return verdict && verdict.to !== verdict.from ? verdict : undefined;
};

const days = (n: number, integral: (d: number) => number, te: (d: number) => number = () => 2): CurveSample[] =>
    Array.from({length: n}, (_, d) => ({day: 100 + d, level: integral(d), te: te(d)}));
const base = {today: 109, readyDays: 8, offset: 0, curveGain: 1.2, stepK: 1.5};

test('a steady learned trim becomes a curve offset, in the pump\'s own steps', () => {
    // 2 K of fed outdoor on a curve of 1.2 supply K per K: 2.4 K of supply, 1.5 K a step: 2 steps.
    const advice = curveAdvice({...base, samples: days(10, () => 2)});
    assert.deepEqual({from: advice?.from, to: advice?.to}, {from: 0, to: 2});
    // Too warm: down.
    assert.equal(curveAdvice({...base, samples: days(10, () => -2)})?.to, -2);
});

test('no advice while the model learns, in its first week, or while the base offset still moves', () => {
    assert.equal(curveAdvice({...base, readyDays: undefined, samples: days(10, () => 2)}), undefined);
    assert.equal(curveAdvice({...base, readyDays: READY_DAYS_BEFORE - 1, samples: days(10, () => 2)}), undefined);
    assert.equal(curveAdvice({...base, samples: days(10, (d) => d * 0.3)}), undefined, 'still learning: 0.6 K over three days');
    assert.equal(curveAdvice({...base, samples: days(2, () => 2), today: 101}), undefined, 'three days needed');
});

test('nothing to say when the curve is about right', () => {
    assert.equal(curveAdvice({...base, samples: days(10, () => 0.4)}), undefined, '0.5 K of supply is under a step');
});

test('at most three steps at a time, and never past the pump\'s range', () => {
    assert.equal(curveAdvice({...base, samples: days(10, () => 9)})?.to, MAX_STEPS);
    assert.equal(curveAdvice({...base, offset: 9, samples: days(10, () => 9)})?.to, 10);
});

test('without a measured step it errs towards fewer steps, NIBE\'s 2.5 K', () => {
    assert.equal(curveAdvice({...base, stepK: undefined, samples: days(10, () => 2)})?.to, Math.round(2.4 / DEFAULT_STEP_K));
});

test('after its own change Autopilot waits a month, and reads only what the new curve has seen', () => {
    const samples = days(40, (d) => (d < 10 ? 2 : 0.1));
    assert.equal(curveAdvice({...base, today: 120, samples, changed: 109, wrote: 109}), undefined, 'within the month');
    assert.equal(curveAdvice({...base, today: 139, samples, changed: 109, wrote: 109}), undefined, 'the new curve holds');
    const still = days(40, () => 2);
    assert.equal(curveAdvice({...base, today: 120, samples: still, changed: 109, wrote: 109}), undefined, 'still short: the month first');
    assert.equal(curveAdvice({...base, today: 139, samples: still, changed: 109, wrote: 109})?.to, 2, 'a month on, still short');
});

test('after the owner\'s own change it waits a week on the new curve, not the month', () => {
    // The owner moved the offset on day 109; the curve is still short by the same 2 K after it.
    const upTo = (today: number) => days(40, () => 2).filter((s) => s.day <= today);
    assert.equal(curveAdvice({...base, today: 112, samples: upTo(112), changed: 109}), undefined, 'three steady days are not enough');
    assert.equal(curveAdvice({...base, today: 109 + OWNER_SETTLE_DAYS, samples: upTo(109 + OWNER_SETTLE_DAYS), changed: 109})?.to, 2,
        'a week on: advice');
});

test('the month counts from Autopilot\'s last write, Undo included, also in a store from before', () => {
    assert.equal(readCurveStore({wrote: 109}).wrote, 109);
    assert.equal(readCurveStore({adjusted: {day: 105, at: 0, from: 6, to: 8}}).wrote, 105, 'dated by adjusted before wrote existed');
    assert.equal(readCurveStore({adjusted: {at: 0, from: 6, to: 8}}).wrote, undefined, 'no day, no wait invented');
});

test('an hour without a gap is not sampled: a base offset held after an outage is not steady', () => {
    // 11 Dec: a 10 h outage left under half a day of usable slots, so b held at 3.39 for 16 h with
    // no gap; sampled anyway, it read as two steady days and moved the curve.
    let store = readCurveStore({});
    store = noteDay(store, {today: 100, away: false, baseOffset: 3.39, te: 0, target: 22.5});
    assert.equal(store.samples.length, 0, 'no gap, no sample');
    store = noteDay(store, {today: 100, away: false, baseOffset: 3.2, te: 0, target: 22.5, gap: 0.2});
    store = noteDay(store, {today: 100, away: false, baseOffset: 3.39, te: 0, target: 22.5, gap: undefined});
    assert.deepStrictEqual(store.samples.map((s) => s.level), [3.2], 'the last learned hour stands');
});

test('a day b moved through is not steady, whatever its last value', () => {
    // 9 Dec: b climbed 1.80 -> 3.26 and its last sample matched the next days'.
    let store = readCurveStore({});
    for (const [day, b] of [[98, 1.8], [98, 3.26], [99, 3.3], [100, 3.3]]) store = noteDay(store, {today: day, away: false, baseOffset: b, te: 0, target: 22.5, gap: 0.3});
    const input = {today: 100, offset: 7, readyDays: 30, curveGain: 1.2, stepK: 1.5, target: 22.5};
    assert.deepStrictEqual([store.samples[0].low, store.samples[0].high], [1.8, 3.26]);
    assert.equal(curveVerdict({...input, samples: store.samples}), undefined);
    assert.deepStrictEqual(readCurveStore({samples: store.samples}).samples, store.samples, 'the range survives a read');
    // A steady b with a noisy gap still gets its advice.
    store = noteDay(store, {today: 101, away: false, baseOffset: 3.3, te: 0, target: 22.5, gap: 0.3});
    assert.equal(curveVerdict({...input, today: 101, samples: store.samples})?.to, 10);
});

test('the base offset moves back by what the new offset gives', () => {
    // +2 steps of 1.5 K supply on a curve of 1.2 K per K: 2.5 K less trim.
    assert.equal(trimShiftFor(2, 1.2, 1.5), -2.5);
    assert.equal(trimShiftFor(-1, 1.2, 1.5), 1.25);
    assert.equal(trimShiftFor(2, undefined, 1.5), 0, 'no curve, no guess');
});

test('the same advice is told once a month; different advice at once', () => {
    const advice = {from: 0, to: 2, supplyK: 2.4, baseOffset: 2};
    assert.equal(isNews(advice, undefined, 10), true);
    assert.equal(isNews(advice, {day: 5, to: 2}, 10), false);
    assert.equal(isNews(advice, {day: 5, to: 2}, 5 + REPEAT_DAYS), true);
    assert.equal(isNews({...advice, to: 3}, {day: 5, to: 2}, 10), true);
});

test('the store reads back, and anything unanswered is advice only', () => {
    assert.equal(readCurveStore(null).choice, 'self');
    assert.equal(readCurveStore({choice: 'auto'}).choice, 'auto');
    assert.deepEqual(readCurveStore({choice: 'auto', samples: [{day: 1, level: 1, te: 2}, {day: 'x'}], offset: 2}),
        {choice: 'auto', samples: [{day: 1, level: 1, te: 2}], offset: 2});
    // One sample a day, the latest wins, three weeks kept.
    const kept = addSample(addSample(days(30, () => 1), {day: 129, level: 5, te: 0}), {day: 130, level: 2, te: 0});
    assert.equal(kept.find((s) => s.day === 129)?.level, 5);
    assert.ok(kept.every((s) => s.day > 130 - 21));
});

test('a steady trim on a curve that already fits is a verdict, not advice', () => {
    const fits = {...base, samples: days(10, () => 0.1)};
    assert.equal(curveAdvice(fits), undefined);
    const verdict = curveVerdict(fits)!;
    assert.equal(verdict.to, verdict.from, 'to equals from: the curve fits');
    assert.equal(curveVerdict({...fits, readyDays: undefined}), undefined, 'no verdict while it cannot tell');
    assert.equal(readCurveStore({fits: 105, moved: {from: 6, to: 5}}).fits, 105);
    assert.deepEqual(readCurveStore({moved: {from: 6, to: 5}}).moved, {from: 6, to: 5});
});
