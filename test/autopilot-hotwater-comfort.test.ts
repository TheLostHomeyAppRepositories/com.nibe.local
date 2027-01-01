import {test} from 'node:test';
import assert from 'node:assert';
import {EveDay, HotwaterModel, KWH_PER_LITRE, busyExtra, eveningEnd, localClock, showerChance, weekdayEvening} from '../lib/autopilot/hotwater-learner';
import {autopilotCharge, chargeDecision, comfortInputs, dailyPlan, hotwaterShadowStep, MIN_C, balancedRescueC, planFrom, rescueForUseC, rescueOutlook, rescueWait, dryTonight, usedWhileLow} from '../lib/autopilot/hotwater-plan';
import {HotwaterAutopilot} from '../lib/autopilot/hotwater-controller';
import {leverDecision} from '../lib/autopilot/hotwater-lever';
import {deliveryFree} from '../lib/autopilot/orchestrator';
import {COMFORT_RULES, DEFAULT_HOTWATER_COMFORT, HOTWATER_COMFORTS, hotwaterComfort, isHotwaterComfort} from '../lib/autopilot/hotwater-comfort';
import {SLOT_MS, slotOf} from '../lib/autopilot/prices';
import {heatAt, reserveKwh} from '../lib/autopilot/hotwater-planner';

const clock = localClock('UTC');
const T0 = Date.UTC(2026, 10, 9);
const S0 = slotOf(T0);
const tank = {litres: 176, inletC: 10};
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const model: HotwaterModel = {
    loss: {base: 0.03, perKwh: 0.01, samples: 50},
    charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50},
    profiles: {any: {days: 30, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10}},
    away: [], days: 30,
};
/** Cheap night, expensive evening. */
const prices = new Map(Array.from({length: 96}, (_, k) => {
    const h = Math.floor(k / 4);
    return [S0 + k, {price: h < 6 ? 1.2 : h >= 16 && h < 21 ? 3.3 : 2.7}];
}));
const at = (slot: number, litres: number, top: number, comfort = DEFAULT_HOTWATER_COMFORT) =>
    ({slot, prices, model, tank, clock, now: {litres, top}, ...comfortInputs(comfort, 40)});

test('an unknown or missing comfort is Prioritize comfort; all three are offered', () => {
    assert.strictEqual(hotwaterComfort(undefined), 'comfort');
    assert.strictEqual(hotwaterComfort('nonsense'), 'comfort');
    assert.strictEqual(hotwaterComfort('save'), 'save');
    assert.deepStrictEqual(HOTWATER_COMFORTS, ['comfort', 'balanced', 'save']);
    assert.ok(isHotwaterComfort('save') && isHotwaterComfort('balanced') && !isHotwaterComfort('x'));
});

test('Prioritize comfort is today\'s plan exactly: the owner\'s minimum and nothing else', () => {
    assert.deepStrictEqual(comfortInputs('comfort', 60), {reserveLitres: 60, comfort: 'comfort'});
    // The same decisions as an input that never heard of comfort, over a day of tank states.
    for (let k = 0; k < 96; k += 3) for (const [litres, top] of [[200, 52], [90, 48], [30, 40], [10, 30]]) {
        const before = autopilotCharge({slot: S0 + k, prices, model, tank, clock, now: {litres, top}, reserveLitres: 40});
        const now = autopilotCharge(at(S0 + k, litres, top));
        assert.deepStrictEqual(now, before, `slot ${k}, ${litres} L`);
    }
});

test('Prioritize savings has no minimum: under 40 L it does not heat outside the plan', () => {
    assert.deepStrictEqual(comfortInputs('save', 60), {reserveLitres: 0, comfort: 'save', likely: 0.5, drawBlend: 0});
    // 17:00, expensive, 20 L with a cold top: Prioritize comfort heats now, Prioritize savings waits.
    const evening = S0 + 17 * 4;
    const comfort = autopilotCharge(at(evening, 20, 40, 'comfort'));
    assert.ok(!('skip' in comfort) && comfort.reason === 'reserve', 'comfort heats now');
    const savings = autopilotCharge(at(evening, 20, 40, 'save'));
    assert.ok('skip' in savings || savings.reason !== 'reserve', 'no rescue under savings');
    assert.notStrictEqual((hotwaterShadowStep(at(evening, 20, 40, 'save')) as any).entry?.action, 'rescue');
});

test('Balanced heats under the minimum for the use expected before the next planned heating', () => {
    assert.deepStrictEqual(COMFORT_RULES.balanced, {drawBlend: 0, minimum: true, rescueForUse: true, rescueOnlyIfNeeded: true, likely: 0.5, wait: {litres: 60}});
    // 18:00, the evening's showers under way: Balanced heats now, for those showers and the minimum after.
    const evening = S0 + 18 * 4;
    const full = autopilotCharge(at(evening, 20, 40, 'comfort'));
    const input = at(evening, 20, 40, 'balanced');
    const balanced = autopilotCharge(input);
    assert.ok(!('skip' in full) && !('skip' in balanced));
    if ('skip' in full || 'skip' in balanced) return;
    assert.strictEqual(balanced.reason, 'reserve');
    // Its plan without the minimum heats now too, for the showers: that run's target, not more.
    const free = planFrom({...input, reserveLitres: 0}, true);
    assert.ok(!('skip' in free) && free.plan.charges[0]?.start === 0);
    if ('skip' in free) return;
    assert.strictEqual(balanced.targetC, Math.min(balancedRescueC(input, 99), free.plan.charges[0].targetC));
    assert.ok(balanced.targetC! >= MIN_C);
    assert.ok(balanced.minutes !== undefined && balanced.minutes >= 15 && balanced.minutes % 15 === 0);
});

test('rescueForUseC: the use and the minimum, at least the lowest charge temperature, at most the plan', () => {
    assert.strictEqual(rescueForUseC(tank, 0, 0, 56), MIN_C, 'little use: the lowest charge');
    assert.strictEqual(rescueForUseC(tank, 100, 40, 56), 56, 'more than the plan heats: the plan');
    const c = rescueForUseC(tank, 6, 40, 56);
    assert.ok(c > MIN_C && c < 56);
    assert.ok(heatAt(tank, c) >= 6 + reserveKwh(40) && heatAt(tank, c - 1) < 6 + reserveKwh(40), `the lowest degree (${c})`);
});

/** Two days of the same prices: cheap night, expensive evening. */
const twoDays = new Map(Array.from({length: 192}, (_, k) => {
    const h = Math.floor(k / 4) % 24;
    return [S0 + k, {price: h < 6 ? 1.2 : h >= 16 && h < 21 ? 3.3 : 2.7}];
}));
const late = (slot: number, litres: number, top: number, comfort: 'comfort' | 'balanced') =>
    ({slot, prices: twoDays, model, tank, clock, now: {litres, top}, ...comfortInputs(comfort, 40)});

test('Balanced deferral uses the same schedule for the log, heating, day and tank forecast', () => {
    const slot = S0 + 89;
    const input = late(slot, 24, 44, 'balanced');
    const step = hotwaterShadowStep(input), day = dailyPlan(input);
    const free = planFrom({...input, reserveLitres: 0}, true);
    assert.ok('entry' in step && 'charges' in day && 'plan' in free);
    const next = (S0 + 96 + 17) * SLOT_MS;
    assert.equal(step.entry.action, 'wait');
    assert.equal(step.entry.next?.at, new Date(next).toISOString());
    assert.equal(step.next?.at, next);
    assert.equal(day.charges[0].at, next);
    assert.equal(step.charges[0].at, next);
    assert.deepEqual(step.stored, free.plan.stored);
    assert.equal(deliveryFree(step.charges, slot, 1)[0], false);
    const used = hotwaterShadowStep({...input, usedWhileLow: true});
    assert.ok('entry' in used && used.charges[0].at === slot * SLOT_MS);
});

test('write allowance survives a change in explanatory reason', () => {
    const decision = chargeDecision(late(S0 + 89, 24, 44, 'comfort'));
    assert.ok('event' in decision && decision.rescue);
    decision.event.reason = 'cheap';
    const facts = {top: 41, charge: 30, demandMode: 0, allowed: true, spaHotwater: false, largeStopC: 52};
    const budget = {date: '2026-11-09', starts: 4, stops: 4};
    assert.ok('targetC' in leverDecision(52, facts, budget, {rescue: decision.rescue}));
    assert.deepEqual(leverDecision(52, facts, budget, {rescue: false}), {skip: 'daily limit'});
});

test('Balanced waits for cheap overnight heating when no further evening draw is expected', () => {
    // At 22:15 UTC the synthetic profile has no demand until the morning.
    const slot = S0 + 22 * 4 + 1;
    const comfort = autopilotCharge(late(slot, 24, 44, 'comfort'));
    assert.ok(!('skip' in comfort) && comfort.reason === 'reserve', 'Prioritize comfort heats now, as it did');
    const wait = rescueWait(late(slot, 24, 44, 'balanced'));
    assert.ok(wait && wait.until !== undefined, 'Balanced waits for a planned heating');
    const until = new Date(wait!.until!);
    assert.ok(until.getUTCHours() < 6, `the night's run, before the morning draw (${until.toISOString()})`);
    assert.deepStrictEqual(autopilotCharge(late(slot, 24, 44, 'balanced')), {skip: 'waiting for planned heating'});
});

test('Balanced heats now, for that use, when the evening\'s use comes before the next planned heating', () => {
    // 21:15 with 24 L: showers forecast until 22:00, the next planned heating in the night.
    const slot = S0 + 21 * 4 + 1;
    const input = late(slot, 24, 44, 'balanced');
    assert.strictEqual(rescueWait(input), undefined);
    const e = autopilotCharge(input);
    assert.ok(!('skip' in e) && e.reason === 'reserve');
    if ('skip' in e) return;
    assert.strictEqual(e.targetC, balancedRescueC(input, 99), 'for the use, not the plan with the minimum');
    assert.ok(e.targetC! >= MIN_C);
    // 17:00 with 20 L: a run is already planned for 17:30, before the 18:00 showers, so it waits for that.
    const w = rescueWait(late(S0 + 17 * 4, 20, 40, 'balanced'));
    assert.strictEqual(w && new Date(w.until!).getUTCHours(), 17);
});

test('the wait only applies under the minimum, and never to Prioritize comfort', () => {
    assert.strictEqual(rescueWait(late(S0 + 85, 120, 50, 'balanced')), undefined);
    assert.strictEqual(rescueWait(late(S0 + 85, 24, 44, 'comfort')), undefined);
});

test('water used while Balanced waits ends the wait', () => {
    const slot = S0 + 22 * 4 + 1;
    assert.ok(rescueWait(late(slot, 24, 44, 'balanced')), 'waits');
    assert.strictEqual(rescueWait({...late(slot, 24, 44, 'balanced'), usedWhileLow: true}), undefined);
    const e = autopilotCharge({...late(slot, 24, 44, 'balanced'), usedWhileLow: true});
    assert.ok(!('skip' in e) && e.reason === 'reserve');
});

test('an empty tank waits like any other when no use is expected before the planned heating', () => {
    for (const litres of [0, 24]) {
        assert.ok(rescueWait(late(S0 + 22 * 4 + 1, litres, 44, 'balanced'))?.until, `22:15 with ${litres} L waits`);
        assert.strictEqual(rescueWait(late(S0 + 21 * 4 + 1, litres, 44, 'balanced')), undefined, `21:15 with ${litres} L heats`);
    }
});

/** A Monday (T0) and the two Mondays before it, whose evenings end at `last` (showers 18:00 to it). */
const mondays = (last: number) => ['2026-10-26', '2026-11-02'].map((date) =>
    ({date, dayType: 'working' as const, w: 1, hours: Array.from({length: 24}, (_, h) => h >= 18 && h < last ? 1.5 : 0)}));

test('Balanced\'s evening forecast: the earlier evening of the same weekday that drew most from now on', () => {
    const m: HotwaterModel = {...model, eveDays: [...mondays(21), {...mondays(23)[0], date: '2026-10-19'}]};
    assert.strictEqual(weekdayEvening(m, '2026-11-09', 'working', 21)![22], 1.5, 'the Monday that ran to 23:00');
    assert.strictEqual(weekdayEvening(m, '2026-11-09', 'free', 20), undefined, 'not a free day');
    assert.strictEqual(weekdayEvening(m, '2026-11-10', 'working', 20), undefined, 'not a Tuesday');
    assert.strictEqual(weekdayEvening({...m, eveDays: m.eveDays!.slice(0, 1)}, '2026-11-09', 'working', 20), undefined,
        'one Monday is not enough');
    assert.strictEqual(weekdayEvening(m, '2026-10-26', 'working', 20), undefined, 'only earlier evenings count');
});

test('Balanced waits after the evening\'s last shower when this weekday\'s evenings end early, not only the day type\'s', () => {
    // 21:15 with 24 L: the day type's profile still has showers at 21:00, so on its own Balanced heats now.
    const slot = S0 + 21 * 4 + 1;
    const early = {...late(slot, 24, 44, 'balanced'), model: {...model, eveDays: mondays(21)}, dayType: 'working' as const};
    assert.strictEqual(rescueWait(late(slot, 24, 44, 'balanced')), undefined, 'the profile alone heats now');
    const o = rescueOutlook(early);
    assert.ok(o?.weekday && o.need < 0.2, `the Mondays drew nothing after 21:00 (${o?.need})`);
    assert.ok(rescueWait(early)?.until, 'it waits for the night\'s planned heating');
    // Mondays whose showers run to 23:00: heat now, a short top-up.
    const lateMondays = {...late(slot, 24, 44, 'balanced'), model: {...model, eveDays: mondays(23)}, dayType: 'working' as const};
    assert.strictEqual(rescueWait(lateMondays), undefined);
});

test('water used while low: a fall of more than 10 L since the slot before, under the minimum', () => {
    assert.strictEqual(usedWhileLow({slot: 9, litres: 38}, 10, 24, 40, tank), true);
    assert.strictEqual(usedWhileLow({slot: 9, litres: 30}, 10, 24, 40, tank), false, 'a 6 L fall is the estimate settling');
    assert.strictEqual(usedWhileLow({slot: 8, litres: 38}, 10, 24, 40, tank), false, 'not the slot just before');
    assert.strictEqual(usedWhileLow({slot: 9, litres: 70}, 10, 50, 40, tank), false, 'still over the minimum');
    assert.strictEqual(usedWhileLow({slot: 9, litres: 20}, 10, 34, 40, tank), false, 'litres rising');
    assert.strictEqual(usedWhileLow(undefined, 10, 24, 40, tank), false);
});

test('above the minimum Balanced plans like Prioritize savings, with no floor', () => {
    const as = (slot: number, litres: number, comfort: 'balanced' | 'save') =>
        ({slot, prices: twoDays, model, tank, clock, now: {litres, top: 50}, ...comfortInputs(comfort, 40)});
    for (const hour of [6, 15, 19]) for (const litres of [45, 80, 160]) {
        const b = hotwaterShadowStep(as(S0 + hour * 4, litres, 'balanced')), s = hotwaterShadowStep(as(S0 + hour * 4, litres, 'save'));
        assert.ok(!('skip' in b) && !('skip' in s));
        assert.deepStrictEqual(b.entry.next, s.entry.next, `${hour}:00 with ${litres} L`);
    }
});

test('Balanced under its minimum still heats when no use is forecast and no heating is planned', () => {
    const flat = new Map(Array.from({length: 32}, (_, k) => [S0 + k, {price: 3}]));
    const none = hours.map(() => 0);
    const quiet = {...model, profiles: {any: {days: 20, hours: none, p80: none, daily: 0, dailyP80: 0}}};
    for (const litres of [0, 24]) {
        const input = {...at(S0, litres, 32, 'balanced'), prices: flat, model: quiet};
        assert.strictEqual(rescueOutlook(input), undefined, 'nothing planned to wait for: the minimum holds');
        const step = hotwaterShadowStep(input);
        assert.ok('entry' in step && step.entry.action === 'rescue', `${litres} L`);
        const d = chargeDecision(input);
        assert.ok('event' in d && d.rescue, `${litres} L`);
    }
});

/** Six earlier working days whose showers run 18:00–21:00; on one of them a shower at 21:30 too.
 *  Each day's record is its own date, the next day's early hours in the next record. */
const nights = (late: number): EveDay[] => Array.from({length: 6}, (_, k) => ({
    date: new Date(T0 - (k + 1) * 86_400_000).toISOString().slice(0, 10), dayType: 'working' as const, w: 1,
    hours: Array.from({length: 24}, (_, h) => (h >= 18 && h < 21 ? 2 : 0) + (k < late && h === 21 ? 2.5 : 0)),
}));

test('showerChance: the share of the home\'s own nights with a shower from now to the morning', () => {
    const m = {...model, eveDays: nights(1)};
    const date = new Date(T0).toISOString().slice(0, 10), shower = 40 * KWH_PER_LITRE;
    assert.strictEqual(showerChance(m, 'working', date, 18, 0, shower), 1, 'the evening ahead: every night');
    near(showerChance(m, 'working', date, 21, 0, shower)!, 1 / 6, 'after 21:00, one night in six');
    // Half of 21:00 gone leaves 1.25 kWh of the late shower: under a shower's 40 L.
    assert.strictEqual(showerChance(m, 'working', date, 21, 2, shower), 0);
    assert.strictEqual(showerChance(m, 'free', date, 21, 0, shower), undefined, 'no free days of its own yet');
    assert.strictEqual(showerChance({...m, eveDays: nights(1).slice(0, 4)}, 'working', date, 21, 0, shower), undefined, 'under five days');
    // The next day's record carries the early hours: a 02:00 shower counts from the evening before.
    const early = nights(0).map((d, k) => k === 0 ? d : k === 1 ? {...d, hours: d.hours.map((v, h) => h === 2 ? 3 : v)} : d);
    near(showerChance({...m, eveDays: early}, 'working', date, 22, 0, shower)!, 1 / 6, 'a night shower after midnight');
});

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} against ${b}`);

test('a shower unlikely tonight: Balanced does not heat at the evening price for water just used, nor Prioritize savings for the means', () => {
    const m = {...model, eveDays: nights(1)};
    const input = (slot: number, comfort: 'comfort' | 'balanced' | 'save') => ({...late(slot, 0, 30, comfort as 'balanced'), model: m, ...comfortInputs(comfort, 40)});
    // 22:15, an empty tank, water used in the last slot: the day's showers are done here.
    const slot = S0 + 22 * 4 + 1;
    assert.ok(dryTonight(input(slot, 'balanced')));
    assert.ok(rescueWait({...input(slot, 'balanced'), usedWhileLow: true})?.until, 'Balanced waits for the night\'s heating');
    const s = autopilotCharge(input(slot, 'save'));
    assert.ok('skip' in s || new Date(s.at).getUTCHours() < 6, 'Prioritize savings heats in the night');
    // Prioritize comfort keeps its minimum at any hour (the owner, 2026-12-20).
    assert.ok(!dryTonight(input(slot, 'comfort')));
    const c = autopilotCharge(input(slot, 'comfort'));
    assert.ok(!('skip' in c) && c.reason === 'reserve');
    // 18:15, the evening's showers ahead on every night: water used now still ends Balanced's wait.
    const evening = S0 + 18 * 4 + 1;
    assert.ok(!dryTonight(input(evening, 'balanced')));
    assert.strictEqual(rescueWait({...input(evening, 'balanced'), usedWhileLow: true}), undefined);
});

test('eveningEnd: the hour after the last shower on most of the home\'s own evenings', () => {
    const shower = 40 * KWH_PER_LITRE, on = (days: EveDay[], type: 'working' | 'free' = 'working') => eveningEnd({...model, eveDays: days}, type, shower);
    assert.strictEqual(on(nights(1)), 21, 'one late shower in six does not move it');
    assert.strictEqual(on(nights(5)), 22);
    assert.strictEqual(on(nights(1), 'free'), 21, 'no days off of its own yet: every day\'s');
    assert.strictEqual(on(nights(1).slice(0, 4)), 16, 'few evening showers: over as the evening starts');
    assert.strictEqual(eveningEnd(model, 'working', shower), 16, 'nothing learned yet');
});

test('busyExtra: the busier days\' use beyond the usual, ahead only and never more than such a day', () => {
    // Ten days that shower at a different evening hour each; three of them twice.
    const days = Array.from({length: 10}, (_, k): EveDay => ({date: new Date(T0 - (k + 1) * 86_400_000).toISOString().slice(0, 10), dayType: 'free', w: 1,
        hours: Array.from({length: 24}, (_, h) => h === 14 + k ? 3 : k < 3 && h === 20 + k ? 3 : h === 7 ? 1 : 0)}));
    const m = {...model, eveDays: days}, sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
    const usual = Array.from({length: 24}, (_, h) => sum(days.map((d) => d.hours[h])) / 10);
    const extra = busyExtra(m, 'free', 12, 0, usual)!;
    near(sum(extra) + sum(usual.slice(12)), 6, 'the evening one day in five goes beyond, though no hour stands out');
    assert.ok(extra.slice(0, 12).every((v) => v === 0) && extra.every((v) => v >= 0), 'nothing behind, nothing below the usual');
    const half = busyExtra(m, 'free', 14, 0.5, usual)!;
    near(half[14] / 2 + sum(half.slice(15)) + usual[14] / 2 + sum(usual.slice(15)), 4.5, 'half of the hour under way is gone, and half its shower with it');
    assert.strictEqual(busyExtra(m, 'free', 12, 0, new Array(24).fill(3)), undefined, 'busy is no more than usual');
    assert.strictEqual(busyExtra(m, 'working', 12, 0, usual), undefined, 'no days of its own type');
    assert.strictEqual(busyExtra({...m, eveDays: days.slice(0, 4)}, 'free', 12, 0, usual), undefined, 'under five days');
});

test('half the evenings quiet: the plan keeps the evening\'s use until the home\'s evening is over', () => {
    // Ten days: five with showers 18:00–21:00, five with none.
    const days = [...nights(0).slice(0, 5), ...nights(0).slice(0, 5).map((d, k) => ({...d, hours: d.hours.map(() => 0),
        date: new Date(T0 - (k + 10) * 86_400_000).toISOString().slice(0, 10)}))];
    const m = {...model, eveDays: days.map((d, k) => k < 5 ? {...d, w: 0.9} : d)};
    const input = (hour: number) => ({...late(S0 + hour * 4, 120, 40, 'balanced'), model: m, ...comfortInputs('balanced', 40)});
    const use = (hour: number) => {
        const p = planFrom(input(hour));
        assert.ok(!('skip' in p));
        return p.draws.slice(0, (24 - hour) * 4).reduce((a, b) => a + b, 0);
    };
    for (const hour of [15, 18, 20]) {
        assert.ok(!dryTonight(input(hour)), `${hour}:00`);
        assert.ok(use(hour) > 0, `${hour}:00 has use ahead`);
    }
    assert.ok(dryTonight(input(21)));
    assert.strictEqual(use(21), 0);
});

test('Balanced preserves a draw and the next charge across a restart at 22:15', async t => {
    const store = new Map<string, any>();
    let time = (S0 + 88) * SLOT_MS;
    t.mock.method(Date, 'now', () => time);
    const make = () => {
        const ap: any = new HotwaterAutopilot({clock: {getTimezone: () => 'UTC'}}, 'hw', 'file', {} as any,
            () => ({tank, now: {litres: 38, top: 46, charge: 27, powerW: 0}}), () => {}, {
                mode: () => 'live', solar: () => false, dayType: () => ({type: 'working', log: []}),
                reserveLitres: () => 40, comfort: () => 'balanced',
                store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => store.set(k, JSON.parse(JSON.stringify(v)))},
            } as any);
        Object.assign(ap, {prices: twoDays, model, watchLegionella: async () => {}, watchStarts: async () => {}, watchExtend: async () => {}});
        for (const name of ['watchDay', 'morning', 'adoptPlan', 'recordDay', 'writeLine', 'slotContext']) ap[name] = () => {};
        return ap;
    };
    const running = make();
    await running.step();
    time += SLOT_MS;
    const input = (ap: any) => ap.input(time, {litres: 24, top: 44, charge: 22, powerW: 0}, tank);
    const before = input(running), after = input(make());
    assert.equal(before.usedWhileLow, true);
    assert.ok(Number.isFinite(before.dueAt));
    assert.deepEqual(autopilotCharge(after), autopilotCharge(before));
    assert.equal(after.usedWhileLow, true);
    assert.equal(after.dueAt, before.dueAt);
    time += SLOT_MS;
    assert.equal(input(make()).usedWhileLow, undefined);
});
