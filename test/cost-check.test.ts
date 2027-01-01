import {test} from 'node:test';
import assert from 'node:assert/strict';
import {addDay, chargeCosts, costDay, dayTotals, fillActual, COST_CHECK_DAYS} from '../lib/autopilot/cost-check';

const H = 3_600_000;
const from = Date.UTC(2026, 10, 16, 6); // 07:00 Stockholm
const until = Date.UTC(2026, 10, 16, 23); // local midnight

test('costDay sums planned costs into hours from the first hour to midnight', () => {
    const d = costDay('2026-11-16', from + 20 * 60_000, until, [{at: from + 10 * 60_000, cost: 1}, {at: from + 50 * 60_000, cost: 2},
        {at: from + 3 * H, cost: 4}, {at: until, cost: 99}, {at: from - H, cost: 99}]);
    assert.equal(d.from, from);
    assert.equal(d.expected.length, 17);
    assert.equal(d.expected[0], 3);
    assert.equal(d.expected[3], 4);
    assert.equal(dayTotals(d).expected, 7);
    assert.ok(d.actual.every((v) => v === null));
});

test('chargeCosts spreads a charge over its slots, across an hour edge', () => {
    const d = costDay('d', from, until, chargeCosts([{at: from + 30 * 60_000, minutes: 60, cost: 4}], 15 * 60_000));
    assert.deepEqual(d.expected.slice(0, 2), [2, 2]);
});

test('addDay keeps the first plan of a day and the newest days', () => {
    const a = costDay('2026-11-16', from, until, [{at: from, cost: 1}]);
    const b = costDay('2026-11-16', from, until, [{at: from, cost: 5}]);
    const l = addDay(addDay([], a), b);
    assert.equal(l.length, 1);
    assert.equal(l[0].expected[0], 1);
    let many: ReturnType<typeof addDay> = [];
    for (let i = 1; i <= 12; i++) many = addDay(many, {...a, date: `2026-11-${String(i).padStart(2, '0')}`});
    assert.equal(many.length, COST_CHECK_DAYS);
    assert.equal(many[0].date, '2026-11-05');
});

test('fillActual fills ended hours with a reading and a price, and closes a full day', () => {
    const d = costDay('2026-11-16', from, from + 2 * H, [{at: from, cost: 1}, {at: from + H, cost: 1}]);
    const use = new Map([[from, 0.5], [from + H, 1]]);
    const prices = new Map([[from, 2], [from + H, 3]]);
    const one = fillActual([d], use, prices, from + 1.5 * H);
    assert.deepEqual(one[0].actual, [1, null]);
    assert.equal(one[0].done, undefined);
    assert.equal(fillActual(one, use, prices, from + 1.5 * H), one, 'same array when nothing changes');
    const two = fillActual(one, use, prices, from + 3 * H);
    assert.deepEqual(two[0].actual, [1, 3]);
    assert.equal(two[0].done, true);
    const s = dayTotals(two[0]);
    assert.equal(s.actual, 4);
    assert.equal(s.complete, true);
});

test('fillActual closes a day two days after it ended, gaps and all', () => {
    const d = costDay('2026-11-16', from, from + 2 * H, [{at: from, cost: 1}]);
    const out = fillActual([d], new Map(), new Map(), from + 2 * H + 49 * H);
    assert.equal(out[0].done, true);
    assert.equal(dayTotals(out[0]).complete, false);
});
