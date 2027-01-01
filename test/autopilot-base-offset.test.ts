import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    AWAY_END_SLOTS, BASE_OFFSET_RANGE, BASE_OFFSET_SPEED, BASE_OFFSET_WINDOW, BaseOffsetGains, BaseOffsetState, DEFAULT_BIAS_PER_K, DEFAULT_TAU_H,
    HOME_WINDOW, IMPLAUSIBLE_K, LEARN_KP, MAX_GAP, MIN_USABLE, awayAt, baseOffsetGains, fedBaseOffset, gapOf, homeOf, learningShift, noteSlot,
    readBaseOffset, readSlots, retarget, shiftBaseOffset, startBaseOffset, stepBaseOffset, usableSlots,
} from '../lib/autopilot/base-offset';
import {PROFILE_LIMITS} from '../lib/autopilot/live';
import {ForecastSlot, comfortPenalty, planShift, steadyState} from '../lib/autopilot/planner';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

const empty = (target = 22): BaseOffsetState => ({b: 0, ring: [], target});

/** `slots` slots fed at `target`, measuring `ti(slot)`. */
function feed(state: BaseOffsetState, slots: number, ti: (slot: number) => number | undefined, o: {from?: number; target?: number;
    usable?: boolean; integrate?: boolean; gains?: BaseOffsetGains} = {}): BaseOffsetState {
    const from = o.from ?? 0;
    for (let s = from; s < from + slots; s++) {
        state = readSlots(state, s, (k) => ({ti: ti(k)}));
        state = stepBaseOffset(state, s, o.integrate ?? true, o.gains);
        state = noteSlot(state, {slot: s, target: o.target ?? 22, usable: o.usable ?? true});
    }
    return state;
}

test('the gap needs half a day of usable slots, then is the target less the indoor as measured, within limits', () => {
    const short = feed(empty(), MIN_USABLE, () => 21.7, {integrate: false});
    assert.equal(gapOf(short), undefined, 'the slot being fed is not read yet');
    const day = feed(empty(), MIN_USABLE + 1, () => 21.7, {integrate: false});
    assert.ok(Math.abs(gapOf(day)!.gap - 0.3) < 1e-9);
    // Half the day 1 K over, half 1 K under, as a price shift leaves it: nothing to learn.
    assert.ok(Math.abs(gapOf(feed(empty(), 97, (s) => (s % 96 < 48 ? 23 : 21), {integrate: false}))!.raw) < 0.03);
    const cold = gapOf(feed(empty(), MIN_USABLE + 1, () => 19, {integrate: false}))!;
    assert.deepEqual([cold.gap, cold.raw], [MAX_GAP, 3], 'a disturbance counts as MAX_GAP');
    assert.equal(gapOf(undefined), undefined);
});

test('b closes the gap at H / lever × hours × speed / τ, on the defaults before the model', () => {
    for (const gains of [undefined, baseOffsetGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss)]) {
        const state = feed(empty(), MIN_USABLE + 11, () => 21.7, {gains});
        const per = 0.3 * (gains?.biasPerK ?? DEFAULT_BIAS_PER_K) * 0.25 * BASE_OFFSET_SPEED / (gains?.tauHours ?? DEFAULT_TAU_H);
        assert.ok(Math.abs(state.b - 11 * per) < 1e-9, `${state.b} vs ${11 * per}`);
    }
});

test('a flat day gives a coarse sensor room to move, without accumulating more on every restart', () => {
    for (const ti of [21, 23]) {
        const first = feed(empty(), 96, () => ti);
        const next = feed(first, 96, () => ti, {from: 96});
        assert.ok(Math.abs(next.b) > Math.abs(first.b), 'still correcting after one day');
        const restored = readBaseOffset(JSON.parse(JSON.stringify(next)))!;
        const later = feed(restored, 7 * 96, () => ti, {from: 192});
        assert.ok(Math.abs(later.b - first.b) <= DEFAULT_BIAS_PER_K);
        assert.equal(feed(later, 96, () => ti, {from: 9 * 96}).b, later.b);
    }
});

test('a clamped feed, no reading and Simulated do not teach it', () => {
    assert.equal(usableSlots(feed(empty(), 10, () => 21.5, {usable: false})).length, 0);
    const dark = feed(empty(), 10, () => undefined);
    assert.ok(usableSlots(dark).length === 0 && dark.ring.every((s) => s.ti === undefined));
    const sim = feed(empty(), MIN_USABLE + 20, () => 21, {integrate: false});
    assert.equal(sim.b, 0, 'Simulated: b holds');
    assert.ok(feed(empty(), MIN_USABLE + 20, () => 21).b > 0, 'live: it learns');
});

test('the ring keeps a day; a slot is read only from its own record, once history has it', () => {
    const day = feed(empty(), 3 * BASE_OFFSET_WINDOW, () => 22);
    assert.equal(day.ring.length, BASE_OFFSET_WINDOW);
    // Slot 9's record is not there yet at slot 10's first cycle: it stays unread, and is read later.
    const open = noteSlot(empty(), {slot: 9, target: 22, usable: true});
    let state = readSlots(open, 10, (k) => (k === 8 ? {ti: 25} : undefined));
    assert.equal(state.ring[0].read, undefined, 'not read from slot 8');
    state = readSlots(state, 10, (k) => (k === 9 ? {ti: 21} : undefined));
    assert.deepEqual([state.ring[0].ti, state.ring[0].read], [21, true]);
    assert.equal(readSlots(state, 11, () => ({ti: 30})), state, 'a slot read is not read again');
    // A slot without a reading is read as such: no indoor, never a neighbour's.
    const dark = readSlots(open, 10, () => ({}));
    assert.deepEqual([dark.ring[0].ti, dark.ring[0].read], [undefined, true]);
    // The slot being fed is not read, and a replan within it neither adds it twice nor steps b again.
    assert.equal(readSlots(open, 9, () => ({ti: 21})), open);
    assert.equal(noteSlot(open, {slot: 9, target: 22, usable: true}), open);
    const stepped = {...day, slot: 500};
    assert.equal(stepBaseOffset(stepped, 500, true), stepped);
});

test('a sensor far off its target does not count, and a day of it holds b', () => {
    const good = feed(empty(), BASE_OFFSET_WINDOW, () => 22);
    const stuck = feed(good, BASE_OFFSET_WINDOW, () => 22 - 9, {from: BASE_OFFSET_WINDOW});
    assert.equal(stuck.b, good.b);
    assert.ok(9 > IMPLAUSIBLE_K);
    const gap = gapOf(feed(good, 20, () => 13, {from: BASE_OFFSET_WINDOW, integrate: false}));
    assert.ok(gap && Math.abs(gap.gap) < 1e-9, 'the stuck slots drop out at once');
});

test('a setback every night does not teach b: the hours at the home target do', () => {
    // 17 °C from slot 0 to 31 of each day, the house still at 20; 21 °C and 0.2 K under it the rest.
    let state: BaseOffsetState = {b: 0, ring: [], target: 21, homeTarget: 21};
    for (let s = 0; s < 2 * 96; s++) {
        const night = s % 96 < 32;
        state = readSlots(state, s, (k) => ({ti: k % 96 < 32 ? 20 : 20.8}));
        state = noteSlot(state, {slot: s, target: night ? 17 : 21, usable: true});
    }
    const gap = gapOf(state)!;
    assert.ok(Math.abs(gap.raw - 0.2) < 1e-9 && gap.n === 63, `${gap.raw} from ${gap.n}`);
    // An hour a day warmer is too short to learn from: the rest of the day still teaches.
    const boost = {...state, ring: state.ring.map((s, k) => (k >= 40 && k < 44 ? {...s, target: 24} : s))};
    assert.equal(gapOf(boost)!.n, 59);
});

test('a setback leaves b and the home target alone; a change that holds a day is the new home target', () => {
    const gains = baseOffsetGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    let state = feed(empty(), MIN_USABLE + 4, () => 21.5, {integrate: false});
    // Two days at 22 before.
    for (let s = 52 - 2 * 96; s < 52; s++) state = retarget(state, 22, s, gains);
    const before = gapOf(state)!.gap;
    assert.ok(Number.isFinite(before));
    // Down 4 K for 8 h, every night for two days: b, the home target and its gap stay; the base offset fed follows.
    for (let s = 52; s < 52 + 2 * 96; s++) {
        state = retarget(state, (s - 52) % 96 < 32 ? 18 : 22, s, gains);
        if ((s - 52) % 96 === 5) assert.ok(Math.abs(fedBaseOffset(state, 18, gains) - Math.round((state.b - 4 / 0.45) * 10) / 10) < 1e-9, 'fed at 18');
        assert.equal(state.homeTarget, 22);
    }
    // b untouched; the first night's 18 was new, so it opened the window, the second's did not.
    assert.deepEqual([state.b, state.changed], [0, 52], 'b untouched, the window only the first night');
    // Raised to 23 and held: after a day it is the home target, b moves once by Δ · H / lever.
    const from = 52 + 2 * 96;
    let raised = state;
    for (let s = from; s < from + 2 * 96; s++) raised = retarget(raised, 23, s, gains);
    assert.equal(raised.homeTarget, 23);
    assert.ok(Math.abs(raised.b - 1 / 0.45) < 1e-9, `b ${raised.b}`);
    assert.equal(raised.changed, from, 'the window opens at the move');
    // The new home target once it has more of the last two days than any other: 20 h here, the
    // setbacks splitting the rest.
    let at = from;
    for (let r = state; r.homeTarget !== 23; at++) r = retarget(r, 23, at, gains);
    assert.ok(at - from >= 64 && at - from <= 97, `new home after ${at - from} slots`);
    assert.deepEqual(raised.ring, state.ring, 'the ring is as measured');
    assert.ok(gapOf(raised), 'the slots at 22 until 6 h at 23 have been read');
    const first = retarget({b: 1, ring: []}, 21, 60);
    assert.deepEqual([first.b, first.changed, first.homeTarget], [1, undefined, 21], 'the first target is only noted');
    // Away's slots do not count, nor against the window: the 10 slots at 22 before it still do.
    assert.equal(homeOf([{from: 0, target: 22}, {from: 10}, {from: 500, target: 17}], 505), 22);
    assert.equal(homeOf([{from: 0, target: 22}, {from: 10}, {from: 500, target: 17}], 520), 17);
    assert.equal(homeOf([{from: 0, target: 22}, {from: 10}, {from: 500, target: 17}], 508, 22), 22, 'a tie keeps the home target');
    assert.equal(HOME_WINDOW, 192);
});

test('a curve offset hand-over moves b, within its range', () => {
    const state = feed({b: 3, ring: [], target: 22}, 4, () => 21.8, {integrate: false});
    assert.deepEqual(shiftBaseOffset(state, -2), {...state, b: 1}, 'the ring is as measured');
    assert.equal(shiftBaseOffset({b: BASE_OFFSET_RANGE - 1, ring: []}, 5).b, BASE_OFFSET_RANGE);
});

test('while the model learns, the shift is KP × the day\'s distance from the home target, within the limits', () => {
    const state = feed(empty(), 20, () => 21.5, {integrate: false});
    assert.equal(learningShift(state, PROFILE_LIMITS.comfort), LEARN_KP * 0.5);
    assert.equal(learningShift(feed(empty(), 20, () => 19, {integrate: false}), PROFILE_LIMITS.comfort), PROFILE_LIMITS.comfort.maxBias);
    assert.equal(learningShift(feed(state, 20, (k) => (k < 20 ? 21.5 : 20), {from: 20, target: 17, integrate: false}), PROFILE_LIMITS.comfort), LEARN_KP * 0.5, 'a setback does not count');
    assert.equal(learningShift(empty(), PROFILE_LIMITS.comfort), 0, 'nothing measured yet');
});

test('restart: the stored base offset comes back whole', () => {
    let state = feed({b: 1.3, ring: [], target: 22}, 30, () => 21.7);
    state = retarget(state, 21, 30);
    const back = readBaseOffset(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(back, state);
    assert.equal(back!.ring[back!.ring.length - 1].read, undefined, 'the slot being fed is still unread');
    assert.equal(readBaseOffset({b: 'x'}), undefined);
    assert.deepEqual(readBaseOffset({b: 40, ring: [{slot: 1}], open: 'x'}), {b: BASE_OFFSET_RANGE, ring: []});
    assert.equal(startBaseOffset(undefined, undefined, undefined, 22, 2), 0);
    const g = baseOffsetGains(RADIATOR_HOUSE, 0.09);
    assert.ok(Math.abs(g.biasPerK! - 2) < 1e-9 && g.tauHours! > 40);
});

test('the model b steps on comes back with it; what an earlier version stored on top is dropped', () => {
    const before = feed(empty(), MIN_USABLE + 2, () => 21.5, {integrate: false});
    const lever = 0.45 * RADIATOR_HOUSE.heatLoss;
    const stored = readBaseOffset(JSON.parse(JSON.stringify({...before, model: {house: RADIATOR_HOUSE, lever}})));
    assert.deepEqual(stored!.model, {house: RADIATOR_HOUSE, lever});
    assert.equal(readBaseOffset({b: 1, ring: [], model: {house: {heatLoss: 1}, lever}})!.model, undefined, 'not a model');
    // The 25 December build: a ring with the bias fed and hot water, and the running calculation. Its slots are read
    // from history once more.
    const old = {b: -4.4, ring: [{slot: 7, target: 22.5, b: -4.4, shift: 1, usable: true, ti: 22.3, te: 2, busy: true, x: -1.9}, {slot: 8, target: 22.5, b: -4.4, shift: 1, usable: true}],
        response: {slot: 7, bias: -3.4, curve: -3, air: -2, mass: -2}, fed: -3.4, beforeAway: {gap: -0.1}, target: 22.5, homeTarget: 22.5, slot: 8};
    assert.deepEqual(readBaseOffset(old), {b: -4.4, slot: 8, target: 22.5, homeTarget: 22.5,
        ring: [{slot: 7, target: 22.5, usable: true, ti: 22.3}, {slot: 8, target: 22.5, usable: true}]});
});

/** Flat 2 °C, prices peaking 16:00–20:00 of each day. */
const forecast: ForecastSlot[] = Array.from({length: 144}, (_, k) => ({te: 2, sun: 0, price: k % 96 >= 64 && k % 96 < 80 ? 3 : 1}));
const lever = {lever: 0.45 * RADIATOR_HOUSE.heatLoss};

test('the planner told what the curve holds predicts the house from there, and sizes the catch-up to it', () => {
    // The house sits 0.5 K under the thermostat, where the curve plus the base offset hold it.
    const start = steadyState(RADIATOR_HOUSE, 21.5, 2);
    const blind = planShift(RADIATOR_HOUSE, 22, start, forecast, PROFILE_LIMITS.comfort, {...lever, heldAt: 22});
    const seen = planShift(RADIATOR_HOUSE, 22, start, forecast, PROFILE_LIMITS.comfort, {...lever, heldAt: 21.5});
    assert.ok(blind.baseline.ti[95] > 21.6, `${blind.baseline.ti[95]}`);
    assert.ok(Math.abs(seen.baseline.ti[95] - 21.5) < 0.05, `${seen.baseline.ti[95]}`);
    const heat = (p: typeof seen) => p.plan.heat.reduce((a, b) => a + b, 0) - p.baseline.heat.reduce((a, b) => a + b, 0);
    assert.ok(heat(seen) > heat(blind), `catch-up ${heat(seen).toFixed(2)} vs ${heat(blind).toFixed(2)} kWh`);
    assert.ok(seen.biases.slice(0, 32).some((b) => b > 0), 'it warms the house back');
});

test('the penalty is symmetric: warmth above is credited as cold below is bought back', () => {
    const ref = {ti: [22, 22], tm: [22, 22]};
    const warm = comfortPenalty(RADIATOR_HOUSE, {ti: [22.5, 22], tm: [22, 22]}, ref, 0);
    const cold = comfortPenalty(RADIATOR_HOUSE, {ti: [21.5, 22], tm: [22, 22]}, ref, 0);
    assert.ok(Math.abs(warm + cold) < 1e-12 && cold > 0, `${warm} ${cold}`);
    // The end: only the stored heat short of the reference is charged.
    assert.equal(comfortPenalty(RADIATOR_HOUSE, {ti: [22, 22], tm: [22, 23]}, ref, 0), 0);
    assert.ok(comfortPenalty(RADIATOR_HOUSE, {ti: [22, 22], tm: [22, 21]}, ref, 0) > 0);
    // And the weight's square: a warm overshoot costs, so a house above the thermostat is eased back.
    const start = steadyState(RADIATOR_HOUSE, 23, 2);
    const flat = forecast.map((f) => ({...f, price: 1}));
    for (const id of ['comfort', 'balanced'] as const) {
        const plan = planShift(RADIATOR_HOUSE, 22, start, flat, {...PROFILE_LIMITS[id], margin: 0}, lever);
        assert.ok(plan.biases.slice(0, 16).some((b) => b < 0), `${id}: eases off`);
        const over = (ti: number[]) => ti.slice(0, 48).reduce((a, t) => a + Math.max(0, t - 22), 0);
        assert.ok(over(plan.plan.ti) < over(plan.baseline.ti), `${id}: less overshoot`);
    }
});

test('Away leaves b alone: the base offset fed follows its temperature, clamped; its slots do not count', () => {
    const gains = baseOffsetGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    const home = retarget({b: 3.8, ring: []}, 22, 9, gains);
    // The order Homey gives: Away on first, then the thermostat; at the end, the same.
    const away = retarget(retarget(home, 22, 10, gains, true), 15, 11, gains, true);
    assert.deepEqual([away.b, away.homeTarget, away.away, away.changed], [3.8, 22, true, undefined]);
    const fed = fedBaseOffset(away, 15, gains);
    assert.ok(fed < away.b && fed > -BASE_OFFSET_RANGE, 'the base offset fed follows Away down');
    assert.equal(fedBaseOffset(away, -20, gains), -BASE_OFFSET_RANGE, 'only the base offset fed is clamped');
    assert.deepEqual(readBaseOffset(JSON.parse(JSON.stringify(away))), away, 'a restart keeps it');
    assert.ok(awayAt(away, 12) && !awayAt(away, 9) && !awayAt(undefined, 12), 'Away is dated');
    const back = retarget(retarget(away, 15, 700, gains, false), 22, 701, gains, false);
    assert.deepEqual([back.b, back.homeTarget, back.away, back.changed], [3.8, 22, undefined, undefined]);
    assert.equal(back.returned, 700, 'the thermostat coming back from Away is no move');
    assert.equal(stepBaseOffset(back, 700 + AWAY_END_SLOTS, true, gains).returned, undefined, 'for AWAY_END_SLOTS');
    // The gap over Away: only the slots before it and after the thermostat is back.
    const over = feed({...home, setpoints: [{from: 0, target: 22}, {from: 40}, {from: 60, target: 22}]}, 96, (k) => (k >= 40 && k < 60 ? 17 : 21.9), {integrate: false});
    assert.deepEqual([gapOf(over)!.n, Math.round(gapOf(over)!.raw * 1000)], [75, 100]);
});

test('the clock going back: older slots are not noted, newer ones are closed without a reading', () => {
    let state = noteSlot(empty(), {slot: 20, target: 22, usable: true});
    state = noteSlot(state, {slot: 16, target: 22, usable: true});
    assert.deepEqual(state.ring.map((s) => s.slot), [20], 'the newer slot stays');
    const read = readSlots(state, 17, () => ({ti: 30}));
    assert.deepEqual(read.ring[0], {slot: 20, target: 22, usable: true, read: true}, 'no reading from another pass');
});

test('the catch-up part stays within the plan and never points against it', async () => {
    const {catchUpPart, priceShift} = await import('../lib/autopilot/heating-status');
    const s = {biases: [2, 2, 0, -2, -3], catchUp: [2, 4, 6, 8, -1]};
    assert.deepEqual(catchUpPart(s), [2, 2, 0, 0, -1]);
    assert.deepEqual(priceShift(s), [0, 0, 0, -2, -2]);
});

test('a clock correction cannot accumulate yesterday’s error a second time', () => {
    const state = feed(empty(), 96, s => s % 2 ? 21 : 21.3);
    const replay = feed(state, 96, () => 22);
    assert.equal(replay.b, state.b);
    assert.equal(replay.slot, state.slot);
});
