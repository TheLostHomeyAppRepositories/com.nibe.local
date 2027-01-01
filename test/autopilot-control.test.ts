import {test} from 'node:test';
import assert from 'node:assert/strict';
import {NO_SHIFT, TEST_LIMITS} from './autopilot-limits';
import {curveInput, fedValue} from '../lib/autopilot/actuator';
import {comfortPenalty, comfortReference, estimateLever, planShift, simulate, startingPoint, steadyState, ForecastSlot} from '../lib/autopilot/planner';
import {PROFILE_LIMITS} from '../lib/autopilot/live';
import {RADIATOR_HOUSE, SLAB_HOUSE, WEST_HOUSE, SIM_START_SLOT, simSun} from './autopilot-house-sim';
import energyPrices from './fixtures/energy-prices-se3-2026-10-30.json';

const base = {real: 0, bias: 0, previousBias: 0, maxBias: 12, maxCoastBias: 12};

test('fed = real − bias, limited by the profile and the ramp', () => {
    assert.deepEqual(fedValue({...base, bias: 1.5}), {fed: -1.5, bias: 1.5, clamped: []});
    assert.deepEqual(fedValue({...base, bias: -9}), {fed: 2, bias: -2, clamped: ['ramp']});
    assert.deepEqual(fedValue({...base, bias: -30, previousBias: -11}), {fed: 12, bias: -12, clamped: ['max_bias']});
    assert.deepEqual(fedValue({...base, bias: -9, slots: 3}).bias, -6);
    // The coast side has its own, smaller limit.
    assert.deepEqual(fedValue({...base, maxCoastBias: 9, bias: -12, previousBias: -10}).bias, -9);
    assert.deepEqual(fedValue({...base, real: 10, maxCoastBias: 9, bias: 12, previousBias: 10}).bias, 12);
});

test('no clamp at the pump\'s Auto settings: it judges them on its moving average', () => {
    // A coast past auto-stop heating, a mild day's pre-heat, a pre-heat past the immersion heater's.
    assert.deepEqual(fedValue({...base, real: 10, bias: -12, previousBias: -12}), {fed: 22, bias: -12, clamped: []});
    assert.deepEqual(fedValue({...base, real: 16.5, bias: 4, previousBias: 4}), {fed: 12.5, bias: 4, clamped: []});
    assert.deepEqual(fedValue({...base, real: -6, bias: 8, previousBias: 8}), {fed: -14, bias: 8, clamped: []});
});

test('the curve follows the fed value with the measured 49 min lag', () => {
    let f = 0;
    for (let k = 0; k < 4; k++) f = curveInput(f, -10);
    assert.ok(Math.abs(f - -10 * (1 - Math.exp(-60 / 49))) < 1e-9);
});

/** A real SE3 day (2026-10-30) with fees and tax, flat 2 °C, no sun. */
const day: ForecastSlot[] = (energyPrices as any).pricesPerInterval
    .map((p: any) => ({price: (p.value + 0.609) * 1.25, te: 2, sun: 0}));
const peaked: ForecastSlot[] = day.map((s, k) => ({...s, price: k >= 64 && k < 80 ? 4 : 1}));

test('the planner buys the same comfort cheaper, inside each preset\'s band', () => {
    for (const house of [RADIATOR_HOUSE, SLAB_HOUSE]) {
        const start = steadyState(house, 21, 2);
        let previous = 0;
        for (const id of ['comfort', 'balanced', 'save'] as const) {
            const limits = TEST_LIMITS[id];
            const plan = planShift(house, 21, start, peaked, limits);
            assert.ok(plan.fairCost < plan.baselineFairCost, `${id}: no saving`);
            assert.ok(plan.plan.ti.every((t, k) => t >= Math.min(21 - limits.lower, plan.baseline.ti[k]) - 0.1
                && t <= Math.max(21 + limits.upper, plan.baseline.ti[k]) + 0.1), `${id}: left the band`);
            assert.ok(plan.biases.every((b) => b <= limits.maxBias && b >= -limits.maxCoastBias));
            const saving = 1 - plan.fairCost / plan.baselineFairCost;
            assert.ok(saving >= previous - 1e-9, `${id} saved less than a tighter preset`);
            previous = saving;
        }
    }
});

test('it coasts through the expensive block and pre-heats or recovers in cheap slots', () => {
    const plan = planShift(RADIATOR_HOUSE, 21, steadyState(RADIATOR_HOUSE, 21, 2), peaked, TEST_LIMITS.save);
    const inPeak = plan.biases.slice(66, 78);
    assert.ok(inPeak.some((b) => b < 0) && inPeak.every((b) => b <= 0));
    assert.ok(plan.biases.slice(40, 64).some((b) => b > 0) || plan.biases.slice(80).some((b) => b > 0));
});

test('a flat price, a thin spread or zero room shifts nothing', () => {
    const start = steadyState(RADIATOR_HOUSE, 21, 2);
    const flat = day.map((s) => ({...s, price: 2}));
    assert.equal(planShift(RADIATOR_HOUSE, 21, start, flat, TEST_LIMITS.save).reason, 'spread_below_margin');
    const thin = day.map((s, k) => ({...s, price: k % 2 ? 2.4 : 2}));
    assert.equal(planShift(RADIATOR_HOUSE, 21, start, thin, TEST_LIMITS.comfort).reason, 'spread_below_margin');
    const none = NO_SHIFT;
    assert.equal(planShift(RADIATOR_HOUSE, 21, start, peaked, none).reason, 'no_room');
});

test('negative prices pull heat in', () => {
    const negative = day.map((s, k) => ({...s, price: k >= 8 && k < 24 ? -0.5 : 2}));
    const plan = planShift(SLAB_HOUSE, 21, steadyState(SLAB_HOUSE, 21, 2), negative, TEST_LIMITS.balanced);
    const heatIn = (sim: {heat: number[]}) => sim.heat.slice(8, 24).reduce((a, b) => a + b, 0);
    assert.ok(heatIn(plan.plan) > heatIn(plan.baseline));
});

test('doing nothing from steady state holds comfort, so the reference is honest', () => {
    const sim = simulate(RADIATOR_HOUSE, 21, steadyState(RADIATOR_HOUSE, 21, 2), day, new Array(day.length).fill(0));
    assert.ok(sim.ti.every((t) => Math.abs(t - 21) < 0.01));
});

test('a replan starts where the pump is, so a coast survives replanning', () => {
    const limits = TEST_LIMITS.save;
    assert.deepEqual(startingPoint(-9, 6, limits), [-7, -5, -3, -1, 0, 0]);
    assert.deepEqual(startingPoint(-9, 4, limits, [-12, -14, -10, 0]), [-11, -13, -11, -9]);
    const start = steadyState(RADIATOR_HOUSE, 21, 2);
    const coasting = {...start, bias: -10};
    const plan = planShift(RADIATOR_HOUSE, 21, coasting, peaked.slice(66), limits, {}, new Array(30).fill(-10));
    assert.ok(Math.abs(plan.biases[0] - -10) <= 2, `jumped to ${plan.biases[0]}`);
});

test('the comfort penalty: the square either way, the linear part credited above and owed below, the end only when short', () => {
    const house = RADIATOR_HOUSE;
    const reference = simulate(house, 21, steadyState(house, 21, 2), day.slice(0, 8), new Array(8).fill(0));
    const off = (dti: number, dtm: number) => ({ti: reference.ti.map((t) => t + dti), tm: reference.tm.map((t) => t + dtm)});
    assert.ok(Math.abs(comfortPenalty(house, reference, reference)) < 1e-9);
    // Air only, 1 K off for 8 slots (2 h) at w = 2: the squared part H·2 h·w·1² either way, the
    // degree-hours (H·2 h) credited when warmer and owed when colder, the end's air heat (ci) only
    // when short.
    const hours = house.heatLoss * 0.25 * 8;
    assert.ok(Math.abs(comfortPenalty(house, off(1, 0), reference, 2) - (hours * 2 - hours)) < 1e-9);
    assert.ok(Math.abs(comfortPenalty(house, off(-1, 0), reference, 2) - (hours * 2 + hours + house.ci)) < 1e-9);
    // The squared part: twice the distance, four times the penalty.
    const warm = (d: number) => comfortPenalty(house, off(d, 0), reference, 2) + d * hours;
    assert.ok(Math.abs(warm(2) - 4 * warm(1)) < 1e-9);
});

test('a weaker lever moves less heat for the same bias', () => {
    const start = steadyState(RADIATOR_HOUSE, 21, 2);
    const bias = new Array(16).fill(-10);
    const heat = (lever?: number) => simulate(RADIATOR_HOUSE, 21, start, day.slice(0, 16), bias, {lever})
        .heat.reduce((a, b) => a + b, 0);
    const full = simulate(RADIATOR_HOUSE, 21, start, day.slice(0, 16), new Array(16).fill(0)).heat.reduce((a, b) => a + b, 0);
    assert.ok(full - heat(0.45 * RADIATOR_HOUSE.heatLoss) < full - heat());
});

test('the lever is heat per K of calculated supply above indoor, times the supply gain', () => {
    const hours = Array.from({length: 14}, (_, i) => ({tcalc: 35 + i, ti: 22, heatKw: 0.26 * (13 + i)}));
    assert.ok(Math.abs(estimateLever(hours, 0.5)! - 0.13) < 1e-9);
    assert.equal(estimateLever(hours.slice(0, 5), 0.5), undefined);
});

/** One October day from midnight UTC at a flat price: 2 °C, clear, sun on the walls. */
const sunnyDay: ForecastSlot[] = Array.from({length: 96}, (_, k) => ({te: 2, price: 2, ...simSun(SIM_START_SLOT + k, 1)}));
const overshoot = (ti: number[], comfort: number) => ti.reduce((a, t) => a + Math.max(0, t - comfort) * 0.25, 0);
const rms = (ti: number[], comfort: number) => Math.sqrt(ti.reduce((a, t) => a + (t - comfort) ** 2, 0) / ti.length);
const shortfall = (ti: number[], comfort: number) => ti.reduce((a, t) => a + Math.max(0, comfort - t) * 0.25, 0);

test('ahead of sun it eases off: less heat, less overshoot, at a flat price', () => {
    for (const house of [RADIATOR_HOUSE, WEST_HOUSE]) {
        const plan = planShift(house, 21, steadyState(house, 21, 2), sunnyDay, TEST_LIMITS.balanced, {lever: 0.45 * house.heatLoss});
        assert.ok(plan.biases.some((b) => b < 0), 'no coast');
        assert.ok(plan.plan.cost < plan.baseline.cost);
        assert.ok(overshoot(plan.plan.ti, 21) < overshoot(plan.baseline.ti, 21));
        // Steadier overall: the dip ahead of the sun is smaller than the overshoot it saves.
        assert.ok(rms(plan.plan.ti, 21) < 0.6 * rms(plan.baseline.ti, 21), `${rms(plan.plan.ti, 21)} vs ${rms(plan.baseline.ti, 21)}`);
        assert.ok(Math.min(...plan.plan.ti) > 21 - TEST_LIMITS.balanced.lower);
    }
    // The west house's sun is in the afternoon, so its coast is later than the even house's.
    const firstCoast = (house: typeof RADIATOR_HOUSE) => planShift(house, 21, steadyState(house, 21, 2), sunnyDay,
        TEST_LIMITS.balanced, {lever: 0.45 * house.heatLoss}).biases.findIndex((b) => b <= -6);
    assert.ok(firstCoast(WEST_HOUSE) > firstCoast(RADIATOR_HOUSE), `${firstCoast(WEST_HOUSE)} vs ${firstCoast(RADIATOR_HOUSE)}`);
});

test('ahead of a cold front, a profile that values comfort warms early; one that values money need not', () => {
    const front: ForecastSlot[] = Array.from({length: 96}, (_, k) => ({te: k < 40 ? 5 : -10, sun: 0, price: 2}));
    const start = steadyState(SLAB_HOUSE, 21, 5);
    const comfort = planShift(SLAB_HOUSE, 21, start, front, TEST_LIMITS.comfort);
    assert.ok(comfort.biases.slice(0, 40).some((b) => b > 0), 'no pre-heat');
    assert.ok(shortfall(comfort.plan.ti, 21) < shortfall(comfort.baseline.ti, 21));
    // Save most warms later: being cold ahead of the front costs it little.
    const most = planShift(SLAB_HOUSE, 21, start, front, TEST_LIMITS.save);
    const first = (p: typeof most) => p.shift.findIndex((b) => b > 0);
    assert.ok(first(most) > first(comfort), `${first(most)} vs ${first(comfort)}`);
});

test('comfort is the setpoint, and the end owes the steady mass at the last day\'s mean outdoor temperature', () => {
    const ref = comfortReference(RADIATOR_HOUSE, 21, [{te: 5, sun: 0, price: 1}, {te: -5, sun: 0, price: 1}]);
    assert.deepEqual(ref.ti, [21, 21]);
    assert.equal(ref.tm[1], steadyState(RADIATOR_HOUSE, 21, 0).tm);
});

test('a search that carries on from a plan gone bad starts over instead of giving up', () => {
    const house = {heatLoss: 0.18, ci: 4, cm: 8, rim: 0.6, f: 0.1, sun: 0, gains: 0.4, sunE: 0, sunW: 0};
    const ahead = (from: number): ForecastSlot[] => Array.from({length: 96}, (_, k) => {
        const h = ((k + from) / 4) % 24;
        return {te: 2, sun: 0, price: h >= 17 && h < 21 ? 3 : h >= 7 && h < 10 ? 2.5 : 1};
    });
    const start = {...steadyState(house, 21, 2), bias: 0}, limits = PROFILE_LIMITS.balanced;
    for (const from of [28, 60, 84]) {
        // Eased off all day: carried on, indoor ends under the range.
        const fresh = planShift(house, 21, start, ahead(from), limits), again = planShift(house, 21, start, ahead(from), limits, {}, new Array(96).fill(-6));
        assert.equal(again.reason, undefined);
        assert.deepEqual(again.biases, fresh.biases);
        assert.ok(again.fairCost < again.baselineFairCost);
        assert.equal(again.dropped?.why, 'outside_range', 'the log still tells the plan that was dropped');
    }
    const none = planShift(house, 21, start, ahead(28).map((f) => ({...f, price: 1})), limits, {}, new Array(96).fill(-6));
    assert.equal(none.reason, 'spread_below_margin', 'flat prices: nothing to search again for');
});
