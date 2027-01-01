import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MinSupplyRecord, minSupplyStep, readMinSupply} from '../lib/autopilot/min-supply';

/** A heat pump that takes each write, stepped until nothing is left to do. */
function run(current: number, away: number | undefined, record: MinSupplyRecord | undefined) {
    const writes: number[] = [];
    for (let k = 0; k < 5; k++) {
        const step = minSupplyStep(current, away, record);
        record = step.record;
        if (step.write === undefined) continue;
        writes.push(step.write);
        current = step.write;
    }
    return {current, record, writes};
}

test('minimum supply: lowered for Away, follows its temperature, and the owner\'s is back after', () => {
    const away = run(20, 15, undefined);
    assert.deepEqual(away.writes, [15]);
    const restarted = run(away.current, 15, readMinSupply(JSON.parse(JSON.stringify(away.record))));
    assert.deepEqual(restarted.writes, [], 'a restart writes nothing');
    const warmer = run(restarted.current, 17, restarted.record);
    assert.deepEqual(warmer.writes, [17]);
    const above = run(warmer.current, 23, warmer.record);
    assert.deepEqual(above.writes, [20], 'never above the owner\'s');
    const home = run(warmer.current, undefined, warmer.record);
    assert.deepEqual([home.writes, home.record], [[20], undefined]);
});

test('minimum supply: nothing to do where it is already low enough, or at home', () => {
    assert.deepEqual(run(15, 15, undefined), {current: 15, record: undefined, writes: []});
    assert.deepEqual(run(20, undefined, undefined), {current: 20, record: undefined, writes: []});
});

test('minimum supply: a write the heat pump did not take is tried again, both ways', () => {
    const first = minSupplyStep(20, 15, undefined);
    assert.deepEqual(minSupplyStep(20, 15, first.record).write, 15);
    const lowered = run(20, 15, undefined);
    const back = minSupplyStep(15, undefined, lowered.record);
    assert.equal(back.write, 20);
    assert.equal(minSupplyStep(15, undefined, back.record).write, 20, 'the record stays until it reads back');
});

test('minimum supply: changed by someone else while Away, it is theirs', () => {
    for (const theirs of [18, 20]) {
        const lowered = run(20, 15, undefined);
        const changed = run(theirs, 15, lowered.record);
        assert.deepEqual([changed.writes, changed.record?.yielded], [[], true]);
        assert.deepEqual(run(theirs, undefined, changed.record), {current: theirs, record: undefined, writes: []});
    }
});
