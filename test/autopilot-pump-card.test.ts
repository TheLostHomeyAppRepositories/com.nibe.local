import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dayTicks, expectedAhead, heatBars, heatRuns, indoorScale, priceBars, stepEvents, stepTemperatures, waterBars, waterReason} from '../lib/autopilot/pump-card';
import type {HeatSlot} from '../lib/autopilot/plan-steps';

const slots = (...parts: [number, number, number?][]): HeatSlot[] => parts.flatMap(([n, shift, catchUp = 0]) =>
    Array.from({length: n}, () => ({shift, catchUp, setpoint: 21, indoor: 20.5})));

test('the plan becomes steps of more, usual and less heat, the last one open', () => {
    assert.deepEqual(heatRuns(slots([8, 5], [24, -4], [64, 0])),
        [{from: 0, to: 8, level: 2}, {from: 8, to: 32, level: 0}, {from: 32, to: 96, level: 1, open: true}]);
    // More heat for the target, not the price, is the same word.
    assert.equal(heatRuns(slots([8, 0, 3]))[0].level, 2);
    assert.deepEqual(heatRuns([{}, {}]), [], 'nothing steered, nothing to show');
});

test('a pause under an hour is left out, and the bars still meet', () => {
    const runs = heatRuns(slots([8, 5], [2, 0], [20, -4], [3, 0], [10, -4], [53, 0]));
    assert.deepEqual(runs.map((r) => [r.from, r.to, r.level]), [[0, 8, 2], [10, 43, 0], [43, 96, 1]]);
    const bars = heatBars([], runs, 96);
    assert.deepEqual(bars.map((b) => [96 * b.from, 96 * b.to]), [[0, 10], [10, 43], [43, 96]]);
});

test('the Heating Autopilot card names the same steps, ending when the Heat pump card says they do', () => {
    // Cooling down to the target counts as coasting there too, and a short pause does not end a step early.
    const runs = heatRuns(slots([3, 0, -5], [16, -4], [1, 0], [40, 5], [36, 0]));
    assert.deepEqual(stepEvents(runs, 100).map((e) => [e.kind, e.at / 900_000, 'until' in e && e.until / 900_000]),
        [['ease', 100, 120], ['preheat', 120, 160]]);
    assert.deepEqual(stepEvents(heatRuns(slots([96, 0])), 100), [], 'holding is no step');
    assert.deepEqual(stepEvents(heatRuns(slots([96, -4])), 0), [{kind: 'ease', at: 0, until: 96 * 900_000, open: true}]);
});

test('the day joins what heating did to its plan, up to midnight', () => {
    const past = slots([20, 5], [2, 0], [18, -4]), bars = heatBars(past, heatRuns(slots([10, -4], [86, 5])), 96);
    assert.deepEqual(bars.map((b) => [Math.round(96 * b.from), Math.round(96 * b.to), b.level]), [[0, 22, 2], [22, 50, 0], [50, 96, 2]],
        'the step under way is one bar, and the plan past midnight is left out');
    // The app was off from 01:00 to 02:00: nothing is drawn there.
    const gap = heatBars([...slots([4, 5]), {}, {}, {}, {}, ...slots([4, 5])], [], 96);
    assert.deepEqual(gap.map((b) => [Math.round(96 * b.from), Math.round(96 * b.to)]), [[0, 4], [8, 12]]);
    // One quarter not written down after a restart, then a short pause (30 Dec): one step, no hole.
    const missed = heatBars([...slots([53, 5]), {}, ...slots([1, 0], [9, -4])], [], 96);
    assert.deepEqual(missed.map((b) => [Math.round(96 * b.from), Math.round(96 * b.to), b.level]), [[0, 55, 2], [55, 64, 0]]);
    assert.deepEqual(heatBars([...slots([8, 5]), {}], heatRuns(slots([4, 5])), 96).length, 1, 'a quarter missing right before now');
    assert.deepEqual(heatBars([], heatRuns(slots([96, 0])), 100).map((b) => b.to), [0.96], 'a day of 25 hours');
});

test('hot water runs across the day, a short stop is the same run', () => {
    const on = Array.from({length: 96}, (_, k) => [20, 21, 24, 28, 95].includes(k));
    assert.deepEqual(waterBars(on).map((b) => [Math.round(96 * b.from), Math.round(96 * b.to)]), [[20, 25], [28, 29], [95, 96]]);
});

test('the time now never meets an hour under the day', () => {
    const hours = Array.from({length: 24}, (_, h) => String(h).padStart(2, '0') + ':00');
    assert.deepEqual(dayTicks(hours, 13 / 24).map((h) => h.text), ['00', '06', '18', '24']);
    assert.deepEqual(dayTicks(hours, 0.01).map((h) => h.text), ['06', '12', '18', '24']);
    assert.deepEqual(dayTicks(hours, 0.99).map((h) => h.text), ['00', '06', '12', '18']);
    for (let m = 0; m < 1440; m += 5) assert.ok(dayTicks(hours, m / 1440).every((h) => Math.abs(h.at - m / 1440) >= 0.17));
});

test('a step says where the temperature goes, and nothing when the forecast disagrees with it', () => {
    const plan = Array.from({length: 12}, (_, k): HeatSlot => ({indoor: k < 4 ? 22 + 0.2 * (k + 1) : 22.8 - 0.1 * (k - 3)}));
    const down = stepTemperatures({from: 4, to: 12, level: 0}, plan) as {from: number; to: number};
    assert.deepEqual(down, {from: 22.8, to: 22});
    assert.equal(stepTemperatures({from: 4, to: 12, level: 2}, plan), undefined);
    assert.ok('around' in stepTemperatures({from: 4, to: 12, level: 1}, plan)!);
    assert.equal(stepTemperatures({from: 0, to: 4, level: 2}, plan), undefined, 'no reading before the first slot');
});

test('a hot water run shows one reason', () => {
    assert.equal(waterReason('legionella', 150), 'legionella');
    assert.equal(waterReason('surplus', 150), 'surplus');
    assert.equal(waterReason('reserve', 150), 'reserve');
    assert.equal(waterReason('cheap', 150), 'today');
    assert.equal(waterReason('cheap', 10), 'cheap');
    assert.equal(waterReason('before_use', 0), 'before_use');
    assert.deepEqual(expectedAhead([40, 40, 40], 3, 6), [0, 20, 40], 'half the hour under way is left');
});

test('price bars: the top third stands out, unknown prices are blank, even prices have no peak', () => {
    const bars = priceBars(Array.from({length: 96}, (_, k) => (k < 40 ? 1 : k < 48 ? 4 : undefined)))!;
    assert.equal(bars.length, 48);
    assert.deepEqual([bars[0], bars[20], bars[24]], [{height: 0.25}, {height: 1, high: true}, null]);
    assert.ok(priceBars(Array(96).fill(1.5))!.every((b) => b && !b.high));
    assert.equal(priceBars([]), undefined);
    assert.ok(priceBars(Array.from({length: 96}, (_, k) => (k < 48 ? -1 : 1)))!.every((b) => b!.height >= 0 && b!.height <= 1), 'negative prices');
});

test('the scale stays inside its line, however far a sensor is', () => {
    const near = indoorScale(22.5, 22.5, [21.9, 23.1]);
    assert.equal(near.now, 0.5);
    assert.deepEqual([near.low!.at.toFixed(2), near.high!.at.toFixed(2)], ['0.35', '0.65']);
    for (const [now, target, sensors] of [[22, 22.5, [15, 29]], [16, 22.5, [15.9, 16.1]], [30, 20, [30, 30]], [21, undefined, [20, 22]]] as const) {
        const s = indoorScale(now, target, [...sensors]);
        for (const v of [s.now, s.low!.at, s.high!.at, s.low!.label, s.high!.label]) assert.ok(v >= 0 && v <= 1, `${now} ${v}`);
        assert.ok(s.high!.label - s.low!.label > 0.2, 'the labels never meet');
    }
    assert.equal(indoorScale(22, 21, [22]).low, undefined, 'one sensor has no span');
});
