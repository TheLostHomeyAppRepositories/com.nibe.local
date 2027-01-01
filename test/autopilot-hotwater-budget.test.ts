/** Hot water plans within the day's start budget, so heating plans around a charge that can run.
 *  29 Nov: the day's three planned starts were used by 15:30; hot water kept planning a start
 *  "now" all evening, the lever refused each, and heating kept pre-heating for a pause that never
 *  came. Now the plan puts the next charge after local midnight, and heating sees that. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hotwaterShadowStep, startsResumeAt} from '../lib/autopilot/hotwater-plan';
import {HotwaterAutopilot, WRITES_KEY} from '../lib/autopilot/hotwater-controller';
import {HotwaterModel, localClock} from '../lib/autopilot/hotwater-learner';
import {MAX_STARTS_PER_DAY} from '../lib/autopilot/hotwater-lever';
import {deliveryFree} from '../lib/autopilot/orchestrator';
import {SLOT_MS, slotOf} from '../lib/autopilot/prices';

const T0 = Date.UTC(2026, 5, 9);
const S0 = slotOf(T0);
const clock = localClock('UTC');
const tank = {litres: 176, inletC: 10};
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const model: HotwaterModel = {
    loss: {base: 0.03, perKwh: 0.01, samples: 50},
    charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50},
    profiles: {any: {days: 30, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10},
        working: {days: 20, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10}},
    away: [], days: 30,
};
// Two days of flat prices, so the plan reaches past midnight.
const prices = new Map(Array.from({length: 192}, (_, k) => [S0 + k, {price: 1.9, spot: 0.6}]));
// 18:00 with a low tank and the evening's draws ahead: the plan wants a charge now.
const slot = S0 + 72;
const evening = {slot, prices, model, tank, clock, now: {litres: 57, top: 50, powerW: 0}, reserveLitres: 40};

test('once the day\'s planned starts are used, starts resume at the next local midnight', () => {
    const at = slot * SLOT_MS;
    assert.equal(startsResumeAt({starts: MAX_STARTS_PER_DAY - 1}, at, clock), undefined);
    assert.equal(startsResumeAt({starts: MAX_STARTS_PER_DAY}, at, clock), T0 + 24 * 3_600_000);
    // A DST night (Stockholm, 25 Oct 2026: 25 h): still local midnight, not 24 h on.
    const sthlm = localClock('Europe/Stockholm');
    const eve = Date.UTC(2026, 9, 24, 20); // 22:00 local, 24 Oct
    const resume = startsResumeAt({starts: MAX_STARTS_PER_DAY}, eve, sthlm)!;
    assert.deepEqual([sthlm(resume).date, sthlm(resume).hour, sthlm(resume).minute], ['2026-10-25', 0, 0]);
});

test('with starts left the evening charge starts now; with none it waits for midnight, and heating sees that', () => {
    const free = hotwaterShadowStep(evening);
    assert.ok('entry' in free);
    assert.equal(free.entry.action, 'start', 'the plan wants a charge now');

    const midnight = T0 + 24 * 3_600_000;
    const capped = hotwaterShadowStep({...evening, noStartBefore: midnight});
    assert.ok('entry' in capped);
    assert.notEqual(capped.entry.action, 'start', 'no planned start while the day\'s starts are used');
    const first = capped.charges[0];
    assert.ok(first && first.at >= midnight, `the next charge is after midnight: ${first && new Date(first.at).toISOString()}`);
    // What heating is told: no hot water pause before midnight.
    const busy = deliveryFree(capped.charges, slot, 192 - 72);
    assert.ok(busy.slice(0, (midnight - slot * SLOT_MS) / SLOT_MS).every((b) => !b), 'heating plans no pause this evening');
});

test('the safety net still starts now when the tank is under its minimum', () => {
    const low = hotwaterShadowStep({...evening, now: {litres: 20, top: 38, powerW: 0}, noStartBefore: T0 + 24 * 3_600_000});
    assert.ok('entry' in low);
    assert.equal(low.entry.action, 'rescue');
});

test('live, the day\'s stored write count sets it; a test run never', () => {
    const make = (mode: string, starts: number) => {
        const logs: string[] = [];
        const store = new Map<string, any>([[WRITES_KEY, {date: '2026-06-09', starts, stops: 0}]]);
        const homey = {__: (k: string) => k, clock: {getTimezone: () => 'UTC'}, setTimeout, clearTimeout};
        const hooks: any = {mode: () => mode, reserveLitres: () => 40, dayType: () => undefined, preheat: () => undefined, solar: () => false, surplus: () => undefined,
            store: {get: (k: string) => store.get(k), set: async () => undefined}};
        const ap = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {}}), (...a: any[]) => logs.push(a.join(' ')), hooks);
        return {ap, logs};
    };
    const at = slot * SLOT_MS;
    const input = (ap: any) => ap.input(at, evening.now, tank);
    assert.equal(input(make('live', MAX_STARTS_PER_DAY).ap).noStartBefore, T0 + 24 * 3_600_000);
    assert.equal(input(make('live', MAX_STARTS_PER_DAY - 1).ap).noStartBefore, undefined);
    assert.equal(input(make('shadow', MAX_STARTS_PER_DAY).ap).noStartBefore, undefined, 'a test run writes nothing, so has no budget');
});
