import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DM_SLOTS, coolestRoom, hotwaterCostPerDay, insightsPayload, perDay, readInsightsWindow, seasonStart} from '../lib/companion-insights';
import {FIELDS, Field} from '../lib/autopilot/history';
import {SLOT_MS} from '../lib/autopilot/prices';
import {CompanionError} from '../lib/companion';

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 4, 12, 0);
const localDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const SEASON = Date.UTC(2026, 8, 1);
const win = (period: '7d' | '30d' | 'season') => readInsightsWindow({period}, now, SEASON);

function slot(over: Partial<Record<Field, number>>): Record<Field, number> {
    const v = Object.fromEntries(FIELDS.map((f) => [f, NaN])) as Record<Field, number>;
    return Object.assign(v, over);
}

/** Every slot of the last `days` days: 2 kW, half heating and half hot water, price rising through
 *  each day, heating heat produced at 3 kWh per kWh used and hot water at 2. */
function history(days: number) {
    const last = Math.floor(now / SLOT_MS) - 1, first = last - days * 96 + 1;
    const map = new Map<number, Record<Field, number>>();
    let q = 0, p = 0;
    for (let s = first; s <= last; s++) {
        const kwh = 2000 * 0.25 / 1000;
        q += kwh * 0.5 * 3; p += kwh * 0.5 * 3 + kwh * 0.5 * 2;
        const minuteOfDay = (s * SLOT_MS % DAY) / 60_000;
        map.set(s, slot({pw: 2000, heat: 0.5, dhw: 0.5, aux: 0, qmeter: q, pmeter: p, price: 1 + minuteOfDay / 1440,
            te: -2, bt1: -5, ti: 22, tsup: 35, tcalc: 34, hz: s % 2 ? 45 : 0, dm: -100, tesrc: 1001}));
    }
    return (s: number) => map.get(s);
}

test('insights: daily COP per function from the meters, totals over the period', () => {
    const r = insightsPayload({window: win('7d'), get: history(8), localDate});
    const full = r.daily.filter((d) => d.kwhHeating > 10);
    assert.ok(full.length >= 6);
    for (const d of full) {
        assert.ok(Math.abs(d.copHeating! - 3) < 0.05, `heating ${d.copHeating}`);
        assert.ok(Math.abs(d.copHotwater! - 2) < 0.05, `hot water ${d.copHotwater}`);
    }
    assert.ok(Math.abs(r.totals.copHeating! - 3) < 0.05);
    assert.equal(r.outdoorSource, 'sensor');
});

test('insights: price paid and the share of kWh in the cheapest and dearest thirds', () => {
    const r = insightsPayload({window: win('7d'), get: history(7), localDate});
    const d = r.daily.find((x) => x.kwhHeating > 10)!;
    // Flat use across a rising price: each third holds a third of the kWh, and paid = the mean.
    assert.ok(Math.abs(d.cheap! - 1 / 3) < 0.02 && Math.abs(d.dear! - 1 / 3) < 0.02);
    assert.ok(Math.abs(d.paid! - d.avgPrice!) < 0.01);
});

test('insights: temperatures on one axis, sent BT1 apart from the real outdoor, sensors averaged in', () => {
    const t0 = now - 7 * DAY;
    const sensors = [{name: 'Living room', points: Array.from({length: 7 * 24}, (_, h) => ({t: t0 + h * 3_600_000 + 60_000, v: 21 + (h % 2)}))}];
    const r = insightsPayload({window: win('7d'), get: history(7), localDate, sensors});
    assert.equal(r.stepMinutes, 60);
    const p = r.series.find((x) => x.outdoor !== null)!;
    assert.equal(p.outdoor, -2);
    assert.equal(p.sent, -5);
    assert.equal(r.sensors[0].values.length, r.series.length);
    assert.ok(r.sensors[0].values.some((v) => v === 21) && r.sensors[0].values.some((v) => v === 22));
    assert.equal(insightsPayload({window: win('30d'), get: history(28), localDate}).stepMinutes, 180);
    assert.equal(insightsPayload({window: win('season'), get: history(28), localDate}).stepMinutes, 1440);
});

test('insights: degree minutes for 48 h with the start lines, frequency shares of running time', () => {
    const r = insightsPayload({window: win('7d'), get: history(7), localDate, dmStart: -60, dmAdditionDiff: 400});
    assert.equal(r.degreeMinutes.values.length, DM_SLOTS);
    assert.equal(r.degreeMinutes.compressorStart, -60);
    assert.equal(r.degreeMinutes.additionStart, -460);
    assert.deepEqual(r.hz, [{from: 40, to: 50, share: 1}]);
});

test('insights: an empty history gives empty days and nulls, not errors', () => {
    const r = insightsPayload({window: win('7d'), get: () => undefined, localDate});
    assert.ok(r.daily.length >= 7 && r.daily.every((d) => d.copHeating === null && d.paid === null && d.kwhHeating === 0));
    assert.equal(r.totals.copHeating, null);
    assert.equal(r.historyFrom, null);
    assert.ok(r.series.every((p) => p.indoor === null));
    assert.equal(r.outdoorSource, null);
});

test('perDay: rise per local day from a counter, a reset counts as nothing', () => {
    const t = Date.UTC(2026, 11, 1);
    const m = perDay([{t, v: 100}, {t: t + 20 * 3_600_000, v: 106}, {t: t + DAY + 3_600_000, v: 108}, {t: t + DAY + 20 * 3_600_000, v: 113},
        {t: t + 2 * DAY + 3_600_000, v: 2}], localDate);
    assert.deepEqual([...m], [['2026-12-01', 6], ['2026-12-02', 7], ['2026-12-03', 0]]);
});

test('readInsightsWindow: 7 days, 30 days or the season, or a chosen range inside the season', () => {
    assert.equal(readInsightsWindow({}, now, SEASON).period, '7d');
    const m = readInsightsWindow({period: '30d'}, now, SEASON);
    assert.equal(m.until - m.from, 30 * DAY);
    assert.equal(readInsightsWindow({period: 'season'}, now, SEASON).from, SEASON);
    assert.throws(() => readInsightsWindow({period: '28d'}, now, SEASON), CompanionError);
    const w = readInsightsWindow({from: String(SEASON - 40 * DAY), until: String(SEASON + 10 * DAY)}, now, SEASON);
    assert.equal(w.period, null);
    assert.equal(w.from, SEASON);
    assert.throws(() => readInsightsWindow({from: String(now - 3_600_000), until: String(now - 3_000_000)}, now, SEASON), CompanionError);
    assert.throws(() => readInsightsWindow({from: 'x', until: String(now)}, now, SEASON), CompanionError);
});

test('seasonStart: 1 September, the year before until then; 1 March in the south', () => {
    const ym = (ms: number) => ({y: new Date(ms).getUTCFullYear(), m: new Date(ms).getUTCMonth() + 1});
    const mid = (y: number, m: number) => Date.UTC(y, m - 1, 1);
    assert.equal(seasonStart(Date.UTC(2026, 11, 4), false, ym, mid), Date.UTC(2026, 8, 1));
    assert.equal(seasonStart(Date.UTC(2027, 1, 4), false, ym, mid), Date.UTC(2026, 8, 1));
    assert.equal(seasonStart(Date.UTC(2026, 11, 4), true, ym, mid), Date.UTC(2026, 2, 1));
});

test('insights: days before the history come from the logs; the function meters beat the power split', () => {
    const t0 = now - 30 * DAY;
    const hourly = (f: (h: number) => number) => Array.from({length: 30 * 24}, (_, h) => ({t: t0 + h * 3_600_000, v: f(h)}));
    const older = {
        outdoor: hourly(() => -4), sent: hourly(() => -7), indoor: hourly(() => 21.5),
        meterHeating: hourly((h) => h * 0.3), meterHotwater: hourly((h) => h * 0.05),
        qmeter: hourly((h) => h * 0.9), pmeter: hourly((h) => h * 0.9 + h * 0.1),
    };
    const r = insightsPayload({window: win('30d'), get: history(7), localDate, older});
    const early = r.daily[3];
    assert.equal(early.outdoor, -4, 'an old day takes its outdoor from the log');
    assert.ok(Math.abs(early.kwhHeating - 7.2) < 0.01, `metered heating ${early.kwhHeating}`);
    assert.ok(Math.abs(early.copHeating! - 3) < 0.05, `old day COP ${early.copHeating}`);
    assert.equal(early.paid, null, 'no prices before the history');
    const p = r.series.find((x) => x.at < now - 10 * DAY)!;
    assert.equal(p.sent, -7);
    assert.equal(p.indoor, 21.5);
    assert.ok(r.historyFrom! >= now - 8 * DAY);
});

test('insights: zoomed in, the series goes to 15 minutes and hourly sensors carry forward', () => {
    const from = Math.floor((now - DAY) / SLOT_MS) * SLOT_MS;
    const window = readInsightsWindow({from: String(from), until: String(now)}, now, SEASON);
    const sensors = [{name: 'Bedroom', points: Array.from({length: 24}, (_, h) => ({t: from + h * 3_600_000, v: 20 + h / 10}))}];
    const r = insightsPayload({window, get: history(2), localDate, sensors});
    assert.equal(r.stepMinutes, 15);
    assert.equal(r.period, null);
    assert.ok(r.sensors[0].values.filter((v) => v === null).length <= 4, 'readings fill the hour after them');
    assert.equal(r.degreeMinutes.values.length, 96, 'degree minutes cover only the range');
});

test('hotwaterCostPerDay: hot water electricity at each slot price, averaged over covered days', () => {
    const day0 = Math.floor(Date.UTC(2026, 11, 1) / SLOT_MS);
    const slots = Array.from({length: 3 * 96}, (_, i) => day0 + i);
    // 2 kW, a quarter of the time on hot water, at 2 per kWh: 0.5 kWh × 0.25 × 2 = 0.25 a slot, 24 a day.
    const get = (s: number) => (s < day0 + 2 * 96 ? slot({pw: 2000, dhw: 0.25, price: 2}) : undefined);
    assert.deepEqual(hotwaterCostPerDay(slots, get, localDate), {costPerDay: 24, days: 2});
    assert.equal(hotwaterCostPerDay(slots, () => undefined, localDate), null);
});

test('coolestRoom: the lowest reading of any sensor inside the range', () => {
    const t = Date.UTC(2026, 11, 2, 5);
    const r = coolestRoom([{name: 'Living room', points: [{t, v: 21.4}]}, {name: 'Bedroom', points: [{t: t + 1, v: 20.36}, {t: Date.UTC(2026, 10, 30), v: 18}]}],
        Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1));
    assert.deepEqual(r, {name: 'Bedroom', c: 20.4, at: t + 1});
    assert.equal(coolestRoom([], 0, 1), null);
});
