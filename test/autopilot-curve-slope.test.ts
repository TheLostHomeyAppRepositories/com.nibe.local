/** The heat curve's slope: the supply the house needs per K colder against what its curve gives. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SlopeReading, curveSince, slopeReading} from '../lib/autopilot/curve-slope';
import {DailyFit} from '../lib/autopilot/house';

const log = (readings: (SlopeReading | undefined)[], from = 100): DailyFit[] =>
    readings.map((slope, i) => ({day: from + i, heatLoss: 0.24, tau: 90, rmse: 0.2, ...slope ? {slope} : {}}));
const week = (needed: number, given: number, curve = 5) => Array.from({length: 7}, () => ({curve, needed, given}));

test('the first day on the curve number now, once the log saw it change', () => {
    const changed = log([...week(0.9, 0.43), ...week(0.9, 0.52, 6)]);
    assert.equal(curveSince(changed.slice(0, 10)), 107);
    assert.equal(curveSince(log([...week(0.9, 0.43), undefined])), undefined, 'never seen to change');
    assert.equal(curveSince([]), undefined);
});

test('the reading: heat loss over emission, and none where a supply limit decides', () => {
    const knots = Array.from({length: 21}, (_, i) => -20 + 2 * i);
    const fit: any = {params: {heatLoss: 0.24}, pump: {heatPerSupplyK: 0.265}, curve: {knots, supply: knots.map((x) => 43 - 0.43 * x), points: 900}};
    const r = slopeReading(fit, 1, {curve: 5, min: 20, max: 60})!;
    assert.deepEqual([r.curve, Number(r.needed.toFixed(2)), Number(r.given.toFixed(2))], [5, 0.91, 0.43]);
    assert.equal(slopeReading(fit, 1, {curve: 5, min: 40}), undefined, 'on the minimum supply');
    assert.equal(slopeReading(fit, 1, {curve: 5, max: 45}), undefined, 'on the maximum supply');
    assert.ok(slopeReading(fit, 1, {curve: 5}), 'limits not read: the curve decides');
    assert.equal(slopeReading(fit, 1, {}), undefined, 'no curve number');
    assert.equal(slopeReading(fit, undefined, {curve: 5}), undefined);
    assert.equal(slopeReading({...fit, pump: {lever: 0.1}}, 1, {curve: 5}), undefined, 'no emission yet');
});
