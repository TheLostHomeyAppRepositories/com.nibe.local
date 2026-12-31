import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('every capability has the maintainer\'s answers: standard or advanced, and R or R/W', async () => {
    const {current, unanswered} = await import('../dev/readings.mjs');
    assert.deepEqual(unanswered(), []);
    const added = unanswered({...current(), 'measure_temperature.i9999_new': 'standard R'});
    assert.equal(added.length, 1);
    assert.match(added[0], /i9999_new: ask the maintainer whether it is standard or advanced, and R or R\/W/);
});

test('every reading and setting shows where the standard and advanced rule puts it', async () => {
    const {readings, rowProblem, EXCEPTIONS} = await import('../dev/readings.mjs');
    const rows = readings();
    assert.ok(rows.length > 100);
    for (const row of rows)
        if (!(row.name in EXCEPTIONS)) assert.equal(rowProblem(row), undefined, row.name);
    for (const name of Object.keys(EXCEPTIONS)) {
        const row = rows.find((one: any) => one.name === name);
        assert.ok(row && rowProblem(row), `${name} needs no exception`);
    }
});

test('docs/readings.md is what the register table says today', async () => {
    const {readings, render, READINGS_PATH} = await import('../dev/readings.mjs');
    assert.equal(readFileSync(READINGS_PATH, 'utf8'), render(readings()), 'Run: npm run docs:readings');
});
