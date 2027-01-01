import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaultLimit, isExpensive, limitStep, priceDays, readExpensive, targetAt} from '../lib/autopilot/expensive-days';
import {balancedSaving, previewLower} from '../lib/autopilot/expensive-preview';
import {ExpensiveSetup, pastDays} from '../lib/expensive-setup';
import {LOW_SETTLE_SLOTS, lowAt, onTheWay, readBaseOffset, retarget} from '../lib/autopilot/base-offset';
import {planLive, PROFILE_LIMITS} from '../lib/autopilot/live';
import {COP, steadyState} from '../lib/autopilot/planner';
import {heatingStatus} from '../lib/autopilot/heating-status';
import {scoreDay} from '../lib/autopilot/settling';
import {pricesFor} from '../lib/gateway-prices';
import {Loop} from './autopilot-closed-loop';
import {RADIATOR_HOUSE, SIM_START_SLOT, SLAB_HOUSE} from './autopilot-house-sim';

const ZONE = 'Europe/Stockholm';
const slotAt = (iso: string) => Date.parse(iso) / 900_000;

test('a day is the local day, its average compared as the owner reads it', () => {
    const from = slotAt('2026-12-04T23:00:00Z'); // 5 December in Stockholm
    const prices = Array.from({length: 96 + 40}, (_, k) => ({slot: from + k, price: k < 96 ? 2.996 : 9, costs: true}));
    const days = priceDays(prices, ZONE);
    assert.deepEqual(days.map((d) => [d.date, d.costs]), [['2026-12-05', true]], 'a day with 10 hours has no average');
    assert.equal(isExpensive(days[0].average, 3), true, 'shown as 3.00');
    assert.equal(isExpensive(2.994, 3), false);
    assert.equal(isExpensive(undefined, 3), false);
    assert.equal(priceDays(prices.map((p, k) => ({...p, costs: k > 0})), ZONE)[0].costs, false);
    // The clock change's 23 h day counts.
    const spring = slotAt('2026-03-28T23:00:00Z');
    assert.equal(priceDays(Array.from({length: 92}, (_, k) => ({slot: spring + k, price: 1, costs: true})), ZONE).length, 1);
});

test('the lower of the thermostat and the expensive day\'s target', () => {
    const s = {limit: 3, target: 20};
    assert.deepEqual([targetAt(22, s, 3.2), targetAt(22, s, 2.9), targetAt(19, s, 3.2), targetAt(22, undefined, 9), targetAt(22, s, undefined)], [20, 22, 19, 22, 22]);
    assert.deepEqual(readExpensive({limit: 2.97, target: 19, x: 1}), {limit: 2.97, target: 19});
    for (const bad of [null, {}, {limit: 0, target: 20}, {limit: 3, target: 18}, {limit: '3', target: 20}, {limit: NaN, target: 20}])
        assert.equal(readExpensive(bad), undefined);
});

test('the price limit starts where the most expensive fifth of the home\'s days begin', () => {
    // SE3, 1–25 December 2026, with fees and tax.
    const december = [2.5, 2.6, 3.2, 5, 3, 2.8, 2.8, 2.6, 3.4, 2.6, 3, 2.5, 2.8, 4, 2.6, 2.4, 3.1, 2.5, 2, 2.8, 2.9, 2.9, 2.2, 1.8, 1.8];
    assert.equal(defaultLimit(december), 3.1);
    assert.equal(defaultLimit(december.slice(0, 6)), undefined, 'under a week says too little');
    assert.equal(limitStep([0.2, 0.3, 0.25]), 0.01);
    assert.equal(defaultLimit([0.2, 0.21, 0.25, 0.3, 0.28, 0.22, 0.24, 0.26, 0.27, 0.23]), 0.28);
    assert.ok(defaultLimit(new Array(10).fill(0))! > 0);
});

const house = RADIATOR_HOUSE;

test('the plan heads for each slot\'s own target, and one target per slot is the plan of one target', () => {
    const forecast = Array.from({length: 96}, () => ({te: 0, sun: 0, price: 2}));
    const input = {house, lever: 0.45 * house.heatLoss, ...steadyState(house, 22, 0), mean: 22, curve: 0, bias: 0, forecast};
    const one = planLive(input, PROFILE_LIMITS.balanced);
    assert.deepEqual(planLive({...input, targets: new Array(96).fill(22)}, PROFILE_LIMITS.balanced).biases, one.biases);
    const down = planLive({...input, targets: forecast.map((_, k) => (k < 32 ? 22 : 20))}, PROFILE_LIMITS.balanced);
    assert.ok(Math.min(...down.plan.ti.slice(0, 32)) >= 20.5, 'inside the range of the day it is');
    assert.ok(down.plan.ti[95] < 20.8, `after: ${down.plan.ti[95]}`);
    const up = planLive({...input, ...steadyState(house, 20, 0), mean: 20, targets: forecast.map((_, k) => (k < 32 ? 20 : 22))}, PROFILE_LIMITS.balanced);
    assert.ok(up.plan.ti[95] > 21.2, `back up: ${up.plan.ti[95]}`);
});

test('expensive days leave the home target and b alone, and teach b once the house has settled', () => {
    let s = retarget({b: -5, ring: []}, 22, 0);
    for (let k = 1; k < 200; k++) s = retarget(s, 22, k);
    const b = s.b;
    for (let k = 200; k < 200 + 5 * 96; k++) s = retarget(s, 20, k, {}, false, 22);
    assert.deepEqual([s.homeTarget, s.b, s.changed], [22, b, undefined], 'five in a row');
    assert.equal(lowAt(s, 600), true);
    s = retarget(s, 22, 680);
    assert.deepEqual([s.homeTarget, s.b, s.changed], [22, b, undefined], 'and back');
    assert.deepEqual([onTheWay(s, 680), onTheWay(s, 680 + LOW_SETTLE_SLOTS), lowAt(s, 680)], [true, false, false]);
    assert.deepEqual(readBaseOffset(JSON.parse(JSON.stringify(s)))!.setpoints, s.setpoints, 'kept across a restart');
    // A first start on an expensive day.
    assert.equal(retarget({b: 0, ring: []}, 20, 5, {}, false, 22).homeTarget, 22);
});

for (const [name, sim] of [['radiator', RADIATOR_HOUSE], ['slab', SLAB_HOUSE]] as const) {
    test(`${name}: eight expensive days in a row are held at 20, and the thermostat is back after them`, async (t) => {
        const from = SIM_START_SLOT + 6 * 96, to = from + 8 * 96;
        const loop = new Loop({house: sim, profile: 'save', target: 22, low: (s) => (s >= from && s < to ? 20 : undefined)});
        await loop.run(9 * 96);
        // A restart in the middle carries on as before.
        const again = new Loop(loop.o, loop.state);
        await loop.run(96); await again.run(96);
        const apart = Math.max(...again.log.map((l, k) => Math.abs(l.ti - loop.log[loop.log.length - 96 + k].ti)));
        assert.ok(apart < 0.15, `a restart moved indoor ${apart.toFixed(2)} K`);
        await loop.run(8 * 96);
        const low = [3, 4, 5, 6, 7, 8].map((d) => loop.dayMean(from + d * 96));
        const after = [2, 3, 4].map((d) => loop.dayMean(to + d * 96));
        t.diagnostic(`expensive days 3–8 ${low.map((v) => v.toFixed(2))}, days 2–4 after ${after.map((v) => v.toFixed(2))}`);
        for (const v of low) assert.ok(Math.abs(v - 20) <= 0.4, `an expensive day's mean ${v.toFixed(2)}`);
        // A slab gives its heat back over days.
        for (const v of after) assert.ok(Math.abs(v - 22) <= (sim === SLAB_HOUSE ? 0.5 : 0.4), `a day's mean after ${v.toFixed(2)}`);
        assert.equal(loop.state.baseOffset!.homeTarget, 22);
        const inside = loop.log.filter((l) => l.slot >= from + 96 && l.slot < to);
        assert.ok(Math.min(...inside.map((l) => l.ti)) >= 18.4, 'inside 20 ± 1.5');
    });
}

test('the status gives the expensive day as the reason, and the target the house is heading for', () => {
    const t = (key: string, tokens: Record<string, string | number> = {}) => `${key}(${Object.values(tokens).join()})`;
    const now = 1000 * 900_000 + 5000;
    const base = {mode: 'live', slot: 1000, bias: 0, real: 0, fed: 0, setpoint: 20, expensive: true} as any;
    const say = (s: any) => heatingStatus({...base, ...s}, now, t, () => '12:00', undefined, () => '12:00', (c) => `${c}`).reason;
    assert.match(say({biases: new Array(8).fill(0), forecast: new Array(8).fill({te: 0, sun: 0, price: 2})}), /^expensive_day\(/);
    assert.doesNotMatch(say({expensive: undefined, biases: new Array(8).fill(0), forecast: new Array(8).fill({te: 0, sun: 0, price: 2})}), /expensive_day/);
});

test('settling scores an expensive day against its own target, not as a moved thermostat', () => {
    const day = (date: string, mean: number, target: number, low = false) => ({date, slots: 96, mean, setMin: target, setMax: target, target, home: 22, ...low ? {low: true as const} : {}});
    let state: any = {start: '2026-12-01', days: []};
    state = scoreDay(state, day('2026-12-02', 21.2, 22)).state;
    state = scoreDay(state, day('2026-12-03', 20.4, 20, true)).state;
    state = scoreDay(state, day('2026-12-04', 21.6, 22)).state;
    assert.deepEqual([state.days.length, state.targetAt], [3, undefined]);
});

// A home with 20 days of history in the app's own form.
const START = slotAt('2026-12-04T23:00:00Z');
const NOW = Date.parse('2026-12-25T11:00:00Z');
const dayPrice = (d: number) => (d % 5 === 4 ? 3.6 : 2 + (d % 5) * 0.2);
const recorded = (slot: number) => {
    const k = slot - START;
    if (k < 0) return undefined;
    const d = Math.floor(k / 96), h = Math.floor(k % 96 / 4);
    return {price: dayPrice(d) + (h >= 17 && h < 20 ? 0.7 : h < 5 ? -0.42 : 0), te: 1, costs: true, busy: false};
};

test('the preview lowers only the days over the limit, and never claims more the fewer they are', () => {
    const past = pastDays(recorded, '2026-12-25', 30, ZONE);
    assert.deepEqual([past.length, past[0].date, past[19].date], [20, '2026-12-05', '2026-12-24']);
    const days = past.map((d) => ({...d, slots: d.prices.map((price, k) => ({te: d.te![k], sun: 0, price}))}));
    const h = {house, lever: 0.45 * house.heatLoss};
    const at = (limit: number) => previewLower(h, days, 22, 20, (d) => isExpensive(d.average, limit));
    const none = at(9), some = at(3), all = at(0.01);
    assert.ok(Math.abs(none.lower) < 1e-6 && Math.abs(none.mean - 22) < 0.05);
    assert.ok(some.lower > 0 && all.lower > some.lower, `${some.lower} ${all.lower}`);
    assert.ok(some.mean < 22 && all.mean < some.mean && Math.abs(all.mean - 20) < 0.05);
    assert.ok(all.lower / all.cost < 0.12, 'under a tenth or so for 2 °C at 1 °C outdoors');
    assert.ok(balancedSaving(h, days[0], 22, PROFILE_LIMITS.balanced) >= 0);
});

test('setup shows the home\'s days, the limit to start from, and an estimate only with a house model', async (ctx) => {
    (ctx.mock.timers as any).enable({apis: ['Date'], now: NOW});
    const homey: any = {clock: {getTimezone: () => ZONE}, i18n: {getLanguage: () => 'en'}};
    const book = pricesFor(homey) as any;
    ctx.mock.method(book, 'info', async () => ({dynamic: true, currency: 'SEK'}));
    ctx.mock.method(book, 'day', async () => ({slots: [], costsApplied: false}));
    let model = false;
    const setup = new ExpensiveSetup(homey, {past: (today, n, zone) => pastDays(recorded, today, n, zone),
        house: () => (model ? {house, lever: 0.45 * house.heatLoss} : undefined), home: () => 22, settings: () => undefined});
    const p = await setup.prices();
    assert.deepEqual([p.unit, p.step, p.limit, p.target, p.costs, p.days.length, p.dynamic], ['kr', 0.1, 3.6, 20, true, 20, true]);
    assert.match(p.title, /^5–24 December$/);
    assert.equal(p.example!.prices.length, 4);
    assert.equal(await setup.estimate({limit: 3, target: 20}), undefined, 'nothing without a model');
    model = true;
    const e = (await setup.estimate({limit: 3, target: 20}))!;
    assert.match(e.saving, /^\d+ kr \(\d+\.\d%\)$/);
    assert.ok(e.mean < 22);
    const {indoor} = (await setup.example({limit: 3, target: 20}))!;
    assert.equal(indoor.length, 96);
    assert.ok(Math.min(...indoor) < 20.5 && Math.min(...indoor) >= 18.4 && Math.max(...indoor) <= 23.6, 'inside the ranges');
    const old = setup.example({limit: 3.3, target: 19});
    const newer = setup.example({limit: 9, target: 20});
    await assert.rejects(old, /Superseded/, 'one plan at a time');
    const flat = (await newer)!.indoor;
    assert.ok(Math.min(...flat) > 20.4 && new Set(flat).size > 20, 'Balanced, moving with the price');
    // Pairing: no device, no history, prices from Homey Energy alone.
    const empty = await new ExpensiveSetup(homey).prices();
    assert.deepEqual([empty.limit, empty.days.length, empty.example], [3, 0, undefined]);
});

test('the first expensive target settles after Away and on a fresh start', () => {
    const away = retarget(retarget({b: 3, ring: []}, 22, 0), 15, 96, {}, true);
    for (const prior of [away, {b: 3, ring: []}]) {
        const back = retarget(prior, 20, 600, {}, false, 22);
        assert.equal(onTheWay(back, 600), true);
        assert.equal(onTheWay(back, 600 + LOW_SETTLE_SLOTS - 1), true);
        assert.equal(onTheWay(back, 600 + LOW_SETTLE_SLOTS), false);
    }
});

test('leaving setup stops pending estimates and examples and allows a new visit', async ctx => {
    ctx.mock.method(Date, 'now', () => NOW);
    const homey = {clock: {getTimezone: () => ZONE}, i18n: {getLanguage: () => 'en'}};
    ctx.mock.method(pricesFor(homey), 'info', async () => ({dynamic: true, currency: 'SEK'}));
    const setup = new ExpensiveSetup(homey, {past: (today, n, zone) => pastDays(recorded, today, n, zone),
        house: () => ({house, lever: 0.45 * house.heatLoss}), home: () => 22, settings: () => undefined});
    const settings = {limit: 3, target: 20};
    const estimate = setup.estimate(settings);
    const example = assert.rejects(setup.example(settings), /Superseded/);
    await new Promise(resolve => { setImmediate(resolve); });
    setup.cancel();
    await example;
    assert.equal(await estimate, undefined);
    assert.ok(await setup.estimate(settings));
});

test('preview never counts cooling the thermal mass as energy saved', () => {
    const days = [1, 4, 1].map((average, i) => ({date: String(i), average,
        slots: Array.from({length: 96}, () => ({te: -5, sun: 0, price: average}))}));
    for (const model of [RADIATOR_HOUSE, SLAB_HOUSE]) {
        const p = previewLower({house: model, lever: 0.45 * model.heatLoss}, days, 22, 20, d => d.average >= 4);
        const ceiling = 2 * 24 * model.heatLoss * 4 / COP;
        assert.ok(p.lower > 0 && p.lower <= ceiling, String(p.lower));
    }
});
