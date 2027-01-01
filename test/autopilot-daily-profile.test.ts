import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DailyProfile, MIN_CHECK_WINDOWS, PROFILE_MARGIN, profileAt, profileLine, profileWins, slotHour} from '../lib/autopilot/daily-profile';
import {DailyFit, profileReady, recordDailyFit} from '../lib/autopilot/house';
import {fitHouse} from '../lib/autopilot/house';
import {stepHouse} from '../lib/autopilot/model';
import {ForecastSlot, simulate, steadyState} from '../lib/autopilot/planner';
import {PROFILE_LIMITS, planLive, ShiftInput} from '../lib/autopilot/live';
import {RADIATOR_HOUSE, simulateHouse} from './autopilot-house-sim';

/** The sim's day is UTC. The middle of each slot, as `slotHour` reads it. */
const utcHour = (slot: number) => (slot % 96) / 4 + 0.125;
/** Warm evenings, cool late mornings: as an occupied house reads. */
const evening = (h: number) => 0.8 * Math.cos(2 * Math.PI * (h - 21) / 24);

test('the fit recovers a known daily profile on a simulated house', () => {
    // No glass: a house with sun lets the fitted sun term take part of the daytime's dip, which
    // is fine for prediction (the next test) but hides the shape this one checks.
    const house = {...RADIATOR_HOUSE, sun: 0, sunE: 0, sunW: 0};
    const slots = simulateHouse(house, {days: 19, excitation: 0.4, seed: 8, dailyGains: evening});
    const profile = fitHouse(slots, {system: 'radiators', era: '1960_1979'}, undefined, undefined, utcHour).profile!;
    assert.ok(profile, 'a profile once two weeks are in');
    const at = Array.from({length: 24}, (_, h) => profileAt(profile, h + 0.5));
    const peak = at.indexOf(Math.max(...at)) + 0.5, trough = at.indexOf(Math.min(...at)) + 0.5;
    assert.ok(Math.abs(peak - 21) <= 2, `peak at ${peak} against 21`);
    assert.ok(Math.abs(trough - 9) <= 2, `trough at ${trough} against 9`);
    const swing = (Math.max(...at) - Math.min(...at)) / 2;
    assert.ok(swing > 0.5 && swing < 1.0, `swing ${swing.toFixed(2)} kW against 0.8`);
    assert.ok(profileWins(profile.check), profileLine(profile));
});

test('with sun on the house too, the profile still predicts the unseen days better', () => {
    const slots = simulateHouse(RADIATOR_HOUSE, {days: 19, excitation: 0.4, seed: 7, dailyGains: evening});
    const profile = fitHouse(slots, {system: 'radiators', era: '1960_1979'}, undefined, undefined, utcHour).profile!;
    assert.ok(profileWins(profile.check), profileLine(profile));
    assert.ok(profile.check.rmseOn < 0.75 * profile.check.rmseOff, profileLine(profile));
    // The night, when there is no sun to share it with: warmer late evening than small hours.
    assert.ok(profileAt(profile, 21.5) - profileAt(profile, 4.5) > 0.6);
});

test('a house with no daily rhythm learns next to nothing', () => {
    const slots = simulateHouse(RADIATOR_HOUSE, {days: 19, excitation: 0.4, seed: 7});
    const fit = fitHouse(slots, {system: 'radiators', era: '1960_1979'}, undefined, undefined, utcHour);
    const at = Array.from({length: 24}, (_, h) => profileAt(fit.profile!, h + 0.5));
    assert.ok(Math.max(...at.map(Math.abs)) < 0.2, at.map((v) => v.toFixed(2)).join(' '));
});

test('no profile before a week to learn from, and none without the local hour', () => {
    const slots = simulateHouse(RADIATOR_HOUSE, {days: 9, seed: 3, dailyGains: evening});
    assert.equal(fitHouse(slots, {system: 'radiators', era: '1960_1979'}, undefined, undefined, utcHour).profile, undefined);
    const long = simulateHouse(RADIATOR_HOUSE, {days: 19, seed: 3, dailyGains: evening});
    assert.equal(fitHouse(long, {system: 'radiators', era: '1960_1979'}).profile, undefined);
});

test('one fit wins only by the margin, on enough unseen windows', () => {
    const check = (rmseOff: number, rmseOn: number, windows = 60) => ({windows, rmseOff, rmseOn});
    assert.equal(profileWins(check(0.26, 0.21)), true);
    assert.equal(profileWins(check(0.20, 0.20 * (1 - PROFILE_MARGIN))), true, 'exactly the margin');
    assert.equal(profileWins(check(0.16, 0.15)), false, 'better, but by less than the margin (24 Nov)');
    assert.equal(profileWins(check(0.20, 0.20)), false, 'a tie (27 Nov)');
    assert.equal(profileWins(check(0.15, 0.17)), false, 'worse (25 Nov)');
    assert.equal(profileWins(check(0.26, 0.21, MIN_CHECK_WINDOWS - 1)), false, 'too few unseen windows');
    assert.equal(profileWins(check(NaN, NaN, 0)), false, 'nothing to score');
    assert.equal(profileWins(undefined), false);
});

test('plans count on the profile only after it won at each of the last three daily fits, on consecutive days', () => {
    const fit = (day: number, rmseOff: number, rmseOn: number): DailyFit => ({day, heatLoss: 0.2, tau: 50, rmse: 0.2,
        profileWindows: 66, profileOff: rmseOff, profileOn: rmseOn});
    const win = (day: number) => fit(day, 0.26, 0.21), lose = (day: number) => fit(day, 0.15, 0.17);
    assert.equal(profileReady([win(1), win(2), win(3)]), true);
    assert.equal(profileReady([lose(1), win(2), win(3), win(4)]), true, 'only the last three count');
    assert.equal(profileReady([win(1), win(2)]), false, 'two days');
    assert.equal(profileReady([win(1), win(2), lose(3)]), false, 'lost today');
    assert.equal(profileReady([win(1), fit(2, 0.20, 0.20), win(3)]), false, 'a tie in between');
    assert.equal(profileReady([win(1), win(2), win(4)]), false, 'a day missing');
    assert.equal(profileReady([win(1), win(2), {day: 3, heatLoss: 0.2, tau: 50, rmse: 0.2}]), false, 'no profile today');
    // The daily log keeps what the fit scored.
    const profile: DailyProfile = {coef: [0.5, 0, 0, 0], learn: {windows: 300, rmseOff: 0.25, rmseOn: 0.2},
        check: {windows: 66, rmseOff: 0.26, rmseOn: 0.21}};
    const log = recordDailyFit([], 7, {params: RADIATOR_HOUSE, rmse: 0.2, windows: 30, slots: 1000, usable: 900, validDays: 9, profile});
    assert.deepEqual([log[0].profileWindows, log[0].profileOff, log[0].profileOn], [66, 0.26, 0.21]);
    assert.match(profileLine(profile, true), /±0\.50 kW \(peak 0–1, low 1[12]–1[23]\), in plans .*wins today/);
    assert.match(profileLine({...profile, check: {windows: 66, rmseOff: 0.2, rmseOn: 0.2}}), /not in plans .*does not win today/);
});

test('slotHour reads the local hour at the middle of a slot', () => {
    const hour = slotHour('Europe/Stockholm');
    // 2026-12-04 21:00 UTC is 22:00 in Stockholm.
    assert.equal(hour(Date.UTC(2026, 11, 4, 21) / 900_000), 22.125);
    assert.equal(hour(Date.UTC(2026, 11, 4, 22, 45) / 900_000), 23.875);
});

test('stepHouse with no gains is exactly the model as fitted', () => {
    const p = RADIATOR_HOUSE;
    const u = {te: 1.3, q: 0.7, sun: 120, sunE: 40, sunW: 10};
    assert.deepEqual(stepHouse(p, 21.2, 21.9, {...u, gains: undefined}), stepHouse(p, 21.2, 21.9, u));
    assert.deepEqual(stepHouse(p, 21.2, 21.9, {...u, gains: 0}), stepHouse(p, 21.2, 21.9, u));
    // Gains warm the air as the constant internal gains do.
    assert.deepEqual(stepHouse(p, 21.2, 21.9, {...u, gains: 0.5}), stepHouse({...p, gains: p.gains + 0.5}, 21.2, 21.9, u));
    const flat: ForecastSlot[] = Array.from({length: 8}, () => ({te: 2, sun: 0, price: 1}));
    const state = steadyState(p, 21.5, 2);
    const a = simulate(p, 21.5, state, flat, flat.map(() => 0));
    const b = simulate(p, 21.5, state, flat.map((s) => ({...s, gains: 0})), flat.map(() => 0));
    assert.deepEqual(a.ti, b.ti);
    // The pump's heat stays what its curve gives: the gain only warms the air.
    const warm = simulate(p, 21.5, state, flat.map((s) => ({...s, gains: 1})), flat.map(() => 0));
    assert.deepEqual(warm.heat, a.heat);
    assert.ok(warm.ti[7] > a.ti[7] + 0.1);
});

test('a plan with an evening gain pre-heats less ahead of it', () => {
    const house = RADIATOR_HOUSE;
    const start = steadyState(house, 21.5, 3);
    // From 12:00: cheap afternoon, expensive evening (17–21), cheap night.
    const price = (k: number) => (k >= 20 && k < 36 ? 4 : 1);
    const forecast: ForecastSlot[] = Array.from({length: 96}, (_, k) => ({te: 3, sun: 0, price: price(k)}));
    const input: ShiftInput = {house, lever: 0.5 * house.heatLoss, ti: start.ti, tm: start.tm, mean: 21.5, curve: 3, bias: 0, forecast};
    const gains = forecast.map((s, k) => ({...s, gains: evening((12 + k / 4 + 0.125) % 24)}));
    const without = planLive(input, PROFILE_LIMITS.balanced);
    const withGains = planLive({...input, forecast: gains}, PROFILE_LIMITS.balanced);
    const preheat = (b: number[]) => b.slice(0, 20).reduce((a, v) => a + Math.max(0, v), 0);
    assert.ok(preheat(without.biases) > 0, 'without the profile it pre-heats for the expensive evening');
    assert.ok(preheat(withGains.biases) < preheat(without.biases),
        `${preheat(withGains.biases)} against ${preheat(without.biases)} K·slots before the evening`);
    // And it plans the evening the house will really have: warmer than without the gain.
    assert.ok(withGains.baseline.ti[30] > without.baseline.ti[30]);
});
