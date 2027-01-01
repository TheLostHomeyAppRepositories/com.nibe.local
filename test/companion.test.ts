import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CompanionError, dayPayload, fresh, heatingReason, monthPayload, phasesOf, planPayload, priceSummary, readAwayRequest,
    readBoostRequest, readDateQuery, readSettingsPatch, slotsOfDate} from '../lib/companion';
import {FeedSnapshot} from '../lib/autopilot/live';
import {SLOT_MS, localDate} from '../lib/autopilot/prices';
import {SavingsDay} from '../lib/autopilot/savings';

const slot0 = 1_000_000;
const now = slot0 * SLOT_MS + 60_000;
const forecast = (prices: number[]) => prices.map((price) => ({te: 3, sun: 0, price}));
const live = (over: Partial<FeedSnapshot>): FeedSnapshot => ({mode: 'live', bias: 0, target: 0, slot: slot0, ...over});
const words = {
    t: (key: string, tokens?: Record<string, string | number>) => key + (tokens ? `(${Object.values(tokens).join(',')})` : ''),
    time: (ms: number) => `s${ms / SLOT_MS - slot0}`,
    on: (ms: number) => `s${ms / SLOT_MS - slot0}`,
    temp: (c: number) => `${c}C`,
};
const at = (k: number) => (slot0 + k) * SLOT_MS;

test('reason: easing off is coded with its end and the price peak as ms', () => {
    const s = live({bias: -2, biases: [-2, -2, -1, 0, 0, 0], forecast: forecast([1, 1, 4, 4, 1, 1])});
    const {status, reason} = heatingReason(s, now, undefined, words);
    assert.equal(status, 'easing_off');
    assert.deepEqual(reason, {code: 'easing_off', params: {until: at(3), from: at(2), to: at(4), why: 'peak'},
        text: 'easing_off(s3): peak(s2,s4)'});
});

test('reason: pre-heating names the clause after it, not the clause first called', () => {
    const s = live({bias: 2, biases: [2, 2, -2, -2, 0, 0], forecast: forecast([1, 1, 4, 4, 1, 1])});
    const {reason} = heatingReason(s, now, undefined, words);
    assert.equal(reason.code, 'preheating');
    assert.equal(reason.params.why, 'peak');
    assert.equal(reason.params.until, at(2));
});

test('reason: a test run keeps the code and marks it', () => {
    const s = live({mode: 'test', biases: [0, 0, 0], forecast: forecast([1, 1, 1])});
    const {reason} = heatingReason(s, now, undefined, words);
    assert.equal(reason.code, 'holding');
    assert.equal(reason.params.test, 1);
});

test('reason: learning carries its day and how many', () => {
    const s = live({learning: true});
    const {status, reason} = heatingReason(s, now, {days: 4, needed: 14, ready: false, missing: ['days']}, words);
    assert.equal(status, 'learning');
    assert.deepEqual(reason.params, {day: 5, of: 14});
    assert.equal(reason.code, 'learning_day');
});

test('reason: a temperature comes as a number', () => {
    const s = live({bias: 1, setpoint: 21, biases: [1, 1], catchUp: [1, 1], forecast: forecast([1, 1])});
    const {status, reason} = heatingReason(s, now, undefined, words);
    assert.equal(status, 'warming_up');
    assert.deepEqual(reason.params, {target: 21});
});

test('plan: phases come from the price part, steps merge them, offset is the shift the pump sees', () => {
    const s = live({bias: 2, biases: [2, 2, 0, -2, -2, 0], indoor: [21, 21.2, 21.3, 21.1, 20.9, 20.9],
        forecast: forecast([1, 1, 2, 4, 4, 1])});
    assert.deepEqual(phasesOf(s), ['preheating', 'preheating', 'holding', 'easing_off', 'easing_off', 'holding']);
    const plan = planPayload({state: s, now, setpoint: 21, limits: {lower: 0.5, upper: 0.5}, hotwater: [],
        reason: (ms) => ({code: 'c', params: {at: ms}, text: ''})})!;
    assert.equal(plan.start, at(0));
    assert.equal(plan.slotMinutes, 15);
    assert.deepEqual(plan.offset, [-2, -2, 0, 2, 2, 0]);
    assert.deepEqual(plan.steps.map((x) => [x.phase, (x.from - at(0)) / SLOT_MS, (x.to - at(0)) / SLOT_MS]),
        [['preheating', 0, 2], ['holding', 2, 3], ['easing_off', 3, 5], ['holding', 5, 6]]);
    // The step in force is explained as of now, the rest as of their start.
    assert.equal(plan.steps[0].reason.params.at, now);
    assert.equal(plan.steps[2].reason.params.at, at(3));
    assert.deepEqual(plan.comfort, {low: 20.5, high: 21.5});
    assert.equal(plan.nextPlanAt, at(1));
    assert.equal(plan.pricesUntil, at(6));
});

test('plan: none without a plan, and unknown values are null', () => {
    assert.equal(planPayload({state: live({}), now, setpoint: 21, limits: {lower: 1, upper: 1}, hotwater: [], reason: () => ({code: '', params: {}, text: ''})}), undefined);
    const s = live({biases: [0, 0], forecast: [{te: NaN, sun: 0, price: 1}]});
    const plan = planPayload({state: s, now, setpoint: 21, limits: {lower: 1, upper: 1}, hotwater: [], pricesUntil: at(1),
        reason: () => ({code: '', params: {}, text: ''})})!;
    assert.deepEqual(plan.outdoor, [null, null]);
    assert.deepEqual(plan.price, [1, null]);
    assert.deepEqual(plan.indoor, [null, null]);
    assert.equal(plan.pricesUntil, at(1));
});

test('price summary: the next 24 h from the slot now', () => {
    const prices = [0, 1, 2, 3].map((k) => ({at: at(k), price: [2, 1, 5, 3][k]}));
    assert.deepEqual(priceSummary(prices, now), {now: 2, peak: {at: at(2), value: 5}, lowest: {at: at(1), value: 1}});
    assert.equal(priceSummary([], now), null);
});

const day = (date: string, kwh: number, live?: number): SavingsDay => ({date, tiers: [kwh, 0, 0], cost: kwh, mean: 1, live});

test('month: savings only from 14 active days; days before going live have none', () => {
    const days = Array.from({length: 20}, (_, k) => day(`2026-11-${String(k + 1).padStart(2, '0')}`, 10, k >= 3 ? 1 : 0));
    const baseline = {days: 14, ratio: 1, kwhPerDay: 10, shares: [0.2, 0.3, 0.5] as [number, number, number]};
    const month = monthPayload(days, '2026-11', baseline, Date.parse('2026-11-03T12:00:00Z'), '2026-11-03');
    assert.equal(month.activeDays, 17);
    assert.notEqual(month.saving, null);
    assert.equal(month.days.length, 20);
    assert.equal(month.days[0].saving, null);
    assert.equal(month.kwh.used, 200);
    const early = monthPayload(days.slice(0, 10), '2026-11', baseline, undefined, '2026-11-03');
    assert.equal(early.saving, null);
    assert.equal(early.firstLive, null);
});

test('day: hours from the 15-minute history, null where nothing was recorded', () => {
    const slots = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => slot0 + k);
    const get = (slot: number) => (slot < slot0 + 4 ? {pw: 1000, price: 2, ti: 21} as any : undefined);
    const d = dayPayload(slots, get);
    assert.deepEqual(d.kwh, [1, null]);
    assert.deepEqual(d.price, [2, null]);
    assert.deepEqual(d.indoor, [21, null]);
    assert.deepEqual(d.baseline, [null, null]);
});

test('day: a date has 96 slots, 92 or 100 when the clocks change', () => {
    const tz = 'Europe/Stockholm';
    assert.equal(slotsOfDate('2026-12-04', (ms) => localDate(ms, tz)).length, 96);
    assert.equal(slotsOfDate('2026-03-29', (ms) => localDate(ms, tz)).length, 92);
    assert.equal(slotsOfDate('2026-10-25', (ms) => localDate(ms, tz)).length, 100);
});

const limits = {setpoint: {min: 5, max: 30}};
const invalid = (fn: () => unknown, field: string) => assert.throws(fn, (e: any) => e instanceof CompanionError && e.code === 'invalid' && e.field === field);

test('settings: each field checked, unknown ones rejected', () => {
    assert.deepEqual(readSettingsPatch({heating: {range: 'balanced'}, away: {defaultTemperature: 16}}, limits),
        {heating: {range: 'balanced'}, away: {defaultTemperature: 16}});
    invalid(() => readSettingsPatch({heating: {range: 'custom'}}, limits), 'heating.range');
    invalid(() => readSettingsPatch({heating: {setpoint: 40}}, limits), 'heating.setpoint');
    invalid(() => readSettingsPatch({hotwater: {reserve: 40}}, limits), 'hotwater');
    invalid(() => readSettingsPatch({away: {defaultTemperature: 17.5}}, limits), 'away.defaultTemperature');
    invalid(() => readSettingsPatch({theme: 'dark'}, limits), 'theme');
    invalid(() => readSettingsPatch([], limits), 'body');
});

test('away: on with a future return or none, off with nothing else', () => {
    assert.deepEqual(readAwayRequest({on: true, temperature: 15, until: now + 1}, now), {on: true, temperature: 15, until: now + 1});
    assert.deepEqual(readAwayRequest({on: true, until: null}, now), {on: true, until: null});
    assert.deepEqual(readAwayRequest({on: false}, now), {on: false});
    invalid(() => readAwayRequest({on: true, until: now}, now), 'until');
    invalid(() => readAwayRequest({on: true, until: now + 91 * 86_400_000}, now), 'until');
    invalid(() => readAwayRequest({on: true, temperature: 25}, now), 'temperature');
    invalid(() => readAwayRequest({on: false, until: now + 1}, now), 'until');
    invalid(() => readAwayRequest({}, now), 'on');
});

test('boost and dates', () => {
    assert.deepEqual(readBoostRequest({on: true}), {on: true});
    invalid(() => readBoostRequest({on: 'yes'}), 'on');
    assert.equal(readDateQuery('2026-12', 'month'), '2026-12');
    invalid(() => readDateQuery('2026-13', 'month'), 'month');
    invalid(() => readDateQuery('2026-12-4', 'date'), 'date');
});

test('fresh: the revision follows the payload, not the time', () => {
    assert.equal(fresh({a: 1}, 1).rev, fresh({a: 1}, 2).rev);
    assert.notEqual(fresh({a: 1}, 1).rev, fresh({a: 2}, 1).rev);
});
