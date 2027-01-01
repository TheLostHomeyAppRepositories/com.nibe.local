import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LiveCounter, SavedUse} from '../lib/live-use';

const MIN = 60_000, QUARTER = 15 * MIN, DAY0 = Date.parse('2026-12-16T09:00:00Z');

/** A pump using 0.01 kWh a minute, counted each minute over [from, to); returns the last save. */
function run(c: LiveCounter, meter: {v: number}, from: number, to: number, kwh = 0.01) {
    let saved: SavedUse | undefined;
    for (let m = from; m < to; m++) {
        const save = c.note(kwh, meter.v, DAY0 + m * MIN);
        if (save) saved = JSON.parse(JSON.stringify(save));
        meter.v += kwh;
    }
    return saved;
}
const sum = (c: LiveCounter, from: number, to: number) =>
    [...c.slots].filter(([at]) => at >= DAY0 + from * MIN && at < DAY0 + to * MIN).reduce((s, [, v]) => s + v, 0);

test('a restart without notice keeps every quarter-hour, with the minutes since the last save', () => {
    const meter = {v: 100}, before = new LiveCounter();
    const saved = run(before, meter, 0, 73); // stopped at 10:13, last saved at 10:10
    assert.equal(saved!.at, DAY0 + 70 * MIN);
    const after = new LiveCounter();
    after.resume(saved, meter.v, DAY0 + 74 * MIN);
    run(after, meter, 74, 120);
    assert.equal(after.from!.at, DAY0 + QUARTER);
    for (let q = 1; q < 8; q++) assert.ok(after.slots.has(DAY0 + q * QUARTER), `quarter ${q}`);
    assert.ok(Math.abs(sum(after, 60, 120) - 0.59) < 1e-6, 'all but the minute the app was off');
    assert.ok(Math.abs(after.from!.v + sum(after, 15, 120) - meter.v) < 1e-6, 'the quarters add up to the meter');
});

test('an idle quarter is counted as 0, not missing, after a restart', () => {
    const meter = {v: 100}, before = new LiveCounter();
    const saved = run(before, meter, 0, 40, 0);
    const after = new LiveCounter();
    after.resume(saved, meter.v, DAY0 + 41 * MIN);
    run(after, meter, 41, 60, 0);
    assert.deepEqual([15, 30, 45].map(m => after.slots.get(DAY0 + m * MIN)), [0, 0, 0]);
});

test('a long stop, a meter set by hand or an unreadable save starts a new count', () => {
    const meter = {v: 100};
    const saved = run(new LiveCounter(), meter, 0, 60)!;
    const fresh = (stored: unknown, value: number, minute: number) => {
        const c = new LiveCounter();
        c.resume(stored, value, DAY0 + minute * MIN);
        return c.slots.size === 0 && c.from === undefined;
    };
    assert.ok(!fresh(saved, meter.v, 61));
    assert.ok(fresh(saved, meter.v, 90), 'half an hour off');
    assert.ok(fresh(saved, meter.v, 30), 'the clock went back');
    assert.ok(fresh(saved, 0, 61), 'set to 0');
    assert.ok(fresh(saved, 900, 61), 'set higher');
    assert.ok(fresh(null, meter.v, 61));
    assert.ok(fresh({at: DAY0}, meter.v, 1));
});

test('it saves every five minutes and at a new quarter, not on every reading', () => {
    const c = new LiveCounter();
    let saves = 0;
    for (let s = 0; s < 3600; s += 10) if (c.note(0.001, 100, DAY0 + s * 1000)) saves++;
    assert.equal(saves, 12);
});
