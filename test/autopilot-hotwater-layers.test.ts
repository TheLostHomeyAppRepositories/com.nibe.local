/** The hot water planner: hot water over cold (hotwater-layers.ts). */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CARE, heldTop, layerLitres, layerPlan, layersOf, lowerC} from '../lib/autopilot/hotwater-layers';
import {ChargeEvent, ShadowStepInput, chargeDecision, hotwaterShadowStep, layerInputs} from '../lib/autopilot/hotwater-plan';
import {chargeText} from '../lib/autopilot/hotwater-texts';
import {HotwaterAutopilot} from '../lib/autopilot/hotwater-controller';
import {HotwaterModel, KWH_PER_LITRE, localClock} from '../lib/autopilot/hotwater-learner';
import {SLOT_MS, slotOf} from '../lib/autopilot/prices';
import {decisionSnapshot, restoreSnapshot} from '../lib/autopilot/hotwater-snapshot';

const tank = {litres: 175, inletC: 10};
const charge = {heatPerHour: 6, cop: 2.9, copPerK: 0, atTop: 48, samples: 50, kw: 2};
const H = 3_600_000;

test('the layers follow the two sensors', () => {
    assert.deepEqual(layersOf(tank, 50, 50), {hot: 175, hotC: 50, coldC: 50}, 'warm all through');
    assert.equal(layersOf(tank, 50, undefined), undefined, 'one sensor is not enough');
    const cold = layersOf(tank, 50, 12, 50)!, falling = layersOf(tank, 42, 12, 50)!, out = layersOf(tank, 25, 12, 50)!;
    assert.ok(cold.hot > 60 && cold.hot < 109, `lower sensor cold: ${cold.hot} L hot`);
    assert.ok(falling.hot < cold.hot && out.hot < falling.hot, 'a falling top: the hot water is running out');
    assert.ok(layerLitres(tank, cold) > cold.hot, 'at 50 °C it mixes to more at 40 °C');
    for (let top = 15; top <= 60; top++) for (let low = 10; low <= top; low++) {
        const w = layersOf(tank, top, low, 50)!;
        assert.ok(w.hot >= 0 && w.hot <= 175 && w.hotC >= w.coldC, `${top}/${low}: ${JSON.stringify(w)}`);
    }
});

test('the held top cools as standing water and starts again after a run', () => {
    const p = (h: number, top: number, produced: number) => ({t: h * H, litres: 100, top, produced});
    assert.equal(heldTop([]), undefined);
    assert.ok(Math.abs(heldTop([p(0, 50, 10), p(10, 40, 10)])! - 46) < 1e-9, 'a draw does not lower it');
    assert.equal(heldTop([p(0, 55, 10), p(1, 46, 13)]), 46, 'a run does');
    const idle = Array.from({length: 17}, (_, h) => p(h, 50 - 0.4 * h, 10));
    assert.equal(layersOf(tank, 50 - 0.4 * 16, 12, heldTop(idle))!.hot, layersOf(tank, 50, 12, 50)!.hot, 'standing for 16 h is no draw');
});

// A flat day with two cheap hours at 02:00, planned from 18:00.
const prices = Array.from({length: 48}, (_, k) => k >= 32 && k < 40 ? 0.5 : 2);
const none = prices.map(() => 0), full = {hot: 175, hotC: 50, coldC: 50}, low = {hot: 40, hotC: 45, coldC: 12};
const shower = (at: number, litres: number) => none.map((_, k) => k === at ? litres * KWH_PER_LITRE : 0);

const planned = (over: Partial<Parameters<typeof layerPlan>[0]> = {}) =>
    layerPlan({tank, now: low, charge, prices, draws: shower(46, 150), maxC: 55, care: CARE.balanced, ...over});

test('it waits for the cheap hours, and heats before a use the tank cannot give', () => {
    const wait = planned().charges[0];
    assert.ok(wait.start >= 30 && wait.start < 40, `the cheap hours: ${JSON.stringify(wait)}`);
    const soon = planned({draws: shower(10, 150)}).charges[0];
    assert.ok(soon.start < 10, `before the shower: ${JSON.stringify(soon)}`);
    assert.equal(planned({now: full}).startNow, false, 'a full tank waits');
});

test('a plan adds up: its runs follow each other, and the litres start at the app\'s own', () => {
    const p = planned({draws: none.map((_, k) => k % 12 === 6 ? 100 * KWH_PER_LITRE : 0), litres: 55});
    assert.ok(p.charges.length >= 2 && p.charges.length <= 4, JSON.stringify(p.charges));
    p.charges.forEach((c, i) => {
        assert.ok(c.end > c.start && c.end <= prices.length && (!i || c.start >= p.charges[i - 1].end), JSON.stringify(c));
        assert.ok(c.heat > 0 && c.electricity > 0 && c.cost > 0 && c.targetC <= 55);
    });
    assert.equal(p.stored.length, prices.length + 1);
    assert.ok(Math.abs(p.stored[0] / KWH_PER_LITRE - 55) < 1e-6, `${p.stored[0] / KWH_PER_LITRE} L now`);
    assert.ok(p.stored.every((v) => Number.isFinite(v) && v >= 0));
    assert.ok(Math.abs(p.cost - p.charges.reduce((a, c) => a + c.cost, 0)) < 1e-9);
});

test('Comfort heats before hot water is low, where Savings waits for the price', () => {
    const now = {hot: 20, hotC: 45, coldC: 12}, use = shower(46, 60);
    assert.equal(planned({now, draws: use, care: CARE.comfort}).charges[0].start, 0);
    assert.ok(planned({now, draws: use, care: CARE.save}).charges[0].start >= 30);
    assert.ok(planned({now, draws: use, care: CARE.comfort, away: prices.map(() => true)}).charges[0]?.start !== 0, 'nobody is home');
});

test('it never goes over the highest target', () => {
    for (const maxC of [43, 50]) assert.ok(planned({draws: shower(46, 250), maxC}).charges.every((c) => c.targetC <= maxC));
});

test('no run is planned that the pump\'s start would refuse', () => {
    const now = layersOf(tank, 50, 47.5)!;
    assert.ok(Math.abs(lowerC(tank, now) - 47.5) < 1e-9 && now.hot < 175);
    for (const care of [CARE.comfort, CARE.save]) for (const price of [0.5, 0]) {
        const first = planned({now, care, prices: prices.map(() => price), draws: shower(40, 250)}).charges[0];
        assert.ok(!first || first.start > 0 || first.targetC >= 50.5, JSON.stringify(first));
    }
});

test('with the day\'s starts used it waits, unless the tank is under the minimum', () => {
    const draws = shower(4, 200), care = CARE.comfort;
    assert.equal(planned({draws, care}).startNow, true);
    assert.ok(planned({draws, care, startFrom: 24}).charges.every((c) => c.start >= 24));
    const rescue = planned({draws, care, startFrom: 24, short: true});
    assert.ok(rescue.startNow && rescue.rescue, JSON.stringify(rescue.charges));
    assert.deepEqual(planned({draws, startFrom: 48}).charges, [], 'none within the known prices');
});

test('a run that is on goes to its stop, and is no new start', () => {
    const p = planned({now: {hot: 175, hotC: 46, coldC: 46}, running: {targetC: 52}, draws: none});
    assert.equal(p.startNow, false);
    assert.deepEqual([p.charges[0].start, p.charges[0].targetC], [0, 52]);
    assert.ok(planned({now: {hot: 175, hotC: 46, coldC: 46}, running: {}}).charges[0].targetC >= 49, 'an unknown stop is planned');
});

test('surplus moves the run into the sun, and free or negative prices still leave hot water worth having', () => {
    const flat = prices.map(() => 2), sun = flat.map((_, k) => k >= 16 && k < 24 ? 1 : 0);
    const p = planned({prices: flat, runPrices: sun.map((s) => s ? 0.2 : 2), surplus: sun, draws: shower(40, 150)}).charges[0];
    assert.ok(p.start >= 14 && p.start < 22 && p.surplusShare > 0.5, JSON.stringify(p));
    for (const price of [0, -0.5]) {
        const q = planned({prices: prices.map(() => price), draws: shower(20, 150)});
        assert.ok(q.charges.length && q.charges[0].start < 20 && Number.isFinite(q.cost), `${price}: ${JSON.stringify(q.charges)}`);
    }
});

const T0 = Date.UTC(2026, 11, 22), S0 = slotOf(T0);
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const day = {days: 30, hours, p80: hours, daily: 7.6, dailyP80: 7.6};
const model = {loss: {base: 0.03, perKwh: 0.01, samples: 50}, charge, profiles: {any: day, working: day}, away: [], days: 30} as unknown as HotwaterModel;
const clock = localClock('UTC');
const priced = new Map(Array.from({length: 144}, (_, k) => [S0 + k, {price: k % 96 >= 8 && k % 96 < 16 ? 0.5 : 2}] as const));
const base: ShadowStepInput = {slot: S0 + 72, prices: priced, model, tank, clock, now: {litres: 60, top: 45, charge: 12, powerW: 0}};
const inMode = (mode: 'comfort' | 'balanced' | 'save', over: Partial<ShadowStepInput> = {}): ShadowStepInput => {
    const input = {...base, ...over};
    return {...input, ...layerInputs(mode, 40, layersOf(tank, input.now.top, input.now.charge)!)};
};

test('the slot\'s step, start and charge come from the layered plan', () => {
    const next = (mode: 'comfort' | 'balanced' | 'save') => {
        const s = hotwaterShadowStep(inMode(mode));
        assert.ok(!('skip' in s));
        return Date.parse(s.entry.next!.at);
    };
    assert.ok(next('comfort') <= next('balanced') && next('balanced') <= next('save'));
    const d = chargeDecision(inMode('comfort', {now: {litres: 5, top: 38, charge: 12, powerW: 0}}));
    assert.ok(!('skip' in d) && d.rescue && d.event.reason === 'reserve' && d.event.balance === undefined, JSON.stringify(d));
});

test('home from Away: hot water by the first use, none before it is needed', () => {
    const back = (S0 + 114) * SLOT_MS, now = {litres: 0, top: 25, charge: 20, powerW: 0};
    const s = hotwaterShadowStep(inMode('comfort', {now, dayType: 'away', dayTypeOf: (ms) => ms < back ? 'away' : 'working'}));
    assert.ok(!('skip' in s) && s.entry.action === 'wait', JSON.stringify(s));
    assert.ok(Date.parse(s.entry.next!.at) >= (S0 + 96) * SLOT_MS, s.entry.next!.at);
    const gone = hotwaterShadowStep(inMode('comfort', {now, dayType: 'away', dayTypeOf: () => 'away'}));
    assert.ok(!('skip' in gone) && !gone.next, 'an empty home gets none');
});

test('both tank sensors give the layered plan, one alone the plan on stored heat', () => {
    const homey = {__: (k: string) => k, clock: {getTimezone: () => 'UTC'}, settings: {get: () => undefined}};
    const ap: any = new HotwaterAutopilot(homey as any, 'hw', 'file', {} as any, () => ({now: {}}) as any, () => undefined,
        {mode: () => 'live', reserveLitres: () => 40, comfort: () => 'comfort', solar: () => false, dayType: () => undefined,
            store: {get: () => undefined, set: async () => undefined}} as any);
    ap.model = model;
    const input = ap.input(base.slot * SLOT_MS, base.now, tank);
    assert.equal(input.comfort, 'comfort', 'the owner\'s mode');
    assert.ok(input.layers && input.rescueForUse === undefined, 'both sensors: the layered plan');
    assert.equal(ap.input(base.slot * SLOT_MS, {...base.now, charge: undefined}, tank).layers, undefined, 'one sensor');
});

test('a logged slot replays to the same plan', () => {
    const input = inMode('comfort'), out = hotwaterShadowStep(input);
    const again = hotwaterShadowStep(restoreSnapshot(JSON.parse(JSON.stringify(decisionSnapshot(input, out, 'UTC')))));
    assert.deepEqual((again as any).entry.next, (out as any).entry.next);
});

test('a restart plans on the held top the last step kept, until the history is read', () => {
    const at = base.slot * SLOT_MS, now = {litres: 30, top: 42, charge: 12, powerW: 0}, store = new Map<string, any>();
    const start = () => {
        const homey = {__: (k: string) => k, clock: {getTimezone: () => 'UTC'}, settings: {get: () => undefined}};
        return new HotwaterAutopilot(homey as any, 'hw', 'file', {} as any, () => ({now: {}}) as any, () => undefined,
            {mode: () => 'live', reserveLitres: () => 40, comfort: () => 'comfort', solar: () => false, dayType: () => undefined,
                store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }}} as any) as any;
    };
    const before = start();
    before.historyRead = true;
    before.history = [{t: at - 2 * SLOT_MS, litres: 90, top: 50, produced: 10}, {t: at - SLOT_MS, litres: 30, top: 42, produced: 10}];
    before.saveStep({slot: base.slot - 1, held: {t: at - SLOT_MS, top: heldTop(before.history), produced: 10}});
    const kept = before.input(at, now, tank).layers.hot, after = start();
    assert.ok(Math.abs(after.input(at, now, tank).layers.hot - kept) < 1, `${after.input(at, now, tank).layers.hot} L, before the restart ${kept}`);
    assert.ok(kept < layersOf(tank, 42, 12)!.hot, 'the top alone reads more');
    after.history = [{t: at, litres: 160, top: 48, produced: 14}];
    assert.equal(heldTop(after.topPoints()), 48, 'a run since then starts it again');
});

test('the next plan scores the last one\'s runs for the log, and plans the same', () => {
    const homey = {__: (k: string) => k, clock: {getTimezone: () => 'UTC'}, settings: {get: () => undefined}}, logs: string[] = [];
    const ap: any = new HotwaterAutopilot(homey as any, 'hw', 'file', {} as any, () => ({now: {}}) as any, (...a: any[]) => logs.push(a.join(' ')),
        {mode: () => 'live', reserveLitres: () => 40, comfort: () => 'comfort', solar: () => false, dayType: () => undefined,
            store: {get: () => undefined, set: async () => undefined}} as any);
    const input = inMode('comfort'), out = hotwaterShadowStep(input) as any;
    assert.equal(out.before, undefined, 'the first plan has none before it');
    ap.notePlan(input, out);
    ap.model = model;
    const {before} = ap.input((input.slot + 1) * SLOT_MS, input.now, tank);
    assert.ok(before.length > 0, 'a run ahead');
    const {before: scored, ...again} = hotwaterShadowStep({...input, before}) as any;
    assert.deepEqual(again, out);
    assert.ok(Number.isFinite(scored.costsMore), JSON.stringify(scored));
    ap.notePlan(input, {...out, charges: undefined});
    assert.ok(logs.some((l) => l.includes('was not logged')), 'a fault is told and goes no further');
});

test('while it is expensive Balanced waits until the use needs it, Savings until it is cheaper', () => {
    const use = none.map((_, k) => k === 20 ? 120 * KWH_PER_LITRE : 0), now = {hot: 70, hotC: 47, coldC: 12};
    // A little cheaper early on, so the cheapest run is well before the use.
    const early = prices.map((p, k) => k >= 9 && k < 14 ? p - 0.3 : p);
    const until = (slot: number) => ({expensive: prices.map((_, k) => k < slot), litres: 0});
    const at = (over: object) => planned({now, draws: use, prices: early, care: {missed: 16, low: 0.5}, ...over});
    const usual = at({}), last = at({wait: until(32)}), hope = at({wait: {...until(32), hope: true}});
    assert.ok(usual.charges[0].start <= 17, JSON.stringify(usual.charges[0]));
    assert.ok(last.charges[0].start > usual.charges[0].start && last.charges[0].start < 20 && last.waits?.use, JSON.stringify(last));
    assert.ok(last.shortfall <= usual.shortfall + 3 * KWH_PER_LITRE, 'the use is still covered');
    assert.ok(hope.charges[0].start >= 32 && hope.shortfall > last.shortfall, JSON.stringify(hope.charges[0]));
    const covered = at({draws: shower(46, 60), wait: until(32)});
    assert.ok(covered.charges[0].start >= 32 && !covered.waits?.use, 'enough until it is cheaper');
    assert.deepEqual(at({wait: {...until(48), hope: true}}).charges, [], 'expensive as far as prices are known');
    assert.equal(at({running: {targetC: 49}, wait: {...until(32), hope: true}}).charges[0].start, 0, 'a run goes on');
});

test('a run planned in expensive hours to come is put off already, no later than the water allows', () => {
    // Slots 8 to 32 are expensive, and the use comes in one of them.
    const use = none.map((_, k) => k === 20 ? 120 * KWH_PER_LITRE : 0), now = {hot: 70, hotC: 47, coldC: 12};
    // A little cheaper early on, so the cheapest run is well before the use.
    const early = prices.map((p, k) => k >= 9 && k < 14 ? p - 0.3 : p);
    const at = (over: object) => planned({now, draws: use, prices: early, care: {missed: 16, low: 0.5}, ...over});
    const expensive = prices.map((_, k) => k >= 8 && k < 32), usual = at({}).charges[0].start;
    const put = at({wait: {expensive, litres: 0}});
    assert.ok(usual >= 8 && put.charges[0].start > usual, `${usual} ${JSON.stringify(put.charges[0])}`);
    assert.deepEqual(put.waits, {use: true}, 'nothing waits yet');
    // The use leaves less than the mode's litres: the wait would end there, so nothing later is shown.
    const hope = at({wait: {expensive, litres: 40, hope: true}});
    assert.ok(hope.charges[0].start >= usual && hope.charges[0].start <= 21, JSON.stringify(hope.charges[0]));
    assert.equal(at({wait: {expensive, litres: 1000}}).charges[0].start, usual, 'too little left to wait');
});

test('the next run stays put from one quarter to the next when nothing changed', () => {
    const start = (gone: number) => gone + planned({prices: prices.slice(gone), draws: shower(46, 150).slice(gone),
        now: {hot: 100, hotC: 46 - 0.075 * gone, coldC: 12}}).charges[0].start;
    const all = Array.from({length: 12}, (_, k) => start(k));
    assert.ok(Math.max(...all) - Math.min(...all) <= 1, all.join(' '));
});

const evening = (litres: number, over: Partial<ShadowStepInput> = {}) => ({now: {litres, top: 45, charge: 12, powerW: 0}, slot: S0 + 60, ...over});

test('a mode waits only over its own litres, and only while the price is above the day\'s average', () => {
    const waits = (mode: 'comfort' | 'balanced' | 'save', over: Partial<ShadowStepInput>) => {
        const s = hotwaterShadowStep(inMode(mode, over));
        assert.ok(!('skip' in s));
        return s.waits;
    };
    const flat = new Map([...priced].map(([k]) => [k, {price: 2}]));
    // The day's first eight hours count in its average, though they are over.
    const later = new Map([...priced].map(([k]) => [k, {price: k < S0 + 24 ? 0.5 : 2}]));
    let balanced = 0, save = 0;
    // Use enough for Savings to want a run in the evening too.
    const busy = {...model, profiles: {any: {...day, hours: hours.map((h) => 2 * h)}, working: {...day, hours: hours.map((h) => 2 * h)}}} as HotwaterModel;
    const mild = new Map([...priced].map(([k, p]) => [k, {price: Math.max(1.5, p.price)}]));
    for (const slot of [S0 + 60, S0 + 66, S0 + 72, S0 + 78]) {
        balanced += waits('balanced', evening(60, {slot, model: busy})) ? 1 : 0;
        save += waits('save', evening(60, {slot, model: busy, prices: mild})) ? 1 : 0;
        for (const mode of ['comfort', 'balanced', 'save'] as const) assert.equal(waits(mode, evening(60, {slot, prices: flat})), undefined, 'one price all day');
        assert.equal(waits('comfort', evening(60, {slot, model: busy})), undefined);
        assert.equal(waits('balanced', evening(59, {slot, model: busy})), undefined);
        assert.equal(waits('save', evening(39, {slot, model: busy, prices: mild})), undefined);
    }
    assert.ok(balanced && save, `${balanced} ${save}`);
    const input = inMode('save', evening(60, {slot: S0 + 72, prices: later})), out = hotwaterShadowStep(input);
    assert.ok(!('skip' in out) && out.entry.action === 'wait');
    const again = hotwaterShadowStep(restoreSnapshot(JSON.parse(JSON.stringify(decisionSnapshot(input, out, 'UTC')))));
    assert.deepEqual((again as any).entry, out.entry, 'a logged slot knows the whole day\'s average');
});

test('the message says why a run started: what is left, what was used, and what the wait gave', () => {
    const t = (key: string) => key, time = () => '18:00', money = (v: number) => String(v);
    const e: ChargeEvent = {at: 0, by: 'autopilot', reason: 'before_use', targetC: 45, minutes: 60, price: 2, meanPrice: 1.5, litres: 73, reserveLitres: 40,
        need: {litres: 91, until: 1}};
    const say = (over: Partial<ChargeEvent>) => chargeText({...e, ...over}, t, time, money);
    assert.equal(say({}).reason, 'reason.before_use');
    assert.ok(say({}).detailedReason.startsWith('detail.left '));
    assert.equal(say({moreUsed: true}).reason, 'reason.more_used');
    assert.equal(say({moreUsed: true, litres: 18}).reason, 'reason.almost_out');
    assert.equal(say({moreUsed: true, reason: 'cheap'}).reason, 'reason.cheap');
    assert.ok(!say({reason: 'cheap'}).detailedReason.includes('detail.left'));
    assert.ok(say({waited: {at: 0, price: 3}}).detailedReason.startsWith('detail.waited '));
    assert.equal(say({waited: {at: 0, price: 3}}).reason, 'reason.lower_price');
});

test('a start tells the use of at most the next 12 hours', () => {
    let started = 0;
    for (const mode of ['comfort', 'balanced'] as const) for (const slot of [S0 + 60, S0 + 68, S0 + 72, S0 + 76]) {
        const d = chargeDecision(inMode(mode, {slot, now: {litres: 5, top: 38, charge: 12, powerW: 0}}));
        if ('skip' in d) continue;
        started++;
        assert.ok(d.event.need, `${mode} ${slot - S0}`);
        assert.ok(d.event.need.until - d.event.at <= 12 * H && d.event.need.litres > 5, JSON.stringify(d.event.need));
    }
    assert.ok(started >= 4, `${started}`);
});

test('a wait survives a restart; the run that ends the wait says what it saved', async () => {
    const store = new Map<string, any>(), told: string[] = [];
    const start = (mode: string) => {
        const homey = {__: (k: string, v?: any) => v?.time ? `${k} ${v.time}` : k, clock: {getTimezone: () => 'UTC'}, settings: {get: () => undefined},
            notifications: {createNotification: async (n: any) => { told.push(n.excerpt); }}};
        const ap: any = new HotwaterAutopilot(homey as any, 'hw', 'file', {} as any, () => ({now: {}}) as any, () => undefined,
            {mode: () => 'live', reserveLitres: () => 40, comfort: () => mode, solar: () => false, dayType: () => undefined, charged: () => undefined, track: () => undefined,
                store: {get: (k: string) => store.get(k), set: async (k: string, v: any) => { store.set(k, v); }}} as any);
        return ap;
    };
    const input = inMode('save', evening(60, {slot: S0 + 72})), step = hotwaterShadowStep(input) as any;
    const out = {...step, waits: {now: true}};
    const ap = start('save');
    const kept = ap.noteWait(input, out);
    assert.deepEqual(kept, {wait: {at: input.slot * SLOT_MS, price: 2}});
    ap.saveStep({slot: input.slot, ...kept});
    const after = start('save');
    assert.deepEqual(after.noteWait({...input, slot: input.slot + 1}, {...step, waits: undefined}), kept, 'the first wait counts');
    const event = {at: (input.slot + 30) * SLOT_MS, by: 'autopilot', reason: 'cheap', price: 0.5, plan: 'as_planned', reserveLitres: 0, litres: 50, targetC: 45};
    after.chargeStarted(event);
    assert.deepEqual(after.lastStart.waited, kept.wait);
    assert.equal(told.length, 1, 'told, though as planned');
    after.chargeStarted(event);
    assert.equal(after.lastStart.waited, undefined, 'once');
    // Half past two: the hours before in full, half of this one.
    const later = {...event, at: (S0 + 10) * SLOT_MS, plan: 'unplanned', reason: 'before_use'};
    for (const [drawn, more] of [[[20, 30, 40], true], [[20, 30, 10], undefined]] as const) {
        after.tank = () => ({complete: true, drawn, forecast: [10, 10, 20]});
        after.chargeStarted(later);
        assert.equal(after.lastStart.moreUsed, more, `${drawn}`);
        after.chargeStarted({...later, plan: 'moved', plannedAt: later.at + H});
        assert.equal(after.lastStart.moreUsed, more, `${drawn}, moved earlier`);
        after.chargeStarted({...later, plan: 'moved', plannedAt: later.at - H});
        assert.equal(after.lastStart.moreUsed, undefined, 'moved later: not for more use');
    }
    after.noteWait({...input, slot: input.slot + 1}, out);
    after.chargeStarted({...event, price: 1.95});
    assert.equal(after.lastStart.waited, undefined, 'no cheaper, no claim');
});
