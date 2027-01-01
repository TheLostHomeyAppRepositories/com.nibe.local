import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HeatSlot, kindOf, planSlots, priceReasons, shiftParts} from '../lib/autopilot/plan-steps';
import {heatingWindows} from '../lib/autopilot/orchestrator';

const kind = (s: HeatSlot) => kindOf({setpoint: 21, indoor: 21, catchUp: 0, ...s});

test('a saved slot keeps the price\'s part; one saved before it was kept is read by its phase', () => {
    assert.deepEqual(shiftParts({slot: 1, phase: 'preheating', planned: [5], shift: 3}), {shift: 3, catchUp: 2});
    assert.deepEqual(shiftParts({slot: 1, phase: undefined, planned: [], shift: 0}), {shift: 0, catchUp: 0}, 'the base offset alone');
    assert.deepEqual(shiftParts({slot: 1, phase: 'holding', planned: [-8]}), {shift: 0, catchUp: -8});
    assert.deepEqual(shiftParts({slot: 1, phase: 'easing_off', planned: [-8]}), {shift: -8, catchUp: 0});
    assert.equal(shiftParts({slot: 1, planned: []}), undefined, 'stopped');
});

test('the plan is read from now, its price part apart from the catch-up', () => {
    const state = {mode: 'live' as const, bias: 0, target: 0, slot: 100, setpoint: 21, biases: [0, 5, -3], catchUp: [0, 2, 2], indoor: [21, 21.3, 21.1]};
    const [a, b, c] = planSlots(state, 101, 3);
    assert.deepEqual([a.shift, a.catchUp, a.indoor], [3, 2, 21.3]);
    assert.deepEqual([b.shift, b.catchUp], [-3, 0]);
    assert.equal(c.shift, undefined);
    assert.deepEqual(planSlots({...state, setpoint: 15}, 101, 2, {at: 102 * 900_000, setpoint: 21}).map(s => s.setpoint), [15, 21], 'the home temperature from Away\'s end');
    assert.deepEqual(planSlots({...state, stopped: 'spa_on'}, 101, 1), [{}]);
    assert.deepEqual(planSlots({mode: 'live', bias: 0, target: 0, neutral: true}, 101, 2).map(s => s.shift), [0, 0]);
});

test('catch-up is named for what it does, never as heating for the price', () => {
    assert.equal(kind({shift: 0, catchUp: -6}), 'settle');
    assert.equal(kind({shift: 0, catchUp: 6, indoor: 19}), 'warm');
    assert.equal(kind({shift: 0, catchUp: 6, indoor: 22}), 'hold');
    assert.equal(kind({shift: -2, catchUp: -6}), 'less');
});

test('a reason is only given when the prices bear it out', () => {
    const t = (key: string, v?: any) => key + (v ? ' ' + v.time : '');
    const at = (ms: number) => String(ms / 900000);
    const reasons = (prices: number[]) => priceReasons(k => prices[Math.floor(k / 4)], 0, prices.length * 4, t, s => 'at ' + at(s), at);
    // Hours: a near-flat top whose last hour is the most expensive, then a fall.
    const why = reasons([1, 1, 2.9, 3, 3.1, 1.9, 1.5, 1.4, 1.4, 1.4]);
    assert.equal(why('less', 8, 20), 'peak at 16');
    assert.equal(why('less', 20, 24), 'lowerFrom 24');
    assert.equal(why('more', 0, 8), 'lowest');
    const flat = reasons(Array(10).fill(1));
    assert.equal(flat('less', 8, 20), undefined);
    assert.equal(flat('more', 8, 20), undefined);
    assert.equal(reasons([1, 2, 2.1, 2.1, 5, 5, 5, 5])('more', 4, 12), 'before_peak at 16');
    assert.equal(reasons([1, 1.3, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4])('more', 4, 8), 'higherFrom 8');
});
