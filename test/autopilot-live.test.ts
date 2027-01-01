import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    FeedHooks, HeatingFeed, LIVE_LIMITS, LiveEntry, LiveMode, PROFILE_LIMITS, PumpFacts, ShiftInput, StopReason, cycleBias,
    indoorMean, liveMode, planLive, profileLimits, stopReason, surplusPrices, SURPLUS_SHIFT_K, curveCoastDepth, liveLimits, livePump, withHotwater, FeedResume,
    coverPlan, readResume, FeedWarning, RANGE_IDS,
} from '../lib/autopilot/live';
import {SupplyCurve} from '../lib/autopilot/curve';
import {pumpHeat, simulate} from '../lib/autopilot/planner';
import {newForecastBias} from '../lib/autopilot/outdoor';
import {ForecastSlot, steadyState} from '../lib/autopilot/planner';
import {SLOT_MS} from '../lib/autopilot/prices';
import {LEARN_KP, BaseOffsetState, MIN_USABLE} from '../lib/autopilot/base-offset';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

const house = RADIATOR_HOUSE;
const start = steadyState(house, 21.5, 3);
const peak = (k: number) => (k >= 24 && k < 40 ? 4 : 1);
const forecast = (): ForecastSlot[] => Array.from({length: 96}, (_, k) => ({te: 3, sun: 300, price: peak(k)}));
const input = (over: Partial<ShiftInput> = {}): ShiftInput => ({house, lever: 0.5 * house.heatLoss, ti: start.ti, tm: start.tm,
    mean: 21.5, curve: 3, bias: 0, forecast: forecast(), ...over});

test('heating\'s Smart mode decides the feed mode', () => {
    assert.equal(liveMode(undefined), 'off');
    assert.equal(liveMode('spa'), 'off');
    assert.equal(liveMode('test'), 'test');
    assert.equal(liveMode('autopilot'), 'live');
});

test('profiles are indoor tolerances, ±0.5 / ±1.5 °C, Prioritize savings plans as Balanced; unknown is Comfort', () => {
    assert.equal(profileLimits(undefined), PROFILE_LIMITS.comfort);
    assert.deepEqual(['comfort', 'balanced', 'save'].map((id) => profileLimits(id).lower), [0.5, 1.5, 1.5]);
    assert.ok(PROFILE_LIMITS.comfort.maxBias < PROFILE_LIMITS.balanced.maxBias);
    assert.deepEqual(PROFILE_LIMITS.save, PROFILE_LIMITS.balanced);
    // Comfortable is the steadiest inside its range, the other two the most saved at the same
    // average with no price threshold. Savings differs only in an expensive day's target (2026-12-26).
    assert.deepEqual(RANGE_IDS.map((id) => [PROFILE_LIMITS[id].weight, PROFILE_LIMITS[id].margin]), [[6, 0.2], [3, 0], [3, 0]]);
    assert.deepEqual(RANGE_IDS.map((id) => [PROFILE_LIMITS[id].maxBias, PROFILE_LIMITS[id].maxCoastBias]), [[10, 10], [15, 15], [15, 15]]);
    assert.deepEqual(RANGE_IDS.map((id) => [PROFILE_LIMITS[id].lower, PROFILE_LIMITS[id].upper]), [[0.5, 0.5], [1.5, 1.5], [1.5, 1.5]]);
    for (const id of ['comfort', 'balanced', 'save'] as const) {
        const plan = planLive(input(), PROFILE_LIMITS[id]);
        assert.ok(plan.biases.every((b) => Math.abs(b) <= PROFILE_LIMITS[id].maxBias + 1e-9), id);
    }
});

test('shift-only plans no comfort bias and stays inside ±3 K', () => {
    const plan = planLive(input());
    assert.ok(plan.comfort.every((b) => b === 0), 'no comfort bias');
    assert.ok(plan.biases.every((b) => b <= LIVE_LIMITS.maxBias && b >= -LIVE_LIMITS.maxCoastBias));
    // A 4× price for 4 h: it eases off during the peak and buys the heat back after it.
    assert.ok(Math.min(...plan.biases.slice(24, 40)) < 0, 'eases off in the peak');
    assert.ok(Math.max(...plan.biases.slice(40, 56)) > 0, 'recovers after it');
    assert.ok(Math.min(...plan.plan.ti) >= 21.5 - LIVE_LIMITS.lower - 0.1, 'stays in the band');
});

test('shift-only ignores forecast sun', () => {
    const sunny = planLive(input());
    const dark = planLive(input({forecast: forecast().map((s) => ({...s, sun: 0}))}));
    assert.deepEqual(sunny.biases, dark.biases);
});

test('a flat price moves nothing', () => {
    const plan = planLive(input({forecast: forecast().map((s) => ({...s, price: 1}))}));
    assert.ok(plan.biases.every((b) => b === 0));
});

test('indoor mean needs half a day of readings', () => {
    assert.equal(indoorMean(new Array(47).fill(21)), undefined);
    assert.equal(indoorMean([...new Array(48).fill(21), NaN, NaN, ...new Array(48).fill(22)]), 21.5);
});

test('guards that stop the feed', () => {
    const ok: PumpFacts = {mode: 1, thresholds: {}, spaHeating: false, roomControl: 0};
    assert.equal(stopReason(ok, true), undefined);
    assert.equal(stopReason(ok, false), 'no_model');
    assert.equal(stopReason({...ok, mode: 2}, true), 'immersion_only');
    assert.equal(stopReason({...ok, spaHeating: true}, true), 'spa_on');
    assert.equal(stopReason({...ok, roomControl: 1}, true), 'room_control');
    // Unknown room control (not readable on this firmware) does not block.
    assert.equal(stopReason({...ok, roomControl: undefined}, true), undefined);
});

test('no pre-heat while the immersion heater runs; coasting is still allowed', () => {
    assert.equal(cycleBias(2, true), 0);
    assert.equal(cycleBias(-2, true), -2);
    assert.equal(cycleBias(2, false), 2);
});

/** A fake pump: 5217 writes show on input 1 unless `deaf`. Timers run by hand. */
function harness(over: {mode?: LiveMode; facts?: Partial<PumpFacts>; sensor?: number; forecast?: number; deaf?: boolean;
    plan?: ShiftInput | undefined; setpoint?: number; indoor?: number; input1?: number;
    now?: number; baseOffset?: BaseOffsetState; resume?: FeedResume; estimate?: number | (() => number | undefined)} = {}) {
    let now = over.now ?? 1_800_000 * SLOT_MS + 1000;
    let input1: number | undefined = over.input1;
    const state = {
        mode: over.mode ?? 'live' as LiveMode, writes: [] as number[], records: [] as LiveEntry[], warnings: [] as (FeedWarning | undefined)[],
        changes: 0, neutral: false, logs: [] as string[], setpoint: over.setpoint, baseOffset: over.baseOffset, saves: 0,
        resume: over.resume as FeedResume | undefined,
        feeding: [] as boolean[], sensor: ('sensor' in over ? over.sensor : 3) as number | undefined, deaf: over.deaf ?? false,
        forecast: over.forecast, sensorLost: false,
        facts: {mode: 1, thresholds: {}, spaHeating: false, roomControl: 0, ...over.facts} as PumpFacts,
    };
    const hooks: FeedHooks = {
        mode: () => state.mode,
        limits: () => LIVE_LIMITS,
        neutral: () => state.neutral,
        sunTrust: () => 0,
        plan: () => ('plan' in over ? over.plan : input({curve: 3})),
        indoor: () => (over.indoor === undefined ? undefined : {ti: over.indoor, busy: false}),
        setpoint: () => state.setpoint,
        loadBaseOffset: () => state.baseOffset && JSON.parse(JSON.stringify(state.baseOffset)),
        ...'estimate' in over ? {estimateBaseOffset: () => typeof over.estimate === 'function' ? over.estimate() : over.estimate} : {},
        saveBaseOffset: (l) => { state.baseOffset = JSON.parse(JSON.stringify(l)); state.saves++; },
        loadResume: () => state.resume,
        saveResume: (r) => { state.resume = JSON.parse(JSON.stringify(r)); },
        pump: async () => state.facts,
        outdoor: () => ({sensor: state.sensor, sensorLost: state.sensorLost, forecast: state.forecast, localHour: 12, bias: newForecastBias()}),
        write: async (c) => { state.writes.push(c); if (!state.deaf) input1 = c; },
        // A deaf pump shows its own sensor on input 1, not nothing.
        readBack: async () => input1 ?? (state.deaf ? 3 : undefined),
        feeding: (on) => state.feeding.push(on),
        warn: (m) => state.warnings.push(m),
        changed: () => { state.changes++; },
        log: (...args) => { state.logs.push(args.join(' ')); },
        debug: () => 'indoor 20.8',
        record: (e) => state.records.push(e),
        setTimeout: () => 1,
        clearTimeout: () => undefined,
        sleep: async () => undefined,
        now: () => now,
    };
    const feed = new HeatingFeed(hooks);
    return {feed, state, hooks, advance: (ms: number) => { now += ms; }, now: () => now, input1: () => input1};
}

test('a cycle feeds the real outdoor minus the plan\'s bias and checks the pump took it', async () => {
    const {feed, state} = harness();
    feed.start();
    await feed.cycle();
    assert.equal(state.writes.length, 1);
    assert.equal(state.writes[0], Math.round((3 - feed.state.bias) * 10) / 10);
    assert.equal(state.feeding.at(-1), true);
    assert.equal(state.records.length, 1, 'one record for the new slot');
    assert.ok(state.changes > 0, 'the owner-facing status is told');
    assert.equal(feed.state.slot, 1_800_000, 'the snapshot carries the plan');
    await feed.cycle();
    assert.equal(state.records.length, 1, 'no replan within the slot');
});

test('a plan that changes is told with what it was up against, and a failing log leaves the plan', async () => {
    const told: string[] = [];
    let ahead = input({curve: 3});
    const {feed, state, advance, hooks} = harness();
    hooks.plan = () => ahead;
    hooks.planChanged = (c) => { told.push(c.text); };
    feed.start();
    await feed.cycle();
    assert.match(told[0], /^first plan: /);
    advance(SLOT_MS);
    ahead = {...ahead, forecast: ahead.forecast.map((f) => ({...f, price: 1}))};
    await feed.cycle();
    assert.equal(told.length, 2, JSON.stringify(told));
    assert.match(told[1], /to spread_below_margin.*changed since: .*prices: /);
    hooks.planChanged = () => { throw Error('no log'); };
    advance(SLOT_MS);
    ahead = input({curve: 3});
    await feed.cycle();
    assert.equal(state.records.length, 3, 'planned all the same');
    assert.ok(state.logs.some((l) => l.includes('was not logged')));
});

test('an owner change replans within the slot, not at the next one', async () => {
    const {feed, state} = harness();
    feed.start();
    await feed.cycle();
    assert.equal(state.records.length, 1);
    feed.replanSoon();
    await feed.cycle();
    assert.equal(state.records.length, 2, 'replanned at once after a Comfort range or thermostat change');
    await feed.cycle();
    assert.equal(state.records.length, 2, 'and then holds until the next slot');
});

test('a test run plans and reports but never writes', async () => {
    const {feed, state} = harness({mode: 'test'});
    feed.start();
    await feed.cycle();
    await feed.cycle();
    assert.equal(state.writes.length, 0);
    assert.ok(feed.state.biases?.length, 'it has a plan to show');
    assert.equal(feed.state.stopped, undefined);
    await feed.stop();
    assert.equal(state.writes.length, 0, 'nothing to hand back');
});

test('switching from live to test hands BT1 back once', async () => {
    const {feed, state} = harness();
    feed.start();
    await feed.cycle();
    state.mode = 'test';
    await feed.cycle();
    await feed.cycle();
    assert.deepEqual(state.writes.slice(1), [3], 'one neutral write, then nothing');
});

test('Comfort range Off feeds the real outdoor temperature, unshifted, and plans again when it is back', async () => {
    const {feed, state} = harness({plan: input({curve: 3, forecast: Array.from({length: 96}, (_, k) => ({te: 3, sun: 0, price: k < 16 ? 4 : 1}))})});
    feed.start();
    await feed.cycle();
    assert.notEqual(state.writes.at(-1), 3, 'shifting while the range is on');
    state.neutral = true;
    await feed.cycle();
    assert.equal(state.writes.at(-1), 3, 'the real outdoor temperature');
    assert.equal(feed.state.bias, 0);
    assert.equal(feed.state.neutral, true);
    assert.equal(feed.state.stopped, undefined, 'still feeding, not a wait');
    await feed.cycle();
    assert.equal(state.writes.at(-1), 3, 'and again: the pump stays on the chosen sensor');
    state.neutral = false;
    await feed.cycle();
    assert.notEqual(state.writes.at(-1), 3, 'shifting again within the slot');
});

test('Comfort range Off still stands aside for SPA', async () => {
    const {feed, state} = harness({facts: {spaHeating: true}});
    state.neutral = true;
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.stopped, 'spa_on');
    assert.deepEqual(state.writes, []);
});

test('three failed cycles stop the feed with a warning', async () => {
    const {feed, state} = harness({deaf: true});
    feed.start();
    await feed.cycle();
    await feed.cycle();
    assert.ok(feed.running);
    await feed.cycle();
    await new Promise((r) => setImmediate(r));
    assert.ok(!feed.running);
    assert.equal(feed.state.stopped, 'feed_failed');
    assert.ok(state.warnings.includes('feed_failed'));
    assert.equal(state.feeding.at(-1), false);
});

test('SPA on, immersion-only or no model wait before anything is written, and keep checking', async () => {
    for (const [over, reason] of [[{facts: {spaHeating: true}}, 'spa_on'], [{facts: {mode: 2}}, 'immersion_only'],
        [{plan: undefined}, 'no_model']] as const) {
        const {feed, state} = harness(over as any);
        feed.start();
        await feed.cycle();
        await new Promise((r) => setImmediate(r));
        assert.equal(state.writes.length, 0, reason);
        assert.equal(feed.state.stopped, reason);
        assert.ok(feed.running, `${reason} is a wait`);
    }
});

test('without a model it plans as soon as one lands, not at the next slot', async () => {
    const over: {plan?: any} = {plan: undefined};
    const {feed, state} = harness(over as any);
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.stopped, 'no_model');
    over.plan = input({curve: 3});
    await feed.cycle();
    assert.equal(feed.state.stopped, undefined, 'the first fit after a restart, a cycle later');
    assert.equal(state.writes.length, 1);
});

test('while the model learns, the base offset holds the setpoint with a proportional shift on top', async () => {
    const over: {plan?: any; setpoint: number; indoor: number} = {plan: undefined, setpoint: 21, indoor: 20.5};
    const {feed, state, advance} = harness(over as any);
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.stopped, undefined, 'feeding, not waiting');
    assert.equal(feed.state.learning, true);
    assert.equal(feed.state.biases, undefined, 'no price plan');
    for (let k = 0; k < 12; k++) { advance(SLOT_MS); await feed.cycle(); }
    // Every slot history has recorded is read; the one being fed has no reading yet.
    const ring = state.baseOffset!.ring;
    assert.ok(ring.length >= 8 && ring.every((s) => s.target === 21) && ring.slice(0, -1).every((s) => s.ti === 20.5)
        && ring.at(-1)!.ti === undefined);
    assert.equal(feed.state.bias, LEARN_KP * 0.5, '0.5 K under: fed colder by the learning shift');
    assert.equal(state.writes.at(-1), 3 - LEARN_KP * 0.5);
    assert.equal(state.records.at(-1)?.reason, 'learning');
    // The model lands: the next slot plans, under the same base offset.
    over.plan = input({curve: 3});
    advance(SLOT_MS);
    await feed.cycle();
    const planned = feed.state;
    assert.equal(planned.learning, undefined);
    assert.ok(planned.biases?.length);
});

test('just after a start, a model that loads plans within the slot, not at the next one', async () => {
    const over: {plan?: any; setpoint: number; indoor: number} = {plan: undefined, setpoint: 21, indoor: 20.5};
    const {feed, advance} = harness(over as any);
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.learning, true, 'the model is still loading');
    over.plan = input({curve: 3});
    advance(30_000);
    await feed.cycle();
    assert.equal(feed.state.learning, undefined, 'planned 30 s later, in the same slot');
    assert.ok(feed.state.biases?.length);
});

test('long after a start, learning waits for the next slot to try a plan again', async () => {
    const {STARTUP_REPLAN_MS} = await import('../lib/autopilot/live');
    const over: {plan?: any; setpoint: number; indoor: number} = {plan: undefined, setpoint: 21, indoor: 20.5};
    const {feed, advance} = harness(over as any);
    feed.start();
    advance(STARTUP_REPLAN_MS + SLOT_MS);
    await feed.cycle();
    assert.equal(feed.state.learning, true);
    over.plan = input({curve: 3});
    advance(30_000);
    await feed.cycle();
    assert.equal(feed.state.learning, true, 'days of learning do not plan every 30 s');
});

test('while learning, the pump\'s guards still hold, and without a setpoint or an indoor reading it waits', async () => {
    const room = harness({plan: undefined, setpoint: 21, indoor: 20.5, facts: {roomControl: 1}} as any);
    room.feed.start();
    await room.feed.cycle();
    assert.equal(room.feed.state.stopped, 'room_control');
    assert.deepEqual(room.state.writes, []);
    for (const over of [{setpoint: undefined, indoor: 20.5}, {setpoint: 21, indoor: undefined}]) {
        const {feed, state} = harness({plan: undefined, ...over} as any);
        feed.start();
        await feed.cycle();
        assert.equal(feed.state.stopped, 'no_model');
        assert.deepEqual(state.writes, []);
    }
});

test('a curve offset change moves the base offset once, and it is saved', async () => {
    const {feed, state} = harness({setpoint: 21});
    state.baseOffset = {b: 2, ring: []};
    assert.equal(feed.learnedBaseOffset, 2);
    feed.shiftBaseOffset(-1.5);
    assert.equal(feed.learnedBaseOffset, 0.5);
    assert.equal(state.baseOffset!.b, 0.5);
    feed.shiftBaseOffset(-50);
    assert.equal(feed.learnedBaseOffset, -25, 'within the base offset\'s range');
    feed.setBaseOffset(3);
    assert.equal(state.baseOffset!.b, 3, 'Heating setup\'s start curve sets it outright');
});

test('a base offset nothing has learned is the heat curve\'s estimate at the start, not what was stored', async () => {
    // 0.9 K kept at +3 (which needs 14.8 K), handed over to −13 K at +7.
    const {feed, state} = harness({setpoint: 22.5, baseOffset: {b: -13.1, ring: []}, estimate: 0.86});
    feed.start();
    await feed.cycle();
    assert.equal(feed.learnedBaseOffset, 0.9);
    assert.equal(state.baseOffset!.b, 0.9, 'and it is saved');
});

test('a base offset nothing has learned waits for the heat curve\'s estimate: held, nothing learned on it', async () => {
    let estimate: number | undefined;
    const {feed, state, advance} = harness({setpoint: 22.5, baseOffset: {b: -13.1, ring: []}, estimate: () => estimate});
    feed.start();
    await feed.cycle();
    assert.equal(feed.learnedBaseOffset, -13.1, 'held while the house fit is not in');
    assert.ok(!state.baseOffset!.ring.some((s) => s.usable), 'and no slot learns on it');
    estimate = 0.86;
    advance(SLOT_MS);
    await feed.cycle();
    assert.equal(feed.learnedBaseOffset, 0.9, 'the estimate once it is in');
});

test('a wait clears at the next slot', async () => {
    const {feed, state, advance} = harness({facts: {spaHeating: true}});
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.stopped, 'spa_on');
    state.facts.spaHeating = false;
    await feed.cycle();
    assert.equal(state.writes.length, 0, 'not within the same slot');
    advance(SLOT_MS);
    await feed.cycle();
    assert.equal(feed.state.stopped, undefined);
    assert.equal(state.writes.length, 1);
    assert.equal(state.warnings.at(-1), undefined, 'its warning cleared');
});

test('turning the setting off stops and hands back the real outdoor temperature', async () => {
    const {feed, state} = harness();
    feed.start();
    await feed.cycle();
    state.mode = 'off';
    await feed.cycle();
    await new Promise((r) => setImmediate(r));
    assert.ok(!feed.running);
    assert.equal(state.writes.at(-1), 3, 'last write is the real outdoor temperature');
});

test('the forecast alone keeps it running for as long as there is one', async () => {
    const {feed, state, advance} = harness({sensor: undefined, forecast: 2});
    feed.start();
    for (let slot = 0; slot < 48 * 4; slot++) {
        await feed.cycle();
        assert.equal(feed.state.stopped, undefined, `${slot / 4} h`);
        advance(SLOT_MS);
    }
    assert.deepEqual(state.warnings.filter(Boolean), [], 'the forecast is a normal choice, nothing to warn about');

    state.forecast = undefined;
    await feed.cycle();
    assert.equal(feed.state.stopped, 'no_outdoor', 'a stale forecast is no outdoor temperature');
    assert.equal(state.warnings.at(-1), 'no_outdoor');
    state.forecast = 2;
    await feed.cycle();
    assert.equal(feed.state.stopped, undefined, 'and it carries on by itself when it is back');
    assert.equal(state.warnings.at(-1), undefined);
});

test('a lost outdoor sensor is told while the forecast stands in, until it is back', async () => {
    const {feed, state, advance} = harness({forecast: 2});
    feed.start();
    await feed.cycle();
    state.sensor = undefined;
    state.sensorLost = true;
    advance(SLOT_MS);
    await feed.cycle();
    assert.equal(feed.state.stopped, undefined);
    assert.equal(state.warnings.at(-1), 'sensor_lost');
    const told = state.warnings.length;
    advance(SLOT_MS);
    await feed.cycle();
    assert.equal(state.warnings.length, told, 'once');
    await feed.stop('mode_off', false);
    assert.equal(state.warnings.at(-1), 'sensor_lost', 'an app stop leaves it');
    feed.start();
    assert.equal(state.warnings.at(-1), undefined);
    await feed.cycle();
    assert.equal(state.warnings.at(-1), 'sensor_lost');
    await feed.stop();
    assert.equal(state.warnings.at(-1), undefined, 'Autopilot off clears it');
    feed.start();
    await feed.cycle();
    state.sensor = 3;
    state.sensorLost = false;
    advance(SLOT_MS);
    await feed.cycle();
    assert.equal(state.warnings.at(-1), undefined, 'cleared');
});

test('stop on a feed that never ran writes nothing', async () => {
    const {feed, state} = harness();
    await feed.stop();
    assert.equal(state.writes.length, 0);
});

test('the feed stands aside while the pump is cooling', () => {
    assert.equal(stopReason({thresholds: {}, cooling: true}, true), 'cooling');
    assert.equal(stopReason({thresholds: {}, cooling: false}, true), undefined);
});

test('solar surplus left for heating lowers those slots\' price toward what an export earns', () => {
    const forecast = [{te: 3, sun: 0, price: 2, spot: 0.4}, {te: 3, sun: 0, price: 2, spot: 0.4}, {te: 3, sun: 0, price: 2}];
    const lever = 0.15; // kW per K: a 2 K pre-heat draws 0.1 kW of electricity at COP 3
    const draw = lever * SURPLUS_SHIFT_K / 3;
    const out = surplusPrices(forecast, 100, new Map([[100, draw], [101, draw / 2], [102, 5]]), lever);
    assert.equal(out[0].price, 0.4, 'fully covered: the export price');
    assert.ok(Math.abs(out[1].price - 1.2) < 1e-9, 'half covered: half and half');
    assert.equal(out[2].price, 0, 'no spot known: an export earns nothing');
    assert.equal(surplusPrices(forecast, 100, undefined, lever), forecast, 'no generator: unchanged');
});

test('live plans count forecast sun only at the trust given, 0 until the sun term has earned it', () => {
    const sunny = input({forecast: Array.from({length: 96}, (_, k) => ({te: 3, sun: k >= 40 && k < 56 ? 600 : 0, price: 1}))});
    const without = planLive(sunny, PROFILE_LIMITS.balanced, 0);
    const withSun = planLive(sunny, PROFILE_LIMITS.balanced, 0.74);
    assert.ok(Math.min(...withSun.biases.slice(36, 56)) <= Math.min(...without.biases.slice(36, 56)),
        'with sun expected it eases off at least as much around it');
    assert.deepEqual(without.biases, planLive({...sunny, forecast: sunny.forecast.map((s) => ({...s, sun: 0}))}, PROFILE_LIMITS.balanced).biases,
        'trust 0 is the same as no sun at all');
});

// The S1155's learned curve at curve 5, offset +6 (2026-11-14), 2 K knots: supply reaches indoor
// near a fed 29 °C and the 20 °C floor near 36 °C.

test('the coast goes as deep as the owner\'s curve needs to stop heating, as far as the curve is learned', () => {
    const fine: SupplyCurve = {knots: Array.from({length: 29}, (_, i) => -8 + 2 * i), points: 859,
        supply: [44.1, 43.3, 42.6, 41.8, 41, 40.2, 39.3, 38.4, 37.5, 36.6, 35.6, 34.6, 33.4, 31.9, 30.2, 28.3, 26.3, 24.4,
            22.9, 21.8, 21, 20.4, 20.1, 19.8, 19.7, 19.7, 19.7, 19.7, 19.7]};
    const withCurve = input({forecast: forecast().map((s) => ({...s, te: 2})), mean: 22, supply: fine, heatPerSupplyK: 0.255});
    // Supply = indoor (22) at a fed ~29 °C; from 2 °C outside that is a 26–27 K coast.
    const depth = curveCoastDepth(withCurve)!;
    assert.ok(depth >= 25 && depth <= 28, String(depth));
    assert.equal(liveLimits(PROFILE_LIMITS.comfort, withCurve).maxCoastBias, depth);
    // Never shallower than the profile's own, and nothing changes without a learned curve.
    assert.equal(liveLimits(PROFILE_LIMITS.save, {...withCurve, forecast: forecast().map((s) => ({...s, te: 20}))}).maxCoastBias, 15);
    assert.equal(liveLimits(PROFILE_LIMITS.comfort, input()), PROFILE_LIMITS.comfort);
    // Learned only to 10 °C: the depth stops there, never on a guessed shape.
    const short: SupplyCurve = {knots: fine.knots.slice(0, 10), supply: fine.supply.slice(0, 10), points: 200};
    assert.equal(curveCoastDepth({...withCurve, supply: short}), 8);
});

test('live plans along the learned curve when it exists, and the curve still holds comfort at no bias', () => {
    const fine: SupplyCurve = {knots: Array.from({length: 29}, (_, i) => -8 + 2 * i), points: 859,
        supply: [44.1, 43.3, 42.6, 41.8, 41, 40.2, 39.3, 38.4, 37.5, 36.6, 35.6, 34.6, 33.4, 31.9, 30.2, 28.3, 26.3, 24.4,
            22.9, 21.8, 21, 20.4, 20.1, 19.8, 19.7, 19.7, 19.7, 19.7, 19.7]};
    const pump = livePump(input({supply: fine, heatPerSupplyK: 0.255}));
    assert.equal(pump.shiftOnly, true);
    assert.deepEqual(livePump(input()), {lever: 0.5 * house.heatLoss, heldAt: 21.5});
    // No bias: what holds comfort, whatever indoor is now.
    const hold = pumpHeat(house, 21.5, 3, 3, pump, 20);
    assert.ok(Math.abs(hold - pumpHeat(house, 21.5, 3, 3, {}, undefined)) < 1e-9);
    // A coast to where the curve's supply reaches indoor cuts more than the lever's straight line says.
    const deep = pumpHeat(house, 21.5, 3, 28, pump, 21.5);
    const lever = pumpHeat(house, 21.5, 3, 28, {lever: 0.104}, undefined);
    assert.ok(deep < lever, `${deep} < ${lever}`);
});

test('while hot water has the compressor the house gets nothing, and the pump does not make it up (2026-11-27)', () => {
    const fc = forecast().map((s, k) => ({...s, price: 1, busy: k >= 8 && k < 16}));
    const free = simulate(house, 21.5, {ti: start.ti, tm: start.tm, curve: 3, bias: 0}, forecast().map((s) => ({...s, price: 1})),
        new Array(96).fill(0));
    const run = simulate(house, 21.5, {ti: start.ti, tm: start.tm, curve: 3, bias: 0}, fc, new Array(96).fill(0));
    for (let k = 8; k < 16; k++) assert.equal(run.heat[k], 0, `no heat in slot ${k}`);
    assert.ok(run.ti[15] < free.ti[15] - 0.05, 'the house cools during the charge');
    // Degree minutes hold still on the S1155: the heat missed is not delivered afterwards. The
    // curve asks for a little more of a cooler house, nothing like the 2 h it missed.
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const missed = sum(free.heat.slice(8, 16));
    const back = sum(run.heat.slice(16)) - sum(free.heat.slice(16));
    assert.ok(back < 0.2 * missed, `made up ${back.toFixed(2)} of ${missed.toFixed(2)} kWh`);
    assert.ok(run.ti[40] < free.ti[40], 'the house is still cooler hours later');
    assert.deepEqual(withHotwater(forecast().slice(0, 2), [false, true]).map((s) => !!s.busy), [false, true]);
});

test('the plan covers a hot water run itself: owed warmth after it, or a pre-heat before (2026-11-27)', () => {
    const fc = forecast().map((s, k) => ({...s, price: 1, busy: k >= 8 && k < 16}));
    const plan = planLive(input({curve: 3, forecast: fc}), PROFILE_LIMITS.comfort);
    const after = plan.biases.slice(0, 24).reduce((a, b) => a + Math.max(0, b), 0);
    assert.ok(after > 0, `warms the house around the run: ${plan.biases.slice(0, 24).map((b) => b.toFixed(1)).join(' ')}`);
});

// A flat price, so the plan is about the thermostat, not the price. The house sits at 21.5 °C.
const flat = (): ShiftInput => input({curve: 3, forecast: Array.from({length: 96}, () => ({te: 3, sun: 0, price: 1}))});

test('Autopilot plans around the thermostat: a house below it is pre-heated, and Expected climbs to it', async () => {
    const {feed, state} = harness({plan: flat(), setpoint: 22.5});
    feed.start();
    await feed.cycle();
    assert.ok(feed.state.bias > 0, 'pre-heats: fed colder than the real outdoor temperature');
    assert.ok(state.writes[0] < 3);
    const indoor = feed.state.indoor!;
    assert.ok(indoor[indoor.length - 1] > 22.3, 'the expected path reaches the thermostat within the plan');
    assert.equal(feed.state.setpoint, 22.5);
    assert.equal(state.records[0].setpoint, 22.5, 'the shadow log carries the setpoint');
});

test('a house above the thermostat is eased off toward it', async () => {
    const {feed, state} = harness({plan: flat(), setpoint: 20.5});
    feed.start();
    await feed.cycle();
    assert.ok(feed.state.bias < 0 && state.writes[0] > 3, 'fed warmer, so the pump heats less');
});

test('live, the base offset learns a house that stays under the thermostat; Simulated holds it', async () => {
    // The house stays at 21.5 °C whatever is fed.
    const live = harness({plan: flat(), setpoint: 22, indoor: 21.5});
    live.feed.start();
    for (let i = 0; i < MIN_USABLE + 8; i++) { live.advance(SLOT_MS); await live.feed.cycle(); }
    assert.ok(live.state.baseOffset!.ring.length >= MIN_USABLE, 'a slot a feed');
    assert.ok(live.state.baseOffset!.b > 0, 'colder than the thermostat: it learns more heat');
    assert.ok(live.state.saves > 0, 'and it is kept across restarts');
    const sim = harness({plan: flat(), setpoint: 22, indoor: 21.5, mode: 'test'});
    sim.feed.start();
    for (let i = 0; i < MIN_USABLE + 8; i++) { await sim.feed.cycle(); sim.advance(SLOT_MS); }
    assert.equal(sim.state.baseOffset!.b, 0);
    assert.ok(sim.state.baseOffset!.ring.every((s) => !s.usable), 'Simulated slots never teach it');
    assert.equal(sim.state.writes.length, 0, 'and nothing is written');
});

test('without a thermostat the plan centres on the house\'s own level, as before', async () => {
    const {feed, state} = harness({plan: flat()});
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.setpoint, undefined);
    assert.equal(state.writes[0], 3, 'a flat price and a house at its level: nothing to shift');
});

test('no outdoor temperature right after a start waits quietly, and is told if it lasts', async () => {
    const {OUTDOOR_GRACE_MS} = await import('../lib/autopilot/live');
    const {feed, state, advance} = harness({sensor: undefined, forecast: undefined});
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.stopped, 'no_outdoor');
    assert.ok(!state.warnings.includes('no_outdoor'), 'the first sensor reading is still on its way');
    advance(OUTDOOR_GRACE_MS + 60_000);
    await feed.cycle();
    assert.ok(state.warnings.includes('no_outdoor'), 'still none after the start-up minutes: told');
});

test('the wait for the first outdoor reading after a start counts as starting up, not as a pause', async () => {
    const {OUTDOOR_GRACE_MS} = await import('../lib/autopilot/live');
    const {feed, state, advance} = harness({sensor: undefined, forecast: undefined});
    feed.start();
    await feed.cycle();
    assert.equal(feed.startingUp, true);
    assert.equal(feed.state.startingUp, true, 'the status and the widget see it');
    const told = state.changes;
    advance(OUTDOOR_GRACE_MS + 60_000);
    await feed.cycle();
    assert.equal(feed.startingUp, false, 'still none after the start-up minutes: a real pause');
    assert.equal(feed.state.startingUp, undefined);
    assert.ok(state.changes > told, 'the status is told, so it turns from Starting to Paused');
});

test('after a quick restart the plan carries on from the shift the pump still holds (2026-11-26)', async () => {
    // Real outdoor 3 °C; input 1 still shows the feed from before the restart, 2.5 K warmer.
    const {feed, state} = harness({input1: 0.5});
    feed.start();
    await feed.cycle();
    assert.ok(state.logs.some((l) => l.includes('still holds a 2.5 K shift')), state.logs.join('\n'));
    const fresh = harness();
    fresh.feed.start();
    await fresh.feed.cycle();
    assert.notDeepEqual(feed.state.biases, fresh.feed.state.biases, 'planned from the held shift, not from 0');
});

test('a restart resumes: the first plan after it is the plan the running feed makes (2026-11-27)', async () => {
    // A pre-heat ahead of the peak, a thermostat the house is under: plan, base offset (with its ring
    // and the slot being fed in it) and the pump's held feed all carry state a restart used to drop.
    const over = {setpoint: 22};
    const a = harness({...over, baseOffset: {b: 1.3, ring: []}});
    a.feed.start();
    for (let k = 0; k < MIN_USABLE + 6; k++) { await a.feed.cycle(); a.advance(SLOT_MS); }
    assert.ok(a.state.baseOffset!.ring.length);
    // Stored state as a restart finds it, before the running feed's next cycle.
    const stored = {baseOffset: JSON.parse(JSON.stringify(a.state.baseOffset)), resume: JSON.parse(JSON.stringify(a.state.resume))};
    const b = harness({...over, ...stored, now: a.now(), input1: a.input1()});
    await a.feed.cycle();
    b.feed.start();
    await b.feed.cycle();
    assert.ok(a.feed.state.biases && b.feed.state.biases);
    const gap = Math.max(...a.feed.state.biases!.map((v, k) => Math.abs(v - b.feed.state.biases![k])));
    assert.ok(gap < 0.05, `restarted plan within 0.05 K of the running one (off by ${gap.toFixed(3)} K)`);
    assert.equal(b.feed.state.baseOffset, a.feed.state.baseOffset, 'the base offset carries on');
    assert.deepEqual(b.state.baseOffset, a.state.baseOffset, 'and so does its ring');
    assert.ok(Math.abs(b.feed.state.bias - a.feed.state.bias) < 0.05, 'and so does the fed shift');
});

/** One step into a coast of 3 K: any plan that may step again does. */
async function easingOff(input1?: number, ends = -2) {
    const over = {setpoint: 21.5, plan: input({curve: 3, forecast: forecast().map((s, k) => ({...s, price: k < 16 ? 4 : 1}))})};
    const h = harness({...over, input1});
    h.feed.start();
    await h.feed.cycle();
    const {bias, biases} = h.feed.state;
    assert.ok(bias === ends && biases![1] < ends, `on its way down: ${bias} K, then ${biases![1]} K`);
    return {...h, over, bias, biases};
}

test('a replan within the slot, hot water moving its run, does not step the plan again (2027-01-01)', async () => {
    const {feed, advance, bias, biases} = await easingOff();
    for (let k = 0; k < 3; k++) {
        feed.replanSoon();
        advance(7000);
        await feed.cycle();
        assert.deepEqual(feed.state.biases, biases, `replan ${k + 1}`);
        assert.equal(feed.state.bias, bias);
    }
});

test('a restart within the slot keeps the plan and the shift fed (2027-01-01)', async () => {
    const a = await easingOff();
    a.advance(60_000);
    let {resume, baseOffset} = a.state, input1 = a.input1();
    // Two restarts in the same slot, each followed by the replan hot water's first plan asks for.
    for (let k = 0; k < 2; k++) {
        await a.feed.stop('mode_off', false);
        const b = harness({...a.over, resume, baseOffset, input1, now: a.now()});
        b.feed.start();
        await b.feed.cycle();
        b.feed.replanSoon();
        b.advance(7000);
        await b.feed.cycle();
        assert.deepEqual(b.feed.state.biases, a.biases, `restart ${k + 1}`);
        assert.equal(b.feed.state.bias, a.bias);
        ({resume, baseOffset} = b.state);
        input1 = b.input1();
    }
});

test('a restart within the slot keeps the shift also when it ended near 0', async () => {
    // From a 2 K pre-heat: one step down, and the pump is fed the outdoor temperature as it is.
    const a = await easingOff(1, 0);
    const {resume, baseOffset} = a.state;
    const b = harness({...a.over, resume, baseOffset, input1: a.input1(), now: a.now()});
    b.feed.start();
    await b.feed.cycle();
    assert.deepEqual(b.feed.state.biases, a.biases);
    assert.equal(b.feed.state.bias, a.bias);
});

test('a restart in the next slot steps once, as the running feed does', async () => {
    const a = await easingOff();
    const {resume, baseOffset} = JSON.parse(JSON.stringify(a.state));
    a.advance(SLOT_MS);
    const b = harness({...a.over, resume, baseOffset, input1: a.input1(), now: a.now()});
    b.feed.start();
    await a.feed.cycle();
    await b.feed.cycle();
    assert.equal(b.feed.state.bias, a.feed.state.bias);
    assert.deepEqual(b.feed.state.biases, a.feed.state.biases);
});

test('once the write has run out, input 1 is the wired sensor and nothing is carried on', async () => {
    const {feed, state} = harness({input1: 3.6});
    feed.start();
    await feed.cycle();
    const fresh = harness();
    fresh.feed.start();
    await fresh.feed.cycle();
    assert.ok(!state.logs.some((l) => l.includes('still holds')));
    assert.deepEqual(feed.state.biases, fresh.feed.state.biases);
});

test('the held shift is read once the first outdoor temperature is in, and only right after a start', async () => {
    const {feed, state, advance} = harness({input1: 0.5, sensor: undefined});
    feed.start();
    await feed.cycle();
    assert.equal(feed.state.stopped, 'no_outdoor');
    state.sensor = 3;
    advance(30_000);
    await feed.cycle();
    assert.equal(feed.state.stopped, undefined);
    assert.ok(state.logs.some((l) => l.includes('still holds a 2.5 K shift')), state.logs.join('\n'));
    // Past the write's 5 min the pump is on the wired sensor whatever input 1 shows.
    const late = harness({input1: 0.5, sensor: undefined});
    late.feed.start();
    await late.feed.cycle();
    late.state.sensor = 3;
    late.advance(SLOT_MS);
    await late.feed.cycle();
    assert.ok(!late.state.logs.some((l) => l.includes('still holds')));
});

test('the hour line says what the plan expects indoors and the hot water hours it plans around', async () => {
    const fc = forecast().map((s, k) => ({...s, busy: k >= 8 && k < 12}));
    const {feed, state} = harness({setpoint: 21.5, plan: input({curve: 3, forecast: fc})});
    feed.start();
    await feed.cycle();
    const line = state.logs.find((l) => l.startsWith('Autopilot heating hour:'));
    assert.ok(line?.includes('plan expects indoor 3 h '), line);
    assert.ok(line?.includes('hot water in the next 12 h from +2.00 h for 1.00 h'), line);
    assert.ok(line?.includes('base offset 0.00 at home 21.5, gap - K (needs 48 usable slots), w 6.0'), line);
});

test('at local midnight the day\'s line comes first: mean error, indoor spread, heating cost', async () => {
    // History records each slot's indoor (the base offset reads only that, never the model's input).
    const h = harness({setpoint: 22, plan: input({curve: 3, ti: 21.5}), indoor: 21.5});
    let hour = 23;
    (h.feed as any).hooks.outdoor = () => ({sensor: 3, forecast: undefined, localHour: hour, bias: newForecastBias()});
    (h.feed as any).hooks.dayCost = () => '4.20 (24 of 24 h known)';
    h.feed.start();
    for (let k = 0; k < 4; k++) { await h.feed.cycle(); h.advance(SLOT_MS); }
    hour = 0;
    await h.feed.cycle();
    const day = h.state.logs.find((l) => l.startsWith('Autopilot heating day:'));
    assert.ok(day?.includes('mean error -0.50 K, indoor spread 0.00 K (4 slots), heating cost 4.20 (24 of 24 h known)'), day);
});

test('an app stop leaves the shift in force for the next start; an owner\'s stop hands it back', async () => {
    const app = harness({setpoint: 22});
    app.feed.start();
    await app.feed.cycle();
    const writes = app.state.writes.length;
    await app.feed.stop('mode_off', false);
    assert.equal(app.state.writes.length, writes, 'no write when the app stops');
    assert.ok(app.state.resume!.biases.length > 0, 'the plan in force is kept to resume');
    const owner = harness({setpoint: 22});
    owner.feed.start();
    await owner.feed.cycle();
    await owner.feed.stop('mode_off');
    assert.equal(owner.state.writes.at(-1), 3, 'the real outdoor temperature, once');
    assert.deepEqual(owner.state.resume!.biases, [], 'and nothing to carry on from');
});

test('a restart without the model feeds the plan in force within its own limits, and keeps the bias last fed', () => {
    const limits = coverPlan(PROFILE_LIMITS.comfort, [-14, 2, 5]);
    assert.equal(limits.maxCoastBias, 14);
    assert.equal(limits.maxBias, PROFILE_LIMITS.comfort.maxBias, 'never narrowed');
    assert.deepEqual(readResume({slot: 5, biases: [1], bias: -6.3}), {slot: 5, biases: [1], bias: -6.3});
    assert.deepEqual(readResume({slot: 5, biases: [1], bias: 'x'}), {slot: 5, biases: [1]});
    assert.deepEqual(readResume({slot: 5, biases: [1], bias: -6, began: {slot: 5, bias: -4}}), {slot: 5, biases: [1], bias: -6, began: {slot: 5, bias: -4}});
    assert.deepEqual(readResume({slot: 5, biases: [1], began: {slot: 5}}), {slot: 5, biases: [1]});
});
