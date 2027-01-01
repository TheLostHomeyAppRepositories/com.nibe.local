// What Autopilot delivered, for analytics (lib/autopilot/results.ts): the week per mode and the milestones.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {firstSaving, modeThrough, mondayOf, newMilestones, noteChoice, spreadBucket, weekDue, weekScores} from '../lib/autopilot/results';
import {SavingsDay} from '../lib/autopilot/savings';
import {curveChange} from '../lib/autopilot/analytics';

const DAY = 86_400_000;
const at = (date: string, hour = 0) => Date.parse(`${date}T00:00:00Z`) + hour * 3_600_000;
const span = (date: string) => ({from: at(date), to: at(date) + DAY});
const day = (date: string, cost: number, extra: Partial<SavingsDay> = {}): SavingsDay =>
    ({date, tiers: [5, 3, 2], cost, mean: 2, overMean: 0, live: 1, spread: 0.3, ...extra});
const week = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27'];
const base = {monday: week[0], span, live: [{at: at('2026-12-01'), live: true}], learningStep: 'done'};

test('marks: only a change is added, and the one the kept weeks began with stays', () => {
    const now = at('2026-12-31'), first = noteChoice([], 'comfort', now - 100 * DAY);
    assert.equal(noteChoice(first, 'comfort', now), first);
    const second = noteChoice(first, 'balanced', now - 60 * DAY);
    assert.deepEqual(noteChoice(second, 'save', now).map((m) => m.mode), ['balanced', 'save']);
    assert.equal(modeThrough(second, now - DAY, now), 'balanced');
    assert.equal(modeThrough(second, now - 61 * DAY, now - 59 * DAY), undefined, 'changed between');
    assert.equal(modeThrough(second, now - 101 * DAY, now - 99 * DAY), undefined, 'not known at the start');
});

test('a week waits until Wednesday and is told once', () => {
    assert.equal(mondayOf('2026-12-27'), '2026-12-21');
    assert.equal(weekDue('2026-12-29', '2026-12-14'), undefined, 'Tuesday');
    assert.equal(weekDue('2026-12-30', '2026-12-14'), '2026-12-21');
    assert.equal(weekDue('2027-01-05', '2026-12-21'), undefined, 'the next Tuesday');
    assert.equal(weekDue('2027-01-06', '2026-12-21'), '2026-12-28');
});

test('a week with a mode change is one result per mode, without the day it changed', () => {
    const scores = weekScores({...base, role: 'heating', choices: [{at: at('2026-12-01'), mode: 'balanced'}, {at: at(week[3], 15), mode: 'save'}],
        savings: week.map((date, i) => day(date, i < 3 ? 19 : 18)),
        comfort: week.map((date) => ({date, slots: 96, outside: 12, offSum: 96 * 0.4, maxBelow: 1, maxAbove: 1, lower: 0.5, upper: 0.5, sun: 0}))});
    assert.deepEqual(scores, [
        {role: 'heating', autopilot_mode: 'balanced', days_run: 3, learning_step: 'done', days_compared: 3, saved_percent: 5, price_spread: '25-50%',
            days_watched: 3, time_in_range_percent: 88, indoor_off_target: '0.3-0.7'},
        {role: 'heating', autopilot_mode: 'save', days_run: 3, learning_step: 'done', days_compared: 3, saved_percent: 10, price_spread: '25-50%',
            days_watched: 3, time_in_range_percent: 88, indoor_off_target: '0.3-0.7'}]);
});

test('hot water: the days low and cold; too few compared days give no saving, a loss is negative', () => {
    const water = week.map((date, i) => ({date, low: i < 2, cold: i < 1, autopilot: 2, device: 0}));
    const choices = [{at: at('2026-12-01'), mode: 'save'}];
    const few = weekScores({...base, role: 'hotwater', choices, water, savings: week.map((d, i) => day(d, 18, i < 2 ? {} : {overMean: undefined}))});
    assert.deepEqual(few, [{role: 'hotwater', autopilot_mode: 'save', days_run: 7, learning_step: 'done', days_compared: 2, price_spread: '25-50%',
        days_watched: 7, days_below_net: 2, days_ran_cold: 1, charges_autopilot: 14, charges_device: 0}]);
    const [loss] = weekScores({...base, role: 'hotwater', choices, savings: week.map((d) => day(d, 21))});
    assert.equal(loss.saved_percent, -5);
    // The cost of a warmer tank without Autopilot counts, as on the Energy costs card.
    assert.equal(weekScores({...base, role: 'hotwater', choices, savings: week.map((d) => day(d, 18, {warmer: 2}))})[0].saved_percent, 25);
});

test('no result where Autopilot was off or the mode is not known; a learning home says what is missing', () => {
    const choices = [{at: at('2026-12-01'), mode: 'comfort'}];
    assert.deepEqual(weekScores({...base, role: 'heating', choices: [{at: at('2026-12-30'), mode: 'comfort'}], savings: []}), []);
    assert.deepEqual(weekScores({...base, live: [{at: at('2026-12-01'), live: false}], role: 'heating', choices, savings: []}), []);
    const live = [...base.live, {at: at(week[1], 12), live: false}];
    assert.equal(weekScores({...base, live, role: 'heating', choices, savings: []})[0].days_run, 1);
    assert.deepEqual(weekScores({...base, role: 'heating', choices, savings: [], learningStep: 'learning', stillMissing: ['days', 'stability']}),
        [{role: 'heating', autopilot_mode: 'comfort', days_run: 7, learning_step: 'learning', still_missing: ['days', 'stability'], days_compared: 0}]);
});

test('milestones: each told once, in days since the start', () => {
    const first = newMilestones('heating', '2026-12-01', [], {learned: '2026-12-06', settled: undefined});
    assert.deepEqual(first.events, [{role: 'heating', milestone: 'learned', days_since_start: 5}]);
    const next = newMilestones('heating', '2026-12-01', first.told, {learned: '2026-12-09', settled: '2026-12-08'});
    assert.deepEqual(next.events, [{role: 'heating', milestone: 'settled', days_since_start: 7}]);
    assert.deepEqual(newMilestones('heating', '2026-12-01', next.told, {learned: '2026-12-09', settled: '2026-12-08'}).events, []);
});

test('first saving: the first seven compared days in a row that saved together, from the start', () => {
    const dates = Array.from({length: 12}, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
    assert.equal(firstSaving('hotwater', dates.map((d, i) => day(d, i < 5 ? 23 : 17)), dates[0]), dates[8], '4 days at −3 and 3 at +3 is a loss, 3 and 4 a saving');
    assert.equal(firstSaving('hotwater', dates.map((d) => day(d, 17)), dates[3]), dates[9]);
    assert.equal(firstSaving('hotwater', dates.slice(0, 6).map((d) => day(d, 17)), dates[0]), undefined);
    assert.equal(firstSaving('hotwater', dates.map((d) => day(d, 21)), dates[0]), undefined);
});

test('price spread buckets, and a curve change as direction and steps', () => {
    assert.deepEqual([0, 0.1, 0.25, 0.5, 0.51, NaN].map(spreadBucket), ['<10%', '10-25%', '25-50%', '25-50%', '>50%', undefined]);
    assert.deepEqual([curveChange(3, 6), curveChange(8, -9)], [{curve_direction: 'up', curve_steps: 3}, {curve_direction: 'down', curve_steps: 10}]);
});

test('heating: the week says how far the forecast missed and why plans were dropped', () => {
    const comfort = (extra: object) => week.map((date) => ({date, slots: 96, outside: 0, offSum: 9.6, maxBelow: 1, maxAbove: 1, lower: 0.5, upper: 0.5,
        sun: 0, ...extra}));
    const score = (extra: object) => weekScores({...base, role: 'heating', choices: [{at: at('2026-12-01'), mode: 'save'}], savings: [], comfort: comfort(extra)})[0];
    const some = score({missSum: 40, missed: 80, plans: 90, drops: {costs_more: 3, outside_range: 10}});
    assert.deepEqual([some.forecast_error, some.plans_dropped, some.drop_reason], ['0.3-0.7', '10-25%', 'outside_range']);
    const none = score({plans: 90});
    assert.deepEqual([none.forecast_error, none.plans_dropped, none.drop_reason], [undefined, '0', undefined]);
});
