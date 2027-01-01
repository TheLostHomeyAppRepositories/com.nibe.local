import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Ledger, monthReport} from '../lib/autopilot/report';
import {SavingsDay, savingsDay, waterReference, liveShare} from '../lib/autopilot/savings';

const month = '2026-11';
const days = (n: number): SavingsDay[] => Array.from({length: n}, (_, k) => ({
    date: month + '-' + String(k + 1).padStart(2, '0'), cost: 9, mean: 1, tiers: [5, 3, 2], live: .8,
}));
const heat = (n = 14): Ledger => ({
    role: 'heating', days: days(n), baseline: {days: 10, ratio: 1}, firstLiveDate: '2026-10-10',
});
const water = (n = 14): Ledger => ({
    ...heat(n), role: 'hotwater', days: days(n).map(d => ({...d, litres: 100, boost: false, cost: 6})),
    baseline: {days: 10, ratio: 1, kwhPerLitre: .05, perLitreNoBoost: true},
});

test('same-day comparison reconciles both functions, retaining excluded costs and comfort coverage', () => {
    const h = heat(16), w = water(15);
    w.days[0].boost = true;
    h.days[1].comfort = {slots: 80, outside: 10};
    const m = monthReport([h, w], month);
    assert.equal(m.report.compared, 14);
    assert.equal(m.report.completeDays, 15);
    assert.equal(m.report.recorded, 16 * 9 + 15 * 6);
    assert.equal(m.report.observed, 14 * 15);
    assert.equal(m.report.before, m.report.observed);
    assert.equal(m.saving?.value, 0);
    assert.equal(m.days[0].saving, null);
    assert.equal(m.days[15].complete, false);
    assert.equal(m.comfort.share, .875);
    assert.equal(m.comfort.days, 1);
    assert.deepEqual(m.report.parts.map(p => p.saving), [14, -14]);
});

test('gate is as of the selected month and applies to daily figures too', () => {
    const h = heat(13);
    h.days.push({...h.days[0], date: '2026-12-01'});
    const early = monthReport([h], month);
    assert.equal(early.report.state, 'learning');
    assert.equal(early.saving, null);
    assert.ok(early.days.every(d => d.saving === null));
    assert.equal(monthReport([h], '2026-12').saving?.value, 1);
    assert.equal(monthReport([h], '2027-01').report.state, 'empty');
    assert.equal(monthReport([{...h, baseline: {days: 0, ratio: 1}}], month).report.state, 'baseline');
});

test('unverified litres, boosts, gaps, nonpositive mean and low activity never score', () => {
    const w = water(19);
    delete w.days[0].boost;
    delete w.days[1].litres;
    w.days[2].missingHours = 2;
    w.days[3].live = .79;
    w.days[4].mean = 0;
    assert.equal(monthReport([w], month).saving?.value, -14);
    assert.equal(monthReport([w], month).report.recorded, 114);
    assert.equal(monthReport([{...w, baseline: heat().baseline}], month).saving, null);
    assert.throws(() => monthReport([{...w, currency: 'EUR'}, {...heat(), currency: 'SEK'}], month));
});

test('meter gaps on DST days stay marked and the matched water reference excludes them', () => {
    for (const n of [23, 24, 25]) {
        const hours = Array.from({length: n}, (_, i) => i);
        const priced = new Map(hours.map(h => [h, 1]));
        const metered = new Map(priced);
        metered.delete(5);
        assert.equal(savingsDay('2026-01-01', hours, metered, priced)?.missingHours, 1);
    }
    const w = water(6);
    w.days[0].boost = true;
    w.days[1].missingHours = 1;
    delete w.days[2].boost;
    w.days[0].cost = 100;
    const base = waterReference(w.days, '2026-12-01');
    assert.equal(base?.days, 3);
    assert.equal(base?.ratio, .6);
    assert.equal(base?.kwhPerLitre, .1);
});

test('opposing thermal result suppresses the claim and both bars', () => {
    const h = heat();
    h.days.forEach(d => { d.old = d.cost - 1; });
    const m = monthReport([h], month);
    assert.equal(m.report.state, 'unclear');
    assert.equal(m.saving, null);
    assert.ok(m.days.every(d => d.saving === null));
});

test('an implausible reduction triggers a settings check, a large increase is still shown', () => {
    const h = heat();
    h.days.forEach(d => { d.cost = 6; });
    assert.equal(monthReport([h], month).report.state, 'review');
    assert.equal(monthReport([h], month).saving, null);
    h.days.forEach(d => { d.cost = 15; });
    assert.equal(monthReport([h], month).saving?.value, -70);
});

test('calendar coverage excludes today, unknown modes and missing functions do not imply zero', () => {
    const m = monthReport([heat(), water(0)], month, '2026-11-05');
    assert.equal(m.report.elapsedDays, 4);
    assert.equal(m.days.length, 4);
    assert.equal(m.report.parts[1].recorded, null);
    assert.equal(m.saving, null);
    assert.equal(monthReport([heat()], month, '2026-12-01').report.elapsedDays, 30);
    assert.equal(liveShare(Array.from({length: 24}, (_, i) => i), i => i < 18 ? true : undefined), .75);
});
