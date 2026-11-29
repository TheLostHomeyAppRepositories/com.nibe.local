/** One hot water start at a time, and never a silent one: a step that hangs fails by name and
 *  releases the guard, and a due start held back says why. 29 Nov: a start that never finished
 *  held every later start (rescues too) back for hours, with nothing in the log. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HotwaterAutopilot, HotwaterHooks, LEGIONELLA_STATE_KEY, START_HOLD_MS, START_STEP_MS} from '../lib/autopilot/hotwater-shadow';
import {HotwaterModel, localClock} from '../lib/autopilot/hotwater-learner';
import {slotOf} from '../lib/autopilot/prices';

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
const prices = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: 1.9, spot: 0.6}]));
// Surplus right now with room in the tank: the plan starts a charge (as in autopilot-hotwater-live).
const slot = S0 + 48;
const input = {slot, prices, model, tank, clock, now: {litres: 90, top: 46, powerW: 0}, surplus: new Map([[slot, 3], [slot + 1, 3]]), reserveLitres: 40};

const FACTS = {top: 46, largeStopC: 55, demandMode: 0, allowed: true, spaHotwater: false};

function autopilot(pumpFacts: () => Promise<any>, write?: (what: string, value: any) => Promise<void>, extra: Record<string, any> = {}) {
    const logs: string[] = [];
    const writes: [string, any][] = [];
    let hold: (() => void) | undefined;
    // The step timeout fires at once; every other timer as asked.
    const homey = {__: (key: string) => key, clock: {getTimezone: () => 'UTC'},
        setTimeout: (fn: () => void, ms: number) => {
            if (ms === START_HOLD_MS) { hold = fn; return 0; }
            return setTimeout(fn, ms === START_STEP_MS ? 0 : ms);
        },
        clearTimeout: (t: any) => { if (t) clearTimeout(t); },
        notifications: {createNotification: async () => undefined}};
    const store = new Map<string, any>();
    const hooks = {
        mode: () => 'live', reserveLitres: () => 40, solar: () => false, surplus: () => undefined, reserveSurplus() {},
        dayType: () => undefined, household: () => undefined, track() {}, warn() {}, status() {}, charged() {},
        pumpFacts, write: write ?? (async (what: string, value: any) => { writes.push([what, value]); }), ...extra,
        store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }},
    } as unknown as HotwaterHooks;
    const ap = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {}}), (...a: any[]) => logs.push(a.join(' ')), hooks);
    const watch = (at = slot * 15 * 60_000) => (ap as any).watchStarts(input, at);
    return {ap, logs, writes, watch, store, hold: () => hold?.()};
}

test('a pump read that never answers fails by name and frees the next start', async () => {
    let answer = false;
    const f = autopilot(() => answer ? Promise.resolve({top: 46, largeStopC: 55, demandMode: 0, allowed: true, spaHotwater: false}) : new Promise(() => {}));
    await assert.rejects(f.watch(), /reading the heat pump: no answer in 60 s/);
    assert.equal((f.ap as any).starting, false, 'the guard is released');
    answer = true;
    await f.watch();
    assert.deepEqual(f.writes.map(([w]) => w), ['stop', 'more'], 'the next slot starts the charge');
});

test('a due start held back by one under way says so, once', async () => {
    const f = autopilot(() => new Promise(() => {}));
    (f.ap as any).startingSince = Date.UTC(2026, 5, 9, 11, 40);
    (f.ap as any).startStep = 'writing More hot water';
    await f.watch();
    await f.watch();
    const held = f.logs.filter((l) => l.includes('held back'));
    assert.equal(held.length, 1, held.join('\n'));
    assert.match(held[0], /planned charge held back: a start is under way since .* \(writing More hot water\)/);
    assert.deepEqual(f.writes, [], 'nothing written while one is under way');
});

test('a write that times out holds the next start until it lands, then starts may go on', async () => {
    let land: (() => void) | undefined;
    const writes: string[] = [];
    const f = autopilot(async () => FACTS, (what) => {
        writes.push(what);
        return what === 'more' && writes.filter((w) => w === 'more').length === 1 ? new Promise((resolve) => { land = () => resolve(); }) : Promise.resolve();
    });
    await assert.rejects(f.watch(), /writing More hot water: no answer in 60 s/);
    assert.equal((f.ap as any).starting, true, 'still held: the write may land');
    await f.watch();
    assert.deepEqual(writes, ['stop', 'more'], 'no second start while the first write is out');
    assert.ok(f.logs.some((l) => /held back: a start is under way .*\(writing More hot water\)/.test(l)));
    land!();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal((f.ap as any).starting, false);
    assert.ok(f.logs.some((l) => /late step \(writing More hot water\) answered/.test(l)));
});

test('a late step that never settles is let go after the hold, with a log line', async () => {
    const f = autopilot(async () => FACTS, (what) => what === 'more' ? new Promise(() => {}) : Promise.resolve());
    await assert.rejects(f.watch());
    assert.equal((f.ap as any).starting, true);
    f.hold();
    assert.equal((f.ap as any).starting, false);
    assert.ok(f.logs.some((l) => /gave no answer in 10 min/.test(l)));
});

test('the legionella run is bounded the same way', async () => {
    const T = Date.UTC(2026, 10, 20);
    const prices = new Map(Array.from({length: 192}, (_, k) => [T + k * 15 * 60_000, k >= 104 && k < 112 ? 0.2 : 1.0]));
    const f = autopilot(() => new Promise(() => {}), undefined, {
        legionella: () => ({targetC: 65, intervalDays: 14}), periodicBoost: async () => undefined,
    });
    f.store.set(LEGIONELLA_STATE_KEY, {since: T + 2 * 24 * 3_600_000 - 14 * 24 * 3_600_000});
    (f.ap as any).prices = new Map([...prices].map(([ms, price]) => [ms / (15 * 60_000), {slot: ms / (15 * 60_000), price}]));
    const at = T + 24 * 3_600_000 + 2 * 3_600_000;
    const run = () => (f.ap as any).watchLegionella({slot: at / (15 * 60_000), prices: new Map(), tank, clock, now: {litres: 120, top: 50, powerW: 0}, reserveLitres: 40}, at);
    await assert.rejects(run(), /reading the heat pump: no answer in 60 s/);
    assert.equal((f.ap as any).starting, false, 'a read that never answered wrote nothing: released at once');
});
