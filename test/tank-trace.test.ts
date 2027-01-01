import {test} from 'node:test';
import assert from 'node:assert/strict';
import {meterBinding, meterReading, readBoundMeters, traceLine} from '../lib/autopilot/tank-trace';

test('a missing or misidentified meter never supplies the other channel', async () => {
    const roles = {house: 'main', inlet: 'feed', revision: 3};
    const main = {id: 'main', available: true, capabilitiesObj: {meter_water: {units: 'm³', value: 7}}};
    const feed = {id: 'feed', available: true, capabilitiesObj: {meter_water: {units: 'L', value: 900}}};
    const both = await readBoundMeters(roles, async (id) => id === 'feed' ? feed : main);
    assert.equal(both.house?.litres, 7000);
    assert.equal(both.inlet?.litres, 900);
    const replaced = await readBoundMeters(roles, async () => main);
    assert.equal(replaced.inlet, undefined);
    assert.equal(replaced.house?.litres, 7000);
    const offline = await readBoundMeters(roles, async (id) => {
        if (id === 'main') throw new Error('device missing');
        return feed;
    });
    assert.equal(offline.house, undefined);
    assert.equal(offline.inlet?.litres, 900);
    assert.ok(!JSON.stringify(offline).includes('feed'));
});

test('two water meters require distinct stable identities and a configuration revision', () => {
    const binding = {house: 'total', inlet: 'feed', revision: 1};
    assert.deepEqual(meterBinding(binding), binding);
    for (const bad of [null, {}, {...binding, revision: 0}, {...binding, inlet: ' total'}, {...binding, house: ''}])
        assert.equal(meterBinding(bad), undefined);
});

test('meter readings check units and retain source timestamps independently', () => {
    const meter = (units: string, value: any, available = true) => meterReading({available, capabilitiesObj: {
        meter_water: {units: {en: units}, value, lastUpdated: new Date(500)},
        measure_water_flow: {units: 'L/min', value: 4.5, lastUpdated: new Date(1200)},
        measure_temperature: {units: '°C', value: 18},
    }});
    assert.deepEqual(meter('m³', 1.25), {litres: 1250, flow: 4.5, sensorC: 18, countAt: 500, flowAt: 1200, temperatureAt: undefined});
    assert.equal(meter('L', 1250)?.litres, 1250);
    assert.equal(meter('L', 0)?.litres, 0);
    for (const invalid of [meter('pulses', 1), meter('m³', null), meter('m³', -1), meter('L', 1, false)])
        assert.equal(invalid, undefined);
});

test('a trace line keeps the numbers it has, rounded, and the water meter in litres', () => {
    const line = traceLine(Date.UTC(2026, 10, 26, 17, 15), {bt6: 28.04, bt7: 49.1, heat: 1457.4166, prio: 20, hz: undefined, litres: NaN},
        {litres: 203661.4, flow: 7.234});
    assert.deepEqual(line, {t: '2026-11-26T17:15:00.000Z', bt6: 28.04, bt7: 49.1, heat: 1457.42, prio: 20, water: 203661.4, flow: 7.23});
});

test('without a water meter the line carries the pump alone', () => {
    assert.deepEqual(traceLine(0, {bt6: 40}, undefined), {t: '1970-01-01T00:00:00.000Z', bt6: 40});
});
