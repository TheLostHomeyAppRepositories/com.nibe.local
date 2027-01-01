/** What changed between two plans, for the dev log (plan-change.ts). */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HeatingPlanFacts, HotwaterPlanFacts, heatingChange, hotwaterChange} from '../lib/autopilot/plan-change';
import {CARE, layerPlan} from '../lib/autopilot/hotwater-layers';
import {KWH_PER_LITRE} from '../lib/autopilot/hotwater-learner';

const slots = <T>(v: T, n = 96) => new Array(n).fill(v) as T[];
const heating = (over: Partial<HeatingPlanFacts> = {}): HeatingPlanFacts => ({slot: 100, biases: slots(15), cost: 60, flat: 61, expected: slots(22.9),
    ti: 22.9, target: 22.5, held: 8, baseOffset: -7.1, tau: 80, heatLoss: 240, prices: slots(2), te: slots(1), busy: slots(false), ...over});

test('a heating plan like the last one is not told', () => {
    assert.equal(heatingChange(heating(), heating({slot: 101})), undefined);
    assert.equal(heatingChange(heating(), heating({slot: 101, biases: slots(13)})), undefined, 'a step of the search');
    const falling = Array.from({length: 96}, (_, k) => 40 - 4 * k);
    assert.equal(heatingChange(heating({biases: falling}), heating({slot: 102, biases: falling.slice(2)})), undefined, 'compared by the clock');
});

test('a dropped heating plan says what it lost to and what changed', () => {
    const now = heating({slot: 101, biases: slots(0), reason: 'no_gain', tau: 99, heatLoss: 227,
        dropped: {why: 'costs_more', cost: 61.52, flat: 61.5, shift: [14, 15]}});
    const c = heatingChange(heating(), now)!;
    assert.match(c.text, /^shifting to no_gain: the plan found cost 61\.52, no shift 61\.50; next 2 h 15 15 /);
    assert.match(c.text, /changed since: house model: holds heat 80 to 99 h, loses 240 to 227 W\/°C$/);
    assert.match(heatingChange(heating(), {...now, reason: undefined, biases: slots(5)})!.text, /^shifting to shifting: searched again, the plan found cost 61\.52/);
    const out = heatingChange(heating(), heating({slot: 101, biases: slots(0), reason: 'no_gain',
        dropped: {why: 'outside_range', at: 95, indoor: 20.88, low: 21, high: 24, shift: []}}))!;
    assert.match(out.text, /reached 20\.88 °C in 23\.75 h, outside 21\.0 to 24\.0;.*no input moved much: the search gave another plan$/);
    assert.match(heatingChange(undefined, now)!.text, /^first plan: no_gain/);
});

test('a heating change names each input that moved', () => {
    const now = heating({slot: 104, biases: slots(5), ti: 22.7, prices: [...slots(2, 40), ...slots(3, 56)], te: slots(0.2), busy: slots(false).map((_, k) => k < 6)});
    const change = heatingChange(heating(), {...now, tau: 99, target: 20, baseOffset: -8, reason: 'no_gain',
        dropped: {why: 'outside_range', at: 95, indoor: 20.88123, low: 21, high: 24, shift: slots(15, 8)}})!;
    assert.ok(change.text.endsWith('changed since: house model: holds heat 80 to 99 h, loses 240 to 240 W/°C; '
        + 'prices: 52 of 92 quarters, mean 2.00 to 2.57; outdoor forecast: up to -0.8 °C; hot water: 6 quarters moved; '
        + 'target: 22.5 to 20.0 °C; base offset: -7.1 to -8.0 K; indoor: 22.70 °C, expected 22.90'), change.text);
    assert.ok(Buffer.byteLength(JSON.stringify(change)) <= 900, 'one readable line in the syslog');
});

const Q = 900_000;
const water = (over: Partial<HotwaterPlanFacts> = {}): HotwaterPlanFacts => ({slot: 100, at: 100 * Q, runs: [{at: 110 * Q, targetC: 45}, {at: 160 * Q, targetC: 48}],
    litres: 180, expected: slots(180), dayType: 'free', mode: 'balanced', maxC: 55, prices: slots(2), preheat: [], ...over});
const at = (ms: number) => `slot ${ms / Q}`;

test('a hot water run that stands or has started is not told', () => {
    assert.equal(hotwaterChange(water(), water({slot: 101, at: 101 * Q}), at), undefined);
    assert.equal(hotwaterChange(water(), water({slot: 111, at: 111 * Q, running: true, runs: [{at: 160 * Q, targetC: 48}]}), at), undefined, 'started: the next one stands');
    assert.match(hotwaterChange(water({slot: 110, at: 110 * Q}), water({slot: 111, at: 111 * Q, runs: [{at: 112 * Q, targetC: 45}]}), at)!.text,
        /^next run slot 110 to 45 °C \(did not start\), now slot 112 to 45 °C; no input/, 'due and not started');
    assert.doesNotMatch(hotwaterChange(water({slot: 110, at: 110 * Q}), water({slot: 111, at: 111 * Q, runs: [{at: 160 * Q, targetC: 48}], before: {costsMore: 1}}), at)!.text,
        /would now cost/, 'the score is of the runs still ahead');
    assert.equal(hotwaterChange(water({runs: []}), water({slot: 101, at: 101 * Q, runs: []}), at), undefined);
});

test('a hot water run that moved says where, what the old one would cost and what changed', () => {
    const c = hotwaterChange(water(), water({slot: 101, at: 101 * Q, runs: [{at: 114 * Q, targetC: 45}], litres: 150,
        before: {costsMore: -0.12}}), at)!;
    assert.equal(c.text, 'next run slot 110 to 45 °C, now slot 114 to 45 °C; the old run would now cost 0.12 less; '
        + 'changed since: hot water: 150 L, expected 180');
    assert.match(hotwaterChange(water(), water({slot: 101, at: 101 * Q, runs: [], before: {}}), at)!.text,
        /now none; the old run would now be refused; no input moved much: the search gave another plan$/);
    assert.match(hotwaterChange(undefined, water(), at)!.text, /^first plan: next run slot 110 to 45 °C$/);
});

test('scoring the earlier runs never changes the plan', () => {
    const input = {tank: {litres: 175, inletC: 10}, now: {hot: 40, hotC: 45, coldC: 12}, charge: {heatPerHour: 6, cop: 2.9, copPerK: 0, atTop: 48, samples: 50, kw: 2},
        prices: Array.from({length: 48}, (_, k) => k >= 32 && k < 40 ? 0.5 : 2), draws: slots(0, 48).map((_, k) => k === 46 ? 150 * KWH_PER_LITRE : 0),
        maxC: 55, care: CARE.balanced};
    const plain = layerPlan(input), {before, ...same} = layerPlan({...input, before: [{start: 5, targetC: 50}]});
    assert.deepEqual(same, plain);
    assert.ok(before!.costsMore! > 0, JSON.stringify(before));
    const kept = layerPlan({...input, before: plain.charges.slice(0, 2).map((c) => ({start: c.start, targetC: c.targetC}))}).before!;
    assert.ok(kept.costsMore! >= -1e-9, JSON.stringify(kept));
    assert.equal(layerPlan({...input, running: {}, before: [{start: 5, targetC: 50}]}).before, undefined, 'a run under way has nothing to keep');
});
