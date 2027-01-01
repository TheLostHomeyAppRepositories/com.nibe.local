import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {SavingsDay, boostDays, kwhPerLitreOf, moneyText, partialDay, baselineOf, dayHours, daySaving,
    firstLiveFrom, hourlyPrices, hourlyUse, liveAt, liveShare, mergeDays, savingsDay, savingsLive, totals} from '../lib/autopilot/savings';
import {localDate} from '../lib/autopilot/prices';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 15); // a UTC midnight
const iso = (ms: number) => new Date(ms).toISOString();

test('hourly use comes from neighbouring hourly means of the meter, gaps and resets left out', () => {
    const points = [
        {t: iso(T0), v: 100}, {t: iso(T0 + HOUR), v: 101.5}, {t: iso(T0 + 2 * HOUR), v: 103},
        {t: iso(T0 + 3 * HOUR), v: null}, {t: iso(T0 + 4 * HOUR), v: 104},
        {t: iso(T0 + 5 * HOUR), v: 50}, // a reset
        {t: iso(T0 + 7 * HOUR), v: 52}, // two hours on: a gap
    ];
    const use = hourlyUse(points);
    assert.deepEqual([...use], [[T0 + HOUR, 1.5], [T0 + 2 * HOUR, 1.5]]);
});

test('a meter that steps back a little and catches up later counts no use for the catch-up', () => {
    // A Homey restored from a backup: the meter steps back 8.7 kWh, then the pump's energy log puts
    // it right four hours on (2026-11-21, the hot water device: 486.6 → 477.9 → 486.6).
    const v = [486.5, 486.6, 477.9, 477.9, 477.9, 477.9, 486.6, 487.4];
    const use = hourlyUse(v.map((x, k) => ({t: iso(T0 + k * HOUR), v: x})));
    assert.equal(use.get(T0 + 6 * HOUR), 0, 'the catch-up is no use');
    assert.ok(Math.abs(use.get(T0 + 7 * HOUR)! - 0.8) < 1e-9, 'a rise past the highest is');
    assert.equal(use.get(T0 + 2 * HOUR), undefined, 'the step back is not known');
    // Heating: back 6.8, then real use and the catch-up in one hour: only what passes the highest.
    const h = hourlyUse([1177.1, 1179.0, 1172.2, 1181.9].map((x, k) => ({t: iso(T0 + k * HOUR), v: x})));
    assert.ok(Math.abs(h.get(T0 + 3 * HOUR)! - 2.9) < 1e-9);
});

test('an hour\'s price is the mean of its quarter-hour slots', () => {
    const slots = [0, 1, 2, 3, 4].map((k) => ({slot: T0 / (15 * 60_000) + k, price: k < 4 ? k : 10}));
    const prices = hourlyPrices(slots, 15 * 60_000);
    assert.equal(prices.get(T0), 1.5);
    assert.equal(prices.get(T0 + HOUR), 10);
});

const hours24 = Array.from({length: 24}, (_, h) => T0 + h * HOUR);
const priceOf = (h: number) => (h >= 16 && h < 20 ? 3 : h < 6 ? 1 : 2);
const prices = new Map(hours24.map((at, h) => [at, priceOf(h)]));

test('a day sums its kWh into the cheapest, middle and dearest third of its hours', () => {
    const flat = new Map(hours24.map((at) => [at, 1]));
    const d = savingsDay('2026-11-15', hours24, flat, prices)!;
    assert.deepEqual(d.tiers, [8, 8, 8]);
    assert.ok(Math.abs(d.mean - (6 * 1 + 14 * 2 + 4 * 3) / 24) < 0.001);
    assert.ok(Math.abs(d.cost - d.mean * 24) < 0.02, 'a flat use pays the average');
    // All the use in the dearest four hours: all of it in the dearest third.
    const peak = new Map(hours24.map((at, h) => [at, h >= 16 && h < 20 ? 6 : 0]));
    assert.deepEqual(savingsDay('2026-11-15', hours24, peak, prices)!.tiers, [0, 0, 24]);
});

test('a day with holes is not written: its missing kWh would land in no third', () => {
    const holes = new Map(hours24.slice(0, 20).map((at) => [at, 1]));
    assert.equal(savingsDay('2026-11-15', hours24, holes, prices), undefined);
    const unpriced = new Map([...prices].slice(0, 23));
    assert.equal(savingsDay('2026-11-15', hours24, new Map(hours24.map((at) => [at, 1])), unpriced), undefined);
});

test('a local day has 23, 24 or 25 hours', () => {
    const sthlm = (ms: number) => localDate(ms, 'Europe/Stockholm');
    assert.equal(dayHours('2026-11-15', sthlm).length, 24);
    assert.equal(dayHours('2026-03-29', sthlm).length, 23);
    assert.equal(dayHours('2026-10-25', sthlm).length, 25);
    assert.equal(sthlm(dayHours('2026-11-15', sthlm)[0]), '2026-11-15');
});

test('live hours come from the mode marks, unknown before the first', () => {
    const marks = [{at: T0 + 10 * HOUR, live: false}, {at: T0 + 12 * HOUR, live: true}];
    assert.equal(liveAt(marks, T0), undefined);
    assert.equal(liveAt(marks, T0 + 11 * HOUR), false);
    assert.equal(liveAt(marks, T0 + 23 * HOUR), true);
    assert.equal(liveShare(hours24, (at) => liveAt(marks, at)), undefined, 'known for under three quarters of the day');
    assert.equal(liveShare(hours24, (at) => liveAt(marks, at) ?? false), 12 / 24);
});

const day = (date: string, tiers: [number, number, number], mean: number, cost: number, live?: number): SavingsDay =>
    ({date, tiers, mean, cost, live});

test('totals weigh each day\'s average by its kWh, so a big day counts as much as it used', () => {
    const t = totals([day('2026-11-01', [2, 2, 6], 2, 22), day('2026-11-02', [6, 3, 1], 1, 8)])!;
    assert.equal(t.kwh, 20);
    assert.equal(t.dearShare, 7 / 20);
    assert.equal(t.paid, 30 / 20);
    assert.equal(t.mean, (10 * 2 + 10 * 1) / 20);
});

const strings = (lang: string) => JSON.parse(readFileSync(join(__dirname, '..', '.homeycompose', 'locales', `${lang}.json`), 'utf8')).autopilot.savings;

/** Before: 10 kWh a day, 40 % in the most expensive third, paying 1.6 against an average of 1.5. */
const before = ['2026-11-10', '2026-11-11', '2026-11-12'].map((date) => day(date, [3, 3, 4], 1.5, 16, 0));
/** With Autopilot: the same 10 kWh, 10 % in the most expensive third, paying 1.2. */
const after = ['2026-11-15', '2026-11-16', '2026-11-17'].map((date) => day(date, [6, 3, 1], 1.5, 12, 1));

test('the baseline is the days before Autopilot first ran live, as the price paid against the average', () => {
    const b = baselineOf([...before, ...after], '2026-11-14')!;
    assert.equal(b.days, 3);
    assert.equal(b.dearShare, 0.4);
    assert.ok(Math.abs(b.ratio - 16 / 15) < 0.001);
    assert.equal(baselineOf(before.slice(0, 2), '2026-11-14'), undefined, 'two days are too few');
});

test('a day saves what its kWh would have cost at the baseline\'s ratio, minus what they cost', () => {
    const b = baselineOf(before, '2026-11-14')!;
    assert.ok(Math.abs(daySaving(after[0], b) - 4) < 0.01, '10 kWh at 1.6 against 1.2: 4 kr');
    assert.ok(Math.abs(daySaving(after[0], {days: 0, ratio: 1}) - 3) < 0.01, 'with no baseline, against the average: 3 kr');
});


test('today so far ranks the hours with a reading against today\'s whole price list', () => {
    const use = new Map(hours24.slice(0, 8).map((at) => [at, 1]));
    const d = partialDay('2026-11-15', hours24, use, prices, 1)!;
    assert.deepEqual(d.tiers, [8, 0, 0], 'the cheapest third is the day\'s 8 cheapest hours: 00–08');
    assert.ok(Math.abs(d.mean - (6 * 1 + 2 * 2) / 8) < 0.001, 'the average is over the hours so far');
    assert.equal(partialDay('2026-11-15', hours24, new Map(), prices), undefined);
});
test('a device that ran Autopilot before it was recorded: first live is where the live hours began', () => {
    const mark = T0 + 30 * HOUR;
    const live = (at: number) => at >= T0 + 10 * HOUR ? (at === T0 + 20 * HOUR ? false : true) : false;
    assert.equal(firstLiveFrom(mark, live), T0 + 10 * HOUR, 'a one-hour gap is bridged');
    assert.equal(firstLiveFrom(mark + 15 * 60_000, () => undefined), mark, 'nothing known before the mark: the mark');
});

test('every savings string is in all six languages, with the same tokens', () => {
    const en = strings('en');
    for (const lang of ['sv', 'nl', 'de', 'no', 'da']) {
        const other = strings(lang);
        assert.deepEqual(Object.keys(other).sort(), Object.keys(en).sort(), lang);
        for (const key of Object.keys(en)) {
            const tokens = (s: string) => (s.match(/__\w+__/g) ?? []).sort();
            assert.deepEqual(tokens(other[key]), tokens(en[key]), `${lang}.${key}`);
        }
    }
});

test('merged days keep one per date, newest wins, oldest first', () => {
    const merged = mergeDays([day('2026-11-02', [1, 1, 1], 1, 3), day('2026-11-01', [1, 1, 1], 1, 3)],
        [day('2026-11-02', [2, 2, 2], 1, 6)]);
    assert.deepEqual(merged.map((d) => [d.date, d.cost]), [['2026-11-01', 3], ['2026-11-02', 6]]);
});

test('a local day is found in any time zone', () => {
    for (const zone of ['Pacific/Auckland', 'Asia/Kolkata', 'America/Los_Angeles', 'Europe/Stockholm']) {
        const hours = dayHours('2026-11-15', (ms) => localDate(ms, zone));
        assert.ok(hours.length >= 24 && hours.length <= 25, `${zone}: ${hours.length}`);
    }
});

test('hot water: charges are runs of charging hours, placed at their hours\' price rank', () => {
    const use = new Map(hours24.map((at, h) => [at, h >= 2 && h < 4 ? 1.8 : h === 17 ? 1.5 : 0.05]));
    const d = savingsDay('2026-11-15', hours24, use, prices, 1, true)!;
    assert.equal(d.charges!.length, 2);
    assert.ok(d.charges![0] < 0.2, `night charge at ${d.charges![0]}`);
    assert.ok(d.charges![1] > 2 / 3, `the 17:00 charge in the most expensive third, at ${d.charges![1]}`);
});

test('hot water heated in cheap hours but less efficiently is not counted as a saving it is not', () => {
    // Before: 10 kWh for 200 L, 0.05 kWh a litre. Autopilot: 15 kWh for the same 200 L, all cheap
    // (0.9 a kWh), as a hotter tank or the immersion heater would.
    const withLitres = before.map((d) => ({...d, litres: 200}));
    const b = baselineOf(withLitres, '2026-11-14')!;
    assert.ok(Math.abs(b.kwhPerLitre! - 0.05) < 1e-9);
    const hot = {...day('2026-11-15', [12, 2, 1], 1.5, 13.5, 1), litres: 200};
    // Before Autopilot: 200 L × 0.05 × 1.5 × 16/15 = 16 kr, against 13.5 paid: 2.5 kr, not the 10.5 kr
    // its own 15 kWh at the old ratio would claim.
    assert.ok(Math.abs(daySaving(hot, b) - 2.5) < 0.01);
    assert.ok(Math.abs(daySaving({...hot, litres: undefined}, b) - 10.5) < 0.01, 'without litres, its own kWh');
});

test('money is written with the currency after the number when it is letters, symbols where the language puts them', () => {
    assert.equal(moneyText(2.79, 2, 'en', 'SEK'), '2.79 kr');
    assert.equal(moneyText(2.79, 2, 'sv', 'SEK'), '2,79 kr');
    assert.equal(moneyText(2.79, 2, 'en', 'EUR'), '€2.79');
    assert.equal(moneyText(2.79, 2, 'de', 'EUR').replace(/\s/g, ' '), '2,79 €', 'Intl keeps its own non-breaking space');
    assert.equal(moneyText(17, 0, 'en', ''), '17');
});


test('heating counts from the hour it first shifts heat: learning hours are the starting point', () => {
    const ready = 100 * HOUR;
    // Learning: BT1 fed (the level holds the thermostat temperature), Smart mode on, yet not a saving.
    assert.equal(savingsLive(99 * HOUR, ready, true, true), false);
    assert.equal(savingsLive(100 * HOUR, ready, true, true), true);
    assert.equal(savingsLive(101 * HOUR, ready, true, false), false, 'BT1 not shown: not live');
    // Still learning: nothing counts.
    assert.equal(savingsLive(500 * HOUR, Infinity, true, true), false);
    // Hot water has no learning phase.
    assert.equal(savingsLive(5 * HOUR, -Infinity, true, undefined), true);
    // The first live hour walks back no further than the first shift.
    const fed = (at: number) => savingsLive(at, ready, undefined, true);
    assert.equal(firstLiveFrom(Math.max(90 * HOUR, ready), fed), ready);
});

test('immersion heater days come from its hours counter and leave the baseline per litre', () => {
    const pts = [['2026-11-06T22:00:00Z', 203.0], ['2026-11-07T10:00:00Z', 203.0], ['2026-11-07T20:00:00Z', 203.3],
        ['2026-11-08T12:00:00Z', 203.3], ['2026-11-09T12:00:00Z', 203.31]].map(([t, v]) => ({t: t as string, v: v as number}));
    const b = boostDays(pts, (ms) => localDate(ms, 'Europe/Stockholm'));
    assert.deepEqual([...b], [['2026-11-07', true], ['2026-11-08', false], ['2026-11-09', false]], 'a few minutes are no boost');
    // A boost day costs 15 kWh for 200 L; three normal days 10 kWh each.
    const normal = before.map((d) => ({...d, litres: 200, boost: false}));
    const boosted = {...day('2026-11-13', [5, 5, 5], 1.5, 22, 0), litres: 200, boost: true};
    assert.ok(Math.abs(kwhPerLitreOf([...normal, boosted])! - 0.05) < 1e-9, 'the boost day is left out');
});
