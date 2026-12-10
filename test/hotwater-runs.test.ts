import {test} from 'node:test';
import assert from 'node:assert';
import {HotwaterRun, HotwaterRunRecorder, RUN_END_GAP_MS, RunSample, formatHotwaterDay, runCalibration} from '../lib/hotwater-runs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 9, 5, 0);

// A poll every minute: idle before, `runMin` minutes of hot water, then idle long enough to end it.
function feedRun(rec: HotwaterRunRecorder, opts: {
    from?: number; idleBefore?: number; runMin?: number; pauseMin?: number[]; drawDuring?: boolean;
    counterFrom?: number; kwh?: number; skipCounterAt?: number;
} = {}) {
    const {from = T0, idleBefore = 3, runMin = 30, pauseMin = [], drawDuring = false,
        counterFrom = 1000, kwh = 4.2, skipCounterAt = -1} = opts;
    const runs = [];
    let t = from;
    let minute = 0;
    const sample = (s: Partial<RunSample>): RunSample => ({
        at: t, running: false, topC: 45, lowerC: 15, counterKwh: counterFrom, litresShown: 110, ...s});
    for (let i = 0; i < idleBefore; i++, t += MIN, minute++)
        runs.push(rec.feed(sample({})));
    for (let i = 0; i < runMin; i++, t += MIN, minute++) {
        const progress = (i + 1) / runMin;
        runs.push(rec.feed(sample({
            running: !pauseMin.includes(i),
            lowerC: drawDuring && i === 10 ? 9 : 15 + 33 * progress,
            topC: 45 + 4 * progress,
            counterKwh: minute === skipCounterAt ? null : counterFrom + kwh * progress,
            litresShown: null
        })));
    }
    for (let i = 0; i <= RUN_END_GAP_MS / MIN; i++, t += MIN)
        runs.push(rec.feed(sample({topC: 49, lowerC: 48, counterKwh: counterFrom + kwh, litresShown: 215})));
    return runs.filter((r) => r !== null);
}

test('a run is recorded once, with the state before and after it and the counter advance', () => {
    const runs = feedRun(new HotwaterRunRecorder());
    assert.strictEqual(runs.length, 1);
    const [run] = runs;
    assert.deepStrictEqual(run.before, {topC: 45, lowerC: 15});
    assert.deepStrictEqual(run.after, {topC: 49, lowerC: 48});
    assert.strictEqual(run.kwh, 4.2);
    assert.strictEqual(run.minutes, 30);
    assert.strictEqual(run.litresShown, 110, 'the figure shown before the run, not during it');
    assert.strictEqual(run.startAt, T0 + 3 * MIN);
});

test('a short break in the run does not split it', () => {
    const runs = feedRun(new HotwaterRunRecorder(), {pauseMin: [12, 13, 14]});
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].minutes, 30);
});

test('a draw during the run shows as a low BT6 minimum', () => {
    const [run] = feedRun(new HotwaterRunRecorder(), {drawDuring: true});
    assert.strictEqual(run.lowerMinC, 9);
});

test('a run already going when recording started is dropped, not guessed', () => {
    // An app restart mid-run: the first sample is already running.
    const runs = feedRun(new HotwaterRunRecorder(), {idleBefore: 0});
    assert.strictEqual(runs.length, 0);
});

test('a stale idle sample does not count as the state before a run', () => {
    const rec = new HotwaterRunRecorder();
    rec.feed({at: T0, running: false, topC: 45, lowerC: 15, counterKwh: 1000, litresShown: 110});
    // Then the readings stop for 20 minutes and resume mid-run.
    const runs = feedRun(rec, {from: T0 + 20 * MIN, idleBefore: 0});
    assert.strictEqual(runs.length, 0);
});

test('a missing counter reading mid-run does not lose the run', () => {
    const runs = feedRun(new HotwaterRunRecorder(), {skipCounterAt: 10});
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].kwh, 4.2);
});

test('a counter that goes backwards drops the run', () => {
    const runs = feedRun(new HotwaterRunRecorder(), {kwh: -3});
    assert.strictEqual(runs.length, 0);
});

test('two runs in a row are recorded separately', () => {
    const rec = new HotwaterRunRecorder();
    const first = feedRun(rec);
    const second = feedRun(rec, {from: T0 + 60 * MIN, idleBefore: 1, counterFrom: 1004.2});
    assert.strictEqual(first.length + second.length, 2);
    assert.strictEqual(second[0].kwh, 4.2);
});

test('the day line carries what calibration needs, in local time', () => {
    const [run] = feedRun(new HotwaterRunRecorder());
    const line = formatHotwaterDay({tankId: 'vpb200', litres: 175, inletC: 8.4,
        shownMinL: 62.3, shownMaxL: 215.4, runs: [run]}, 'Europe/Stockholm');
    assert.strictEqual(line, 'Hot water day: tank vpb200 175 L, inlet 8.4 °C, shown 62–215 L, '
        + '1 complete run: 06:03 30 min, BT6/BT7 15.0/45.0 → 48.0/49.0, BT6 min 15.0, 4.2 kWh, showed 110 L, implies B 0.33');
    assert.match(formatHotwaterDay({tankId: 'none', litres: 175, inletC: 10, shownMinL: null,
        shownMaxL: null, runs: []}, 'UTC'), /shown none, 0 complete runs$/);
});

test('a line after an app start, or at a stop, says what it covers', () => {
    const day = {tankId: 'vpb200', litres: 175, inletC: 8.4, shownMinL: null, shownMaxL: null, runs: []};
    assert.match(formatHotwaterDay({...day, sinceAt: Date.UTC(2026, 11, 9, 13, 2)}, 'UTC'),
        /^Hot water day \(since app start 13:02\): tank vpb200/);
    assert.match(formatHotwaterDay(day, 'UTC', 'Hot water so far today (app stopping)'),
        /^Hot water so far today \(app stopping\): tank/);
});

const run = (over: Partial<HotwaterRun>): HotwaterRun => ({startAt: T0, minutes: 30,
    before: {topC: 45, lowerC: 15}, after: {topC: 49, lowerC: 48}, lowerMinC: 15, kwh: 4.2, litresShown: 110, ...over});

test('a run from a hot top and a cold lower sensor implies where the border was', () => {
    // 175 L, inlet 8.4: 222 L after, 71 L missing at ratio 1.6, a 14 L front -> 136 of 203 L
    assert.deepStrictEqual(runCalibration(run({}), 175, 8.4), {impliedB: 0.33});
    // a higher counter ratio means less was missing, so the border sat lower
    assert.ok(runCalibration(run({}), 175, 8.4, 2).impliedB! < 0.33);
});

test('a run from an empty tank measures the counter ratio instead', () => {
    // means 14.5 -> 48.5 °C on 175 L: the tank took 6.9 kWh
    assert.deepStrictEqual(runCalibration(run({before: {topC: 20, lowerC: 9}, lowerMinC: 9, kwh: 11.1}), 175, 8.4),
        {counterRatio: 1.6});
});

test('a run with a draw during it, or a warm lower sensor, gives nothing', () => {
    assert.deepStrictEqual(runCalibration(run({lowerMinC: 12}), 175, 8.4), {});
    assert.deepStrictEqual(runCalibration(run({before: {topC: 45, lowerC: 30}}), 175, 8.4), {});
});

test('"after" is read about 3 minutes after the run, not at its first idle sample or after a later draw', () => {
    const rec = new HotwaterRunRecorder();
    const s = (at: number, running: boolean, lowerC: number, topC: number): RunSample =>
        ({at, running, topC, lowerC, counterKwh: 1000 + (running ? 1 : 4), litresShown: 100});
    let out = rec.feed(s(T0, false, 15, 45));
    for (let m = 1; m <= 20; m++) out = rec.feed(s(T0 + m * MIN, true, 40, 48)) ?? out;
    const tail: [number, number][] = [[47, 48.5], [47.5, 49], [48, 49.5], [48.2, 49.6], [30, 49.6], [25, 49.6]];
    let done: HotwaterRun | null = null;
    tail.forEach(([lo, top], k) => { done = rec.feed(s(T0 + (21 + k) * MIN, false, lo, top)) ?? done; });
    assert.ok(done);
    assert.deepStrictEqual((done as HotwaterRun).after, {topC: 49.6, lowerC: 48.2});
});
