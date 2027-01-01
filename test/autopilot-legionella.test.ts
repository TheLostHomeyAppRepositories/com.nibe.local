/** Legionella: which planned run goes on to the temperature, the run of its own, and the safety net. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ALLOWANCE_KWH, EXTEND_AFTER_MS, EXTEND_HOURS, LOOKAHEAD_MS, MAX_TRIES, OVERDUE_MS, RETRY_MS, RUN_MS, WINDOW_SLOTS, dueAt, extraCost, legionellaStep, noteDays, noteTop, overdue,
    pickWindow, raises, readSetting, reachedC, validSetting}
    from '../lib/autopilot/legionella';
import {LEGIONELLA_DATES_KEY, CHARGE_KEY, HotwaterAutopilot, HotwaterHooks, LEGIONELLA_STATE_KEY, WRITES_KEY} from '../lib/autopilot/hotwater-controller';
import {MAX_C} from '../lib/autopilot/hotwater-plan';
import {localClock} from '../lib/autopilot/hotwater-learner';
import {SLOT_MS} from '../lib/autopilot/prices';
import {MAX_RESCUE_STARTS_PER_DAY, MAX_STOP_WRITES_PER_DAY} from '../lib/autopilot/hotwater-lever';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 20); // a midnight, UTC
/** Prices for two days from T0: 1.0 everywhere, 0.2 from 02:00 to 04:00 on the second day. */
const prices = new Map(Array.from({length: 192}, (_, k) => [T0 + k * SLOT_MS, k >= 104 && k < 112 ? 0.2 : 1.0]));

test('a top at the target, within half a degree, marks it reached and ends a fallback', () => {
    const state = {since: T0 - 20 * DAY, fallbackAt: T0 - DAY};
    assert.equal(noteTop(state, 60, T0, 65, 14), state, 'too cool: unchanged');
    assert.equal(noteTop(state, undefined, T0, 65, 14), state);
    assert.deepEqual(noteTop(state, 64.5, T0, 65, 14), {since: T0 - 20 * DAY, lastReachedAt: T0, wasDueAt: T0});
});

test('due an interval after it was last reached, or after the takeover', () => {
    assert.equal(dueAt({since: T0}, 14), T0 + 14 * DAY);
    assert.equal(dueAt({since: T0, lastReachedAt: T0 + 3 * DAY}, 7), T0 + 10 * DAY);
});

test('an early one leaves the next interval longer, so they average the choice, within a week more and half of it', () => {
    let state: any = noteTop({since: T0 - DAY}, 65, T0, 65, 14);
    assert.equal(dueAt(state, 14), T0 + 14 * DAY, 'the first counts from the first time there');
    state = noteTop(state, 65, T0 + 10 * DAY, 65, 14);
    assert.equal(dueAt(state, 14), T0 + 28 * DAY, 'four days early: 18 to the next');
    state = noteTop(state, 65, T0 + 10 * DAY + 3 * HOUR, 65, 14);
    assert.equal(dueAt(state, 14), T0 + 28 * DAY, 'still hot from the same heating');
    state = noteTop(state, 65, T0 + 15 * DAY, 65, 14);
    assert.equal(dueAt(state, 14), T0 + 36 * DAY, 'at most a week longer');
    const late = noteTop({since: T0, lastReachedAt: T0, wasDueAt: T0}, 65, T0 + 30 * DAY, 65, 14);
    assert.equal(dueAt(late, 14), T0 + 37 * DAY, 'after a late one, at least half');
});

test('the run takes the cheapest two hours that end by when it is due, and nothing outside 48 h', () => {
    const due = T0 + 2 * DAY;
    const w = pickWindow(prices, T0 + 6 * HOUR, due)!;
    assert.deepEqual({...w, price: Math.round(w.price * 100) / 100}, {start: T0 + DAY + 2 * HOUR, end: T0 + DAY + 4 * HOUR, price: 0.2});
    assert.equal(w.end - w.start, WINDOW_SLOTS * SLOT_MS);
    assert.equal(pickWindow(prices, due - LOOKAHEAD_MS - SLOT_MS, due), undefined, 'more than 48 h before it is due');
    const tight = pickWindow(prices, T0 + 6 * HOUR, T0 + DAY + 3 * HOUR)!;
    assert.ok(tight.end <= T0 + DAY + 3 * HOUR, 'never past when it is due');
    assert.equal(pickWindow(prices, T0 + DAY + 5 * HOUR, T0 + DAY + 6 * HOUR), undefined, 'no two hours left before it is due');
    assert.equal(pickWindow(new Map([[T0, 1]]), T0, T0 + DAY), undefined, 'unknown prices are no window');
});

test('a day past due and not reached: the pump\'s own boost comes back, once', () => {
    const state = {since: T0 - 14 * DAY};
    assert.equal(overdue(state, T0 + OVERDUE_MS, 14), false);
    assert.equal(overdue(state, T0 + OVERDUE_MS + 1, 14), true);
    assert.equal(overdue({...state, fallbackAt: T0 + OVERDUE_MS + 1}, T0 + 2 * DAY, 14), false, 'said once');
    const step = (s: any, now: number) => legionellaStep({state: s, now, slotStart: now, intervalDays: 14, targetC: 65, topC: 50, busy: false, prices});
    assert.deepEqual(step(state, T0 + 2 * DAY), {action: 'fallback'});
    assert.deepEqual(step({...state, fallbackAt: T0 + 2 * DAY}, T0 + 2 * DAY + HOUR), {action: 'wait', why: 'fallback'}, 'no runs until reached');
});

test('the setting: 65 °C every 14 days until the owner chooses', () => {
    assert.deepEqual(readSetting(undefined), {c: 65, days: 14});
    assert.deepEqual(validSetting({c: 70, days: 28}), {c: 70, days: 28});
    assert.deepEqual(validSetting({c: 60}), {c: 60, days: 14}, 'stored before the days were a choice');
    assert.equal(validSetting({c: 71, days: 14}), undefined);
    assert.equal(validSetting({c: 60, days: 90}), undefined);
});

test('the extra cost: heat now at this price, less what it saves the next run', () => {
    const o = {fromC: 45, targetC: 60, ceilingC: 57, kwhPerK: 0.2, cop: 2, price: 1};
    // 12 K at COP 1.76 and 3 K of immersion heater, against 15 K × 0.85 the next run need not make.
    assert.ok(Math.abs(extraCost(o) - (2.4 / 1.76 + 0.6 - 1.275)) < 1e-9);
    assert.ok(extraCost({...o, nextPrice: 2}) < 0, 'a much more expensive next run: it saves');
    assert.ok(extraCost({...o, targetC: 65}) > extraCost(o), 'hotter costs more');
    assert.equal(extraCost({...o, fromC: 60}), 0);
});

test('a planned run goes hotter when that is cheap for the time gone, and the last one before it is due always', () => {
    const state = {since: T0}, due = T0 + 14 * DAY, later = due + DAY;
    const ask = (day: number, extra: number, nextAt?: number, s: any = state) =>
        raises({state: s, now: T0 + day * DAY, days: 14, extra, meanPrice: 2, nextAt: nextAt ?? T0 + (day + 1) * DAY});
    assert.equal(ask(0, 0.01), undefined, 'just reached');
    assert.equal(ask(6, -0.1), undefined, 'the first half: not even one that saves');
    assert.equal(ask(8, -0.1), 'cheap');
    assert.equal(ask(7, 0.25 * ALLOWANCE_KWH * 2 - 0.01), 'cheap', 'half way: a quarter of the allowance');
    assert.equal(ask(7, 0.25 * ALLOWANCE_KWH * 2 + 0.01), undefined);
    assert.equal(ask(12, 99, later), 'due', 'no planned run left before it is due');
    assert.equal(raises({state, now: due - DAY, days: 14, extra: 99, meanPrice: 2}), 'due', 'none known, and due within a day');
    assert.equal(raises({state, now: due - 5 * DAY, days: 14, extra: 99, meanPrice: 2}), undefined);
});

test('a run that fell short is tried again at a later planned run, a few times at most', () => {
    const now = T0 + 10 * DAY, ask = (s: any) => raises({state: {since: T0, ...s}, now, days: 14, extra: -1, meanPrice: 1, nextAt: now + DAY});
    assert.equal(ask({runAt: now - HOUR, tries: 1}), undefined, 'just tried');
    assert.equal(ask({runAt: now - RETRY_MS, tries: 1}), 'cheap');
    assert.equal(ask({runAt: now - RETRY_MS, tries: MAX_TRIES}), undefined);
    assert.equal(ask({runAt: now - RETRY_MS, tries: MAX_TRIES, lastReachedAt: now - RETRY_MS + HOUR - 8 * DAY}), undefined);
    assert.equal(ask({fallbackAt: now - DAY}), undefined, "the pump's own boost is on");
});

test('a shorter interval gives Autopilot a day before the safety net, though it is long past due', async () => {
    const chosen = noteDays({since: T0 - 20 * DAY}, 14, T0);
    assert.equal(overdue(chosen, T0 + HOUR, 14), false);
    assert.equal(overdue(chosen, T0 + OVERDUE_MS + 1, 14), true);
    assert.equal(noteDays(chosen, 14, T0 + HOUR), chosen, 'the same interval keeps its time');
    assert.equal(raises({state: chosen, now: T0 + HOUR, days: 14, extra: 99, meanPrice: 1, nextAt: T0 + DAY}), 'due', 'the next planned run goes there');
    const f = autopilot({since: T0 - 20 * DAY});
    await f.run(T0 + DAY);
    assert.deepEqual([f.writes, f.notes], [[], []]);
});

test('the safety net waits for a run still going on the due date', () => {
    const due = T0 + 14 * DAY, state = {since: T0, runAt: due - HOUR, tries: 1};
    assert.equal(overdue(state, due + HOUR, 14), false);
    assert.equal(overdue(state, due - HOUR + RUN_MS + 1, 14), true);
});

// ---- The run, through HotwaterAutopilot ----

test('a run of its own that fell short is not repeated at once, and the safety net follows once due', () => {
    const state = {since: T0 + 2 * DAY - 14 * DAY, runAt: T0 + DAY + 2 * HOUR};
    const step = (s: any, now: number) => legionellaStep({state: s, now, slotStart: now, intervalDays: 14, targetC: 65, topC: 58, busy: false, prices});
    assert.deepEqual(step(state, T0 + DAY + 8 * HOUR), {action: 'wait', why: 'ran'});
    assert.equal(overdue(state, T0 + 2 * DAY, 14), false);
    assert.deepEqual(step(state, T0 + 2 * DAY + SLOT_MS), {action: 'fallback'}, 'due, the run fell short: no extra day');
    const reached = noteTop(state, 65, T0 + DAY + 4 * HOUR, 65, 14);
    assert.equal(overdue(reached, T0 + 2 * DAY + SLOT_MS, 14), false, 'a top that got there starts a new interval');
});

test('the safety net ends at the heat pump\'s own boost temperature when that is lower than the target', () => {
    const fallback = {since: T0 - 20 * DAY, fallbackAt: T0 - DAY};
    assert.equal(reachedC(fallback, 65, 55), 54.5);
    assert.equal(reachedC({since: T0}, 65, 55), 64.5, 'outside the safety net the target counts');
    assert.equal(noteTop(fallback, 55, T0, 65, 14, 55).fallbackAt, undefined, 'a 55 °C periodic boost ends it');
    assert.equal(noteTop(fallback, 55, T0, 65, 14), fallback, 'without the pump\'s value, the target');
});

function autopilot(state: any, facts: any = {}) {
    const store = new Map<string, any>([[LEGIONELLA_STATE_KEY, state]]);
    const writes: [string, any][] = [];
    const notes: string[] = [];
    const charged: string[] = [];
    const reasons: [string, number | undefined][] = [];
    const warnings: (string | undefined)[] = [];
    let fail: string | undefined;
    const homey = {__: (key: string, tokens?: any) => tokens?.why ? `${key}: ${tokens.why}` : key, clock: {getTimezone: () => 'UTC'}, setTimeout, clearTimeout,
        notifications: {createNotification: async (n: any) => { notes.push(n.excerpt); }}};
    const hooks: HotwaterHooks = {
        mode: () => 'live', reserveLitres: () => 40, solar: () => false, surplus: () => undefined, reserveSurplus() {},
        dayType: () => undefined, household: () => undefined, track() {}, warn(text) { warnings.push(text); }, charged(tokens) { charged.push(tokens.reason); },
        pumpFacts: async () => ({top: 50, largeStopC: 55, demandMode: 0, allowed: true, spaHotwater: false, ...facts}),
        write: async (what, value) => { if (fail === what) throw new Error('refused'); writes.push([what, value]); },
        store: {get: (key) => store.get(key), set: async (key, value) => { store.set(key, value); }},
        legionella: () => ({targetC: 65, intervalDays: 14}),
        periodicBoost: async (on) => { writes.push(['periodic', on]); },
        starting: (why, forMs) => { reasons.push([why, forMs]); },
    };
    const ap = new HotwaterAutopilot(homey, 'hw', 'file', {} as any, () => ({now: {}}), () => {}, hooks);
    (ap as any).prices = new Map([...prices].map(([ms, price]) => [ms / SLOT_MS, {slot: ms / SLOT_MS, price}]));
    const run = (at: number, top = 50) => (ap as any).watchLegionella({slot: at / SLOT_MS, prices: new Map(), tank: {litres: 176, inletC: 10},
        clock: localClock('UTC'), now: {litres: 120, top, powerW: 0}, reserveLitres: 40}, at);
    return {ap, store, writes, notes, warnings, charged, reasons, run, failOn: (what?: string) => { fail = what; }};
}

test('with no run planned, one of its own starts at the cheapest slot: 62 to 65 °C, uncapped by the ceiling, then More hot water', async () => {
    const f = autopilot({since: T0 + 2 * DAY - 14 * DAY});
    await f.run(T0 + DAY + HOUR);
    assert.deepEqual(f.writes, [], 'not yet: the cheap hours start at 02:00');
    await f.run(T0 + DAY + 2 * HOUR);
    assert.ok(MAX_C < 65, 'the compressor ceiling caps normal plans below it');
    assert.deepEqual(f.writes, [['stop', 65], ['more', true]]);
    assert.deepEqual(f.store.get(CHARGE_KEY), {at: T0 + DAY + 2 * HOUR, targetC: 65, minutes: 120, legionella: true});
    assert.deepEqual(f.store.get(WRITES_KEY), {date: '2026-11-21', starts: 1, stops: 1}, 'one start and one stop write of the day');
    assert.equal(f.store.get(LEGIONELLA_STATE_KEY).runAt, T0 + DAY + 2 * HOUR, 'the run is kept');
    assert.equal(f.store.get(LEGIONELLA_STATE_KEY).tries, 1);
    assert.deepEqual(f.store.get(LEGIONELLA_DATES_KEY), ['2026-11-21'], 'its day, for the savings comparison');
    await f.run(T0 + DAY + 2 * HOUR + SLOT_MS);
    assert.equal(f.writes.length, 2, 'once');
});

test('a run whose write fails holds nothing back: the charge record is cleared and no run is counted', async () => {
    const f = autopilot({since: T0 + 2 * DAY - 14 * DAY});
    f.failOn('more');
    await assert.rejects(f.run(T0 + DAY + 2 * HOUR), /refused/);
    assert.equal(f.store.get(CHARGE_KEY), null);
    assert.equal(f.store.get(LEGIONELLA_STATE_KEY).runAt, undefined);
});

test('no run when the target was reached within the interval, or the tank is there now', async () => {
    const reached = autopilot({since: T0 - 30 * DAY, lastReachedAt: T0 - 2 * DAY});
    await reached.run(T0 + DAY + 2 * HOUR);
    assert.deepEqual(reached.writes, []);
    const hot = autopilot({since: T0 + 2 * DAY - 14 * DAY});
    await hot.run(T0 + DAY + 2 * HOUR, 64.6);
    assert.deepEqual(hot.writes, []);
});

test('overdue live: the periodic boost goes back on and the owner is told on the timeline', async () => {
    const f = autopilot({since: T0 - 16 * DAY, days: 14, daysAt: T0 - 16 * DAY});
    await f.run(T0 + DAY);
    assert.deepEqual(f.writes, [['periodic', true]]);
    assert.equal(f.store.get(LEGIONELLA_STATE_KEY).fallbackAt, T0 + DAY);
    assert.deepEqual(f.store.get(LEGIONELLA_DATES_KEY), ['2026-11-21'], 'the boost\'s day is left out of the savings comparison');
    assert.deepEqual(f.notes, ['autopilot.hotwater_legionella.overdue']);
    f.ap.noteTop(65, T0 + DAY + HOUR);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.writes, [['periodic', true], ['periodic', false]], 'a charge got there: the boost goes off again');
    assert.equal(f.store.get(LEGIONELLA_STATE_KEY).fallbackAt, undefined);
});

test('a rescue refused after a refused planned run is still counted and told, and its warning goes at midnight', async () => {
    const f = autopilot(undefined);
    const date = '2026-11-21';
    await f.store.set(WRITES_KEY, {date, starts: MAX_RESCUE_STARTS_PER_DAY, stops: MAX_STOP_WRITES_PER_DAY});
    const charge = (reason: string, rescue: boolean) =>
        (f.ap as any).startCharge({at: T0, by: 'autopilot', reason, targetC: 55, minutes: 60}, date, rescue);
    // Hold the wording constant. Only the policy's rescue qualification changes.
    await charge('cheap', false);
    await charge('cheap', true);
    assert.equal((f.ap as any).day?.refusedRescues, 1, 'counted although the planned run was refused for the cap first');
    assert.equal(f.warnings[f.warnings.length - 1], 'autopilot.hotwater_charge.blocked.rescue_limit');
    assert.deepEqual(f.writes, [], 'nothing written');
    (f.ap as any).showBlocked(undefined, '2026-11-22');
    assert.equal(f.warnings[f.warnings.length - 1], undefined, 'cleared');
});

/** The run asked for at 02:00, then a slot's `watchStarts` with the tank heating or not. */
async function asked() {
    const f = autopilot({since: T0 + 2 * DAY - 14 * DAY});
    const at = T0 + DAY + 2 * HOUR;
    const ap = f.ap as any;
    const slot = (t: number, heating: boolean, more: boolean | undefined = true) => {
        if (heating) ap.ran.add(t / SLOT_MS - 1); // the polls saw it begin in the slot before
        return ap.watchStarts({slot: t / SLOT_MS, prices: new Map(), tank: {litres: 176, inletC: 10}, clock: localClock('UTC'),
            now: {litres: 60, top: 44, powerW: heating ? 2000 : 0, more, stopC: 48, largeStopC: 65}, reserveLitres: 40}, t);
    };
    await f.run(at);
    await slot(at, false, false); // read before the write
    return {...f, ap, at, slot};
}
const LATE = 'autopilot.hotwater_charge.started_reason: autopilot.hotwater_charge.detail.legionella_late';

test('a legionella run the heat pump begins hours later is still the legionella run, recorded and told once', async () => {
    const f = await asked();
    assert.deepEqual(f.reasons, [['autopilot.hotwater_charge.started_reason: autopilot.hotwater_charge.detail.legionella', SLOT_MS + 60_000]]);
    for (let t = f.at + SLOT_MS; t < f.at + 3 * HOUR; t += SLOT_MS) await f.slot(t, false);
    assert.deepEqual(f.reasons[f.reasons.length - 1], [LATE, SLOT_MS + 60_000], 'the reason waits for the switch');
    await f.slot(f.at + 3 * HOUR, true);
    assert.equal(f.ap.events.length, 1);
    const e = f.ap.events[0];
    assert.deepEqual([e.by, e.reason, e.at, e.late, e.price], ['autopilot', 'legionella', f.at + 3 * HOUR - SLOT_MS, true, undefined]);
    assert.equal(f.ap.lastStart, e);
    assert.equal(f.charged.length, 1, 'the Flow heard it once');
    assert.equal(f.notes.length, 1, 'so did the timeline');
    // A pause for heating: the same run, with the time it began.
    await f.slot(f.at + 3.5 * HOUR, false);
    await f.slot(f.at + 4 * HOUR, true);
    assert.equal(f.ap.events.length, 1);
    assert.equal(f.ap.events[0].at, f.at + 3 * HOUR - SLOT_MS);
});

test('a legionella run that began on time keeps its time through a pause', async () => {
    const f = await asked();
    f.ap.ran.add(f.at / SLOT_MS);
    await f.slot(f.at + SLOT_MS, true);
    await f.slot(f.at + 2 * SLOT_MS, false);
    await f.slot(f.at + HOUR, true);
    assert.deepEqual(f.ap.events.map((e: any) => [e.reason, e.at, e.late]), [['legionella', f.at, undefined]]);
});

test('a start after the run\'s More hot water went off, or after its longest time, is the heat pump\'s own', async () => {
    for (const [off, start] of [[HOUR, 2 * HOUR], [undefined, RUN_MS]]) {
        const f = await asked();
        await f.slot(f.at + (off ?? HOUR), false, off === undefined);
        await f.slot(f.at + start!, true);
        assert.deepEqual(f.ap.events.map((e: any) => e.reason), ['legionella', 'pump']);
    }
});

test('after a restart the run still knows its start', async () => {
    const f = await asked();
    const g = autopilot(undefined);
    for (const [key, value] of f.store) g.store.set(key, structuredClone(value));
    const ap = g.ap as any;
    ap.legionellaRunAt = f.store.get(CHARGE_KEY).at; // start() restores it, and the events, from the store
    ap.autopilotStartedAt = ap.legionellaRunAt;
    ap.events = structuredClone(f.ap.events);
    ap.lastStart = ap.events[0];
    assert.equal(ap.wasCharging, undefined, 'it began while the app was down');
    ap.ran.add((f.at + 3 * HOUR) / SLOT_MS - 1);
    await ap.watchStarts({now: {litres: 60, top: 44, powerW: 2000, more: true}, reserveLitres: 40}, f.at + 3 * HOUR);
    assert.deepEqual(ap.events.map((e: any) => [e.reason, e.late]), [['legionella', true]]);
});

test('a failed write leaves the overdue run to the next slot, so the owner is still told', async () => {
    const f = autopilot({since: T0 - 16 * DAY, days: 14, daysAt: T0 - 16 * DAY});
    const store = (f.ap as any).hooks.store, set = store.set;
    store.set = async (key: string, value: any) => { if (key === LEGIONELLA_DATES_KEY) throw new Error('full'); return set(key, value); };
    await assert.rejects(f.run(T0 + DAY), /full/);
    assert.deepEqual(f.notes, []);
    store.set = set;
    await f.run(T0 + DAY + SLOT_MS);
    assert.deepEqual(f.notes, ['autopilot.hotwater_legionella.overdue']);
});

/** A planned run to 48 °C at `at`, through the raise and the start. */
function planned(state: any, over: any = {}) {
    const f = autopilot(state), ap = f.ap as any;
    const at = T0 + 10 * HOUR;
    const input = {slot: at / SLOT_MS, prices: new Map(), tank: {litres: 176, inletC: 10}, clock: localClock('UTC'), maxC: 57,
        now: {litres: 60, top: 40, powerW: 0}, reserveLitres: 40,
        model: {charge: {kw: 2, heatPerHour: 4, fullHeatPerHour: 4, cop: 2, copPerK: 0, atTop: 45}}};
    const event = {at, by: 'autopilot', reason: 'cheap', targetC: 48, minutes: 45, price: 0.5, meanPrice: 1, plan: 'as_planned', reserveLitres: 40};
    const raised = () => ap.raiseForLegionella(input, {event, next: {at: at + DAY, price: 2, surplusShare: 0}, ...over}, at);
    return {...f, ap, at, event, raised, start: async () => ap.startCharge(raised(), '2026-11-20', false)};
}

test('a cheap planned run before an expensive one goes on to the legionella temperature, as an ordinary 2 h run', async () => {
    const f = planned({since: T0 - 8 * DAY});
    await f.start();
    assert.deepEqual(f.writes, [['stop', 65], ['more', true]]);
    const kept = f.store.get(CHARGE_KEY);
    assert.deepEqual([kept.targetC, kept.legionella], [65, true]);
    assert.ok(kept.minutes > 45, 'longer than the run it was');
    assert.deepEqual([f.store.get(LEGIONELLA_STATE_KEY).runAt, f.store.get(LEGIONELLA_STATE_KEY).tries], [f.at, 1]);
    assert.deepEqual(f.ap.events.map((e: any) => [e.reason, e.plan]), [['legionella', 'as_planned']]);
    // A second one short of the temperature counts as the second try.
    await f.ap.legionellaBegan(f.at + DAY, '2026-11-21');
    assert.equal(f.store.get(LEGIONELLA_STATE_KEY).tries, 2);
});

test('a planned run stays as planned when hotter costs too much, or the day has no stop write left', async () => {
    const f = planned({since: T0 - 8 * DAY}, {next: {at: T0 + 34 * HOUR, price: 0.5, surplusShare: 0}});
    assert.equal(f.raised(), f.event);
    const g = planned({since: T0 - 8 * DAY});
    await g.store.set(WRITES_KEY, {date: '2026-11-20', starts: 1, stops: MAX_STOP_WRITES_PER_DAY});
    assert.equal(g.raised(), g.event);
});

test('a planned run before it is due keeps the run of its own away', async () => {
    const f = autopilot({since: T0 + 2 * DAY - 14 * DAY}), at = T0 + DAY + 2 * HOUR;
    (f.ap as any).planned = {from: 0, stored: [], charges: [{at: at + 5 * HOUR}]};
    await f.run(at);
    assert.deepEqual(f.writes, []);
    (f.ap as any).planned = {from: 0, stored: [], charges: [{at: T0 + 2 * DAY + HOUR}]};
    await f.run(at);
    assert.deepEqual(f.writes, [['stop', 65], ['more', true]], 'the next one is after it is due');
});

test('a run still heating as its 2 h end gets more, once, and More hot water goes off when it got there', async () => {
    const f = await asked();
    const watch = (after: number, top: number, powerW: number, more = true) => f.ap.watchLegionellaRun({top, powerW, more}, f.at + after);
    f.writes.length = 0;
    await watch(EXTEND_AFTER_MS - SLOT_MS, 58, 2000);
    assert.deepEqual(f.writes, []);
    await watch(EXTEND_AFTER_MS, 58, 2000);
    await watch(EXTEND_AFTER_MS + SLOT_MS, 59, 6000);
    assert.deepEqual(f.writes, [['boost', EXTEND_HOURS]]);
    assert.equal(f.store.get(CHARGE_KEY).more, true, 'a restart does not ask again');
    await watch(3 * HOUR, 65, 6000);
    assert.equal(f.writes.length, 1, 'still heating');
    await watch(3 * HOUR + SLOT_MS, 65, 0);
    assert.deepEqual(f.writes[1], ['more', false]);
    await watch(3 * HOUR + 2 * SLOT_MS, 65, 0, false);
    assert.equal(f.writes.length, 2);
});

test('a run that got there within its 2 h is left to end by itself', async () => {
    const f = await asked();
    f.writes.length = 0;
    await f.ap.watchLegionellaRun({top: 65, powerW: 0, more: true}, f.at + EXTEND_AFTER_MS);
    assert.deepEqual(f.writes, []);
});
