import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ticks, todaySlots} from '../lib/autopilot/widget';
import {learn, localClock, TankPoint} from '../lib/autopilot/hotwater-learner';

test('hour ticks every 6 h from the chart\'s midnight', () => {
    const start = Date.parse('2026-11-14T00:00:00Z');
    const marks = ticks(start, 96, (ms) => String(new Date(ms).getUTCHours()));
    assert.deepEqual(marks.map((m) => m.label), ['0', '6', '12', '18']);
    assert.deepEqual(marks.map((m) => m.at), [0, 24, 48, 72]);
});

test('learning keeps the recent full days for the week chart', () => {
    const clock = localClock('UTC');
    const start = Date.parse('2026-11-01T00:00:00Z');
    const points: TankPoint[] = [];
    // Hourly, a counter that never charges and a tank that draws 1 L of 40 °C water an hour.
    for (let h = 0; h <= 24 * 5; h++) points.push({t: start + h * 3_600_000, litres: 200 - h, produced: 0, top: 50});
    const model = learn(points, clock, points[points.length - 1].t);
    assert.ok(model.recent && model.recent.length >= 4, `kept ${model.recent?.length}`);
    assert.equal(model.recent![0].date, '2026-11-01');
    assert.ok(model.recent!.every((d) => Number.isFinite(d.draw)));
});

test('the charts show today, local midnight to midnight', () => {
    const slotMs = 15 * 60_000;
    const slot = Date.parse('2026-11-14T16:10:00Z') / slotMs | 0;
    const utc = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const day = todaySlots(slot, utc);
    assert.equal(day.n, 96);
    assert.equal(new Date(day.from * slotMs).toISOString(), '2026-11-14T00:00:00.000Z');
    // An hour ahead of UTC: the day starts an hour earlier in UTC terms.
    const plus1 = (ms: number) => utc(ms + 3_600_000);
    assert.equal(new Date(todaySlots(slot, plus1).from * slotMs).toISOString(), '2026-11-13T23:00:00.000Z');
    // The day the clocks go forward in Stockholm has 23 hours.
    const sthlm = (ms: number) => new Date(ms).toLocaleDateString('sv-SE', {timeZone: 'Europe/Stockholm'});
    const spring = Date.parse('2026-03-29T12:00:00Z') / slotMs | 0;
    assert.equal(todaySlots(spring, sthlm).n, 92);
    const autumn = Date.parse('2026-10-25T12:00:00Z') / slotMs | 0;
    assert.equal(todaySlots(autumn, sthlm).n, 100);
});
