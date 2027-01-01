// Autopilot's analytics: the buckets, the edge triggers and the daily scores (lib/autopilot/analytics.ts).
import {test} from 'node:test';
import assert from 'node:assert';
import {
    COLD_TOP_C, Edge, FORECAST_SLOTS, IndoorForecast, analyticsSmartMode, heatingBlock, heatingDayScore, hotwaterDayScore, kelvinBucket,
    TankDay, leverBlock, ratioBucket, solarShareBucket, tankDayUpdate,
} from '../lib/autopilot/analytics';
import {ComfortDay, addComfortSlot, readComfortDays} from '../lib/autopilot/comfort-days';
import {resumePlan} from '../lib/autopilot/hotwater-controller';

const HOUR = 3_600_000;

test('Smart mode: the internal test run is "simulation"; the rest keep their names', () => {
    assert.strictEqual(analyticsSmartMode('test'), 'simulation');
    for (const m of ['off', 'spa', 'autopilot'] as const) assert.strictEqual(analyticsSmartMode(m), m);
});

test('ratio bucket: edges fall where the taxonomy says', () => {
    assert.deepStrictEqual([0, 0.49, 0.5, 0.79, 0.8, 1, 1.25, 1.26, 2, 2.01].map(ratioBucket),
        ['<0.5', '<0.5', '0.5-0.8', '0.5-0.8', '0.8-1.25', '0.8-1.25', '0.8-1.25', '1.25-2', '1.25-2', '>2']);
    assert.strictEqual(ratioBucket(NaN), undefined);
    assert.strictEqual(ratioBucket(-1), undefined);
    assert.strictEqual(ratioBucket(Infinity), undefined);
});

test('kelvin bucket', () => {
    assert.deepStrictEqual([0, 0.29, 0.3, 0.69, 0.7, 1.5, 1.51].map(kelvinBucket),
        ['<0.3', '<0.3', '0.3-0.7', '0.3-0.7', '0.7-1.5', '0.7-1.5', '>1.5']);
    assert.strictEqual(kelvinBucket(NaN), undefined);
});

test('solar share bucket', () => {
    assert.deepStrictEqual([0, 0.01, 0.49, 0.5, 1].map(solarShareBucket), ['0', '<50%', '<50%', '>=50%', '>=50%']);
});

test('blocks: lever skips that block map; the rest are not a block', () => {
    assert.strictEqual(leverBlock('hot water off'), 'hot_water_off');
    assert.strictEqual(leverBlock('smart price adaption'), 'spa_on');
    assert.strictEqual(leverBlock('smart control'), 'smart_control');
    assert.strictEqual(leverBlock('daily limit'), 'daily_limit');
    assert.strictEqual(leverBlock('rescue limit'), 'daily_limit', 'a refused rescue is the same block in analytics');
    for (const skip of ['tank hot enough', 'no tank reading', 'no stop reading']) assert.strictEqual(leverBlock(skip), undefined);
    assert.strictEqual(heatingBlock('spa_on'), 'spa_on');
    assert.strictEqual(heatingBlock('room_control'), 'room_control');
    assert.strictEqual(heatingBlock('mode_off'), undefined);
    assert.strictEqual(heatingBlock('no_model'), undefined);
    assert.strictEqual(heatingBlock(undefined), undefined);
});

test('edge: the first value and each change, never a repeat', () => {
    const e = new Edge<string | undefined>();
    assert.deepStrictEqual(['a', 'a', 'a', 'b', 'b', undefined, undefined, 'b'].map((v) => e.changed(v)),
        [true, false, false, true, false, true, false, true]);
});

test('edge as the hot water lever uses it: one event per block, a start re-arms it', () => {
    // What startCharge does each planned start: a block is told once; a skip that is not a block
    // leaves it standing; a real start clears it.
    const edge = new Edge<string | undefined>();
    const told: string[] = [];
    const attempt = (skip?: string) => {
        if (skip === undefined) return void edge.changed(undefined);
        const block = leverBlock(skip);
        if (block && edge.changed(block)) told.push(block);
    };
    for (const s of ['daily limit', 'daily limit', 'tank hot enough', 'daily limit', undefined, 'daily limit', 'smart control'])
        attempt(s);
    assert.deepStrictEqual(told, ['daily_limit', 'daily_limit', 'smart_control']);
});

test('tank day: keeps the lowest volume and top, and whether it went under the net; same object when unchanged', () => {
    let d: TankDay = {from: 0};
    d = tankDayUpdate(d, {litres: 120.4, top: 52.34}, 40);
    assert.deepStrictEqual(d, {from: 0, minLitres: 120, minTop: 52.3});
    const same = tankDayUpdate(d, {litres: 150, top: 55}, 40);
    assert.strictEqual(same, d);
    d = tankDayUpdate(d, {litres: 35, top: 38}, 40);
    assert.deepStrictEqual(d, {from: 0, minLitres: 35, minTop: 38, belowNet: true});
    assert.strictEqual(tankDayUpdate(d, {}, 40), d);
    // No safety net: never below it.
    assert.strictEqual(tankDayUpdate({from: 0, minLitres: 0}, {litres: 0}, 0).belowNet, undefined);
});

test('hot water day score: ratios and counts, nothing absolute', () => {
    const score = hotwaterDayScore({
        day: {from: 0, minLitres: 30, minTop: COLD_TOP_C - 1, belowNet: true}, now: 24 * HOUR,
        charges: [{by: 'autopilot', price: 0.5, surplusShare: 1}, {by: 'autopilot', price: 0.7, surplusShare: 0}, {by: 'pump'}],
        drawKwh: 9, expectedKwh: 6, dayMeanPrice: 1, simulation: true,
    });
    assert.deepStrictEqual(score, {
        role: 'hotwater', fell_below_net: true, ran_cold: true, charges_autopilot: 2, charges_device: 1, simulation: true,
        use_vs_expected: '1.25-2', price_vs_day_mean: '0.5-0.8', solar_share: '<50%',
    });
    for (const v of Object.values(score!)) assert.ok(typeof v !== 'number' || Number.isInteger(v), 'only counts are numbers');
});

test('hot water day score: what cannot be worked out is left out; a short window is no day', () => {
    assert.strictEqual(hotwaterDayScore({day: {from: 0}, now: 19 * HOUR, charges: [], simulation: false}), undefined);
    assert.deepStrictEqual(hotwaterDayScore({day: {from: 0}, now: 24 * HOUR, charges: [], drawKwh: 5, expectedKwh: 0, simulation: false}),
        {role: 'hotwater', fell_below_net: false, ran_cold: false, charges_autopilot: 0, charges_device: 0, simulation: false});
});

test('the saved plan keeps the tank day across a restart', () => {
    const resumed = resumePlan({events: [], day: {from: 1000, minLitres: 80}}, 2000);
    assert.deepStrictEqual(resumed?.day, {from: 1000, minLitres: 80});
    assert.strictEqual(resumePlan({events: [], day: {from: 3000}}, 2000)?.day, undefined);
    const now = Date.parse('2026-11-15T12:00:00Z'), slot = (ms: number) => Math.floor(ms / 900_000);
    assert.deepStrictEqual(resumePlan({events: [], charged: [slot(now - 3_600_000), slot(now - 3 * 86_400_000)]}, now)?.charged,
        [slot(now - 3_600_000)], 'the charges done are kept two days');
});

/** Feed heating's day `n` slots of `ti` on `date` from `slot0`. */
/** One heating day as the saved log holds it. */
function logged(n: number, ti: (k: number) => number, extra: {miss?: number; simulation?: boolean} = {}, days: ComfortDay[] = [], from = 0) {
    for (let k = from; k < n; k++)
        days = addComfortSlot(days, {slot: k, date: '2026-11-13', ti: ti(k), comfort: 21, lower: 1, upper: 1, ...extra});
    return days;
}

test('heating day: off-target and outside range bucketed', () => {
    // 96 slots: 80 at comfort, 16 (4 h) 2 K under, outside the ±1 K range. Mean |off| = 16 × 2 / 96 = 0.33 K.
    assert.deepStrictEqual(heatingDayScore(logged(96, (k) => (k < 80 ? 21 : 19))[0]),
        {role: 'heating', indoor_off_target: '0.3-0.7', hours_outside_range: 4, simulation: false});
    assert.deepStrictEqual(heatingDayScore(logged(96, () => 21, {miss: 0.5, simulation: true})[0]),
        {role: 'heating', indoor_off_target: '<0.3', hours_outside_range: 0, simulation: true, forecast_error: '0.3-0.7'});
});

test('heating day: a restart keeps the day, a slot counts once, and under 20 h is not scored', () => {
    const before = logged(50, () => 19);
    // The app starts again in slot 49, from what was saved.
    const saved = readComfortDays(JSON.parse(JSON.stringify(before)));
    const day = logged(96, () => 21, {}, saved, 49)[0];
    assert.strictEqual(day.slots, 96);
    assert.strictEqual(heatingDayScore(day)?.hours_outside_range, 13);
    assert.strictEqual(heatingDayScore(logged(79, () => 21)[0]), undefined);
});

test('the 6 h indoor forecast: the first one for a slot counts, and old ones go', () => {
    const f = new IndoorForecast();
    f.predict(0, 21.5);
    f.predict(0, 30); // a replan in the same slot keeps the first prediction
    assert.strictEqual(FORECAST_SLOTS, 24);
    assert.strictEqual(f.miss(23, 21), undefined);
    assert.strictEqual(f.miss(24, 21), 0.5);
    assert.strictEqual(f.miss(25, 21), undefined);
    assert.strictEqual(f.miss(24, 21), undefined);
});

test('shown widgets: a widget reports itself, saved at most daily, dropped after 14 days', async () => {
    const {noteShown, shownWidgets, SHOWN_KEEP_MS, SHOWN_SAVE_MS} = await import('../lib/analytics');
    const t0 = 1_000_000_000_000;
    let first = noteShown(undefined, 'savings', t0);
    assert.deepStrictEqual(first, {save: {savings: t0}, changed: true}, 'a first widget is new');
    assert.deepStrictEqual(noteShown(first.save, 'savings', t0 + 5_000), {changed: false}, 'polling writes nothing');
    const later = noteShown(first.save, 'savings', t0 + SHOWN_SAVE_MS);
    assert.deepStrictEqual(later, {save: {savings: t0 + SHOWN_SAVE_MS}, changed: false}, 'a day on: saved again, same set');
    const two = noteShown(later.save, 'autopilot', t0 + SHOWN_SAVE_MS);
    assert.strictEqual(two.changed, true);
    assert.deepStrictEqual(shownWidgets(two.save, t0 + SHOWN_SAVE_MS), ['autopilot', 'savings'], 'a sorted set');
    // Savings not shown for 14 days: it drops out, the next note says so.
    const end = t0 + SHOWN_SAVE_MS + SHOWN_KEEP_MS;
    assert.deepStrictEqual(shownWidgets(two.save, end), []);
    const back = noteShown({savings: t0, autopilot: end - 1000}, 'autopilot', end);
    assert.deepStrictEqual(back, {save: {autopilot: end}, changed: true}, 'a pruned widget changes the set');
    assert.deepStrictEqual(shownWidgets('junk', t0), []);
});
