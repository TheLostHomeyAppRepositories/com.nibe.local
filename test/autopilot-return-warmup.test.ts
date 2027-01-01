import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Loop, price} from './autopilot-closed-loop';
import {RADIATOR_HOUSE, SLAB_HOUSE} from './autopilot-house-sim';
import {HouseParams} from '../lib/autopilot/model';
import {ForecastSlot, PumpCurve} from '../lib/autopilot/planner';
import {AWAY_LIMITS} from '../lib/autopilot/live';
import {SupplyCurve} from '../lib/autopilot/curve';
import {SLOT_MS} from '../lib/autopilot/prices';
import {heatingStatus, priceShift} from '../lib/autopilot/heating-status';
import {MAX_WARMUP_SLOTS, WARM_K, forecastTo, returnWarmUp} from '../lib/autopilot/return-warmup';

const DAY = 96;
const HOME = 22;
const AWAY = 15;
const EMISSION = 0.2;

/** A heat curve that is a little short of the house at 0 °C and flatter than it needs, as the
 *  S1155's is: 12…60 °C of supply over −30…60 °C of outdoor. */
function curveOf(house: HouseParams): {supply: SupplyCurve; heatPerSupplyK: number} {
    const at0 = HOME + (house.heatLoss * HOME - house.gains) / EMISSION - 1.5;
    const knots = Array.from({length: 46}, (_, k) => -30 + 2 * k);
    return {supply: {knots, supply: knots.map((x) => Math.max(12, Math.min(60, at0 - 0.65 * x))), points: 500}, heatPerSupplyK: EMISSION};
}

const flat = (n: number, p: (k: number) => number = () => 1): ForecastSlot[] => Array.from({length: n}, (_, k) => ({te: 2, sun: 0, price: p(k)}));
const LIMITS = {...AWAY_LIMITS, maxCoastBias: 30, maxBias: 35};
const pumpOf = (house: HouseParams): PumpCurve => ({...curveOf(house), shiftOnly: true, home: {ti: HOME, offset: 0}});
/** Eased off for days: the house at 17 °C, the heat pump off. */
const off = {ti: 17, tm: 17, curve: 32, bias: -30};
const warmUp = (left: number, opts: {state?: typeof off; known?: ForecastSlot[]; planned?: number} = {}) =>
    returnWarmUp(RADIATOR_HOUSE, AWAY, HOME, opts.state ?? off, opts.known ?? flat(66), left, new Array(66).fill(-30), LIMITS,
        pumpOf(RADIATOR_HOUSE), opts.planned);

test('a forecast goes on as the day before, hot water left out', () => {
    const known = flat(120, (k) => k).map((s, k) => (k === 30 ? {...s, busy: true} : s));
    const out = forecastTo(known, 230);
    assert.equal(out.length, 230);
    assert.deepEqual([out[119].price, out[120].price, out[126].busy, out[216].price], [119, 24, undefined, 24]);
    assert.deepEqual(forecastTo(flat(3, (k) => k), 7).map((s) => s.price), [0, 1, 2, 0, 1, 2, 0], 'under a day: from its start again');
    assert.equal(forecastTo(known, 50).length, 50);
});

test('a return past the forecast waits: the warm-up starts as late as it can, not at the forecast\'s end', () => {
    const w = warmUp(300)!;
    assert.ok(w.start > 66, `starts at slot ${w.start}`);
    assert.ok(w.biases.slice(0, 66).every((b) => b === -30), 'Away\'s plan until then');
    assert.ok(w.inTime && w.plan.ti[299] >= HOME - WARM_K && w.plan.ti[299] <= HOME + 1.5, `${w.plan.ti[299].toFixed(2)} °C`);
    // Later, with less time left, the same decision moves nearer by just that much.
    assert.ok(Math.abs(warmUp(296)!.start - (w.start - 4)) <= 4);
});

test('too late to be warm in time, it still heats all it may from now', () => {
    const w = warmUp(20)!;
    assert.deepEqual([w.start, w.level, w.inTime], [0, LIMITS.maxBias, false]);
    assert.equal(w.biases[0], -28, 'up from the shift in force');
});

test('no return ahead, or one more than four days off: nothing to decide', () => {
    assert.equal(warmUp(0), undefined);
    assert.equal(warmUp(-5), undefined);
    assert.equal(warmUp(MAX_WARMUP_SLOTS + 1), undefined);
    assert.ok(warmUp(MAX_WARMUP_SLOTS));
});

test('prices decide when: it costs no more than starting as late as possible at full shift', () => {
    const known = flat(96, (k) => (k % 96 >= 60 && k % 96 < 76 ? 4 : 1));
    const w = warmUp(200, {known})!;
    assert.ok(w.inTime);
    const forecast = forecastTo(known, 200);
    const share = (sim: number[]) => sim.reduce((a, q, k) => a + (forecast[k].price === 4 ? q : 0), 0) / sim.reduce((a, q) => a + q, 0);
    const even = warmUp(200)!;
    assert.ok(share(w.plan.heat) < share(even.plan.heat), `${share(w.plan.heat).toFixed(3)} of the heat in expensive hours, ${share(even.plan.heat).toFixed(3)} at an even price`);
});

test('a warm-up under way goes on where one not started would still wait a little', () => {
    const state = {ti: 19, tm: 18.5, curve: -10, bias: 12};
    const starts = Array.from({length: 40}, (_, k) => 30 + 2 * k).map((left) =>
        [undefined, 0].map((planned) => returnWarmUp(RADIATOR_HOUSE, AWAY, HOME, state, flat(66), left, new Array(66).fill(0), LIMITS,
            pumpOf(RADIATOR_HOUSE), planned)!.start));
    assert.ok(starts.some(([fresh, under]) => fresh > 0 && under === 0), 'some returns where only the started one goes on');
    assert.ok(starts.every(([fresh, under]) => under === 0 || under === fresh));
});

test('a planned start is held while prices only wobble, and given up for a clearly cheaper one or when too late', () => {
    const best = warmUp(300)!;
    const near = warmUp(300, {planned: best.start - 6})!;
    assert.equal(near.start, best.start - 6, 'off the four-slot grid too');
    assert.ok(near.inTime);
    // Each plan moves the prices by a few per cent: the start stays the same slot on the clock.
    const wobble = (n: number) => flat(300, (k) => 1 + 0.03 * Math.sin((k + n) * 1.7 + n));
    let planned = best.start - 6;
    for (let n = 1; n <= 20; n++) {
        planned--;
        assert.equal(warmUp(300 - n, {planned, known: wobble(n)})!.start, planned);
    }
    // The hours just after the planned start turn far more expensive.
    const dear = flat(300, (k) => (k >= best.start - 40 && k < best.start - 4 ? 8 : 1));
    assert.notEqual(warmUp(300, {planned: best.start - 40, known: dear})!.start, best.start - 40);
    const late = warmUp(300, {planned: best.start + 60})!;
    assert.ok(late.start < best.start + 60 && late.inTime);
    assert.ok(warmUp(300, {planned: 400})!.inTime, 'a start past the return is no start');
});

// The real feed on a pump that follows a heat curve, planned with that curve. Away at 15 °C is read
// from the base offset the home learned, 7 K away, with forecasts of 10 and 24 h.
for (const [name, house, latest] of [['radiator', RADIATOR_HOUSE, 2.5], ['slab', SLAB_HOUSE, 4]] as const) {
    for (const horizon of [40, 96]) {
        test(`${name}, ${horizon / 4} h of forecast: Away at 15 °C eases off, warms as late as it can, and is home on time`, async (t) => {
            const loop = new Loop({house, profile: 'balanced', target: HOME, pump: curveOf(house), horizon});
            await loop.run(5 * DAY);
            const from = loop.state.slot;
            const back = from + 5 * DAY;
            loop.setTarget(AWAY, {back: {at: back * SLOT_MS, setpoint: HOME}});
            const starts: number[] = [];
            const pauses: number[] = [];
            const told = new Set<number>();
            let since = from;
            let warming = false;
            while (loop.state.slot < back) {
                await loop.step();
                if (!starts.length && loop.feed.state.warmUp && loop.state.slot > from + DAY) told.add(loop.feed.state.warmUp.from);
                const now = loop.feed.state.back !== undefined;
                if (now === warming) continue;
                if (now) {
                    if (starts.length) pauses.push(loop.state.slot - since);
                    starts.push(loop.state.slot - 1);
                }
                since = loop.state.slot;
                warming = now;
            }
            const atReturn = loop.state.ti;
            const lead = (back - starts[0]) / DAY;
            t.diagnostic(`start times planned: ${[...told].map((k) => ((k - from) / 4).toFixed(2)).join(', ')} h`);
            t.diagnostic(`warm-ups started ${starts.length}, first ${lead.toFixed(2)} d before the return; ${atReturn.toFixed(2)} °C at it`);
            // It may sit out an evening peak, never stop and start by the slot.
            assert.ok(pauses.every((slots) => slots >= 4), `paused for ${pauses.join(', ')} slots`);
            assert.ok(lead <= latest, `${lead.toFixed(2)} d early`);
            assert.ok(Math.abs(atReturn - HOME) <= 0.7, `${atReturn.toFixed(2)} °C at the return`);
            // Until then the empty house only cools, down to Away's range.
            const waiting = loop.log.filter((l) => l.slot >= from + DAY / 4 && l.slot < starts[0]);
            assert.ok(waiting.every((l, k) => k === 0 || l.ti <= Math.max(waiting[k - 1].ti, AWAY + AWAY_LIMITS.upper) + 0.05), 'an empty house warmed too early');
        });
    }
}

for (const [name, house] of [['radiator', RADIATOR_HOUSE], ['slab', SLAB_HOUSE]] as const) {
    test(`${name}: the plan goes on past the return as the home's, and the house follows it`, async (t) => {
        const loop = new Loop({house, profile: 'balanced', target: HOME, pump: curveOf(house), horizon: 96});
        await loop.run(5 * DAY);
        const back = loop.state.slot + 3 * DAY;
        loop.setTarget(AWAY, {back: {at: back * SLOT_MS, setpoint: HOME}});
        // Also while the warm-up is still to come.
        while (loop.state.slot < back - 90) await loop.step();
        assert.equal(loop.feed.state.indoor!.length, 96);
        while (loop.state.slot < back - 12) await loop.step();
        const s = loop.feed.state, at = back - s.slot!;
        assert.deepEqual([s.biases!.length, s.indoor!.length, s.back], [96, 96, back * SLOT_MS]);
        assert.ok(s.indoor!.slice(at).every((v) => Math.abs(v - HOME) <= 1.5), `planned ${s.indoor!.slice(at).map((v) => v.toFixed(1))}`);
        assert.deepEqual(priceShift(s)!.slice(0, at), s.biases!.slice(0, at), 'the warm-up is all pre-heat');
        const status = heatingStatus(s, s.slot! * SLOT_MS + 60_000, (k) => k, (ms) => String(ms / SLOT_MS));
        assert.equal(status.status, 'preheating');
        while (loop.state.slot < back - 4) await loop.step();
        const last = loop.feed.state, k0 = back - last.slot!;
        const planned = last.indoor!.slice(k0, k0 + 24), biases = last.biases!.slice(k0, k0 + 4);
        while (loop.state.slot < back) await loop.step();
        loop.setTarget(HOME);
        await loop.run(24);
        const real = loop.log.filter((l) => l.slot >= back);
        const off = Math.max(...real.map((l, k) => Math.abs(l.ti - planned[k])));
        t.diagnostic(`up to ${off.toFixed(2)} K from the plan in the 6 h after the return; shift planned ${biases.map((v) => v.toFixed(1))}, fed ${real.slice(0, 4).map((l) => (l.bias - l.b).toFixed(1))}`);
        assert.ok(off <= 0.6, `${off.toFixed(2)} K from the plan`);
    });
}

test('Away set in the middle of a pre-heat eases off at once', async () => {
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'save', target: HOME, pump: curveOf(RADIATOR_HOUSE)});
    await loop.run(5 * DAY);
    for (let k = 0; k < DAY && loop.log.at(-1)!.bias - loop.log.at(-1)!.b < 4; k++) await loop.step();
    const before = loop.log.at(-1)!;
    assert.ok(before.bias - before.b >= 4, `pre-heating, shift ${(before.bias - before.b).toFixed(1)} K at price ${price(before.slot)}`);
    loop.setTarget(AWAY, {});
    await loop.run(DAY / 4);
    const after = loop.log.at(-1)!;
    assert.ok(after.bias < before.bias - 20, `bias ${before.bias.toFixed(1)} → ${after.bias.toFixed(1)}`);
});

test('the planned start and the warm-up survive restarts, and Away ended by hand clears both', async () => {
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'balanced', target: HOME, pump: curveOf(RADIATOR_HOUSE), horizon: 96});
    await loop.run(5 * DAY);
    const back = {at: (loop.state.slot + 2 * DAY) * SLOT_MS, setpoint: HOME};
    loop.setTarget(AWAY, {back});
    await loop.run(4);
    const planned = loop.state.warmUpStart!;
    assert.equal(planned.at, back.at);
    assert.equal(loop.feed.state.warmUp!.from, planned.slot);
    loop.start();
    await loop.run(2);
    assert.deepEqual(loop.state.warmUpStart, planned);
    while (loop.state.warming === undefined) await loop.step();
    assert.ok(loop.state.slot - 1 <= planned.slot + 1, 'it starts when it said, or before');
    // Under way with no start stored, as an earlier build left it.
    loop.state.warmUpStart = undefined;
    loop.start();
    await loop.run(2);
    assert.equal(loop.state.warming, back.at);
    loop.state.warmUpStart = undefined;
    loop.start();
    loop.setTarget(HOME);
    await loop.run(2);
    assert.deepEqual([loop.state.warming, loop.state.warmUpStart, loop.feed.state.stopped], [undefined, undefined, undefined]);
});
