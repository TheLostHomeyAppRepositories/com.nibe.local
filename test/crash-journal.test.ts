import test from 'node:test';
import assert from 'node:assert/strict';
import {errorEntry, readJournal, record} from '../lib/crash-journal';

test('the legacy endpoint only reports the current process, including after an error', () => {
    const before = readJournal();
    assert.equal(before.length, 1);
    assert.equal(before[0].kind, 'start');
    const entry = errorEntry('uncaught', new Error('boom'));
    assert.equal(entry.message, 'boom');
    assert.match(entry.stack!, /boom/);
    record(entry);
    assert.deepEqual(readJournal(), before);
});
