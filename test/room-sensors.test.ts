import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {sProfile} from '../drivers/nibe_s/profile';
import {Selection, isRegisterEnabled} from '../lib/registers';
import {SENSOR_CAPABILITIES, SENSOR_CAPABILITY_OPTIONS, dropMovedSensors, heatingSlotCapabilities, sensorDeviceId, slotRegisters, slotValue, validSlot} from '../lib/room-sensors';

const root = path.join(__dirname, '..');
const config = sProfile.roomSensors!;

test('S slot table: temperature at 2800 + 2n, humidity 330 further on', () => {
    assert.deepEqual(config, {base: 2800, slots: 40, humidityOffset: 330, scale: 10});
    const first = slotRegisters(config, 0);
    assert.equal(first.temperature.address, 2800);
    assert.equal(first.humidity.address, 3130);
    const eleventh = slotRegisters(config, 10);
    assert.equal(eleventh.temperature.address, 2820);
    assert.equal(eleventh.humidity.address, 3150);
    assert.equal(slotRegisters(config, 39).temperature.address, 2878);
});

test('slot registers are synthetic and never collide with a register or capability name', () => {
    const names = new Set([...sProfile.registers.map((r) => r.name), ...sProfile.compose.capabilities]);
    for (let slot = 0; slot < config.slots; slot++) {
        const {temperature, humidity} = slotRegisters(config, slot);
        for (const register of [temperature, humidity]) {
            assert.match(register.name, /^__sensor\.\d+$/);
            assert.ok(!names.has(register.name), register.name);
        }
    }
});

test('slot values: scaled, signed, and the 0x8000 sentinel is no reading', () => {
    const {temperature, humidity} = slotRegisters(config, 0);
    assert.equal(slotValue(temperature, 221), 22.1);
    assert.equal(slotValue(temperature, 65536 - 15), -1.5);
    assert.equal(slotValue(humidity, 910), 91);
    assert.equal(slotValue(humidity, 0x8000), undefined);
    assert.equal(slotValue(humidity, undefined), undefined);
});

test('slot ids: one device per pump and slot', () => {
    assert.equal(sensorDeviceId('10.0.0.5', 4), '10.0.0.5#sensor-4');
    assert.ok(validSlot(config, 0) && validSlot(config, 39));
    for (const bad of [-1, 40, 1.5, '3', undefined, null])
        assert.ok(!validSlot(config, bad), String(bad));
});

test("Heating's old slot capabilities are the retired registers, slots 1-8", () => {
    const map = heatingSlotCapabilities(sProfile);
    assert.deepEqual([...map.keys()], [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(map.get(0), 'measure_temperature.i2800_wireless_1');
    assert.equal(map.get(7), 'measure_temperature.i2814_wireless_8');
    // Every retired register is opt-in, so a device that never ticked one never gets it, and it
    // maps to a slot, so adding the sensor device can always drop it.
    for (const register of sProfile.registers.filter((r) => r.retired)) {
        assert.ok(register.optIn, register.name);
        assert.ok([...map.values()].includes(register.name), register.name);
    }
    // Heating's bare indoor temperature is a different question and is never touched.
    assert.ok(![...map.values()].includes('measure_temperature'));
});

test('dropMovedSensors: switches off only the slots that got a device', () => {
    const selection: Selection = {groups: {heating: true}, overrides: {
        'measure_temperature.i2800_wireless_1': true,
        'measure_temperature.i2810_wireless_6': true,
        'measure_temperature.i1017_calculated_supply': false
    }};
    const next = dropMovedSensors(sProfile, selection, [5, 20]);
    assert.notEqual(next, selection);
    assert.deepEqual(next!.overrides, {
        'measure_temperature.i2800_wireless_1': true,
        'measure_temperature.i1017_calculated_supply': false
    });
    // The input is not mutated: the caller compares identities to skip the store write.
    assert.equal(selection.overrides['measure_temperature.i2810_wireless_6'], true);
    assert.equal(dropMovedSensors(sProfile, selection, [3, 20]), selection);
    assert.equal(dropMovedSensors(sProfile, null, [0]), null);
});

test("dropMovedSensors: the Heating thermostat keeps its temperature source, even a moved slot", () => {
    // An owner who chose wireless slot 6 (2810) as the thermostat's source in Heating Setup also
    // shows that slot on its own; moving the slot to a sensor device drops only the latter.
    const selection: Selection = {groups: {heating: true}, addresses: {measure_temperature: 2810},
        overrides: {'measure_temperature.i2810_wireless_6': true}};
    const next = dropMovedSensors(sProfile, selection, [5]);
    assert.deepEqual(next!.addresses, {measure_temperature: 2810});
    assert.deepEqual(next!.overrides, {});
    assert.ok(isRegisterEnabled(sProfile.registerByName.measure_temperature, next, sProfile.pickerPrimary));
});

test('the Room sensor driver declares exactly the capabilities a sensor gets', () => {
    const compose = JSON.parse(fs.readFileSync(path.join(root, 'drivers/nibe_s_sensor/driver.compose.json'), 'utf8'));
    assert.deepEqual(compose.capabilities, SENSOR_CAPABILITIES);
    assert.equal(compose.class, 'sensor');
    assert.deepEqual(compose.pair, [{id: 'sensors'}]);
    assert.ok(fs.existsSync(path.join(root, 'drivers/nibe_s_sensor/pair/sensors.html')));
});

test('room sensor copy exists in all six languages, in both locale layers', () => {
    const keys = (lang: string, base: string) => {
        const d = JSON.parse(fs.readFileSync(path.join(root, base, `${lang}.json`), 'utf8'));
        return [...Object.keys(d.pair.sensors).map((k) => `pair.sensors.${k}`),
            ...Object.keys(d.sensor).map((k) => `sensor.${k}`)].sort();
    };
    const expected = keys('en', 'locales');
    for (const base of ['locales', '.homeycompose/locales'])
        for (const lang of ['en', 'sv', 'de', 'nl', 'no', 'da'])
            assert.deepEqual(keys(lang, base), expected, `${base}/${lang}`);
    // Every key the view and device read is there.
    const used = new Set<string>();
    for (const file of ['assets/pair/sensors.js', 'lib/sensor-device.ts', 'lib/sensor-driver.ts']) {
        const source = fs.readFileSync(path.join(root, file), 'utf8');
        for (const m of source.matchAll(/\bt\('([a-z_]+)'/g)) used.add(`pair.sensors.${m[1]}`);
        for (const m of source.matchAll(/__\('((?:pair\.sensors|sensor)\.[a-z_]+)'/g)) used.add(m[1]);
    }
    for (const key of used)
        assert.ok(expected.includes(key), key);
});

test('sensor devices show one decimal, in pairing and in the compose file alike', () => {
    const compose = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'drivers', 'nibe_s_sensor', 'driver.compose.json'), 'utf8'));
    for (const name of SENSOR_CAPABILITIES) {
        assert.deepEqual(SENSOR_CAPABILITY_OPTIONS[name], {decimals: 1}, name);
        assert.deepEqual(compose.capabilitiesOptions?.[name], SENSOR_CAPABILITY_OPTIONS[name], name);
    }
});
