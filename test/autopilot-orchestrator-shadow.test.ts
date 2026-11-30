/** The orchestrator shadow (orchestrator-shadow.ts, docs/orchestrator.md v3): heating's value per
 *  slot, the allocation through hot water's own planner, the scoring, and the isolation. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {OrchestratorShadow, HeatingCall, HotwaterCall, chargeKwhPerSlot, heatingValues, orchestrate, valueAdders}
    from '../lib/autopilot/orchestrator-shadow';
import {LIVE_LIMITS, ShiftInput} from '../lib/autopilot/live';
import {ForecastSlot, steadyState} from '../lib/autopilot/planner';
import {hotwaterShadowStep, ShadowStepInput} from '../lib/autopilot/hotwater-shadow';
import {HotwaterModel, KWH_PER_LITRE, localClock} from '../lib/autopilot/hotwater-learner';
import {SLOT_MS, slotOf} from '../lib/autopilot/prices';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

const house = RADIATOR_HOUSE;
const start = steadyState(house, 21.5, 0);
const T0 = Date.UTC(2026, 11, 2);
const S0 = slotOf(T0);
// From midnight: cheap 02–05, dear 07–09 and 17–20, flat otherwise.
const priceAt = (k: number) => { const h = (k / 4) % 24; return h >= 2 && h < 5 ? 0.5 : (h >= 7 && h < 9) || (h >= 17 && h < 20) ? 3 : 1.2; };
const forecast = (): ForecastSlot[] => Array.from({length: 96}, (_, k) => ({te: 0, sun: 0, price: priceAt(k)}));
const shift = (over: Partial<ShiftInput> = {}): ShiftInput => ({house, lever: 0.5 * house.heatLoss, ti: start.ti, tm: start.tm,
    mean: 21.5, curve: 0, bias: 0, forecast: forecast(), ...over});
const heating = (over: Partial<HeatingCall> = {}): HeatingCall => ({slot: S0, input: shift(), limits: LIVE_LIMITS, trust: 0, ...over});

const clock = localClock('UTC');
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const model = {
    loss: {base: 0.03, perKwh: 0.01, samples: 50},
    charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50, kw: 2},
    profiles: {any: {days: 30, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10},
        working: {days: 20, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10}},
    away: [], days: 30,
} as unknown as HotwaterModel;
const prices = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: priceAt(k)}]));
const hwInput = (litres = 90): ShadowStepInput => ({slot: S0, prices, model, tank: {litres: 176, inletC: 10}, clock,
    now: {litres, top: 45, powerW: 0}, reserveLitres: 40, dayType: 'working'} as ShadowStepInput);
const hotwater = (litres = 90): HotwaterCall => {
    const input = hwInput(litres);
    const out = hotwaterShadowStep(input);
    assert.ok(!('skip' in out));
    return {slot: S0, input, charges: out.charges};
};
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);

test('heating loses most where its heat is cheap, and gains by giving up a peak slot', () => {
    const v = heatingValues(heating());
    const at = (h: number) => v[h * 4];
    assert.ok(at(3) > 0, `cheap 03:00 costs heating ${at(3)}`);
    assert.ok(at(18) < 0, `the 18:00 peak is a gain for heating ${at(18)}`);
    assert.ok(at(3) > at(12) && at(12) > at(18));
});

test('the busy slots of today\'s hot water do not leak into heating\'s value', () => {
    const busy = forecast().map((s, k) => (k >= 12 && k < 16 ? {...s, busy: true} : s));
    assert.deepEqual(heatingValues(heating({input: shift({forecast: busy})})), heatingValues(heating()));
});

test('the value is a price per kWh charged, never below minus the slot price', () => {
    const kwh = chargeKwhPerSlot(model.charge!);
    assert.equal(kwh, 0.5);
    assert.deepEqual(valueAdders([1, -10, 0], [1, 2, 3], kwh), [2, -2, 0]);
    assert.equal(chargeKwhPerSlot({heatPerHour: 6, cop: 3}), 0.5, 'no learned draw: heat rate over COP');
});

test('an adder keeps hot water\'s planner out of a slot it would take on price', () => {
    const base = hotwaterShadowStep(hwInput(60));
    assert.ok(!('skip' in base) && base.next);
    const first = Math.floor(base.next!.at / SLOT_MS) - S0;
    const adders = Array.from({length: 96}, (_, k) => (Math.abs(k - first) <= 6 ? 5 : 0));
    const moved = hotwaterShadowStep({...hwInput(60), adders});
    assert.ok(!('skip' in moved) && moved.next);
    assert.ok(Math.abs(Math.floor(moved.next!.at / SLOT_MS) - S0 - first) > 6, `moved from ${first}`);
});

test('the shadow scores both allocations alike and keeps the cheaper', () => {
    const out = orchestrate(heating(), hotwater(), time);
    assert.ok(!('skip' in out), JSON.stringify(out));
    assert.ok(out.credited, 'today is hot water\'s own plan: both carry the end credit');
    assert.ok(out.today.endLitres !== undefined && out.shadow.endLitres !== undefined);
    const kept = out.pick === 'shadow' ? out.shadow : out.today;
    assert.ok(kept.totalKr <= out.today.totalKr + 0.005);
    if (out.today.charges[0]?.at !== out.shadow.charges[0]?.at) assert.match(out.why!, /next hot water/);
});

test('a trial day\'s other charges are scored without the end credit', () => {
    const w = hotwater();
    const other = {...w, charges: w.charges.map((c) => ({...c, at: c.at + 2 * 3_600_000}))};
    const out = orchestrate(heating(), other, time);
    assert.ok(!('skip' in out));
    assert.equal(out.credited, undefined);
    assert.equal(out.today.endLitres, undefined);
});

test('calls from different slots do not round; one round per slot; a throw is counted, not raised', () => {
    assert.deepEqual(orchestrate(heating({slot: S0 + 1}), hotwater(), time), {skip: 'stale'});
    const shadow = new OrchestratorShadow();
    let t = 0;
    const now = () => (t += 1000);
    assert.equal(shadow.run(time, now), undefined, 'no calls yet');
    shadow.noteHeating(heating());
    shadow.noteHotwater(hotwater());
    const first = shadow.run(time, now);
    assert.ok(first && !('skip' in first));
    assert.equal(shadow.overBudget, 1, 'a 1 s round is over the budget');
    assert.equal(shadow.run(time, now), undefined, 'once per slot');
    shadow.noteHeating(heating({slot: S0 + 2}));
    const stale = shadow.run(time, now);
    assert.ok(stale && 'skip' in stale && stale.skip.startsWith('stale'), 'calls from two slots are told, not dropped');
    assert.equal(shadow.run(time, now), undefined, 'and told once');
    shadow.noteHeating(heating({slot: S0 + 1, input: undefined as unknown as ShiftInput}));
    shadow.noteHotwater({...hotwater(), slot: S0 + 1});
    const failed = shadow.run(time, now);
    assert.ok(failed && 'skip' in failed && failed.skip.startsWith('failed'));
    assert.equal(shadow.failed, 1);
});

test('the live plan never sees the shadow: no adders without the shadow setting them', () => {
    const live = hotwaterShadowStep(hwInput());
    const again = hotwaterShadowStep({...hwInput(), adders: undefined});
    assert.deepEqual(JSON.stringify(live), JSON.stringify(again));
    assert.ok(KWH_PER_LITRE > 0);
});

test('hot water\'s own plan from the live step is used as given', () => {
    const w = hotwater();
    const own = hotwaterShadowStep(w.input);
    assert.ok(!('skip' in own));
    const given = orchestrate(heating(), {...w, own: {charges: own.charges, stored: own.stored.map(() => 0)}}, time);
    const made = orchestrate(heating(), w, time);
    assert.ok(!('skip' in given) && !('skip' in made));
    assert.equal(given.today.endLitres, 0, 'the end heat comes from the given plan');
    assert.notEqual(made.today.endLitres, 0);
});
