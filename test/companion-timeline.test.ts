import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recordedSlots} from '../lib/companion-timeline';
import {FLAG, Field} from '../lib/autopilot/history';
import {LiveEntry} from '../lib/autopilot/live';
import {SLOT_MS} from '../lib/autopilot/prices';
import {resumePlan, SavedPlan} from '../lib/autopilot/hotwater-controller';

const sample = {flags: FLAG.fedOutdoor, te: 3, bt1: -1, heat: 0.75, pw: 2000, dhw: 0, ti: 22.8, price: 2} as Record<Field, number>;
const entry: LiveEntry = {slot: 1, bias: 3, planned: [4], clamped: []};
test('measured offset and phase remain independent, including comfort correction during holding', () => {
    const heat = new Map<number, LiveEntry>([[1, {...entry, phase: 'holding', expected: 22.6}], [2, {...entry, slot: 2}]]);
    const rows = recordedSlots([1, 2, 3, 4], 4 * SLOT_MS + 1, () => sample, heat, new Map());
    assert.deepEqual(rows.map(r => [r.phase, r.expected]), [['holding', 22.6], ['more', null], ['unknown', null]]);
    assert.equal(rows[0].offset, -4);
    assert.equal(rows[0].heatingKwh, 0.375);
    assert.equal(recordedSlots([1], 3 * SLOT_MS, () => ({...sample, flags: 0}), heat, new Map())[0].offset, null);
});
test('observed water runs include tank readings, a real start and energy, never just a planned start', () => {
    const saved: SavedPlan = {events: [{at: 2 * SLOT_MS, by: 'autopilot', reason: 'reserve', reserveLitres: 50, shadow: true}],
        pastStarts: [1, 3].map(i => ({at: i * SLOT_MS, targetC: 48, reason: 'cheap'}))};
    const tank = new Map([[1, {slot: 1, top: 40}], [2, {slot: 2, top: 46}]]);
    const rows = recordedSlots([1, 2, 3, 4], 5 * SLOT_MS, s => s === 4 ? undefined : {...sample, dhw: s < 3 ? 0.25 : 0}, new Map(), tank, saved);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0].water, {kwh: 0.125, top: 40, endTop: 46, reason: 'cheap', targetC: 48});
    assert.equal(rows[1].water?.reason, null);
    assert.equal(rows[2].water, null);
    assert.equal(resumePlan(saved, 28 * 86400000 + 2 * SLOT_MS)?.pastStarts?.length, 1);
});
