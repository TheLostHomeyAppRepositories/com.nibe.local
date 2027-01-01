import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LowerSlot, RETURN_SLOTS, lowerFrom, lowerTargetKwh} from '../lib/autopilot/lower-target';
import {SetpointRun, readBaseOffset, retarget} from '../lib/autopilot/base-offset';
import {Ledger, monthReport} from '../lib/autopilot/report';
import {SavingsDay, daySaving} from '../lib/autopilot/savings';
import {AutopilotCollector} from '../lib/autopilot/collector';
import {SLOT_MS} from '../lib/autopilot/prices';
import {RADIATOR_HOUSE as house} from './autopilot-house-sim';

const COP = 4;
const at = (from: number, ti: number[]): LowerSlot[] => ti.map((v, k) => ({slot: from + k, ti: v, cop: COP}));
const level = (n: number, v: number) => new Array(n).fill(v);
const line = (n: number, a: number, b: number) => Array.from({length: n}, (_, k) => a + (b - a) * (k + 1) / n);
const runs: SetpointRun[] = [{from: 0, target: 22}, {from: 96, target: 20, normal: 22}, {from: 192, target: 22}];
// Cools over 12 h, holds, warms up again over 12 h.
const measured = at(96, [...line(48, 22, 20), ...level(48, 20), ...line(48, 20, 22), ...level(48, 22)]);
const loss = (sum: number) => house.heatLoss * sum * 0.25 / COP;

test('over the whole period it is what the walls lost less of: the stored heat is bought back', () => {
    const day = lowerTargetKwh(house, runs, measured, 96, 192)!, back = lowerTargetKwh(house, runs, measured, 192, 288)!;
    const short = measured.reduce((a, s) => a + 22 - s.ti, 0);
    assert.ok(Math.abs(day + back - loss(short)) < 0.02, `${day} + ${back} against ${loss(short)}`);
    assert.ok(day > loss(short) && back < 0, 'the expensive day gains what the next one pays back');
    assert.equal(lowerTargetKwh(house, runs, measured, 0, 96), undefined);
});

test('a house that never cooled saves nothing, and one colder than the lower target no more than the gap', () => {
    assert.ok(Math.abs(lowerTargetKwh(house, runs, at(96, level(192, 22.3)), 96, 192)!) < 1e-9);
    const cold = lowerTargetKwh(house, runs, at(96, level(192, 17)), 96, 192)!, held = lowerTargetKwh(house, runs, at(96, level(192, 20)), 96, 192)!;
    assert.ok(Math.abs(cold - held) < 1e-9);
});

test('a house still cold a day later is charged the rest at once, and nothing after', () => {
    const slow = at(96, [...line(96, 22, 20), ...level(96, 21), ...level(96, 21)]);
    const all = lowerTargetKwh(house, runs, slow, 96, 192 + RETURN_SLOTS)!;
    const counted = slow.slice(0, 96 + RETURN_SLOTS - 1).reduce((a, s) => a + 22 - s.ti, 0);
    assert.ok(Math.abs(all - loss(counted)) < 0.02, `${all} ${loss(counted)}`);
    assert.equal(lowerTargetKwh(house, runs, slow, 192 + RETURN_SLOTS, 400), undefined);
});

test('Away ends it, a missing reading holds the last one', () => {
    const away: SetpointRun[] = [...runs.slice(0, 2), {from: 192}];
    const gone = lowerTargetKwh(house, away, at(96, [...line(48, 22, 20), ...level(144, 20)]), 96, 288)!;
    const first = at(96, [...line(48, 22, 20), ...level(48, 20)]);
    assert.ok(Math.abs(gone - loss(first.reduce((a, s) => a + 22 - s.ti, 0))) < 0.02, 'the cooled house is not a saving of its own');
    const gaps = measured.map((s, k) => (k > 60 && k < 70 ? {...s, ti: NaN} : s));
    assert.ok(Math.abs(lowerTargetKwh(house, runs, gaps, 96, 192)! - lowerTargetKwh(house, runs, measured, 96, 192)!) < 1e-9);
});

test('the owner\'s own target is kept with the lower one, across a restart and a turn of the thermostat', () => {
    let s = retarget({b: -5, ring: []}, 22, 0);
    s = retarget(s, 20, 96, {}, false, 22);
    s = retarget(s, 20, 100, {}, false, 21.5);
    s = readBaseOffset(JSON.parse(JSON.stringify(s)))!;
    assert.deepEqual(s.setpoints, [{from: 0, target: 22}, {from: 96, target: 20, normal: 22}, {from: 100, target: 20, normal: 21.5}]);
    assert.equal(lowerFrom(s.setpoints!), 96);
});

test('the month counts it, and its checks look at the price alone', () => {
    const month = '2026-12';
    const days = (lower?: number): SavingsDay[] => Array.from({length: 14}, (_, k) => ({date: `${month}-${String(k + 1).padStart(2, '0')}`,
        cost: 9, mean: 1, tiers: [5, 3, 2], live: 1, ...lower === undefined ? {} : {lower}}));
    const ledger = (d: SavingsDay[]): Ledger => ({role: 'heating', days: d, baseline: {days: 10, ratio: 1}, firstLiveDate: '2026-11-01'});
    assert.equal(monthReport([ledger(days())], month).saving?.value, 14);
    assert.equal(monthReport([ledger(days(2))], month).saving?.value, 42);
    assert.deepEqual([undefined, 2].map((n) => monthReport([ledger(days(n))], month).report.parts[0].lower), [false, true], 'explained only where it counts');
    assert.equal(daySaving(days(2)[0], {days: 10, ratio: 1}), 3);
    // 50 % less in all, of which 10 % is the price's.
    assert.equal(monthReport([ledger(days(8))], month).report.state, 'ready');
    // The price's own part must still agree with the model's sign.
    assert.equal(monthReport([ledger(days(8).map((d) => ({...d, old: 8})))], month).report.state, 'unclear');
    // The day the house warms up again: used more, and counted as such.
    assert.equal(monthReport([ledger(days(-2))], month).saving?.value, -14);
});

function collector(temperatures = measured, rmse = 0.1) {
    const ap = new AutopilotCollector({}, 'test', () => {});
    Object.assign(ap, {readyAt: 1, fit: {params: house, rmse, windows: 20, validDays: 10, lever: 0.08},
        dailyFits: [{tau: 50}, {tau: 51}, {tau: 50}], history: new Map(temperatures.map(s => [s.slot, s]))});
    return ap;
}

test('a single cold sample, long gap or newly untrustworthy fit cannot earn a lower-target saving', () => {
    for (const ap of [collector(at(96, [20])), collector(measured.map((s, k) => k >= 50 && k < 64 ? {...s, ti: NaN} : s)),
        collector(measured, 1.5)]) assert.equal(ap.lowerTarget(96 * SLOT_MS, 192 * SLOT_MS, runs), undefined);
    assert.equal(collector(measured, 1.5).previewHouse(), undefined);
});

test('a house model whose heat retention still swings values a lower target all the same', () => {
    const swinging = collector();
    Object.assign(swinging, {dailyFits: [{tau: 100}, {tau: 82}, {tau: 60}]});
    assert.equal(swinging.previewHouse(), undefined, 'not ready');
    const span = [96 * SLOT_MS, 192 * SLOT_MS] as const;
    assert.deepEqual(swinging.lowerTarget(...span, runs), collector().lowerTarget(...span, runs));
});

test('postponed heat counts on both dates or neither, even across a month and an excluded recovery', () => {
    const ap = collector();
    const cool = ap.lowerTarget(96 * SLOT_MS, 192 * SLOT_MS, runs)!;
    const warm = ap.lowerTarget(192 * SLOT_MS, 288 * SLOT_MS, runs)!;
    assert.ok(cool.lowerOut! > 0);
    assert.equal(cool.lowerOut, warm.lowerIn);
    const day = (date: string): SavingsDay => ({date, live: 1, tiers: [5, 3, 2], cost: 10, mean: 1});
    const ledger: Ledger = {role: 'heating', baseline: {days: 10, ratio: 1}, firstLiveDate: '2026-10-01',
        days: [...Array.from({length: 14}, (_, k) => day('2026-11-' + (k + 10))), {...day('2026-11-30'), ...cool}]};
    const amount = (month: string) => monthReport([ledger], month).saving!.value;
    const alone = amount('2026-11');
    assert.ok(Math.abs(alone - cool.lower) < 0.01);
    const recovery = {...day('2026-12-01'), ...warm};
    ledger.days.push(recovery);
    assert.ok(Math.abs(amount('2026-11') - alone - cool.lowerOut!) < 0.01);
    assert.ok(amount('2026-12') < 0);
    assert.ok(Math.abs(amount('2026-11') + amount('2026-12') - cool.lower - warm.lower) < 0.015);
    const water: Ledger = {role: 'hotwater', baseline: {days: 10, ratio: 1, perLitreNoBoost: true, kwhPerLitre: 0.1},
        firstLiveDate: ledger.firstLiveDate, days: ledger.days.map(d => ({...day(d.date), litres: 100, boost: d.date === recovery.date}))};
    assert.equal(monthReport([ledger, water], '2026-11').saving?.value, alone, 'water boost excludes the next day');
    recovery.missingHours = 1;
    assert.equal(amount('2026-11'), alone);
    recovery.missingHours = 0;
    recovery.live = 0.5;
    assert.equal(amount('2026-11'), alone);
    recovery.live = 1;
    recovery.tiers = [0.1, 0, 0];
    assert.ok(amount('2026-11') - alone <= warm.lower + 0.11, 'credit cannot exceed the debit');
});
