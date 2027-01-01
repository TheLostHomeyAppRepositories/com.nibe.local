import {test} from 'node:test';
import assert from 'node:assert';
import {HotwaterModel, KWH_PER_LITRE, localClock} from '../lib/autopilot/hotwater-learner';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {COAST_HOURS, EXTEND_MIN_K, extendTarget, chargedSlots, nextCharge, nextBigDrawAt, trackedReason, ChargeEvent, DailyPlan, MIN_HORIZON, ShadowEntry, coastLitres, coldAfter, comfortInputs, usedWhileLow, againstPlan, replacedCharge, movedFrom, offPlanCharge, planChanges, autopilotCharge, dailyPlan, hotwaterShadowStep, pumpCharge} from '../lib/autopilot/hotwater-plan';
import {planUpdateText, chargeLine, chargeText, chargeTokens, dailyPlanText, recapLines, summary} from '../lib/autopilot/hotwater-texts';
import {HotwaterAutopilot, DAILY_HOUR, ownDeviceId, resumePlan, START_STEP_MARGIN_MS, START_STEP_SETTLE_MS, startStep} from '../lib/autopilot/hotwater-controller';
import {tankHeat} from '../lib/autopilot/hotwater-planner';
import {SLOT_MS, slotOf} from '../lib/autopilot/prices';

const clock = localClock('UTC');
const T0 = Date.UTC(2026, 10, 9); // midnight UTC
const S0 = slotOf(T0);
const tank = {litres: 176, inletC: 10};

/** A working-day household: a morning and an evening peak. */
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const model: HotwaterModel = {
    loss: {base: 0.03, perKwh: 0.01, samples: 50},
    charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50},
    profiles: {any: {days: 30, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10}},
    away: [], days: 30,
};
/** 24 h of prices from S0: cheap at night, dear in the evening. */
const prices = new Map(Array.from({length: 96}, (_, k) => {
    const h = Math.floor(k / 4);
    return [S0 + k, {price: h < 6 ? 1.2 : h >= 16 && h < 21 ? 3.3 : 2.7}];
}));
const step = (over: Partial<Parameters<typeof hotwaterShadowStep>[0]> = {}) =>
    hotwaterShadowStep({slot: S0, prices, model, tank, clock, now: {litres: 120, top: 50}, ...over});
const entry = (out: ReturnType<typeof hotwaterShadowStep>): ShadowEntry => {
    assert.ok('entry' in out, `skipped: ${'skip' in out ? out.skip : ''}`);
    return (out as {entry: ShadowEntry}).entry;
};

test('the next big draw starts at the predicted hour, not when heating ends', () => {
    const at = (h: number) => T0 + h * 3_600_000;
    const find = (from: number, until: number) => nextBigDrawAt(model, at(from), at(until), clock, () => 'working');
    assert.strictEqual(find(5.5, 23), at(6));
    assert.strictEqual(find(6, 8), at(6));
    assert.strictEqual(find(6.25, 23), at(18));
    assert.strictEqual(find(5.5, 6), undefined, 'never borrow a draw from the next charge');
    assert.strictEqual(find(21.5, 31), at(30), 'can cross midnight');
    assert.strictEqual(nextBigDrawAt(model, at(5), at(8), clock, () => 'away'), undefined);
    const local = localClock('Europe/Stockholm');
    assert.strictEqual(nextBigDrawAt(model, at(4.5), at(8), local, () => 'working'), at(5));
});

test('ordinary use and the busy-day margin alone do not count as a big draw', () => {
    const modest = {...model, profiles: {any: {...model.profiles.any!, daily: 3, dailyP80: 30}}};
    assert.strictEqual(nextBigDrawAt(modest, T0, T0 + 24 * 3_600_000, clock, () => 'working'), undefined);
});

test('the shadow plans a charge in the cheap night before the morning peak, and logs it', () => {
    const e = entry(step());
    assert.strictEqual(e.horizon, 96);
    assert.ok(e.next, 'a charge is planned');
    const hour = new Date(e.next!.at).getUTCHours();
    assert.ok(hour < 6, `charge at ${e.next!.at}, before the morning`);
    assert.ok(e.next!.targetC >= 45 && e.next!.targetC <= 60);
    assert.match(summary(e), /next charge \d\d:\d\d UTC to \d+ °C/);
});

test('a charge the pump is already running is reported as running, not as a new start', () => {
    const e = entry(step({now: {litres: 60, top: 44, powerW: 2000, stopC: 48}}));
    assert.strictEqual(e.action, 'running');
    assert.strictEqual(e.charging, true);
});

test('under the reserve with a cold top: rescue; with a hot top: it waits', () => {
    const low = 20; // litres, under the 40 L default
    assert.strictEqual(entry(step({now: {litres: low, top: 40}})).action, 'rescue');
    assert.notStrictEqual(entry(step({now: {litres: low, top: 50}})).action, 'rescue');
});

test('it skips, saying why, when it cannot plan', () => {
    assert.deepStrictEqual(step({model: undefined}), {skip: 'no model'});
    assert.deepStrictEqual(step({model: {...model, charge: undefined}}), {skip: 'no model'});
    assert.deepStrictEqual(step({now: {top: 50}}), {skip: 'no reading'});
    const few = new Map([...prices].slice(0, MIN_HORIZON - 1));
    assert.deepStrictEqual(step({prices: few}), {skip: 'no prices'});
    // The horizon stops at the first slot without a price.
    const gap = new Map(prices); gap.delete(S0 + 40);
    assert.strictEqual(entry(step({prices: gap})).horizon, 40);
});

test('stored heat is litres of 40 °C water', () => {
    assert.ok(Math.abs(120 * KWH_PER_LITRE - 4.186) < 0.01);
    assert.strictEqual(entry(step()).at, new Date(S0 * SLOT_MS).toISOString());
});

test('ownDeviceId finds this app\'s device by its pairing id, not another app\'s', () => {
    const devices = {
        a: {driverId: 'homey:app:other.app:x', data: {id: '10.0.0.5#hotwater'}},
        b: {driverId: 'homey:app:com.nibe.local:nibe_s', data: {id: '10.0.0.5#heating'}},
        c: {driverId: 'homey:app:com.nibe.local:nibe_s', data: {id: '10.0.0.5#hotwater'}},
    };
    assert.strictEqual(ownDeviceId(devices, 'com.nibe.local', '10.0.0.5#hotwater'), 'c');
    assert.strictEqual(ownDeviceId(devices, 'com.nibe.local', '10.0.0.9#hotwater'), undefined);
});

const LANGS = ['en', 'sv', 'nl', 'de', 'no', 'da'];
const strings = (lang: string, area: string) => JSON.parse(readFileSync(join(__dirname, '..', '.homeycompose', 'locales', `${lang}.json`), 'utf8')).autopilot[area];
/** Homey's `__`: a dotted key, `__token__` placeholders. */
const translator = (lang: string, area = 'hotwater_daily') => (key: string, tokens: Record<string, string | number> = {}) => {
    const text = key.split('.').reduce((node: any, part) => node?.[part], strings(lang, area));
    assert.strictEqual(typeof text, 'string', `${lang}: missing autopilot.${area}.${key}`);
    return Object.entries(tokens).reduce((out: string, [name, value]) => out.split(`__${name}__`).join(String(value)), text);
};
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const dailyOf = (over: Partial<Parameters<typeof dailyPlan>[0]> = {}) => {
    const out = dailyPlan({slot: S0, prices, model, tank, clock, now: {litres: 120, top: 50}, ...over});
    assert.ok(!('skip' in out), 'planned');
    return out as Exclude<ReturnType<typeof dailyPlan>, {skip: string}>;
};

/** A lighter day, small enough for one night charge to hold it. */
const light = hours.map((v) => v * 0.6);
const lightModel: HotwaterModel = {...model, profiles: {working: {days: 30, hours: light, p80: light.map((v) => v * 1.3), daily: 4.6, dailyP80: 6}}};

test('the morning plan says what goes in (use, tank, safety net, prices) and what comes out', () => {
    const d = dailyOf({dayType: 'working', model: lightModel});
    assert.strictEqual(d.useLitres, Math.round(4.6 / KWH_PER_LITRE));
    assert.strictEqual(d.useLitresP80, Math.round(6 / KWH_PER_LITRE));
    assert.strictEqual(d.reserveLitres, 40);
    assert.ok(d.charges.length >= 1);
    const c = d.charges[0];
    assert.strictEqual(c.reason, 'cheap');
    assert.ok(new Date(c.at).getUTCHours() < 6, 'in the cheap night');
    assert.ok(c.price < d.meanPrice, `charge price ${c.price} under the day's mean ${d.meanPrice}`);
    const text = dailyPlanText(d, translator('en'), hhmm, kr, true);
    // One short paragraph (2026-11-23): when, what it costs, the tank now. No line breaks.
    assert.ok(text.startsWith(`Hot water today: heats at ${hhmm(c.at)}`), text);
    assert.match(text, new RegExp(`about ${d.cost.toFixed(2)} kr\\. 120 L now\\. Simulated\\. No changes made to your heat pump\\.$`));
    assert.ok(!text.includes('\n'), 'one paragraph');
    assert.doesNotMatch(text, /__\w+__/, 'every token filled');
});

test('the morning message names each extra run with its reason, and stays silent about the rest', () => {
    const H = 3_600_000, day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const d = dailyOf(), today = Date.parse(`${d.date}T00:00:00Z`), y = today - 24 * H;
    const run = (at: number, over: Partial<ChargeEvent>): ChargeEvent => ({at, by: 'autopilot', reason: 'before_use', reserveLitres: 40, plan: 'unplanned', ...over});
    const say = (events: ChargeEvent[], lang = 'en') => dailyPlanText(d, translator(lang), hhmm, kr, false, events, day);
    const plain = say([]), extra = (events: ChargeEvent[]) => say(events).slice(plain.length).trim();
    assert.strictEqual(extra([run(y + 15.5 * H, {moreUsed: true})]), 'Extra heating yesterday at 15:30 due to higher use than usual.');
    assert.strictEqual(extra([run(today + 2 * H, {moreUsed: true}), run(y + 13.5 * H, {moreUsed: true}), run(y + 8.75 * H, {moreUsed: true, reason: 'reserve'})]),
        'Extra heating yesterday at 08:45 and 13:30 and today at 02:00 due to higher use than usual.');
    assert.strictEqual(extra([run(y + 9 * H, {reason: 'reserve'}), run(y + 20 * H, {litres: 12})]), 'Extra heating yesterday at 09:00 and 20:00 due to low hot water.');
    assert.strictEqual(extra([run(y + 13.25 * H, {reason: 'surplus', moreUsed: true})]), 'Extra heating yesterday at 13:15 due to solar excess.');
    assert.strictEqual(extra([run(today + 4 * H, {by: 'pump', reason: 'pump'})]), 'Your heat pump also heated hot water today at 04:00.');
    assert.strictEqual(extra([run(today + 4 * H, {by: 'pump', reason: 'pump', more: true})]), 'Hot water was started manually today at 04:00.');
    assert.strictEqual(extra([run(y + 9 * H, {}), run(y + 10 * H, {plan: 'moved', moreUsed: true}), run(y + 11 * H, {plan: 'as_planned'}),
        run(y + 12 * H, {moreUsed: true, replaces: y + 14 * H}), run(y - 12 * H, {moreUsed: true}), run(y + 7 * H, {moreUsed: true, shadow: true})]), '', 'no known cause, no extra run, too long ago or simulated');
    for (const lang of LANGS) assert.doesNotMatch(say([run(y + 9 * H, {moreUsed: true}), run(y + 10 * H, {reason: 'reserve'}),
        run(y + 11 * H, {reason: 'surplus'}), run(today + H, {by: 'pump', reason: 'pump'})], lang), /__\w+__/, lang);
});

test('away with nothing to heat, the morning message says none is planned', () => {
    const away: DailyPlan = {...dailyOf(), dayType: 'away', charges: [], chargeDates: [], nowLitres: 196};
    assert.strictEqual(dailyPlanText(away, translator('en'), hhmm, kr, false), "Hot water today: none planned while you're away. 196 L now.");
    for (const lang of LANGS) assert.match(dailyPlanText(away, translator(lang), hhmm, kr, false), /196 L/);
    // A run for the return is named instead.
    const back: DailyPlan = {...dailyOf(), dayType: 'away'};
    assert.ok(back.charges.length && dailyPlanText(back, translator('en'), hhmm, kr, false).startsWith('Hot water today: heats at'));
});

test('a charge that has to reach into dearer hours is not called cheap', () => {
    // Cheap only 07:00–09:00, after the 06:00 shower, with a tank near the floor: the charge for
    // the shower is bought at 2.70 before it. Timed for the use, not cheap.
    const late = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: k >= 28 && k < 36 ? 1.2 : 2.7}]));
    const c = dailyOf({prices: late, now: {litres: 45, top: 47}}).charges[0];
    assert.ok(new Date(c.at).getUTCHours() < 6, 'before the shower');
    assert.strictEqual(c.reason, 'before_use');
    assert.ok(c.price > 1.2 * 1.02, `bought at ${c.price}`);
});

test('each slot\'s draws follow its own day type when the input gives one (the calendar\'s weekend)', () => {
    const plain = step();
    const byDay = step({dayTypeOf: (ms) => ms < T0 + 6 * 3_600_000 ? 'working' : 'away'});
    assert.ok(!('skip' in plain) && !('skip' in byDay));
    const coast = (o: any) => o.entry.coast as number[];
    assert.deepStrictEqual(coast(byDay).slice(0, 5), coast(plain).slice(0, 5), 'the same day until 06:00');
    assert.ok(coast(byDay)[7] > coast(plain)[7], 'no draws once the next day type has none');
});

test('the morning plan names a safety-net charge, a running one and a quiet day', () => {
    assert.strictEqual(dailyOf({now: {litres: 20, top: 40}}).charges[0].reason, 'reserve');
    // 2026-11-14 16:00: under the safety net with a hot top (no rescue), an evening's use ahead
    // and cheap hours only after it; the charge starts at the price peak and read "Cheapest hours".
    const evening = new Map(Array.from({length: 48}, (_, k) => [S0 + 64 + k, {price: k < 20 ? 3.3 : 1.9}]));
    const peak = dailyOf({slot: S0 + 64, prices: evening, now: {litres: 30, top: 47}}).charges[0];
    assert.ok(peak.price > 3, 'bought in the peak, before the evening use');
    assert.strictEqual(peak.reason, 'before_use', 'cheaper hours come later: timed for the use, not cheap');
    assert.strictEqual(dailyOf({now: {litres: 60, top: 44, powerW: 2000, stopC: 48}}).charges[0].reason, 'running');
    const full = dailyOf({model: {...model, profiles: {any: {days: 30, hours: hours.map(() => 0), p80: hours.map(() => 0), daily: 0, dailyP80: 0}}},
        now: {litres: 176, top: 58}});
    assert.strictEqual(full.charges.length, 0);
    assert.strictEqual(dailyPlanText(full, translator('en'), hhmm, kr, false), 'Hot water today: no heating needed. 176 L now.');
});

test('the morning plan reads in all six languages, with every token filled', () => {
    const plans = [dailyOf({dayType: 'free'}), dailyOf({dayType: 'away'}), dailyOf({now: {litres: 20, top: 40}}),
        dailyOf({now: {litres: 60, top: 44, powerW: 2000, stopC: 48}})];
    plans.push({...plans[0], charges: [{...plans[0].charges[0], reason: 'surplus', surplusShare: 0.8},
        {...plans[0].charges[0], reason: 'before_use'}]});
    for (const lang of LANGS) for (const d of plans) {
        const text = dailyPlanText(d, translator(lang), hhmm, kr, true);
        assert.doesNotMatch(text, /__\w+__/, `${lang}: ${text}`);
    }
    const two = dailyPlanText(plans[4], translator('en'), hhmm, kr, false);
    assert.match(two, /heats at \d\d:\d\d and \d\d:\d\d, about/, 'two times, one list');
    // Once tomorrow's prices are out, a charge after midnight says so, and so does the horizon.
    const late = dailyOf({prices: new Map(Array.from({length: 192}, (_, k) => [S0 + k, {price: (k % 96) < 24 ? 1.9 : 2.7}]))});
    const lateText = dailyPlanText(late, translator('en'), hhmm, kr, false);
    assert.doesNotMatch(lateText, /__\w+__/);
    for (const lang of LANGS) assert.doesNotMatch(dailyPlanText(late, translator(lang), hhmm, kr, true), /__\w+__/);
    assert.ok(DAILY_HOUR >= 5 && DAILY_HOUR <= 9, 'a morning hour');
});

/** Money as the widgets write it, for the tests. */
const kr = (v: number) => `${v.toFixed(2)} kr`;

const charge = (over: Partial<Parameters<typeof autopilotCharge>[0]> = {}, morning?: Parameters<typeof autopilotCharge>[1]) => {
    const out = autopilotCharge({slot: S0, prices, model, tank, clock, now: {litres: 120, top: 50}, ...over}, morning);
    assert.ok(!('skip' in out), `skipped: ${'skip' in out ? out.skip : ''}`);
    return out as Exclude<ReturnType<typeof autopilotCharge>, {skip: string}>;
};

test('a charge message has a short reason and a detailed one with the numbers', () => {
    // At the cheap night slot, with the morning-plan charge there: cheapest hours, as planned.
    const morning = dailyOf({model: lightModel, dayType: 'working'});
    const slot = morning.charges[0].at / SLOT_MS;
    // The morning's tank, run forward to the planned start (planner's own stored heat there).
    const e = charge({slot, model: lightModel, dayType: 'working', now: {litres: 45, top: 47}}, morning);
    assert.strictEqual(e.by, 'autopilot');
    assert.strictEqual(e.plan, 'as_planned');
    const {reason, detailedReason} = chargeText(e, translator('en', 'hotwater_charge'), hhmm, kr);
    assert.match(reason, /^(Cheapest hours|In time for use)$/);
    assert.match(detailedReason, new RegExp(`^To ${e.targetC} °C in about \\d+ (h|min)( \\d+ min)?, at \\d\\.\\d\\d kr/kWh\\. As planned\\.$`));
});

test('a safety-net start says why, and nothing is reported while the planner waits', () => {
    const e = charge({now: {litres: 20, top: 40}});
    assert.strictEqual(e.reason, 'reserve');
    assert.strictEqual(e.plan, undefined, 'no morning plan to compare with');
    const {detailedReason} = chargeText(e, translator('en', 'hotwater_charge'), hhmm, kr);
    assert.match(detailedReason, /^20 L left\. To \d+ °C in about .*, at \d\.\d\d kr\/kWh\.$/);
    const waits = autopilotCharge({slot: S0 + 40, prices, model, tank, clock, now: {litres: 150, top: 55}});
    assert.deepStrictEqual(waits, {skip: 'no start'});
});

test('a start is as planned within 45 min, moved within 3 h, else unplanned', () => {
    const morning = dailyOf();
    const planned = morning.charges[0].at;
    assert.deepStrictEqual(againstPlan(planned + 30 * 60_000, morning), {plan: 'as_planned'});
    assert.deepStrictEqual(againstPlan(planned + 2 * 3_600_000, morning), {plan: 'moved', plannedAt: planned});
    assert.deepStrictEqual(againstPlan(planned + 2 * 3_600_000, morning, false), {plan: 'unplanned', early: true}, 'a safety net or the pump is never the plan moved');
    assert.deepStrictEqual(againstPlan(planned + 12 * 3_600_000, {...morning, charges: [morning.charges[0]]}), {plan: 'unplanned'});
    assert.deepStrictEqual(againstPlan(planned), {});
    assert.deepStrictEqual(againstPlan(planned - 5 * 3_600_000, {...morning, charges: [morning.charges[0]]}), {plan: 'unplanned', early: true},
        'ahead of every planned charge: the tank ran low sooner');
    assert.deepStrictEqual(againstPlan(planned + 3.5 * 3_600_000, {...morning, charges: [{...morning.charges[0], at: planned - 3_600_000},
        {...morning.charges[0], at: planned + 7 * 3_600_000}]}), {plan: 'unplanned', early: true}, 'a nearer past charge does not hide the one to come');
    const past = {...morning, charges: [{...morning.charges[0], at: planned - 7 * 3_600_000}]};
    assert.deepStrictEqual(againstPlan(planned, past), {plan: 'unplanned'}, 'after a planned charge that did not run');
    const ranThen = {at: planned - 7 * 3_600_000 + 10 * 60_000, by: 'autopilot', reason: 'cheap', reserveLitres: 40} as const;
    assert.deepStrictEqual(againstPlan(planned, past, true, [ranThen]), {plan: 'unplanned', early: true}, 'it ran, so the tank ran low sooner');
    assert.deepStrictEqual(againstPlan(planned, past, true, [{...ranThen, at: planned - 9 * 3_600_000, plannedAt: planned - 7 * 3_600_000}]),
        {plan: 'unplanned', early: true}, 'a start moved from it counts as it');
    assert.deepStrictEqual(againstPlan(planned, {...morning, charges: []}), {plan: 'unplanned', early: true});
    const text = chargeText({...charge({now: {litres: 20, top: 40}}), plan: 'moved', plannedAt: planned},
        translator('en', 'hotwater_charge'), hhmm, kr).detailedReason;
    assert.match(text, new RegExp(`^20 L left\\. Moved from ${hhmm(planned)}\\. To `));
});

test('an off-plan start gives its reason, and never says it was not planned', () => {
    const t = translator('en', 'hotwater_charge');
    const base = {...charge({now: {litres: 20, top: 40}}), balance: undefined, reason: 'before_use' as const, plan: 'unplanned' as const, litres: 73, targetC: 45, minutes: 75, price: 2.63};
    const say = (over: Partial<ChargeEvent>) => chargeLine({...base, need: undefined, ...over}, t, hhmm, kr, false);
    const run = 'To 45 °C in about 1 h 15 min, at 2.63 kr/kWh.';
    assert.strictEqual(say({moreUsed: true}), `Heating hot water · Higher use than usual\n73 L left. ${run}`);
    assert.strictEqual(say({moreUsed: true, plan: 'moved', plannedAt: T0 + 12.5 * 3_600_000}), `Heating hot water · Higher use than usual\nMoved from 12:30. ${run}`);
    assert.strictEqual(say({waited: {at: T0 + 17.25 * 3_600_000, price: 3.1}, plan: 'as_planned'}), `Heating hot water · Lower price\nWaited from 17:15, at 3.10 kr/kWh. ${run}`);
    assert.strictEqual(say({reason: 'reserve', litres: 9}), `Heating hot water · Low hot water\n9 L left. ${run}`);
    assert.strictEqual(say({}), `Heating hot water · In time for use\n${run}`, 'nothing about use it does not know');
});

test('the pump\'s own charge is reported as the pump\'s, with the stop it runs to', () => {
    const t = translator('en', 'hotwater_charge');
    const own = pumpCharge(T0, {litres: 50, top: 41, stopC: 48, largeStopC: 58}, 40);
    assert.strictEqual(own.targetC, 48);
    assert.match(chargeText(own, t, hhmm, kr).detailedReason, /Started by your heat pump at 41 °C\. Runs to 48 °C/);
    const boost = pumpCharge(T0, {litres: 50, top: 41, more: true, stopC: 48, largeStopC: 58}, 40);
    assert.strictEqual(boost.targetC, 58);
    assert.equal(chargeLine(boost, t, hhmm, kr, true), 'Heating hot water · Started manually\nYour heat pump heats to 58 °C.');
    assert.match(chargeLine(own, t, hhmm, kr, true), /^Heating hot water · Started by your heat pump\n/);
    assert.match(chargeLine(charge({now: {litres: 20, top: 40}}), t, hhmm, kr, true), /^Simulated: would heat hot water · Low hot water\n/);
    const atPlan = {...own, plan: 'as_planned' as const};
    assert.match(chargeText(atPlan, t, hhmm, kr).detailedReason, /Runs to 48 °C\.$/);
    assert.match(chargeText({...charge({now: {litres: 20, top: 40}}), minutes: 60}, t, hhmm, kr).detailedReason, /about 1 h, at/);
});

test('the morning recap tells yesterday and today apart, oldest first', () => {
    const H = 3_600_000, t = translator('en', 'hotwater_charge');
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    // The morning of 10 Nov: a safety-net would-start yesterday 09:30, the pump at 18:30, a
    // would-start at 03:45 today, the pump's own at 03:00 today. Given out of order.
    const today = T0 + 24 * H;
    const events = [
        {...charge({now: {litres: 20, top: 40}}), at: today + 3.75 * H, plan: 'as_planned' as const},
        {...pumpCharge(T0 + 18.5 * H, {litres: 50, top: 41, stopC: 48}, 40), plan: 'unplanned' as const},
        {...pumpCharge(today + 3 * H, {litres: 70, top: 47, more: true, largeStopC: 58}, 40), plan: 'as_planned' as const},
        {...charge({now: {litres: 20, top: 40}}), at: T0 + 9.5 * H, plan: 'unplanned' as const},
    ];
    const target = events[0].targetC;
    assert.deepStrictEqual(recapLines(events, t, hhmm, true, day, day(today)), [
        'Yesterday:',
        `09:30 would have heated to ${target} °C: Low hot water.`,
        '18:30 to 48 °C: Started by your heat pump.',
        'Last night:',
        '03:00 to 58 °C: Started manually.',
        `03:45 would have heated to ${target} °C: Low hot water. As planned.`,
    ]);
    // A missed morning: the older day says its date.
    assert.strictEqual(recapLines([events[1]], t, hhmm, true, day, day(today + 48 * H))[0], `${day(T0)}:`);
    assert.deepStrictEqual(recapLines([], t, hhmm, true, day, day(today)), []);
    assert.doesNotMatch(dailyPlanText(dailyOf(), translator('en'), hhmm, kr, true), /Today:/, 'no heading without a recap');
});

test('charge messages read in all six languages, with every token filled', () => {
    const morning = dailyOf();
    const base = charge({now: {litres: 20, top: 40}});
    const events = [base, {...base, reason: 'cheap' as const, plan: 'moved' as const, plannedAt: morning.charges[0].at},
        {...base, reason: 'surplus' as const, surplusShare: 0.8, plan: 'as_planned' as const},
        {...base, reason: 'before_use' as const, minutes: 45, plan: 'unplanned' as const},
        pumpCharge(T0, {litres: 50, top: 41, stopC: 48}, 40), pumpCharge(T0, {litres: 50, top: 41, more: true, largeStopC: 58}, 40)];
    for (const lang of LANGS) {
        const t = translator(lang, 'hotwater_charge');
        for (const e of events) for (const shadow of [true, false])
            assert.doesNotMatch(chargeLine(e, t, hhmm, kr, shadow), /__\w+__|undefined|NaN/, `${lang}: ${JSON.stringify(e)}`);
        assert.doesNotMatch(recapLines(events, t, hhmm, true, (ms) => new Date(ms).toISOString().slice(0, 10), '2026-11-10').join('\n'), /__\w+__|undefined|NaN/);
    }
});

const HOUR = 3_600_000;
const fact = (h: number, targetC: number, price: number, reason: 'cheap' | 'before_use' = 'cheap') =>
    ({at: T0 + h * HOUR, targetC, minutes: 60, price, surplusShare: 0, cost: price * 2, kwh: 2, reason});
const planOf = (charges: ReturnType<typeof fact>[], untilH: number): DailyPlan => ({
    date: '2026-11-09', reserveLitres: 40, nowLitres: 100, charges, meanPrice: 2.5,
    cost: charges.reduce((x, c) => x + c.cost, 0), until: T0 + untilH * HOUR, chargeDates: [], untilDate: untilH > 24 ? '2026-11-10' : '2026-11-09'});
const whenOf = (ms: number, at = false) => (ms >= T0 + 24 * HOUR ? (at ? 'tomorrow at ' : 'tomorrow ') : at ? 'at ' : '') + hhmm(ms);

test('a replan tells same, resized, moved, dropped and added apart', () => {
    const before = planOf([fact(14, 53, 2.21), fact(17, 50, 2.6), fact(20, 50, 3.4)], 24);
    const after = planOf([fact(14.25, 45, 2.21), fact(19, 50, 2.5), fact(27.75, 60, 1.62)], 48);
    const kinds = planChanges(before, after, T0 + 13.5 * HOUR).map((c) => `${c.kind} ${hhmm((c.now ?? c.was)!.at)}`);
    // 14:00 → 14:15 is the same charge, 8 K smaller; 17:00 → 19:00 moved; 20:00 has nothing near: dropped.
    assert.deepStrictEqual(kinds, ['resized 14:15', 'moved 19:00', 'dropped 20:00', 'added 03:45']);
    // Charges already behind `from` are not news.
    assert.deepStrictEqual(planChanges(before, planOf([fact(17, 50, 2.6), fact(20, 50, 3.4)], 24), T0 + 15 * HOUR), []);
});

test('the update explains each change by the prices, and stays quiet about new hours alone', () => {
    const t = translator('en', 'hotwater_update');
    const before = planOf([fact(14, 53, 2.21)], 24);
    const after = planOf([fact(14, 45, 2.21), fact(27.75, 60, 1.62)], 48);
    const text = planUpdateText(before, after, T0 + 13.5 * HOUR, t, whenOf, kr, true)!;
    assert.strictEqual(text, ['Hot water plan updated with new prices.',
        'Hot water 14:00 changed: 45 °C instead of 53 °C. Hot water tomorrow at 03:45 covers the rest, at 1.62 kr/kWh.',
        'Added: hot water tomorrow 03:45 to 60 °C at 1.62 kr/kWh (Cheapest hours), in newly priced hours.',
        'Expected cost 7.66 kr.',
        'Simulated. No changes made to your heat pump.'].join('\n'));
    // Only a charge in the newly priced hours: the next morning and the charge message tell it.
    assert.strictEqual(planUpdateText(before, planOf([fact(14, 53, 2.21), fact(27.75, 60, 1.62)], 48),
        T0 + 13.5 * HOUR, t, whenOf, kr, true), undefined);
    // Revised prices: the move says what the old hours cost now.
    const moved = planUpdateText(planOf([fact(14, 53, 2.21)], 24), planOf([fact(16, 52, 2.66)], 24),
        T0 + 13.5 * HOUR, t, whenOf, kr, false, () => 3.9)!;
    assert.match(moved, /^Hot water plan updated after a price change\.\nHot water moved from 14:00 to 16:00: 14:00 now costs 3\.90 kr\/kWh instead of 2\.21 kr\. Heats to 52 °C at 2\.66 kr\/kWh\./);
    // Dropped with nothing taking over: the tank covers it.
    assert.match(planUpdateText(planOf([fact(20, 50, 3.4)], 24), planOf([], 24), T0 + 13.5 * HOUR, t, whenOf, kr, false)!,
        /Hot water 20:00 cancelled\. Enough hot water already\./);
});

test('plan updates read in all six languages, with every token filled', () => {
    const before = planOf([fact(14, 53, 2.21), fact(17, 50, 2.6), fact(20, 50, 3.4), fact(22, 48, 2.3)], 24);
    const after = planOf([fact(14.25, 45, 2.21), fact(19, 50, 2.5), fact(22, 55, 2.3), fact(27.75, 60, 1.62)], 48);
    // 14:00 and 22:00 resized, 17:00 moved to 19:00, 20:00 dropped, 03:45 added.
    assert.deepStrictEqual(planChanges(before, after, T0 + 13.5 * HOUR).map((c) => c.kind), ['resized', 'moved', 'dropped', 'resized', 'added']);
    for (const lang of LANGS) for (const priceNow of [undefined, () => 3.9]) {
        const text = planUpdateText(before, after, T0 + 13.5 * HOUR, translator(lang, 'hotwater_update'), whenOf, kr, true, priceNow)!;
        assert.doesNotMatch(text, /__\w+__|undefined|NaN/, `${lang}: ${text}`);
        assert.strictEqual(text.split('\n').length, 8, `${lang}: title, five changes, cost, test run`);
    }
});

test('each log line predicts the litres ahead if nothing charges: falling, hourly, 12 h', () => {
    const e = entry(step());
    assert.strictEqual(e.coast?.length, COAST_HOURS);
    assert.ok(e.coast!.every((v, i) => v <= (i ? e.coast![i - 1] : 120)), `never rises: ${e.coast}`);
    assert.ok(e.coast!.at(-1)! < 120, 'draws and loss take something over 12 h');
});

test('the no-charge prediction is draws plus standing loss, and stops at empty', () => {
    const loss = {base: 0, perKwh: 0, samples: 0};
    const perLitre = 4.186 * 30 / 3600;
    // 10 L of heat drawn per hour, no loss: 100 L → 90, 80, …
    const draws = Array(16).fill(10 * perLitre / 4);
    assert.deepStrictEqual(coastLitres(100 * perLitre, draws, loss, 4), [90, 80, 70, 60]);
    assert.deepStrictEqual(coastLitres(15 * perLitre, draws, loss, 3), [5, 0, 0]);
    // A short horizon gives fewer hours, never a made-up one.
    assert.strictEqual(coastLitres(100 * perLitre, draws.slice(0, 6), loss).length, 1);
});

/** Wording that shows the key and its tokens, so a test reads which line was chosen. */
const keys = (key: string, tokens?: Record<string, string | number>) =>
    tokens ? `${key}(${Object.entries(tokens).map(([k, v]) => `${k}=${v}`).join(',')})` : key;

test('the step gives the next charge with its reason, and where the known prices end', () => {
    const out = step();
    assert.ok('entry' in out);
    assert.ok(out.next, 'a charge is planned');
    assert.strictEqual(out.next!.at, Date.parse(out.entry.next!.at));
    assert.ok(['cheap', 'before_use'].includes(out.next!.reason), out.next!.reason);
    assert.strictEqual(out.until, T0 + 96 * SLOT_MS);
});

test('a running charge is not the next charge', () => {
    const out = step({now: {litres: 60, top: 44, powerW: 2000, stopC: 48}});
    assert.ok('entry' in out);
    assert.ok(!out.next || out.next.reason !== 'running');
});

test('a restart resumes the plan in force and the recap, and remembers the morning message went out', () => {
    const d = dailyPlan({slot: S0, prices, model, tank, clock, now: {litres: 120, top: 50}});
    assert.ok(!('skip' in d));
    const plan = d as DailyPlan;
    const e = {...pumpCharge(T0 + 3_600_000, {litres: 50, top: 45, stopC: 48}, 40, plan)};
    const saved = {dailySent: plan.date, plan, events: [e]};
    assert.deepStrictEqual(resumePlan(saved, T0 + 2 * 3_600_000), saved);
    // Past the prices it was made over, the plan is no longer the one in force; the recap stays.
    const later = resumePlan(saved, plan.until + 1);
    assert.strictEqual(later?.plan, undefined);
    assert.strictEqual(later?.dailySent, plan.date);
    // A charge older than two days is no longer recap.
    assert.deepStrictEqual(resumePlan(saved, e.at + 3 * 86_400_000)?.events, []);
    assert.strictEqual(resumePlan(undefined, T0), undefined);
});

/** 2026-11-15: a free day after an evening charge. The tank is near its 58 °C ceiling all night,
 *  so the cheap night has no room for the day's charge, which waits for the morning's use. */
const freeHours = Array.from({length: 24}, (_, h) => h >= 8 && h <= 10 ? 1.5 : h >= 17 && h <= 21 ? 1.5 : 0);
const freeModel: HotwaterModel = {...model, profiles: {any: {days: 30, hours: freeHours, p80: freeHours.map((v) => v * 1.3), daily: 12, dailyP80: 15}}};
const sunday = new Map(Array.from({length: 96}, (_, k) => {
    const h = Math.floor(k / 4);
    return [S0 + k, {price: h < 7 ? 1.0 : h < 9 ? 1.7 : h < 13 ? 1.3 : 2.2}];
}));

test('a charge after cheaper hours the tank had no room for says so, not "in time for use"', () => {
    const c = dailyOf({model: freeModel, prices: sunday, now: {litres: 222, top: 52}}).charges[0];
    assert.ok(new Date(c.at).getUTCHours() >= 9, `charge at ${hhmm(c.at)}, after the full night`);
    assert.strictEqual(c.reason, 'room');
    for (const lang of LANGS) assert.notStrictEqual(translator(lang, 'hotwater_charge')(`reason.${c.reason}`), '');
});

test('room and loss are tracked as before_use, the taxonomy\'s value', () => {
    assert.strictEqual(trackedReason('room'), 'before_use');
    assert.strictEqual(trackedReason('loss'), 'before_use');
    assert.strictEqual(trackedReason('cheap'), 'cheap');
});

test('a charge that waits past cheaper hours it had room for says the heat would have waited', () => {
    // Use only in the evening, a leaky tank and a midday price barely over the night's: heat made
    // at night would stand all day, so the plan waits although the tank had room.
    const evening = Array.from({length: 24}, (_, h) => h >= 18 && h <= 20 ? 2 : 0);
    const leaky: HotwaterModel = {...model, loss: {base: 0.05, perKwh: 0.08, samples: 50},
        profiles: {any: {days: 30, hours: evening, p80: evening, daily: 6, dailyP80: 6}}};
    const flat = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: Math.floor(k / 4) < 6 ? 1.0 : Math.floor(k / 4) < 16 ? 1.1 : 3}]));
    const c = dailyOf({model: leaky, prices: flat, now: {litres: 60, top: 46}}).charges[0];
    assert.ok(new Date(c.at).getUTCHours() >= 6, `charge at ${hhmm(c.at)}, after the cheap night`);
    assert.strictEqual(c.reason, 'loss');
});

test('the widget\'s next charge skips a planned one that never started, and keeps one that is running', () => {
    const at = (h: number, m = 0) => Date.UTC(2026, 10, 15, h, m);
    const charges = [{at: at(10, 45), minutes: 75}, {at: at(22), minutes: 60}];
    // 11:05, the 10:45 charge did not start (a safety-net charge filled the tank at 10:10).
    assert.strictEqual(nextCharge(charges, at(11, 5), false)?.at, at(22));
    // 11:05 and the tank is charging: the 10:45 charge is running.
    assert.strictEqual(nextCharge(charges, at(11, 5), true)?.at, at(10, 45));
    // 10:50, inside its first slot: still the next one.
    assert.strictEqual(nextCharge(charges, at(10, 50), false)?.at, at(10, 45));
    // 10:35, charging, and a plan made mid-charge starts at 10:45: that charge is the one running.
    const running = nextCharge(charges, at(10, 35), true)!;
    assert.ok(running.at === at(10, 45) && running.at > at(10, 35), 'the status says charging now, not next at 10:45');
});

test('chargedSlots reads the charges from the heat counter, after `since`', () => {
    const t0 = Date.UTC(2026, 10, 15, 9, 0);
    const q = 15 * 60_000;
    // Quarter-hour readings: 1.5 kWh a quarter (6 kWh/h, the tank's rate) from 09:15 to 10:00.
    const quarters = [0, 0, 1.5, 3, 4.5, 4.5].map((p, k) => ({t: t0 + k * q, produced: p}));
    assert.deepStrictEqual(chargedSlots(quarters, 0, 6), [1, 2, 3].map((k) => slotOf(t0) + k));
    assert.deepStrictEqual(chargedSlots(quarters, t0 + 2 * q, 6), [slotOf(t0) + 2, slotOf(t0) + 3]);
});

test('chargedSlots times a slow near-full charge by its electricity, not its heat', () => {
    // Hourly: 13:15–15:45 at a steady 2.3 kW, while a near-full tank takes in only 2 kWh/h of heat.
    const h = 3_600_000, t = (hh: number, mm: number) => Date.UTC(2026, 10, 15, hh, mm);
    const used = [0, 0, 0.575, 2.875, 5.175, 5.75, 5.75], produced = used.map((u) => u * 0.87);
    const points = used.map((u, k) => ({t: t(11, 30) + k * h, used: u, produced: produced[k]}));
    const got = chargedSlots(points, 0, 6, 2.3);
    assert.deepStrictEqual([got[0], got[got.length - 1] + 1].map((slot) => new Date(slot * SLOT_MS).toISOString().slice(11, 16)),
        ['13:15', '15:45']);
});

test('chargedSlots places a part hour against the full hour beside it (Insights keeps today hourly)', () => {
    // 2026-11-15, hourly buckets: a charge 10:15–12:15 at 6 kWh/h, then quiet. 09:30–10:30 holds a
    // quarter of an hour of it, 10:30–11:30 all of it, 11:30–12:30 three quarters.
    const h = 3_600_000, t = (hh: number, mm: number) => Date.UTC(2026, 10, 15, hh, mm);
    const produced = [0, 1.5, 7.5, 12, 12];
    const points = produced.map((p, k) => ({t: t(9, 30) + k * h, produced: p}));
    const got = chargedSlots(points, 0, 6);
    assert.deepStrictEqual([got[0], got[got.length - 1] + 1].map((slot) => new Date(slot * SLOT_MS).toISOString().slice(11, 16)),
        ['10:15', '12:15']);
    assert.strictEqual(got.length, 8, 'continuous');
    assert.deepStrictEqual(chargedSlots([{t: t(9, 0), produced: 0}, {t: t(15, 0), produced: 20}], 0, 6), [], 'six hours apart: too vague');
});

test('a running charge is raised while cheap hours go on and use follows; not when cheap comes later', () => {
    // 00:00 now, a charge to 48 °C running (More hot water, Large stop 48). Cheap until 04:00,
    // expensive after, the evening's use ahead.
    const cheapNow = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: k < 16 ? 1.0 : 3.3}]));
    const running = {litres: 110, top: 46, powerW: 2300, more: true, largeStopC: 48, stopC: 48};
    const raise = extendTarget({slot: S0, prices: cheapNow, model, tank, clock, now: running});
    assert.ok(raise, 'extended');
    assert.ok(raise!.targetC >= 48 + EXTEND_MIN_K && raise!.targetC <= 60, `to ${raise!.targetC}`);
    assert.ok(raise!.saves > 0);
    // Expensive now, cheap from 04:00: let the charge end and buy the rest later.
    const cheapLater = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: k < 16 ? 3.3 : 1.0}]));
    assert.strictEqual(extendTarget({slot: S0, prices: cheapLater, model, tank, clock, now: running}), undefined);
    // Not a More hot water charge (the pump's own, to its demand mode's stop): never touched.
    assert.strictEqual(extendTarget({slot: S0, prices: cheapNow, model, tank, clock, now: {...running, more: false}}), undefined);
    // Nothing running.
    assert.strictEqual(extendTarget({slot: S0, prices: cheapNow, model, tank, clock, now: {...running, powerW: 0}}), undefined);
});

test('an extension never passes the highest target (the learned compressor ceiling)', () => {
    const cheapNow = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: k < 16 ? 1.0 : 3.3}]));
    const running = {litres: 110, top: 46, powerW: 2300, more: true, largeStopC: 48, stopC: 48};
    const capped = extendTarget({slot: S0, prices: cheapNow, model, tank, clock, now: running, maxC: 50});
    assert.ok(!capped || capped.targetC <= 50, `to ${capped?.targetC}`);
    assert.strictEqual(extendTarget({slot: S0, prices: cheapNow, model, tank, clock, now: running, maxC: 48.5}), undefined, 'no room under the ceiling');
});

test('the widgets take the running charge the plan did not have, and mark only a solar one', () => {
    const at = Date.parse('2026-11-24T12:00:00Z');
    const e = {by: 'autopilot', at, reason: 'surplus', minutes: 60, surplusShare: 0.9, plan: 'unplanned', reserveLitres: 40} as any;
    assert.deepEqual(offPlanCharge(e, true, at + 10 * 60_000), {at, minutes: 60, reason: 'surplus', surplusShare: 0.9, targetC: undefined, solar: true});
    assert.equal(offPlanCharge(e, false, at + 10 * 60_000), undefined, 'not charging: nothing runs');
    assert.equal(offPlanCharge(e, true, at + 70 * 60_000)?.minutes, 75, 'still running past its plan: it holds to the next slot');
    assert.equal(offPlanCharge(e, true, at + 25 * 3_600_000), undefined, 'a day-old start stands in for nothing');
    assert.equal(offPlanCharge({...e, plan: 'as_planned'}, true, at), undefined, 'the plan has it');
    assert.equal(offPlanCharge({...e, shadow: true}, true, at), undefined, 'a test run writes nothing');
    assert.equal(offPlanCharge({...e, reason: 'before_use', plan: 'moved'}, true, at)?.solar, false, 'moved for use: shown, not marked');
    assert.equal(offPlanCharge({...e, by: 'pump'}, true, at)?.solar, false, 'the pump started it: shown, not marked');
});

test('a moved charge takes its planned start off the widgets for the day', () => {
    const at = Date.parse('2026-11-24T19:00:00Z'), plannedAt = Date.parse('2026-11-24T22:00:00Z');
    const e = {by: 'autopilot', at, reason: 'before_use', minutes: 90, plan: 'moved', plannedAt, reserveLitres: 40} as any;
    assert.equal(movedFrom(e, at + 3 * 3_600_000), plannedAt);
    assert.equal(movedFrom({...e, plan: 'unplanned'}, at), undefined);
    assert.equal(movedFrom(e, at + 25 * 3_600_000), undefined, 'tomorrow the plan is new');
});

test('chargeTokens gives the trigger its target and price, the slot price for a pump charge', () => {
    const text = {reason: 'R', detailedReason: 'D'};
    const auto = chargeTokens({at: 0, by: 'autopilot', reason: 'cheap', targetC: 55, price: 0.84321, reserveLitres: 60}, text, 2);
    assert.deepStrictEqual(auto, {reason: 'R', detailed_reason: 'D', autopilot: true, target_temperature: 55, price: 0.843});
    const pump = chargeTokens({at: 0, by: 'pump', reason: 'pump', targetC: 50.04, reserveLitres: 60}, text, 1.2);
    assert.deepStrictEqual([pump.autopilot, pump.target_temperature, pump.price], [false, 50, 1.2]);
    const unknown = chargeTokens({at: 0, by: 'pump', reason: 'pump', reserveLitres: 60}, text);
    assert.deepStrictEqual([unknown.target_temperature, unknown.price], [null, null]);
});

test('at start it plans once its inputs are in; a slot already planned, or nearly over, gets a plan but no start', () => {
    const base = {slot: 100, msToNext: 10 * 60_000, sinceStart: START_STEP_SETTLE_MS, ready: true};
    assert.strictEqual(startStep(base), 'step');
    assert.strictEqual(startStep({...base, ready: false}), 'wait');
    // The device's last values outlive a restart: the pump's readings get a minute to come in.
    assert.strictEqual(startStep({...base, sinceStart: START_STEP_SETTLE_MS - 1}), 'wait');
    assert.strictEqual(startStep({...base, sinceStart: 12_000, settled: true}), 'step', 'less when they are in');
    assert.strictEqual(startStep({...base, sinceStart: 12_000, settled: true, ready: false}), 'wait');
    // A restart mid-slot after that slot was planned: a plan, nothing started or logged twice.
    assert.strictEqual(startStep({...base, stepped: 100}), 'replan');
    assert.strictEqual(startStep({...base, stepped: 100, ready: false}), 'wait');
    assert.strictEqual(startStep({...base, stepped: 99}), 'step');
    assert.strictEqual(startStep({...base, msToNext: START_STEP_MARGIN_MS - 1}), 'replan');
});

test('a restart in a slot already planned plans at once, and starts, logs and writes nothing', (t) => {
    let now = T0 + 5 * 60_000, needed = false;
    t.mock.method(Date, 'now', () => now);
    const run = (plan?: any) => {
        const timers: (() => void)[] = [], told: any[] = [], writes: any[] = [], store = new Map<string, any>([['autopilotHotwaterStep', S0]]);
        const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key, setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; }, clearTimeout() {}};
        const ap: any = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {litres: 120, top: 50, powerW: 0}, tank}), () => {}, {
            solar: () => false, mode: () => 'live', reserveLitres: () => 40, reserveSurplus: () => {}, comfort: () => 'balanced',
            dayType: () => ({type: 'working', log: []}), takeover: {needed: () => needed},
            store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }},
            write: async (...args: any[]) => { writes.push(args); }, replanned: (charges: any) => told.push(charges)} as any);
        Object.assign(ap, {model, prices, morningPlan: plan});
        ap.step = () => assert.fail('the slot was planned before the restart');
        ap.writeLine = () => assert.fail('logged once already');
        now = T0 + 5 * 60_000;
        ap.stepAtStart();
        now += START_STEP_SETTLE_MS;
        timers.shift()!();
        return {ap, told, writes};
    };
    const old = {...dailyOf(), charges: []};
    const {ap, told, writes} = run(old);
    assert.equal(told.length, 1, 'heating and the widgets have it a minute after the start');
    assert.ok(told[0].length && ap.planned.charges.length);
    assert.deepEqual(ap.morningPlan.charges, dailyOf({now: {litres: 120, top: 50, powerW: 0}, drawBlend: 0, dayType: 'working',
        dayTypeOf: () => 'working', reserveLitres: 40, rescueOnlyIfNeeded: true, likely: 0.5, maxC: ap.ceiling().maxC}).charges, 'not the plan saved before it');
    assert.equal(writes.length, 0);
    assert.ok(run().ap.morningPlan.charges.length, 'with none saved too');
    needed = true;
    assert.equal(run(old).told.length, 0, 'the pump still owns hot water');
});

test('Balanced says what is left, the minimum and the price in the timeline and Flow, and keeps the evidence', () => {
    const e = charge({slot: S0 + 19 * 4 + 1, now: {litres: 29.4, top: 40.4}, previousLitres: 41.2,
        usedWhileLow: true, rescueOnlyIfNeeded: true, rescueForUse: true, drawBlend: 0, reserveLitres: 40});
    assert.equal(e.reason, 'reserve');
    assert.equal(e.balance?.trigger, 'fall');
    assert.equal(e.balance?.until, T0 + 20 * 3_600_000);
    const t = translator('en', 'hotwater_charge');
    const flow = chargeTokens(e, chargeText(e, t, hhmm, kr));
    assert.match(flow.detailed_reason, /^29 L left\. To \d+ °C in about .*, at \d\.\d\d kr\/kWh\.$/);
    assert.ok(chargeLine(e, t, hhmm, kr, false).includes(flow.detailed_reason));
    const quiet = charge({slot: S0 + 88, now: {litres: 0, top: 32}, previousLitres: 110,
        usedWhileLow: true, rescueOnlyIfNeeded: true, reserveLitres: 40, drawBlend: 0});
    assert.match(chargeText(quiet, t, hhmm, kr).detailedReason, /^0 L left\./);
});

test('an off-plan start names the planned one it takes the place of, only when that one is gone', () => {
    const at = T0 + 13.5 * 3_600_000, evening = at + 5.25 * 3_600_000;
    const c = dailyOf().charges[0];
    const plan = {...dailyOf(), charges: [{...c, at: at - 4 * 3_600_000}, {...c, at: evening}]};
    assert.equal(replacedCharge(at, plan, [{at: at + 16 * 3_600_000}], clock), evening);
    assert.equal(replacedCharge(at, plan, [{at: evening + 3_600_000}], clock), undefined, 'the evening one still stands');
    assert.equal(replacedCharge(at, {...plan, charges: [{...c, at: at + 16 * 3_600_000}]}, [], clock), undefined, 'tomorrow is not today moved');
    assert.equal(replacedCharge(at, undefined, [], clock), undefined);
    const earlier = {at: at - 3_600_000, by: 'autopilot', reason: 'cheap', reserveLitres: 40, plan: 'unplanned', replaces: evening} as const;
    assert.equal(replacedCharge(at, plan, [], clock, [earlier]), undefined, 'an earlier start already took its place');
    const t = translator('en', 'hotwater_charge');
    const e = {...charge({now: {litres: 20, top: 40}}), balance: {trigger: 'scheduled' as const}, plan: 'unplanned' as const};
    const moved = chargeText({...e, replaces: evening}, t, hhmm, kr).detailedReason;
    assert.match(moved, new RegExp(`Moved from ${hhmm(evening)}\\. To `));
});

test('a start that heats for the day takes the place of the planned run it makes unnecessary', () => {
    const c = dailyOf().charges[0], low = {now: {litres: 20, top: 40}};
    const planned = (h: number) => ({...dailyOf(), charges: [{...c, at: T0 + h * 3_600_000}]});
    const e = charge(low, planned(9));
    assert.equal(e.plan, 'unplanned', 'on top of the morning plan');
    assert.equal(e.replaces, T0 + 9 * 3_600_000);
    assert.equal(charge(low, planned(30)).replaces, undefined, 'tomorrow');
    assert.equal(charge(low, planned(0.5)).replaces, undefined, 'as planned');
});

test('tank details retain the actual start today and prefer a current empty schedule to the morning plan', () => {
    const now = Date.now(), slot = slotOf(now);
    const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string, values: any) =>
        translator('en', 'hotwater_charge')(key.replace('autopilot.hotwater_charge.', ''), values)};
    const ap = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {litres: 180}, tank}), () => {}, {solar: () => false} as any);
    const e = {...charge({now: {litres: 20, top: 40}}), at: now - SLOT_MS};
    const c = {...e, at: slot * SLOT_MS, minutes: 45};
    Object.assign(ap, {morningPlan: {charges: [c]}, lastStart: e, planned: {from: slot, stored: [], charges: []}});
    assert.equal(ap.outlook(slot, 3).next, undefined);
    assert.ok(ap.outlook(slot, 3).slots.every(s => s.charge === undefined));
    Object.assign(ap, {history: [{t: e.at - 1, litres: 230}, {t: e.at + 1, litres: 212}]});
    assert.equal(ap.lastChargeSince(e.at, now)!.text, 'Heating 212 L', 'the most the tank held since it started');
    Object.assign(ap, {chargingNow: true});
    assert.equal(ap.lastChargeSince(e.at, now)!.text, 'Heating 212 L', 'a later run: this one is over');
    Object.assign(ap, {ran: new Set([slotOf(e.at)])});
    assert.match(ap.lastChargeSince(e.at, now)!.text!, /^Heating \d+ L$/, 'the target while it heats');
    assert.notEqual(ap.lastChargeSince(e.at, now)!.text, 'Heating 212 L');
    Object.assign(ap, {chargingNow: undefined});
    assert.equal(ap.lastChargeSince(e.at + 1, now), undefined);
    Object.assign(ap, {lastStart: {...e, shadow: true}, planned: {from: slot, stored: [], charges: [c]}});
    assert.equal(ap.lastChargeSince(e.at, now), undefined);
    assert.equal(ap.outlook(slot, 3).next?.running, false, 'a due time is not evidence the pump started');
    Object.assign(ap, {chargingNow: true});
    assert.equal(ap.outlook(slot, 3).next?.running, true);
});

test('a run started or stopped inside a slot shows at once, and only the cards are told', (t) => {
    const minute = {now: 7};
    t.mock.method(Date, 'now', () => T0 + minute.now * 60_000);
    const pump = {litres: 0, top: 35, powerW: 0, more: false, largeStopC: 45, stopC: 45};
    const store = new Map<string, any>(), writes: any[] = [], told: any[] = [];
    let changed = 0;
    const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key};
    const ap: any = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {...pump}, tank}), () => {}, {
        solar: () => false, mode: () => 'live', reserveLitres: () => 40, comfort: () => 'balanced', runChanged: () => { changed++; },
        dayType: () => ({type: 'working', log: []}), store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }},
        write: async (...args: any[]) => { writes.push(args); }, replanned: (charges: any) => told.push(charges)} as any);
    const later = {at: T0 + 2 * 3_600_000, minutes: 90, targetC: 45, price: 1, surplusShare: 0, cost: 1, kwh: 1, reason: 'cheap'};
    const planned = {from: S0, stored: [0], charges: [later]};
    Object.assign(ap, {model, prices, historyRead: true, last: entry(step({now: {...pump}})), planned,
        lastStart: {...charge({now: {litres: 20, top: 40}}), at: T0 - 5 * 3_600_000, plan: 'moved'},
        wasCharging: false, morningPlan: {...dailyOf(), charges: [later]}});
    const poll = (charging: boolean) => ap.poll({at: Date.now(), charging});
    poll(false);
    assert.equal(ap.outlook(S0, 96).next.at, later.at);
    assert.equal(changed, 0, 'the first poll after a start changes nothing');
    Object.assign(pump, {powerW: 900, more: true});
    poll(true);
    const next = ap.outlook(S0, 96).next;
    assert.ok(next.running && next.manual && next.at === T0 + 7 * 60_000 && next.targetC === 45, 'the run under way, not the planned one');
    assert.ok(next.minutes >= 15);
    assert.ok(ap.tank(S0, 97).plan[8] > 50, 'and the tank fills from now');
    poll(true);
    assert.equal(changed, 1);
    assert.equal(ap.runFrom, T0 + 7 * 60_000, 'its own start, not the quarter it is noticed in');
    assert.equal(ap.outlook(S0, 96).slots[0].manual, T0 + 7 * 60_000, 'marked from the press, before the step notes it');
    assert.match(ap.lastChargeSince(T0, Date.now()).title, /reason\.more$/);
    // Autopilot asked an hour ago and the heat pump heated the house first: nobody else asked.
    Object.assign(ap, {ownMore: true, autopilotStartedAt: T0 - 3_600_000});
    assert.equal(ap.outlook(S0, 96).slots[0].manual, undefined);
    assert.match(ap.lastChargeSince(T0, Date.now()).title, /reason\.pump$/);
    Object.assign(ap, {ownMore: false, autopilotStartedAt: -Infinity});
    // The next step has the run, started by the heat pump: until when is still the plan's.
    minute.now = 16;
    const second = entry(step({slot: S0 + 1, now: {...pump}}));
    Object.assign(ap, {last: second, planned: {from: S0 + 1, stored: [0], charges: [{...later, at: (S0 + 1) * SLOT_MS, minutes: 60, reason: 'running'}]},
        lastStart: {at: (S0 + 1) * SLOT_MS, by: 'pump', reason: 'pump', plan: 'unplanned', reserveLitres: 40}});
    assert.equal(ap.outlook(S0, 96).next.minutes, 60);
    // It stops: what is next is a plan from here, with no run under way.
    Object.assign(pump, {litres: 180, top: 48, powerW: 0, more: false});
    poll(false);
    const after = ap.outlook(S0, 96).next;
    assert.ok(!after || (!after.running && after.reason !== 'running'));
    assert.equal(changed, 2);
    assert.equal(writes.length + told.length, 0, 'nothing is written, and heating is not told');
});

test('More hot water from the card shows its run at once, and the old plan again when the heat pump does not start', (t) => {
    const clock = {at: T0 + 7 * 60_000};
    t.mock.method(Date, 'now', () => clock.at);
    const pump = {litres: 60, top: 42, powerW: 0, more: false, largeStopC: 45, stopC: 45};
    const store = new Map<string, any>();
    let changed = 0;
    const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key};
    const ap: any = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {...pump}, tank}), () => {}, {
        solar: () => false, mode: () => 'live', reserveLitres: () => 40, comfort: () => 'balanced', runChanged: () => { changed++; },
        dayType: () => ({type: 'working', log: []}), store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }}} as any);
    const later = {at: T0 + 2 * 3_600_000, minutes: 90, targetC: 45, price: 1, surplusShare: 0, cost: 1, kwh: 1, reason: 'cheap'};
    Object.assign(ap, {model, prices, historyRead: true, last: entry(step({now: {...pump}})), planned: {from: S0, stored: [0], charges: [later]},
        wasCharging: false, morningPlan: {...dailyOf(), charges: [later]}, ownMore: true, autopilotStartedAt: clock.at - 3_600_000});
    const poll = (charging: boolean) => ap.poll({at: clock.at, charging});
    poll(false);
    assert.equal(ap.runState(), undefined);
    const press = () => { pump.more = true; ap.pressed(); };
    press();
    assert.equal(ap.runState(), 'starting');
    const next = ap.outlook(S0, 96).next;
    assert.ok(next.running && next.manual && next.at === clock.at, 'the run from the press');
    assert.match(ap.lastChargeSince(T0, clock.at).title, /reason\.more$/, 'the owner asked, also when Autopilot had before');
    clock.at += 30_000;
    poll(false);
    assert.deepEqual([ap.runState(), changed], ['starting', 1]);
    clock.at += 31_000;
    poll(false);
    assert.deepEqual([ap.runState(), changed], ['waiting', 2], 'it says so after a minute');
    assert.equal(ap.outlook(S0, 96).next.at, later.at, 'with the plan as it was');
    assert.equal(ap.lastChargeSince(T0, clock.at), undefined);
    // It starts after all.
    poll(true);
    assert.deepEqual([ap.runState(), changed], ['heating', 3]);
    assert.ok(ap.outlook(S0, 96).next.manual);
    poll(false);
    assert.deepEqual([ap.runState(), changed], [undefined, 4]);
    // Turned off again before it started: nothing is waited for, and a later one is not this press.
    press();
    clock.at += 61_000;
    pump.more = false;
    poll(false);
    pump.more = true;
    poll(false);
    assert.equal(ap.runState(), undefined);
});

test('the tank view shows an empty tank as 0 L, not a zero read with the top still hot', () => {
    const from = slotOf(Date.now()) - 4;
    const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key};
    const ap: any = new HotwaterAutopilot(homey as any, 'hw', 'file', {} as any, () => ({now: {litres: 90, top: 48}, tank}), () => {},
        {solar: () => false, mode: () => 'live', reserveLitres: () => 40, comfort: () => 'balanced', store: {get: () => undefined}, dayType: () => ({type: 'working', log: [], away: []})} as any);
    Object.assign(ap, {model, historyRead: true, planned: {from: from + 4, stored: [], charges: []}, outlook: () => ({slots: [], next: undefined}),
        history: [{litres: 105, top: 48}, {litres: 0, top: 36}, {litres: 0, top: 48}]
            .map((p, k) => ({...p, t: (from + k) * SLOT_MS, produced: 0, used: 0}))});
    assert.deepEqual(ap.tank(from, 4).read.slice(0, 3), [105, 0, undefined]);
    // After a start, its own readings stand in until Insights is read, and only a full record says what was used.
    const own = (slots: number[]) => slots.map((k) => ({litres: 105 - 20 * k, top: 48, t: (from + k) * SLOT_MS, produced: 0}));
    Object.assign(ap, {historyRead: false, history: [], kept: own([0, 1, 2, 3])});
    const view = ap.tank(from, 4);
    assert.deepEqual([view.complete, view.read[1]], [true, 85]);
    assert.ok(view.drawn.some((l: number) => l > 0));
    // The first step since the start adds to them.
    Object.assign(ap, {history: own([3]), kept: own([0, 1, 2])});
    assert.deepEqual(ap.tank(from, 4).read, [105, 85, 65, 45]);
    const early = slotOf(Date.now()) - 12;
    assert.equal(ap.tank(early, 16).complete, false, 'two hours before them are missing');
    ap.historyRead = true;
    assert.equal(ap.tank(early, 16).complete, true);
});

test('the tank view adds a busy day, and expects no use once the evening is over', (t) => {
    const at = {ms: 0};
    t.mock.method(Date, 'now', () => at.ms);
    const midnight = Date.parse('2026-12-16T00:00:00Z'), from = slotOf(midnight);
    const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key};
    const eveDays = Array.from({length: 10}, (_, k) => ({date: new Date(midnight - (k + 1) * 86_400_000).toISOString().slice(0, 10),
        dayType: 'working' as const, w: 1, hours: Array.from({length: 24}, (_, h) => h === 18 ? k < 3 ? 6 : 2 : 0)}));
    const hours = Array.from({length: 24}, (_, h) => h === 18 ? 3.2 : h === 22 ? 0.4 : 0);
    const profile = {days: 10, hours, p80: hours, daily: 3.6, dailyP80: 6};
    const ap: any = new HotwaterAutopilot(homey as any, 'hw', 'file', {} as any, () => ({now: {litres: 90, top: 48}, tank}), () => {},
        {solar: () => false, mode: () => 'live', reserveLitres: () => 40, comfort: () => 'balanced', store: {get: () => undefined}, dayType: () => ({type: 'working', log: [], away: []})} as any);
    Object.assign(ap, {model: {...model, profiles: {any: profile, working: profile}, eveDays}, historyRead: true, outlook: () => ({slots: [], next: undefined})});
    const view = (hour: number) => {
        at.ms = midnight + hour * 3_600_000;
        ap.planned = {from: slotOf(at.ms), stored: [], charges: []};
        return ap.tank(from, 97);
    };
    const afternoon = view(15);
    assert.ok(afternoon.forecast[18] > 0 && afternoon.forecast[22] > 0);
    assert.ok(afternoon.busy[18] > 0);
    const late = view(21);
    assert.equal(late.forecast[22], 0, 'as the plan has it');
    assert.equal(late.forecast[18], afternoon.forecast[18], 'the hours gone keep theirs');
    assert.equal(late.busy, undefined);
});

test('Away replans at once: the plan and heating\'s view of it change, and nothing is written or logged as a slot', (t) => {
    t.mock.method(Date, 'now', () => T0 + 7 * 60_000); // seven minutes into the slot
    let away = false;
    const told: any[] = [], writes: any[] = [], store = new Map<string, any>();
    const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key};
    const ap: any = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {litres: 120, top: 50}, tank}), () => {}, {
        solar: () => false, mode: () => 'live', reserveLitres: () => 40, reserveSurplus: () => {}, comfort: () => 'balanced',
        dayType: () => ({type: 'working', log: [], away: away ? [{at: Date.now(), on: true}] : []}),
        store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }},
        write: async (...args: any[]) => { writes.push(args); }, replanned: (charges: any) => told.push(charges)} as any);
    Object.assign(ap, {model, prices});
    ap.writeLine = () => assert.fail('a replan is not a slot of its own');
    ap.replan();
    assert.equal(told.length, 0, 'no plan in force: the next step makes the first');
    const home = entry(step({now: {litres: 120, top: 50}}));
    ap.last = home;
    ap.replan();
    assert.ok(told.at(-1).length, 'at home a charge is planned for the morning');
    away = true;
    ap.replan();
    assert.equal(told.length, 2);
    assert.deepEqual(told.at(-1), [], 'nobody home: nothing is heated for the morning');
    assert.ok(ap.planned.stored[95] > 0, 'and no use is expected');
    assert.equal(ap.morningPlan.dayType, 'away', 'the widget\'s plan too');
    assert.equal(ap.last.litres, home.litres, 'the slot keeps its own reading');
    assert.equal(writes.length, 0);
    ap.last = {...home, slot: S0 - 2};
    ap.replan();
    assert.equal(told.length, 2, 'an old plan is not in force');
});

test('Away: no hot water is heated for nobody, and the first evening is ready at the return time', () => {
    const two = new Map([...prices, ...[...prices].map(([k, p]) => [k + 96, p] as const)]);
    // A real trip had a run planned in the last slot of the known prices, every day.
    for (const now of [{litres: 200, top: 52, charge: 45}, {litres: 60, top: 46, charge: 30}]) {
        const e = entry(step({now, dayType: 'away', dayTypeOf: () => 'away'}));
        assert.equal(e.next, undefined, `${now.litres} L is enough for an empty home`);
    }
    for (const comfort of ['comfort', 'balanced', 'save'] as const) for (const litres of [0, 20]) {
        const e = entry(step({now: {litres, top: 40, charge: 39.5}, dayType: 'away', dayTypeOf: () => 'away', ...comfortInputs(comfort, 40)}));
        assert.equal(e.next, undefined, `${comfort}, ${litres} L: nobody needs the minimum`);
    }
    const back = T0 + 42 * 3_600_000; // 18:00 the next day, when the evening's use starts
    for (const litres of [5, 30, 60, 120]) for (const reserveLitres of [0, 40]) for (const charge of [20, 30, 40]) {
        const out = step({prices: two, now: {litres, top: 42, charge}, reserveLitres, dayType: 'away',
            dayTypeOf: (ms) => ms < back ? 'away' : 'working'});
        assert.ok('entry' in out);
        const at = slotOf(back) - S0;
        assert.ok(out.stored[at] >= 6, `${litres} L, BT6 ${charge}: ${out.stored[at].toFixed(1)} kWh when back`);
        // In the cheap night. With the minimum on top this tank cannot hold it until 18:00: then before 16:00.
        for (const c of out.charges.filter((x) => x.reason !== 'reserve' && x.at < back)) {
            assert.ok(new Date(c.at).getUTCHours() < (reserveLitres ? 16 : 6), `${litres} L, BT6 ${charge}, minimum ${reserveLitres}: ${new Date(c.at).toISOString()} ${c.targetC} °C`);
        }
    }
});

test('the replan as Away ends is the ordinary plan, not a rush to be ready in one slot', (t) => {
    const slot = S0 + 76, start = slot * SLOT_MS; // 19:00, expensive, with the evening's use under way
    t.mock.method(Date, 'now', () => start + 60_000);
    const longer = new Map([...prices, ...[...prices].map(([k, p]) => [k + 96, p] as const)]);
    const now = {litres: 60, top: 46, charge: 44, powerW: 0};
    const plan = (away: {at: number; on: boolean}[]) => {
        const homey = {clock: {getTimezone: () => 'UTC'}, __: (key: string) => key};
        const ap: any = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now, tank}), () => {}, {
            solar: () => false, mode: () => 'live', reserveLitres: () => 40, comfort: () => 'save',
            dayType: () => ({type: 'working', log: [{at: T0, type: 'working'}], away}), store: {get: () => undefined}} as any);
        Object.assign(ap, {model, prices: longer});
        const input = ap.input(Date.now(), now, tank);
        const out = hotwaterShadowStep(input);
        assert.ok('entry' in out);
        return {first: input.dayTypeOf(start), charges: out.charges};
    };
    const ended = plan([{at: T0, on: true}, {at: start + 20_000, on: false}]);
    assert.equal(ended.first, 'working', 'the slot under way is as it is now');
    assert.deepEqual(ended.charges, plan([]).charges);
    assert.equal(plan([{at: start + 20_000, on: true}]).first, 'away', 'and the same as Away starts');
});

test('the morning message says when it heats on the day somebody comes home', () => {
    const back = T0 + 18 * 3_600_000;
    const d = dailyOf({now: {litres: 50, top: 46}, dayType: 'away', dayTypeOf: (ms) => ms < back ? 'away' : 'working'});
    assert.ok(d.charges.length);
    const text = (x: DailyPlan) => dailyPlanText(x, translator('en'), hhmm, (v) => `${v} kr`, false);
    assert.doesNotMatch(text(d), /away/);
    assert.match(text(dailyOf({now: {litres: 150, top: 50}, dayType: 'away'})), /away/);
});

test('Away: a tank that cools past 40 °C before the return is heated in time, and known about beforehand', () => {
    const two = new Map([...prices, ...[...prices].map(([k, p]) => [k + 96, p] as const)]);
    const back = T0 + 42 * 3_600_000;
    for (const comfort of ['comfort', 'balanced', 'save'] as const) {
        const at = (top: number, litres: number) => step({prices: two, now: {litres, top, charge: top - 0.5}, dayType: 'away',
            dayTypeOf: (ms) => ms < back ? 'away' : 'working', ...comfortInputs(comfort, 40)});
        // A measured tank: 173 L at 40.1 °C read as plenty, 0 L at 40.0 °C heated at once.
        const before = at(40.1, 173), after = at(40, 0);
        assert.ok('entry' in before && 'entry' in after);
        assert.deepEqual([before.entry.action, after.entry.action], ['wait', 'wait'], comfort);
        for (const out of [before, after]) {
            assert.ok(out.charges.some((c) => c.at < back), `${comfort}: heated before the return`);
            assert.ok(out.stored[slotOf(back) - S0] >= 6, `${comfort}: ready when back`);
        }
        assert.ok(Math.abs(before.next!.at - after.next!.at) <= 3_600_000, `${comfort}: passing 40 °C is no news`);
        assert.equal(before.stored[2], 0, 'the forecast shows the water going cold');
    }
});

test('water used is heat gone from the tank, not a full tank cooling past 40 °C', () => {
    const spec = {litres: 175, inletC: 7.4};
    const used = (a: [number, number, number], b: [number, number, number]) =>
        usedWhileLow({slot: 1, litres: a[2], heat: tankHeat(spec, a[1], a[0])}, 2, b[2], 40, spec, tankHeat(spec, b[1], b[0]));
    // Recorded: BT6, BT7, litres, a slot apart. The water meter stood still in the first three.
    assert.equal(used([39.5, 40.1, 173], [39.5, 40, 0]), false);
    assert.equal(used([32.6, 40.1, 139], [32.6, 40, 0]), false);
    assert.equal(used([30.6, 40.1, 130], [30.5, 40, 0]), false);
    assert.equal(used([39.3, 44.8, 165], [9, 33.1, 0]), true);
    assert.equal(used([37.4, 46.4, 137], [10.8, 45.4, 30]), true);
    assert.equal(used([9.6, 56.4, 131], [6.9, 32.2, 0]), true);
    assert.equal(usedWhileLow({slot: 1, litres: 173}, 2, 0, 40, spec, 6), true, 'the litres decide without the heat before');
});

test('coldAfter: the slots until the hottest water is at 40 °C', () => {
    assert.equal(coldAfter({top: 43, charge: 20}), 40);
    assert.equal(coldAfter({top: 40.1, charge: 39}), 2);
    assert.equal(coldAfter({top: 40, charge: 39}), undefined, 'cold already');
    assert.equal(coldAfter({}), undefined);
    assert.deepStrictEqual(coastLitres(100 * 0.0349, Array(16).fill(0), {base: 0, perKwh: 0, samples: 1}, 4, 10).slice(2), [0, 0]);
});
