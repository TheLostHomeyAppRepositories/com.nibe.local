// The plan log a diagnostic report carries (lib/autopilot/plan-log.ts), and the home's groups for analytics.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PLAN_LOG_KEPT_MS, PLAN_LOG_LINE, PLAN_LOG_MAX, PlanNote, addNote, planLogLines, readNotes} from '../lib/autopilot/plan-log';
import {holdsHeatGroup, householdGroup, tankGroup} from '../lib/autopilot/home-facts';
import {localClock} from '../lib/autopilot/hotwater-learner';

const HOUR = 3_600_000, T0 = Date.parse('2027-01-01T20:10:00Z'), clock = localClock('Europe/Stockholm');

test('three days are kept, one hourly note an hour, never more than the bound', () => {
    let notes: PlanNote[] = [];
    for (let h = 0; h < 100; h++) notes = addNote(notes, {at: T0 + h * HOUR, text: `h${h}`, hourly: true});
    assert.equal(notes.length, PLAN_LOG_KEPT_MS / HOUR);
    assert.equal(notes[0].text, 'h28');
    const last = T0 + 99 * HOUR;
    assert.strictEqual(addNote(notes, {at: last + 60_000, text: 'again', hourly: true}), notes);
    assert.equal(addNote(notes, {at: last + 60_000, text: 'a change'}).length, notes.length + 1);
    for (let k = 0; k < 1000; k++) notes = addNote(notes, {at: last + k, text: 'x'});
    assert.equal(notes.length, PLAN_LOG_MAX);
});

test('printed in local time, a line per day at least, none too long and none lost', () => {
    const lines = planLogLines([{at: T0, text: 'a'}, {at: T0 + HOUR, text: 'b'}, {at: T0 + 3 * HOUR, text: 'c'}], clock);
    assert.deepEqual(lines, ['2027-01-01 21:10 a | 22:10 b', '2027-01-02 00:10 c']);
    const many = Array.from({length: 200}, (_, k) => ({at: T0 + k * 1000, text: `note ${k} ${'y'.repeat(80)}`}));
    const long = planLogLines(many, clock);
    assert.ok(long.length > 1 && long.every((l) => l.length <= PLAN_LOG_LINE && l.startsWith('2027-01-01 ')));
    for (let k = 0; k < 200; k++) assert.ok(long.some((l) => l.includes(`note ${k} `)));
    assert.deepEqual(readNotes(null), []);
    assert.deepEqual(readNotes([{at: 1, text: 'ok'}, {at: 'x', text: 'no'}, null]), [{at: 1, text: 'ok'}]);
});

test('the home goes as groups, and not at all when it is not known', () => {
    assert.deepEqual([12, 24, 48, 96, 97].map(holdsHeatGroup), ['<24h', '24-48h', '48-96h', '48-96h', '>96h']);
    assert.deepEqual([100, 178, 201, 486].map(tankGroup), ['<150', '150-200', '201-300', '>300']);
    assert.deepEqual([1, 2, 3, 5, 12].map(householdGroup), ['1-2', '1-2', '3-4', '5+', '5+']);
    assert.deepEqual([holdsHeatGroup(undefined), holdsHeatGroup(NaN), tankGroup(null), householdGroup(undefined)], [undefined, undefined, undefined, undefined]);
});
