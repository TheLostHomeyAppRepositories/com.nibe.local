import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Loop, LoopOptions} from './autopilot-closed-loop';
import {RADIATOR_HOUSE as house, SLAB_HOUSE, SIM_START_SLOT as start} from './autopilot-house-sim';
import {SLOT_MS} from '../lib/autopilot/prices';
import {priceShift} from '../lib/autopilot/heating-status';
import {readResume} from '../lib/autopilot/live';
import {readBaseOffset} from '../lib/autopilot/base-offset';

const day = 96;
const balanced = {house, profile: 'balanced', target: 22} as const;
function restart(loop: Loop) {
    const saved = JSON.parse(JSON.stringify({resume: loop.state.resume, b: loop.state.baseOffset}));
    return new Loop(loop.o, {...loop.state, resume: readResume(saved.resume), baseOffset: readBaseOffset(saved.b)});
}

for (const stuck of [18, 26]) {
    test(`fresh but stuck at ${stuck} °C, followed by loss and recovery`, async () => {
        let loop = new Loop({...balanced,
            sensor: (ti, s) => s >= start + 5 * day && s < start + 20 * day ? stuck : ti,
            noReading: s => s >= start + 20 * day && s < start + 25 * day});
        await loop.run(5 * day);
        const learned = loop.state.baseOffset!.b;
        await loop.run(3 * day);
        loop = restart(loop);
        await loop.run(17 * day);
        assert.ok(Math.abs(loop.state.baseOffset!.b - learned) < 1, 'a faulty sensor cannot teach a new offset');
        assert.ok(loop.log.every(s => Math.abs(s.ti - 22) < 2), 'stays near the thermostat through both faults');
        assert.ok(loop.warnings.includes('no_indoor'));
        await loop.run(4 * day);
        assert.ok(Math.abs(loop.dayMean(loop.state.slot) - 22) < 0.3);
        assert.equal(loop.feed.state.noIndoor, undefined);
    });
}

for (const waterKnown of [0, 24, 96]) {
    test(`winter dropout with 2½ h of hot water known ${waterKnown / 4} h ahead`, async () => {
        let loop = new Loop({...balanced, waterKnown, outdoor: () => -8,
            water: s => (s % day >= 20 && s % day < 26) || (s % day >= 80 && s % day < 84),
            noReading: s => s >= start + 12 * day && s < start + 18 * day});
        await loop.run(14 * day);
        loop = restart(loop);
        await loop.run(4 * day);
        const end = loop.dayMean(loop.state.slot);
        assert.ok(Math.abs(end - 22) < 1, `last day without readings: ${end}`);
        await loop.run(4 * day);
        assert.ok(Math.abs(loop.dayMean(loop.state.slot) - 22) < 0.4, 'normal control resumes');
    });
}

test('restarting on a stale forecast preserves the price preheats hot water sees', async () => {
    let stale = false;
    const loop = new Loop({...balanced, stale: () => stale});
    await loop.run(5 * day);
    stale = true;
    const again = restart(loop);
    await loop.step();
    await again.step();
    assert.ok(priceShift(loop.feed.state)!.some(v => v > 0));
    assert.deepEqual(priceShift(again.feed.state), priceShift(loop.feed.state));
    assert.equal(again.feed.state.slot, loop.feed.state.slot);
    await again.run(9);
    assert.equal(priceShift(again.feed.state), undefined);
});

test('correct readings outside the five-degree learning window clear the sensor fault and recover', async () => {
    const loop = new Loop({...balanced, sensor: (ti, s) => s >= start + 5 * day && s < start + 7 * day ? 26 : ti});
    await loop.run(7 * day);
    assert.ok(loop.feed.state.noIndoor);
    // A cold house following an independent heating interruption.
    loop.state.ti = 15;
    loop.state.tm = 15;
    await loop.run(5);
    assert.equal(loop.feed.state.noIndoor, undefined);
    await loop.run(4 * day);
    assert.ok(Math.abs(loop.dayMean(loop.state.slot) - 22) < 0.6);
});

test('the hot water allowance expires when compressor use stops, even without indoor readings', async () => {
    const loop = new Loop({...balanced, outdoor: () => -8, water: s => s < start + 9 * day && s % day < 10,
        noReading: s => s >= start + 8 * day});
    await loop.run(9 * day);
    assert.ok(loop.feed.state.target > 1);
    await loop.run(2 * day);
    assert.equal(loop.feed.state.target, 0);
    assert.ok(loop.feed.state.noIndoor);
});

// Day 20 means measured with the same plant, before the frozen-sensor check was added.
// Compare distance to target so an improvement doesn't break the test.
for (const [name, plant, reference] of [
    ['slab', SLAB_HOUSE, [21.9961, 21.9985, 21.9898, 21.9921, 22.0258, 21.9875, 21.7942, 22.0318, 22.0104]],
    ['radiators', house, [21.9980, 21.9979, 22.0038, 22.0008, 22.0030, 22.0018, 21.9910, 22.0253, 22.0318]],
] as const) {
    const install = {noModel: (s: number) => s < start + 5 * day, price: () => 1};
    const normal = {...balanced, house: plant};
    const healthy = (label: string, options: Partial<LoopOptions>, baseline: number) => {
        test(`${name}, healthy sensor: ${label}`, async () => {
            const loop = new Loop({...normal, outdoor: () => 0, ...options});
            await loop.run(20 * day);
            assert.ok(!loop.warnings.includes('no_indoor'), 'a healthy sensor must never interrupt planning');
            const last = loop.dayMean(loop.state.slot);
            assert.ok(Math.abs(last - 22) <= Math.abs(baseline - 22) + 0.001, `day 20 mean ${last}, previously ${baseline}`);
        });
    };
    [0, 0.5, 1, 2].forEach((amplitude, i) => {
        healthy(`outdoor swing ±${amplitude} K`, {outdoor: s => amplitude * Math.sin(2 * Math.PI * (s - start) / day)}, reference[i]);
    });
    healthy('five days before the first model', install, reference[4]);
    [0.5, 1].forEach((resolution, i) => {
        const sensor = (ti: number) => Math.round(ti / resolution) * resolution;
        healthy(`rounded to ${resolution} °C`, {sensor}, reference[5 + i]);
        healthy(`rounded to ${resolution} °C before and after the first model`, {...install, sensor}, reference[7 + i]);
    });

    for (const stuck of [18, 26]) {
        test(`${name}, sensor frozen at ${stuck} °C while learning from the first reading`, async () => {
            const loop = new Loop({...normal, ...install, outdoor: () => 0, sensor: () => stuck});
            await loop.run(5 * day);
            assert.equal(loop.state.baseOffset!.stuck, stuck);
            assert.ok(loop.log.every(s => Math.abs(s.ti - 22) < 3), 'no prolonged full correction');
        });

        test(`${name}, sensor frozen at ${stuck} °C with and without a restart`, async () => {
            const loop = new Loop({...normal, sensor: (ti, s) => s >= start + 5 * day ? stuck : ti});
            await loop.run(8 * day);
            assert.equal(loop.state.baseOffset!.stuck, stuck);
            const again = restart(loop);
            for (const run of [loop, again]) {
                await run.run(7 * day);
                assert.equal(run.state.baseOffset!.stuck, stuck);
                assert.ok(run.feed.state.noIndoor);
                const last = run.dayMean(run.state.slot);
                assert.ok(Math.abs(last - 22) < 0.3, `day 15 mean ${last}`);
            }
            assert.equal(again.state.ti, loop.state.ti);
        });
    }
}

for (const recovers of [true, false]) {
    test(`Away return when the faulty sensor ${recovers ? 'recovers during Away' : 'remains frozen'}`, async () => {
        const loop = new Loop({...balanced,
            sensor: (ti, s) => s >= start + 5 * day && (!recovers || s < start + 7 * day) ? 26 : ti});
        await loop.run(6.5 * day);
        assert.equal(loop.state.baseOffset!.stuck, 26);
        const before = loop.state.baseOffset!.b;
        loop.setTarget(16, {back: {at: (start + 10 * day) * SLOT_MS, setpoint: 22}});
        await loop.run(3.5 * day);
        assert.ok(loop.log.slice(6.5 * day).every(s => s.b === before), 'no learning in Away');
        if (recovers) {
            assert.ok(Math.abs(loop.state.ti - 22) < 0.4, `at return: ${loop.state.ti}`);
            assert.equal(loop.state.baseOffset!.stuck, undefined);
            assert.equal(loop.feed.state.noIndoor, undefined);
        } else {
            assert.equal(loop.state.baseOffset!.stuck, 26);
            assert.ok(loop.feed.state.noIndoor);
            assert.equal(loop.state.warming, undefined);
            loop.setTarget(22);
            await loop.step();
            assert.ok(Math.abs(loop.feed.state.baseOffset! - before) < 0.05, 'restore the home offset at once');
            assert.ok(loop.feed.state.noIndoor);
            await loop.run(3 * day - 1);
            assert.ok(loop.dayMean(loop.state.slot) > 20, 'the room warms on the normal offset alone');
        }
    });
}
