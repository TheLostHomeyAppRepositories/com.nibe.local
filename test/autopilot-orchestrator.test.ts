import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PumpRound, deliveryFree, heatingWindows, preheatAdders, preheatSlots, statusEvents, SAVED_CHARGES_MS,
    chargesAtStart, savedBusy} from '../lib/autopilot/orchestrator';
import {PumpShared} from '../lib/autopilot/pump-shared';
import {PlanSlot, plan, reserveKwh} from '../lib/autopilot/hotwater-planner';
import {PROFILE_LIMITS, ShiftInput, planLive, withHotwater} from '../lib/autopilot/live';
import {ForecastSlot, steadyState} from '../lib/autopilot/planner';
import {SLOT_MS} from '../lib/autopilot/prices';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

const S0 = 2_000_000; // an arbitrary slot, so absolute slots are exercised
const at = (k: number) => (S0 + k) * SLOT_MS;

// The hot water planner's S1155 fixture (autopilot-hotwater-planner.test.ts).
const tank = {litres: 176, inletC: 10};
const charge = {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50};
const loss = {base: 0.03, perKwh: 0.01, samples: 50};
const price = (h: number) => h < 6 ? 1.9 : h >= 11 && h < 15 ? 2.2 : h >= 16 && h < 21 ? 3.3 : 2.7;
const evening = (h: number) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.6 : 0;
const day = (adders: number[] = [], over: (k: number) => Partial<PlanSlot> = () => ({})): PlanSlot[] =>
    Array.from({length: 96}, (_, k) => ({price: price(Math.floor(k / 4)), draw: evening(Math.floor(k / 4)) / 4,
        adder: adders[k] || undefined, ...over(k)}));
const hwInput = (slots: PlanSlot[], stored = reserveKwh(80)) =>
    ({slots, stored, charging: false, tank, charge, loss, reserve: reserveKwh(60), minC: 45, maxC: 60});
const inside = (c: {start: number; end: number}, set: Set<number>) => {
    for (let k = c.start; k < c.end; k++) if (set.has(k)) return true;
    return false;
};

test('a charge holds the compressor from its start to its end, slot by slot', () => {
    assert.deepEqual(deliveryFree([{at: at(2), minutes: 45}], S0, 6), [false, false, true, true, true, false]);
    // A charge starting mid-slot still takes that slot.
    assert.deepEqual(deliveryFree([{at: at(1) + 60_000, minutes: 10}], S0, 3), [false, true, false]);
    assert.deepEqual(deliveryFree([], S0, 2), [false, false]);
});

test('heating\'s plan reads as pre-heat and ease-off stretches from now on', () => {
    const plan = {slot: S0, biases: [0, 1, 2, 1, 0, -1, -2, 0, 3]};
    assert.deepEqual(heatingWindows(plan, S0), [
        {kind: 'preheat', start: S0 + 1, end: S0 + 4}, {kind: 'ease', start: S0 + 5, end: S0 + 7}, {kind: 'preheat', start: S0 + 8, end: S0 + 9}]);
    // From slot 2 on, the first stretch is cut at now.
    assert.deepEqual(heatingWindows(plan, S0 + 2)[0], {kind: 'preheat', start: S0 + 2, end: S0 + 4});
});

test('hot water\'s own charge slots never count as pre-heat against it', () => {
    const plan = {slot: S0, biases: [2, 2, 2, 2, 2, 2]};
    const set = preheatSlots(plan, [{at: at(2), minutes: 30}], S0);
    assert.deepEqual([...set].sort((a, b) => a - b), [S0, S0 + 1, S0 + 4, S0 + 5]);
});

test('a pre-heat slot costs the day\'s spread on top, so it is never the cheapest place for a charge', () => {
    const slots = [S0, S0 + 1, S0 + 2, S0 + 3];
    assert.deepEqual(preheatAdders(slots, [1, 3, 2, 2], new Set([S0])), [2, 0, 0, 0]);
    assert.deepEqual(preheatAdders(slots, [1, 3, 2, 2], undefined), [0, 0, 0, 0]);
    // Flat prices: a token adder, so a pre-heat slot still loses the tie.
    assert.ok(preheatAdders(slots, [1, 1, 1, 1], new Set([S0 + 1]))[1] > 0);
});

test('a charge moves out of heating\'s pre-heat, and the reserve still holds', () => {
    const free = plan(hwInput(day()));
    assert.ok(free.charges.length >= 1);
    // Heating pre-heats over the night the charge would take.
    const preheat = new Set<number>();
    for (const c of free.charges) for (let k = c.start; k < c.end; k++) preheat.add(k);
    const adders = preheatAdders(day().map((_, k) => k), day().map((s) => s.price), preheat);
    const moved = plan(hwInput(day(adders)));
    assert.ok(moved.charges.length >= 1);
    for (const c of moved.charges) assert.ok(!inside(c, preheat), `charge at slot ${c.start} still in the pre-heat`);
    assert.equal(moved.shortfall, 0, 'the reserve holds');
});

test('a charge stays in a pre-heat when there is nowhere else to put it', () => {
    const all = new Set(day().map((_, k) => k));
    const adders = preheatAdders([...all], day().map((s) => s.price), all);
    const free = plan(hwInput(day()));
    const boxed = plan(hwInput(day(adders)));
    // The same charges at the same prices. Not always the same slot: with every price raised alike the
    // fixed start cost weighs less and a tie between equal-price slots can fall the other way.
    assert.equal(boxed.charges.length, free.charges.length);
    boxed.charges.forEach((c, i) => assert.equal(day()[c.start].price, day()[free.charges[i].start].price));
    assert.equal(boxed.shortfall, 0);
    // The adder moves the plan, never the costs it reports: what a charge costs is bought at the
    // run's own prices.
    for (const c of boxed.charges) {
        const prices = day().slice(c.start, c.end).map((x) => x.price);
        assert.ok(c.cost <= c.electricity * Math.max(...prices) + 1e-9 && c.cost >= c.electricity * Math.min(...prices) - 1e-9,
            `${c.cost} for ${c.electricity} kWh at ${prices}`);
    }
});

test('the safety net wins: under the reserve it charges now, inside a pre-heat or a reserved slot', () => {
    const adders = new Array(96).fill(5);
    for (const over of [{}, {reserved: true}] as Partial<PlanSlot>[]) {
        const p = plan({...hwInput(day(adders, (k) => (k === 0 ? over : {})), reserveKwh(20)), topC: 38});
        assert.ok(p.rescue, 'rescue');
        assert.ok(p.startNow, `starts now (${JSON.stringify(over)})`);
        assert.equal(p.charges[0].start, 0);
    }
});

test('heating pre-heats around a charge the round hands it, and plans no heat during it', () => {
    const house = RADIATOR_HOUSE;
    const te = -5;
    const s = steadyState(house, 21.5, te);
    const round = new PumpRound();
    round.setHotwater([{at: at(24), minutes: 120}]);
    const forecast: ForecastSlot[] = Array.from({length: 96}, (_, k) => ({te, sun: 0, price: k >= 40 && k < 56 ? 3 : 1}));
    const input = (fc: ForecastSlot[]): ShiftInput =>
        ({house, lever: 0.5 * house.heatLoss, ti: s.ti, tm: s.tm, mean: 21.5, curve: te, bias: 0, forecast: fc});
    const busy = round.deliveryFree(S0, 96)!;
    assert.deepEqual(busy.map((b, k) => b ? k : -1).filter((k) => k >= 0), [24, 25, 26, 27, 28, 29, 30, 31]);
    const blind = planLive(input(forecast), PROFILE_LIMITS.comfort);
    const aware = planLive(input(withHotwater(forecast, busy)), PROFILE_LIMITS.comfort);
    for (let k = 24; k < 32; k++) assert.equal(aware.plan.heat[k], 0, `no heat planned in slot ${k}`);
    // The pump makes nothing up after a charge (planner.ts simulate), so the plan covers it: a
    // pre-heat in the hours before it.
    const preheat = (biases: number[]) => biases.slice(8, 24).reduce((sum, b) => sum + Math.max(0, b), 0);
    assert.ok(preheat(aware.biases) > preheat(blind.biases),
        `pre-heats ahead of the charge: ${aware.biases.slice(8, 24)} against ${blind.biases.slice(8, 24)} blind`);
    // Heating's plan goes back into the round: hot water then sees that pre-heat, less its own charge.
    round.setHeating({slot: S0, biases: aware.biases});
    const set = round.preheat(S0)!;
    for (let k = 24; k < 32; k++) assert.ok(!set.has(S0 + k), `charge slot ${k} is not a pre-heat to hot water`);
    assert.ok(set.size > 0);
});

test('heating hears of moved charges only when the slots it loses change', () => {
    const round = new PumpRound();
    let heard = 0;
    const off = round.onCharges(() => heard++);
    round.setHotwater([{at: at(4), minutes: 60}]);
    round.setHotwater([{at: at(4), minutes: 60}]);
    round.setHotwater([{at: at(8), minutes: 60}]);
    assert.equal(heard, 2);
    off();
    round.setHotwater(undefined);
    assert.equal(heard, 2);
    assert.equal(round.deliveryFree(S0, 2), undefined, 'no reservations once hot water stops');
});

test('a failing round plans with no reservations, and Main says so', () => {
    const round = new PumpRound();
    round.setHeating({slot: S0, biases: [1, 1]});
    // A plan that cannot be read: a charge list that throws when walked.
    (round as any).hotwater = {plan: {some() { throw new Error('boom'); }}, simulated: false};
    assert.equal(round.deliveryFree(S0, 2), undefined);
    assert.equal(round.status(at(0))!.failed, true);
    round.setHotwater([]);
    assert.deepEqual(round.deliveryFree(S0, 2), [false, false]);
    assert.equal(round.status(at(0))!.failed, undefined, 'the next answer that works clears it');
});

test('the round per host is shared by its devices and separate across pumps', () => {
    assert.equal(PumpShared.for('10.0.0.1').round, PumpShared.for('10.0.0.1').round);
    assert.notEqual(PumpShared.for('10.0.0.1').round, PumpShared.for('10.0.0.2').round);
});

test('an address change moves the round whole, once for all the pump\'s devices, and back again', () => {
    const shared = PumpShared.for('10.0.1.1');
    let heard = 0;
    shared.round.onCharges(() => heard++);
    assert.equal(PumpShared.moved('10.0.1.1', '10.0.1.2'), shared);
    assert.equal(PumpShared.moved('10.0.1.1', '10.0.1.2'), shared, 'the second device gets the same one');
    PumpShared.for('10.0.1.2').round.setHotwater([{at: 0, minutes: 30} as any]);
    assert.equal(heard, 1, 'heating still hears of hot water\'s charges');
    assert.equal(PumpShared.moved('10.0.1.2', '10.0.1.1'), shared, 'a failed change goes back');
    assert.notEqual(PumpShared.for('10.0.1.2'), shared, 'nothing is left at the other address');
});


test('what runs next: a charge, then the coast; a charge running now comes first', () => {
    const biases = new Array(32).fill(0);
    for (let k = 16; k < 28; k++) biases[k] = -2;
    const kinds = (from: number, minutes: number) => statusEvents([{at: at(from), minutes}], {slot: S0, biases}, at(0)).map((e) => e.kind);
    assert.deepEqual(kinds(1, 90), ['hotwater', 'ease']);
    biases[0] = 1;
    assert.deepEqual(kinds(-1, 60), ['hotwater', 'preheat']);
});

test('a round with only test runs reads as a simulation, a live one does not', () => {
    const round = new PumpRound();
    assert.equal(round.status(at(0)), undefined);
    round.setHotwater([{at: at(1), minutes: 30}], true);
    assert.equal(round.status(at(0))!.simulated, true);
    round.setHeating({slot: S0, biases: [0]}, false);
    assert.equal(round.status(at(0))!.simulated, undefined);
});

test('right after a start heating plans on hot water\'s stored charges, and only then (2026-11-27)', () => {
    const saved = [{at: at(4), minutes: 60}];
    const busy = savedBusy(saved, S0, 12, 60_000)!;
    assert.deepEqual(busy.map((b, k) => b ? k : -1).filter((k) => k >= 0), [4, 5, 6, 7], 'a running or coming charge holds the compressor');
    assert.equal(savedBusy(saved, S0, 12, SAVED_CHARGES_MS), undefined, 'past the start-up window: hot water is not planning');
    assert.equal(savedBusy(undefined, S0, 12, 0), undefined, 'nothing stored, or hot water off');
});

test('a restart does not push hot water out of the slots heating planned around it (2026-12-28)', () => {
    const charges = [{at: at(4), minutes: 60}], heating = {slot: S0, biases: Array(10).fill(3)};
    const before = new PumpRound();
    before.setHotwater(charges); before.setHeating(heating);
    const after = new PumpRound(); // heating's plan is carried over, hot water has not planned yet
    after.setHeating(heating);
    assert.deepEqual(after.preheat(S0, chargesAtStart(charges, 60_000)), before.preheat(S0));
    assert.ok(!after.preheat(S0, charges)!.has(S0 + 4));
    assert.ok(after.preheat(S0, chargesAtStart(charges, SAVED_CHARGES_MS))!.has(S0 + 4), 'past the start-up window they are too old');
    // Its own plan wins as soon as there is one, an empty one too.
    after.setHotwater([]);
    assert.ok(after.preheat(S0, charges)!.has(S0 + 4));
});
