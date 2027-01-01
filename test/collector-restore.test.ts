import {test} from 'node:test';
import assert from 'node:assert/strict';
import {RESTORE_FIT_MS, restoredFit} from '../lib/autopilot/collector';
import {HouseFit} from '../lib/autopilot/house';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

const fit = (slot: number, lever = 0.4): HouseFit => ({params: RADIATOR_HOUSE, lever, rmse: 0.2, windows: 10, slots: 2000,
    usable: 1800, validDays: 14, state: {slot, ti: 21, tm: 21.3}});

const NOW = Date.parse('2027-01-01T18:44:00Z');
const before = (ms: number) => new Date(NOW - ms).toISOString();

test('a restart plans from the saved fit while it is recent', () => {
    // Through JSON, as it comes back from the model file.
    const saved = JSON.parse(JSON.stringify(fit(1000)));
    assert.deepEqual(restoredFit(saved, before(RESTORE_FIT_MS), NOW), saved);
    assert.equal(restoredFit(saved, before(RESTORE_FIT_MS + 1), NOW), undefined, 'too old: the house has moved on');
    assert.equal(restoredFit(saved, undefined, NOW), undefined, 'age unknown');
});

test('a fit made during a long hot water run is used, though its state is from before the run', () => {
    const slot = Math.floor(NOW / 900_000);
    const saved = fit(slot - 20);
    assert.equal(restoredFit(saved, before(20 * 60_000), NOW), saved);
});

test('a saved fit without a model, a lever or a state is not restored', () => {
    const at = before(0);
    assert.equal(restoredFit(undefined, at, NOW), undefined);
    assert.equal(restoredFit({...fit(1000), params: undefined}, at, NOW), undefined);
    assert.equal(restoredFit(fit(1000, 0), at, NOW), undefined);
    assert.equal(restoredFit({...fit(1000), state: undefined}, at, NOW), undefined);
});
