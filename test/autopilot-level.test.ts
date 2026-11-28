import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_BIAS_PER_K, DEFAULT_TAU_H, IMPLAUSIBLE_K, LEARN_KP, LEARN_SPEED, LEVEL_RANGE, LEVEL_SPEED, LEVEL_WINDOW, HOME_WINDOW, homeOf, LevelGains, LevelState, MAX_GAP, MIN_USABLE,
    biasResponse, gapOf, handOver, learningShift, levelGains, noteSlot, plannerGap, readLevel, readSlots, retarget, shiftLevel, startLevel,
    stepLevel, usableSlots, fedLevel, holding, holdSlots, GAP_SLOTS, HOLD_MAX_H, HOLD_WEEK_SLOTS, WEEK_SLOTS, AWAY_HOLD_SLOTS,
    RECOVERED_K,
} from '../lib/autopilot/level';
import {PROFILE_LIMITS} from '../lib/autopilot/live';
import {ForecastSlot, comfortPenalty, planShift, steadyState} from '../lib/autopilot/planner';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

const empty = (target = 22): LevelState => ({b: 0, ring: [], target});

/** `slots` slots fed at level `b` and shift `shift(slot)`, measuring `ti(slot)`; `busy(slot)` hot water. */
function feed(state: LevelState, slots: number, ti: (slot: number) => number | undefined, o: {from?: number; target?: number;
    shift?: (slot: number) => number; busy?: (slot: number) => boolean; usable?: boolean; integrate?: boolean; gains?: LevelGains} = {}): LevelState {
    const from = o.from ?? 0;
    const target = o.target ?? 22;
    for (let s = from; s < from + slots; s++) {
        state = readSlots(state, s, (k) => ({ti: ti(k), busy: o.busy?.(k) ?? false}));
        state = stepLevel(state, s, target, o.integrate ?? true, o.gains);
        state = noteSlot(state, {slot: s, target, b: state.b, shift: o.shift?.(s) ?? 0, usable: o.usable ?? true});
    }
    return state;
}

test('the gap needs half a day of usable slots, then is the target less the indoor no shift would hold', () => {
    const short = feed(empty(), MIN_USABLE, () => 21.5, {integrate: false});
    assert.equal(gapOf(short, 22), undefined, `${short.ring.length} slots: not yet`);
    const day = feed(empty(), MIN_USABLE + 2, () => 21.5, {integrate: false});
    assert.ok(Math.abs(gapOf(day, 22)!.gap - 0.5) < 1e-9);
    // A shift that held the house up counts: without it the house would be colder.
    const shifted = feed(empty(), MIN_USABLE + 2, () => 21.5, {integrate: false, shift: () => 1});
    assert.ok(Math.abs(gapOf(shifted, 22)!.gap - (0.5 + 1 / DEFAULT_BIAS_PER_K)) < 1e-9);
    assert.equal(gapOf(feed(empty(), MIN_USABLE + 2, () => 19, {integrate: false}), 22)!.gap, MAX_GAP, 'within ±2 K');
});

test('b closes the gap at H / lever × hours × speed / τ, a quarter of the speed before the model', () => {
    const state = feed(empty(), MIN_USABLE + 10, () => 21.5);
    // Steps start once the gap exists: up to 0.5 K × 2 K/K × ¼ h × speed / τ each, a little less as
    // the b already learned counts against the gap. Without the model, the learning speed.
    assert.equal(LEARN_SPEED, LEVEL_SPEED / 4);
    const per = 0.5 * DEFAULT_BIAS_PER_K * 0.25 * LEARN_SPEED / DEFAULT_TAU_H;
    const steps = usableSlots(state.ring).length - MIN_USABLE + 1;
    assert.ok(state.b <= steps * per + 1e-9 && state.b > 0.9 * steps * per, `${state.b} vs ${steps * per}`);
});

test('hot water (its slot and the next), a clamped feed, no reading and Simulated do not teach it', () => {
    const busy = feed(empty(), 10, () => 21.5, {busy: (s) => s === 3});
    assert.deepEqual(usableSlots(busy.ring).map((s) => s.slot), [0, 1, 2, 5, 6, 7, 8], 'slot 9 is still being fed');
    const clamped = feed(empty(), 10, () => 21.5, {usable: false});
    assert.equal(usableSlots(clamped.ring).length, 0);
    const dark = feed(empty(), 10, () => undefined);
    assert.ok(usableSlots(dark.ring).length === 0 && dark.ring.every((s) => s.ti === undefined));
    const sim = feed(empty(), MIN_USABLE + 20, () => 21, {integrate: false});
    assert.equal(sim.b, 0, 'Simulated: b holds');
    assert.ok(feed(empty(), MIN_USABLE + 20, () => 21).b > 0, 'live: it learns');
});

test('the ring keeps a day; a slot is read only from its own record, once history has it', () => {
    const day = feed(empty(), 3 * LEVEL_WINDOW, () => 22);
    assert.equal(day.ring.length, LEVEL_WINDOW);
    // Slot 9's record is not there yet at slot 10's first cycle: it stays unread, and is read later.
    let state = noteSlot(empty(), {slot: 9, target: 22, b: 0, shift: 0, usable: true});
    state = readSlots(state, 10, (k) => (k === 8 ? {ti: 25, busy: false} : undefined));
    assert.equal(state.ring[0].busy, undefined, 'not read from slot 8');
    state = readSlots(state, 10, (k) => (k === 9 ? {ti: 21, busy: true} : undefined));
    assert.deepEqual([state.ring[0].ti, state.ring[0].busy], [21, true]);
    const again = readSlots(state, 11, () => ({ti: 30, busy: false}));
    assert.equal(again, state, 'a slot read is not read again');
    // A slot without a reading is read as such: no indoor, never a neighbour's.
    const dark = readSlots(noteSlot(empty(), {slot: 9, target: 22, b: 0, shift: 0, usable: true}), 10, () => ({busy: false}));
    assert.deepEqual([dark.ring[0].ti, dark.ring[0].busy], [undefined, false]);
    // The slot being fed is not read, and a replan within it neither adds it twice nor steps b again.
    const open = noteSlot(empty(), {slot: 9, target: 22, b: 0, shift: 0, usable: true});
    assert.equal(readSlots(open, 9, () => ({ti: 21, busy: false})), open);
    assert.equal(noteSlot(open, {slot: 9, target: 22, b: 1, shift: 1, usable: true}), open);
    assert.equal(stepLevel({...open, slot: 9}, 9, 22, true).b, 0);
});

test('a sensor far off its target does not count, and a day of it holds b', () => {
    const good = feed(empty(), LEVEL_WINDOW, () => 22);
    const stuck = feed(good, LEVEL_WINDOW, () => 22 - 9, {from: LEVEL_WINDOW});
    assert.equal(stuck.b, good.b);
    assert.ok(9 > IMPLAUSIBLE_K);
    const gap = gapOf(feed(good, 20, () => 13, {from: LEVEL_WINDOW, integrate: false}), 22);
    assert.ok(gap && Math.abs(gap.gap) < 1e-9, 'the stuck slots drop out at once');
    assert.equal(plannerGap(undefined, 22), 0);
});

test('a setback leaves b and the home target alone; a change that holds a day is the new home target', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    let state = feed(empty(), MIN_USABLE + 4, () => 21.5, {integrate: false});
    // Two days at 22 before.
    for (let s = 52 - 2 * 96; s < 52; s++) state = retarget(state, 22, s, gains);
    const before = gapOf(state, 22, gains)!.gap;
    assert.ok(Number.isFinite(before));
    // Down 4 K for 8 h, every night for two days: b, the home target and its gap stay; the level fed follows.
    for (let s = 52; s < 52 + 2 * 96; s++) {
        state = retarget(state, (s - 52) % 96 < 32 ? 18 : 22, s, gains);
        if ((s - 52) % 96 === 5) assert.ok(Math.abs(fedLevel(state, 18, gains) - Math.round((state.b - 4 / 0.45) * 10) / 10) < 1e-9, 'fed at 18');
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
    // Slots at the old home target no longer count, from half a day of them at the new one.
    assert.equal(gapOf(raised, 23, gains), undefined);
    const first = retarget({b: 1, ring: []}, 21, 60);
    assert.deepEqual([first.b, first.changed, first.homeTarget], [1, undefined, 21], 'the first target is only noted');
    // Away's slots do not count, nor against the window: the 10 slots at 22 before it still do.
    assert.equal(homeOf([{from: 0, target: 22}, {from: 10}, {from: 500, target: 17}], 505), 22);
    assert.equal(homeOf([{from: 0, target: 22}, {from: 10}, {from: 500, target: 17}], 520), 17);
    assert.equal(homeOf([{from: 0, target: 22}, {from: 10}, {from: 500, target: 17}], 508, 22), 22, 'a tie keeps the home target');
    assert.equal(HOME_WINDOW, 192);
});

test('a curve offset hand-over moves b and the ring alike: the gap is unchanged, with or without the model', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    const state = feed({b: 3, ring: [], target: 22}, MIN_USABLE + 4, () => 21.8, {integrate: false, shift: (s) => (s % 8) - 4});
    const after = handOver(state, -2);
    assert.equal(after.b, 1);
    for (const g of [gains, {}]) assert.ok(Math.abs(gapOf(after, 22, g)!.raw - gapOf(state, 22, g)!.raw) < 1e-9);
    assert.equal(shiftLevel({b: 9, ring: []}, 5).b, LEVEL_RANGE);
});

test('the bias response is worked out from the ring: a slot missing, unread or fed without the model moves nothing', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    // A day at b 4 with a deep evening coast and an afternoon pre-heat, the house measured at 22.
    const shift = (s: number) => (s % 96 >= 72 && s % 96 < 84 ? -15 : s % 96 >= 56 && s % 96 < 68 ? 6 : 0);
    const day = feed({b: 4, ring: [], target: 22}, LEVEL_WINDOW + 80, () => 22, {integrate: false, shift});
    const gap = gapOf(day, 22, gains)!.raw;
    // The same ring, stored and read back (a restart): the same gap.
    assert.equal(gapOf(readLevel(JSON.parse(JSON.stringify(day))), 22, gains)!.raw, gap);
    // Mid coast, one slot not read (no reading yet, or none at all): the gap moves by a hair.
    const coast = day.ring.find((s) => s.slot % 96 === 76)!.slot;
    const unread = {...day, ring: day.ring.map((s) => (s.slot === coast ? {...s, busy: undefined, ti: undefined} : s))};
    assert.ok(Math.abs(gapOf(unread, 22, gains)!.raw - gap) < 0.02, `${gapOf(unread, 22, gains)!.raw} vs ${gap}`);
    // The response follows the coast through the house's lag, from the ring alone.
    const x = biasResponse(day.ring, gains)!;
    assert.ok(x.get(coast)! < x.get(coast - 8)!, 'the coast lowers what the bias explains');
    assert.equal(biasResponse(day.ring, {}), undefined, 'without the model: none, the steady form instead');
});

test('while the model learns, the shift is KP × the day\'s distance from the target, within the limits', () => {
    const state = feed(empty(), 20, () => 21.5, {integrate: false});
    assert.equal(learningShift(state, 22, PROFILE_LIMITS.comfortable), LEARN_KP * 0.5);
    assert.equal(learningShift(feed(empty(), 20, () => 19, {integrate: false}), 22, PROFILE_LIMITS.comfortable), PROFILE_LIMITS.comfortable.maxBias);
    assert.equal(learningShift(state, 17, PROFILE_LIMITS.comfortable), 0, 'only slots at the home target count');
    assert.equal(learningShift(empty(), 22, PROFILE_LIMITS.comfortable), 0, 'nothing measured yet');
});

test('restart: the stored level comes back whole', () => {
    let state = feed({b: 1.3, ring: [], target: 22}, 30, () => 21.7, {busy: (s) => s === 12, shift: (s) => s % 3});
    state = retarget(state, 21, 30);
    const back = readLevel(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(back, state);
    assert.equal(back!.ring[back!.ring.length - 1].busy, undefined, 'the slot being fed is still unread');
    assert.equal(readLevel({b: 'x'}), undefined);
    assert.deepEqual(readLevel({b: 40, ring: [{slot: 1}], open: 'x'}), {b: LEVEL_RANGE, ring: []});
    assert.equal(startLevel(undefined, undefined, undefined, 22, 2), 0);
    const g = levelGains(RADIATOR_HOUSE, 0.09);
    assert.ok(Math.abs(g.biasPerK! - 2) < 1e-9 && g.tauHours! > 40);
});

test('the gap reads only slots at the target in force; the model b steps on comes back with it', () => {
    const before = feed(empty(), MIN_USABLE + 2, () => 21.5, {integrate: false});
    assert.ok(gapOf(before, 22), 'at 22: a gap');
    assert.equal(gapOf(before, 17), undefined, 'at 17 none of them count');
    const lever = 0.45 * RADIATOR_HOUSE.heatLoss;
    const stored = readLevel(JSON.parse(JSON.stringify({...before, model: {house: RADIATOR_HOUSE, lever}})));
    assert.deepEqual(stored!.model, {house: RADIATOR_HOUSE, lever});
    assert.equal(readLevel({b: 1, ring: [], model: {house: {heatLoss: 1}, lever}})!.model, undefined, 'not a model');
});

/** Flat 2 °C, prices peaking 16:00–20:00 of each day. */
const forecast: ForecastSlot[] = Array.from({length: 144}, (_, k) => ({te: 2, sun: 0, price: k % 96 >= 64 && k % 96 < 80 ? 3 : 1}));
const lever = {lever: 0.45 * RADIATOR_HOUSE.heatLoss};

test('the planner with the gap predicts the house as it is, and sizes the catch-up to it', () => {
    // The house sits 0.5 K under the thermostat, where the curve plus the level hold it.
    const start = steadyState(RADIATOR_HOUSE, 21.5, 2);
    const blind = planShift(RADIATOR_HOUSE, 22, start, forecast, PROFILE_LIMITS.comfortable, {...lever, heldAt: 22});
    const seen = planShift(RADIATOR_HOUSE, 22, start, forecast, PROFILE_LIMITS.comfortable, {...lever, heldAt: 21.5});
    assert.ok(blind.baseline.ti[95] > 21.6, `${blind.baseline.ti[95]}`);
    assert.ok(Math.abs(seen.baseline.ti[95] - 21.5) < 0.05, `${seen.baseline.ti[95]}`);
    const heat = (p: typeof seen) => p.plan.heat.reduce((a, b) => a + b, 0) - p.baseline.heat.reduce((a, b) => a + b, 0);
    assert.ok(heat(seen) > heat(blind), `catch-up ${heat(seen).toFixed(2)} vs ${heat(blind).toFixed(2)} kWh`);
    assert.ok(seen.biases.slice(0, 32).some((b) => b > 0), 'it warms the house back');
});

test('a future target step is the shift\'s to reach: no shift holds today\'s target all through', () => {
    const start = steadyState(RADIATOR_HOUSE, 21, 2);
    const path = {setpoints: forecast.map((_, k) => (k < 48 ? 21 : 22)), firmFrom: 48};
    const held = planShift(RADIATOR_HOUSE, path, start, forecast, PROFILE_LIMITS.save_most, {...lever, heldAt: 21});
    assert.ok(held.baseline.ti[90] < 21.2, `doing nothing stays at today's ${held.baseline.ti[90].toFixed(2)}`);
    assert.ok(held.plan.ti[48] > 21.6, `the plan warms for the step: ${held.plan.ti[48].toFixed(2)}`);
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
    for (const id of ['comfortable', 'save_some'] as const) {
        const plan = planShift(RADIATOR_HOUSE, 22, start, flat, {...PROFILE_LIMITS[id], margin: 0}, lever);
        assert.ok(plan.biases.slice(0, 16).some((b) => b < 0), `${id}: eases off`);
        const over = (ti: number[]) => ti.slice(0, 48).reduce((a, t) => a + Math.max(0, t - 22), 0);
        assert.ok(over(plan.plan.ti) < over(plan.baseline.ti), `${id}: less overshoot`);
    }
});

test('Away leaves b alone: the level fed follows its temperature, clamped; its end holds b until the house is back', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    const home = retarget({b: 3.8, ring: []}, 22, 9, gains);
    // The order Homey gives: Away on first, then the thermostat; at the end, the same.
    const away = retarget(retarget(home, 22, 10, gains, true), 15, 11, gains, true);
    assert.deepEqual([away.b, away.homeTarget, away.away, away.changed], [3.8, 22, true, undefined]);
    assert.equal(fedLevel(away, 15, gains), -LEVEL_RANGE, 'only the level fed is clamped');
    assert.deepEqual(readLevel(JSON.parse(JSON.stringify(away))), away, 'a restart keeps it');
    const back = retarget(retarget(away, 15, 700, gains, false), 22, 701, gains, false);
    assert.deepEqual([back.b, back.homeTarget, back.away, back.changed], [3.8, 22, undefined, undefined]);
    assert.equal(back.returned, 700);
    assert.ok(holding(back, 700 + holdSlots(gains), gains) && !holding(back, 700 + AWAY_HOLD_SLOTS, gains), 'b holds up to a week');
    // The house back within RECOVERED_K over the day's usable slots ends it, for good.
    const cold = feed(back, LEVEL_WINDOW, () => 22 - RECOVERED_K - 0.2, {from: 702, integrate: false, gains});
    assert.ok(holding(cold, cold.slot, gains), 'still cold: holds');
    const warm = feed(cold, LEVEL_WINDOW, () => 22 - RECOVERED_K + 0.2, {from: 702 + LEVEL_WINDOW, integrate: false, gains});
    assert.equal(warm.returned, undefined);
    assert.ok(!holding({...warm, ring: cold.ring}, warm.slot, gains), 'a colder day later is not Away');
    // A level stored with Away's old stash comes back as the home's b and target.
    assert.deepEqual(readLevel({b: -12, ring: [], target: 15, home: {b: 3.8, target: 22}}), {b: 3.8, ring: [], target: 15, homeTarget: 22, away: true});
});

test('a gap in the feed or the readings holds b and the planner gap for τ', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    const fed = feed({b: 2, ring: [], target: 22}, LEVEL_WINDOW, () => 21, {integrate: false, gains});
    const last = fed.ring[fed.ring.length - 1].slot;
    const gapped = stepLevel(fed, last + GAP_SLOTS + 2, 22, true, gains);
    assert.equal(gapped.disturbed, last + GAP_SLOTS + 2);
    assert.equal(gapped.b, 2, 'b holds');
    assert.equal(plannerGap(gapped, 22, gains), 0);
    assert.ok(holdSlots(gains) <= HOLD_MAX_H * 4);
    // No thermostat move holds it, small or large: b moves with it (a nightly setback held it for good).
    assert.equal(retarget(fed, 22.5, last + 1, gains).disturbed, undefined);
    assert.equal(retarget(fed, 19, last + 1, gains).disturbed, undefined);
    // A gap of a few hours does not either: its slots simply do not count.
    assert.equal(stepLevel(fed, last + 15, 22, true, gains).disturbed, undefined, '3.5 h');
    assert.equal(GAP_SLOTS, 48, '12 h');
});

test('b holds at most 3 days in any 7 after gaps; Away\'s end is not capped', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    const tau = {...gains, tauHours: 200};
    const reading = (slot: number) => ({slot, target: 22, b: 3, shift: 0, usable: true, ti: 22, busy: false});
    // A gap ending at slot 1000, then a 13 h gap 2 days later: the hold still ends 3 days after the first.
    const back = stepLevel({b: 3, ring: [reading(900)], target: 22, slot: 999}, 1000, 22, true, tau);
    assert.equal(back.disturbed, 1000);
    const ring = feed(back, 4, () => 22, {from: 1001, integrate: false, gains: tau}).ring;
    const gapped = stepLevel({...back, ring, slot: 1004}, 1004 + 2 * 96, 22, true, tau);
    assert.equal(gapped.disturbed, 1004 + 2 * 96);
    assert.ok(holding(gapped, 1000 + HOLD_WEEK_SLOTS - 1, tau) && !holding(gapped, 1000 + HOLD_WEEK_SLOTS, tau), 'capped');
    // Away ending in the same week holds past the cap and leaves the week's count alone.
    const away = retarget(retarget(retarget(gapped, 15, 1200, gains, true), 15, 1240, gains, false), 22, 1241, gains, false);
    assert.equal(away.held, 1000);
    assert.ok(holding(away, 1000 + HOLD_WEEK_SLOTS + 96, tau), 'not capped');
    // A week on, a new disturbance holds in full again.
    const later = stepLevel({...gapped, ring: [{slot: 1000 + WEEK_SLOTS, target: 22, b: 3, shift: 0, usable: true, ti: 22, busy: false}]},
        1000 + WEEK_SLOTS + GAP_SLOTS + 1, 22, true, tau);
    assert.equal(later.held, 1000 + WEEK_SLOTS + GAP_SLOTS + 1);
    assert.ok(holding(later, later.disturbed! + HOLD_WEEK_SLOTS - 1, tau));
    assert.deepEqual(readLevel(JSON.parse(JSON.stringify(later))), later, 'a restart keeps the week');
});

test('the clock going back: older slots are not noted, newer ones are closed without a reading', () => {
    let state = noteSlot(empty(), {slot: 20, target: 22, b: 0, shift: 0, usable: true});
    state = noteSlot(state, {slot: 16, target: 22, b: 0, shift: 1, usable: true});
    assert.deepEqual(state.ring.map((s) => s.slot), [20], 'the newer slot stays');
    const read = readSlots(state, 17, () => ({ti: 30, busy: false}));
    assert.deepEqual(read.ring[0], {slot: 20, target: 22, b: 0, shift: 0, usable: true, busy: false}, 'no reading from another pass');
});

test('the bias response before the ring is carried on as slots drop out, kept across a restart, moved by a hand-over', () => {
    const gains = levelGains(RADIATOR_HOUSE, 0.45 * RADIATOR_HOUSE.heatLoss);
    // Two days, with and without a 4 K setback (−8.9 K of level fed) for 8 h each night.
    const run = (drop: number) => {
        let state: LevelState = {b: 3, ring: []};
        for (let s = 0; s < 2 * 96; s++) {
            state = readSlots(state, s, () => ({ti: 21, busy: false}));
            state = noteSlot(state, {slot: s, target: 21, b: s % 96 < 32 ? 3 - drop / 0.45 : 3, shift: 0, usable: true}, gains);
        }
        return state;
    };
    const state = run(4);
    assert.equal(state.origin?.slot, state.ring[0].slot - 1, 'from the slot before the ring');
    // The mass remembers the setbacks of the day before the ring.
    assert.ok(state.origin!.mass < run(0).origin!.mass - 0.1, `${state.origin!.mass} vs ${run(0).origin!.mass}`);
    assert.deepEqual(readLevel(JSON.parse(JSON.stringify(state))), state, 'a restart keeps it');
    const moved = handOver(state, -1, gains);
    assert.ok(moved.origin && moved.origin.air < state.origin!.air, 'moved with b');
    assert.equal(handOver(state, -1).origin, undefined, 'without the model, let go');
});
