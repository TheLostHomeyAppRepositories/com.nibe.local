import {test} from 'node:test';
import assert from 'node:assert';
import {dayCostText} from '../lib/autopilot/energy';

test('a day cost reads as a bill: whole kronor, euro to 10 cents', () => {
    assert.equal(dayCostText(149.45, 'en', 'SEK'), '149 kr');
    assert.equal(dayCostText(149.55, 'sv', 'SEK'), '150 kr');
    assert.equal(dayCostText(5.27, 'en', 'EUR'), '€5.30');
    assert.equal(dayCostText(5.27, 'nl', 'EUR').replace(/\s/g, ' '), '€ 5,30');
    assert.equal(dayCostText(12.4, 'en', ''), '12', 'no currency: whole units');
});
