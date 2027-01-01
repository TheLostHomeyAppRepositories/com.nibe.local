import {test} from 'node:test';
import assert from 'node:assert';
import {PROFILE_LIMITS, RANGE_IDS, profileLimits, rangeFacts, storedRange} from '../lib/autopilot/live';

test('a stored Custom range runs as Balanced', () => {
    assert.strictEqual(storedRange('custom'), 'balanced');
    assert.deepStrictEqual(profileLimits(storedRange('custom')), PROFILE_LIMITS.balanced);
});

test('the three ranges and off pass through; anything else is the default', () => {
    for (const id of [...RANGE_IDS, 'off']) assert.strictEqual(storedRange(id), id);
    assert.strictEqual(storedRange(undefined), 'comfort');
    assert.strictEqual(storedRange('junk'), 'comfort');
});

test('setup explains each range with the live limits themselves', () => {
    const facts = rangeFacts();
    assert.deepStrictEqual(Object.keys(facts), [...RANGE_IDS]);
    for (const id of RANGE_IDS) {
        assert.strictEqual(facts[id].band, PROFILE_LIMITS[id].lower);
        assert.strictEqual(facts[id].weight, PROFILE_LIMITS[id].weight);
        assert.strictEqual(facts[id].coast, PROFILE_LIMITS[id].maxCoastH);
    }
});
