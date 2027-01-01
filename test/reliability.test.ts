import {resolveSetup} from '../lib/pump-setup';
import {observePoll, PumpObservation} from '../lib/pump-observation';
import {fixtureWire, partialSession, offlineRuntime} from './fixtures/pump-session';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {performance} from 'node:perf_hooks';
import {sProfile} from '../drivers/nibe_s/profile';
import {fProfile} from '../drivers/nibe_f/profile';
import {Dir, encodeRegisterValue, isRegisterEnabled, Register} from '../lib/registers';
import {PumpConnection} from '../lib/connection';
import {HEAT_RECOVERY_CAPABILITY, HOTWATER_VOLUME_CAPABILITY, FUNCTION_COP_CAPABILITY, extraCapabilities} from '../lib/roles';
import {sampleRegisters, RawAnswers, NoAnswersError} from '../lib/detection';
import {recoverPumpEdit} from '../lib/pump-settings';

// Exercise the real device/driver methods. Only the Homey runtime boundary is mocked.
const loader = Module as any;
const originalLoad = loader._load;
class HomeyBase {
    homey = {flow: {getDeviceTriggerCard: () => ({trigger: async () => {}})}};
}
let DeviceClass: any;
let SensorClass: any;
let DriverClass: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        return id === 'homey' ? {Device: HomeyBase, Driver: HomeyBase}
            : originalLoad.call(this, id, ...args);
    };
    DeviceClass = require('../lib/device').NibePumpDevice;
    DriverClass = require('../lib/driver').NibePumpDriver;
    SensorClass = require('../lib/sensor-device').NibeSensorDevice;
} finally {
    loader._load = originalLoad;
}
const register = (name: string, extra: Partial<Register> = {}): Register => ({
    name, address: 1, direction: Dir.In, group: 'core', info: {en: name, sv: name}, ...extra
});
function device() {
    const d = new DeviceClass();
    const caps = new Map<string, any>();
    const store = new Map<string, any>();
    Object.assign(d, {
        profile: sProfile, role: 'hotwater',
        hasCapability: () => true, getCapabilities: () => [],
        getCapabilityValue: (name: string) => caps.get(name),
        setCapabilityValue: async (name: string, value: any) => { caps.set(name, value); },
        getStoreValue: (name: string) => store.get(name),
        setStoreValue: async (name: string, value: any) => { store.set(name, value); },
        unsetStoreValue: async (name: string) => { store.delete(name); },
        setUnavailable: async () => {}, setSettings: async () => {}, getSettings: () => ({}),
        log: () => {}, error: () => {}, noteExternalChange: () => {},
        homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}
    });
    return {d, caps, store};
}

function snapshot(names: string[], raw = new Map<string, number>()) {
    const completedAt = Date.now();
    return observePoll({configuration: 1, generation: 1, sequence: 1, completedAt},
        names.map(name => register(name)), new Map(names.map(name => [name, raw.get(name) ?? 0])),
        names.map(() => completedAt));
}

test('operating-mode Flows use raw ids and accept saved legacy labels', async () => {
    const driver = new DriverClass();
    const cards = new Map<string, any>();
    const get = (id: string) => {
        if (!cards.has(id)) cards.set(id, {
            registerArgumentAutocompleteListener(_name: string, fn: any) { this.autocomplete = fn; return this; },
            registerRunListener(fn: any) { this.run = fn; return this; }
        });
        return cards.get(id);
    };
    const mode = sProfile.registerByName['operating_mode_NIBE.h237_operating_mode'];
    Object.assign(driver, {
        profile: sProfile,
        homey: {__: (key: string) => key, flow: {
            getActionCard: (id: string) => get('action:' + id),
            getConditionCard: (id: string) => get('condition:' + id),
            getDeviceTriggerCard: (id: string) => get('trigger:' + id)
        }},
        log: () => {}
    });
    driver.registerFlows();
    const action = get('action:' + mode.name + '.enum');
    const condition = get('condition:' + mode.name + '.enum');
    const choices = await action.autocomplete('');
    assert.deepEqual(choices.map((c: any) => c.id), ['0', '1', '2']);
    const writes: number[] = [];
    const target = {
        getName: () => 'Pump', hasCapability: () => true,
        getCapabilityValue: () => '1',
        writeRegister: async (r: Register, value: any) => { writes.push(encodeRegisterValue(r, value)); }
    };
    for (const option of [{id: '1', name: 'Manual'}, {id: 'Manual', name: 'Manuell'}]) {
        await action.run({device: target, mode: option});
        assert.equal(await condition.run({device: target, mode: option}), true);
    }
    assert.deepEqual(writes, [1, 1]);
    assert.equal(await condition.run({device: target, mode: choices[0]}), false);
    // BT50 has no standalone Flow: the automatic feed owns that input.
    assert.equal(cards.has('action:external_temperature.h5987_bt50.set'), false);
    await get('action:external_temperature.h5217_bt1.set').run({device: target, value: -12.3});
    assert.equal(writes[writes.length - 1], 65413);
});

// A dropdown argument cannot take a Flow variable, so the heat curve and its displacement also
// have number cards. They write the same registers and are held to each picker's own shortlist.
test('heat curve and displacement have number cards that take a variable', async () => {
    const driver = new DriverClass();
    const cards = new Map<string, any>();
    const get = (id: string) => {
        if (!cards.has(id)) cards.set(id, {
            registerArgumentAutocompleteListener(_name: string, fn: any) { this.autocomplete = fn; return this; },
            registerRunListener(fn: any) { this.run = fn; return this; }
        });
        return cards.get(id);
    };
    Object.assign(driver, {
        profile: sProfile,
        homey: {__: (key: string) => key, flow: {
            getActionCard: (id: string) => get('action:' + id),
            getConditionCard: (id: string) => get('condition:' + id),
            getDeviceTriggerCard: (id: string) => get('trigger:' + id)
        }},
        log: () => {}
    });
    driver.registerFlows();
    const name = 'curve_displacement_NIBE.h30_heat_curve_displacement';
    const writes: number[] = [];
    const target = {
        getName: () => 'Pump',
        writeRegister: async (r: Register, value: any) => { writes.push(encodeRegisterValue(r, value)); }
    };
    const card = get('action:' + name + '.set');
    assert.equal(typeof card.run, 'function');
    await card.run({device: target, value: -3});
    await card.run({device: target, value: 4});
    assert.deepEqual(writes, [65533, 4]);
    // A computed variable rounds to a whole step, as other number cards round to resolution.
    await card.run({device: target, value: -2.6});
    assert.equal(writes[writes.length - 1], 65533);
    await assert.rejects(card.run({device: target, value: 11}), /flow\.whole_number/);
    await assert.rejects(card.run({device: target, value: NaN}), /flow\.whole_number/);
    // The heat curve slope has the same number card, held to its 0…15 shortlist.
    const slope = get('action:curve_mode_NIBE.h26_heat_curve.set');
    await slope.run({device: target, value: 9});
    assert.equal(writes[writes.length - 1], 9);
    await assert.rejects(slope.run({device: target, value: 16}), /flow\.whole_number/);
    // Every declared number card is wired, and a picker's has contiguous whole steps, which
    // is what lets its error state the range alone.
    for (const spec of sProfile.compose.actions as any[]) {
        if (!spec.id.endsWith('.set'))
            continue;
        assert.equal(typeof cards.get('action:' + spec.id)?.run, 'function', `${spec.id} has no run listener`);
        const register = sProfile.registerByName[spec.id.slice(0, -'.set'.length)];
        if (register?.picker) {
            const values = register.pickerValues!;
            assert.equal(values.length, Math.max(...values) - Math.min(...values) + 1, `${spec.id} skips values`);
        }
    }
});

// A picker with no value map in code (the heat curve) gets its dropdown from its own capability
// in the manifest: the ids and translated titles its tile shows.
test('picker Flow cards offer the capability\'s own values, translated, and write the picked one', async () => {
    const driver = new DriverClass();
    const cards = new Map<string, any>();
    const get = (id: string) => {
        if (!cards.has(id)) cards.set(id, {
            registerArgumentAutocompleteListener(_name: string, fn: any) { this.autocomplete = fn; return this; },
            registerRunListener(fn: any) { this.run = fn; return this; }
        });
        return cards.get(id);
    };
    Object.assign(driver, {
        profile: sProfile,
        homey: {__: (key: string) => key, manifest: require('../app.json'), i18n: {getLanguage: () => 'nl'},
            flow: {getActionCard: (id: string) => get('action:' + id), getConditionCard: (id: string) => get('condition:' + id),
                getDeviceTriggerCard: (id: string) => get('trigger:' + id)}},
        log: () => {}
    });
    driver.registerFlows();
    const demand = get('action:hotwater_demand_NIBE.h56_hotwater_demand_mode.enum');
    const choices = await demand.autocomplete('');
    assert.deepEqual(choices.map((c: any) => c.id), ['0', '1', '2', '4']);
    assert.equal(choices[0].name, 'Klein', 'Dutch title from the manifest');
    const writes: [string, any][] = [];
    await demand.run({device: {getName: () => 'Pump', writeRegister: async (r: Register, v: any) => { writes.push([r.name, v]); }},
        mode: choices[3]});
    assert.deepEqual(writes, [['hotwater_demand_NIBE.h56_hotwater_demand_mode', '4']]);
    assert.equal((await get('action:curve_mode_NIBE.h26_heat_curve.enum').autocomplete('')).length, 16);
    // Fan mode (104): Normal and Speed 1-4, written as the raw step.
    const fan = get('action:fan_mode_NIBE.h104_fan_mode.enum');
    const fanChoices = await fan.autocomplete('');
    assert.deepEqual(fanChoices.map((c: any) => c.id), ['0', '1', '2', '3', '4']);
    writes.length = 0;
    await fan.run({device: {getName: () => 'Pump', writeRegister: async (r: Register, v: any) => { writes.push([r.name, v]); }},
        mode: fanChoices[4]});
    assert.deepEqual(writes, [['fan_mode_NIBE.h104_fan_mode', '4']]);
});

// Register 66 was a picker of 7/14/21/28 days, so a pump on 27 showed nothing. It is now a number,
// set from Flows only, and Flows saved with the old dropdown cards must still run.
test('the periodic hot water interval takes any day from 1 to 90, and its old Flow cards still run', async () => {
    const oldName = 'hotwater_periodic_interval_NIBE.h66_periodic_hw_interval';
    const name = 'target_days_NIBE.h66_periodic_hw_interval';
    const interval = sProfile.registerByName[name];
    const {d, caps, store} = device();
    let raw = 27;
    d.connection = {
        profile: sProfile, runtime: offlineRuntime, sessionGeneration: () => 1, runCommand: PumpConnection.prototype.runCommand,
        checkWrite: () => {}, debug: () => {}, waitForReadback: async () => {},
        writeRegisterValue: async (r: Register, value: number) => { assert.equal(r.address, 66); raw = value; },
        readRegisterRaw: async () => raw
    };
    await d.setValue(interval, d.fromRegisterValue(interval, raw));
    assert.equal(caps.get(name), 27);

    const driver = new DriverClass();
    const cards = new Map<string, any>();
    const get = (id: string) => {
        if (!cards.has(id)) cards.set(id, {
            registerArgumentAutocompleteListener(_name: string, fn: any) { this.autocomplete = fn; return this; },
            registerRunListener(fn: any) { this.run = fn; return this; }
        });
        return cards.get(id);
    };
    const {actions, conditions, capabilitiesOptions} = sProfile.compose as any;
    Object.assign(driver, {
        profile: sProfile,
        homey: {__: (key: string) => key, manifest: require('../app.json'), i18n: {getLanguage: () => 'en'},
            flow: {getActionCard: (id: string) => get('action:' + id), getConditionCard: (id: string) => get('condition:' + id),
                getDeviceTriggerCard: (id: string) => get('trigger:' + id)}},
        log: () => {}
    });
    driver.registerFlows();
    d.getName = () => 'Hot water';

    const set = get(`action:${name}.set`);
    for (const days of [1, 27, 90]) {
        await set.run({device: d, value: days});
        assert.equal(raw, days);
        assert.equal(caps.get(name), days);
    }
    for (const days of [0, 91, NaN])
        await assert.rejects(set.run({device: d, value: days}));
    assert.equal(raw, 90, 'nothing out of range reaches the heat pump');

    // What an existing Flow has stored: the picked option, its id a string.
    const mode = {id: '14', name: '14 = Days'};
    const wasSet = get(`action:${oldName}.enum`);
    const is = get(`condition:${oldName}.enum`);
    assert.equal(await is.run({device: d, mode}), false);
    await wasSet.run({device: d, mode});
    assert.equal(raw, 14);
    assert.equal(await is.run({device: d, mode}), true);
    assert.deepEqual((await wasSet.autocomplete('')).map((o: any) => o.id), ['7', '14', '21', '28']);
    for (const card of [...actions, ...conditions].filter((c: any) => c.id === `${oldName}.enum`)) {
        assert.equal(card.deprecated, true, 'hidden from new Flows');
        assert.equal(card.$filter, `capabilities=${name}`, 'still matches the device');
    }

    // Upgrade: the owner's choice follows the new name, and nothing shows on the device.
    store.set('selection', {groups: {hotwater: true}, overrides: {[oldName]: false}});
    await d.restoreSetup();
    assert.deepEqual(store.get('selection').overrides, {[name]: false});
    assert.equal(capabilitiesOptions[name].uiComponent, null);
});

test('invalid values never reach the device write transport; confirmations use canonical values', async () => {
    const {d} = device();
    d.role = 'main';
    const mode = sProfile.registerByName['operating_mode_NIBE.h237_operating_mode'];
    const writes: number[] = [];
    d.connection = {
        profile: sProfile, runtime: offlineRuntime, sessionGeneration: () => 1, runCommand: PumpConnection.prototype.runCommand,
        checkWrite: () => {}, debug: () => {}, waitForReadback: async () => {},
        writeRegisterValue: async (_r: Register, raw: number) => { writes.push(raw); },
        readRegisterRaw: async () => 1
    };
    d.setValue = async () => {};
    await d.writeRegister(mode, 'Manual');
    assert.deepEqual(writes, [1]);
    await assert.rejects(d.writeRegister(mode, 'Manual123'));
    const numeric = register('temperature', {direction: Dir.Out, min: 5, max: 30, scale: 10});
    for (const value of [NaN, Infinity, null, '20', 31])
        await assert.rejects(d.writeRegister(numeric, value));
    assert.deepEqual(writes, [1]);
    assert.equal(encodeRegisterValue(register('signed', {scale: 10, size: 32}), -35), 4294966946);
    d.connection.readRegisterRaw = async () => 0;
    await assert.rejects(d.writeRegister(mode, 'Manual'), /did not confirm/);
});

test('external temperature commands validate, use heating only, and do not read a cleared mailbox', async () => {
    const {d} = device();
    d.role = 'heating';
    const writes: {address: number; raw: number}[] = [];
    d.connection = {
        profile: sProfile, runtime: offlineRuntime, sessionGeneration: () => 1, runCommand: PumpConnection.prototype.runCommand,
        checkWrite: () => {}, debug: () => {}, waitForReadback: async () => {},
        writeRegisterValue: async (r: Register, raw: number) => { writes.push({address: r.address, raw}); },
        readRegisterRaw: async () => { throw new Error('Mailbox clears after consumption'); }
    };
    d.setValue = async () => { throw new Error('A sent reading is not a measured capability'); };
    const indoor = sProfile.registerByName['external_temperature.h5987_bt50'];
    const outdoor = sProfile.registerByName['external_temperature.h5217_bt1'];
    await d.writeRegister(indoor, 21.7);
    await d.writeRegister(outdoor, -12.3);
    assert.deepEqual(writes, [{address: 5987, raw: 217}, {address: 5217, raw: 65413}]);
    for (const value of [NaN, Infinity, null, '21.7', 4.9, 40.1])
        await assert.rejects(d.writeRegister(indoor, value));
    for (const value of [-50.1, 60.1])
        await assert.rejects(d.writeRegister(outdoor, value));
    d.role = 'hotwater';
    await assert.rejects(d.writeRegister(outdoor, 10), /not available/);
    assert.equal(writes.length, 2);
    d.role = 'heating';
    d.connection.writeRegisterValue = async () => { throw new Error('Modbus rejected'); };
    await assert.rejects(d.writeRegister(outdoor, 10), /Modbus rejected/);
});

test('disconnect excludes offline produced energy from function COP', () => {
    const {d} = device();
    const produced = sProfile.registerByName[sProfile.role.producedRegisterForRole.hotwater!];
    d.setValue = async () => {};
    d.cop.restoreProduction(7);
    d.onEnergy(0, 1000);
    d.onRegisterRaw(produced, 100 * (produced.scale || 1));
    d.onConnectionDown('unreachable');
    assert.equal(d.cop.measuring, false);
    d.onEnergy(0, 1000); // reconnect's baseline poll
    d.onRegisterRaw(produced, 110 * (produced.scale || 1));
    assert.equal(d.cop.productionKwh, 7);
    d.onEnergy(0.1, 1000);
    d.onRegisterRaw(produced, 111 * (produced.scale || 1));
    assert.equal(d.cop.productionKwh, 8);
});

test('F-series production feeds the shared rolling COP over the same observed span', () => {
    const {d, caps, store} = device();
    d.profile = fProfile;
    d.setValue = async () => {};
    d.role = 'hotwater';
    const produced = fProfile.registerByName[fProfile.role.producedRegisterForRole.hotwater!];
    d.onEnergy(0, 1000);
    d.onRegisterRaw(produced, 5000);
    store.set('copSamples', [{t: Date.now(), p: 0, u: 0}]);
    d.onEnergy(1, 1000);
    d.onRegisterRaw(produced, 5025); // 2.5 kWh delivered, 1 kWh covered electricity
    d.onPollComplete(snapshot([produced.name]));
    assert.equal(caps.get(FUNCTION_COP_CAPABILITY), 2.5);
    d.onPollComplete(snapshot([]));
    assert.equal(caps.get(FUNCTION_COP_CAPABILITY), null);
});

test('saved nibegw devices and discovery both resolve the corrected wire address', () => {
    const {d} = device(); d.profile = fProfile;
    assert.equal(d.transport({addressMode: 'nibegw', port: 502, unitId: 1}).addressBase, 40001);
    assert.equal(d.transport({addressMode: 'modbus40', port: 502, unitId: 1}).addressBase, 0);
    const driver = new DriverClass(); driver.profile = fProfile;
    assert.equal(driver.discoveryOptions({addressMode: 'nibegw'}).probeAddress, 3);
    assert.equal(driver.discoveryOptions({addressMode: 'modbus40'}).probeAddress, 40004);
    assert.equal(d.transport({addressMode: 'offset40000', port: 502, unitId: 1}).addressBase, 40000);
    assert.equal(driver.discoveryOptions({addressMode: 'offset40000'}).probeAddress, 4);
});

test('F write verification gives a cached reply time to refresh', async () => {
    const {d} = device();
    assert.equal(fProfile.writeReadbackIntervalMs, 2100);
    d.profile = fProfile; d.role = 'heating';
    d.connection = {sessionGeneration: () => 1, runCommand: (run: any) => run(), writeRegisterValue: async () => {}};
    const waits: number[] = [];
    d.connection.waitForReadback = async (ms: number) => { waits.push(ms); };
    let reads = 0;
    d.readRegister = async (r: Register) => d.fromRegisterValue(r, ++reads === 1 ? 0 : 1);
    d.setValue = async () => {};
    await d.writeRegister(fProfile.registerByName['curve_displacement_NIBE.h47011_curve_offset'], 1);
    assert.equal(reads, 2);
    assert.deepEqual(waits, [2100]);
});

test('F controls reject inactive room control and wrong operating mode before writing', async () => {
    const {d} = device(); d.profile = fProfile; d.role = 'heating';
    const writes: any[] = [];
    d.connection = {sessionGeneration: () => 1, runCommand: (run: any) => run(), writeRegisterValue: async (...args: any[]) => writes.push(args)};
    const values = new Map<string, any>([['measure_temperature', 21],
        ['boolean_NIBE.h47394_room_control', false], ['operating_mode_NIBE.h47137_mode', '0']]);
    d.readRegister = async (r: Register) => values.get(r.name);
    await assert.rejects(d.writeRegister(fProfile.registerByName[fProfile.roomThermostat!.target], 22), /disabled/);
    await assert.rejects(d.writeRegister(fProfile.registerByName['boolean_NIBE.h47371_allow_heating'], false), /Auto/);
    values.delete('measure_temperature');
    await assert.rejects(d.writeRegister(fProfile.registerByName[fProfile.roomThermostat!.enabled], true), /indoor sensor/);
    assert.equal(writes.length, 0);
});

test('F live room state switches between heater and thermostat and wires the new dial', async () => {
    const {d, caps, store} = device();
    d.profile = fProfile; d.role = 'heating';
    let deviceClass = 'heater';
    const listeners = new Map();
    Object.assign(d, {getClass: () => deviceClass, setClass: async (value: string) => { deviceClass = value; },
        getCapabilities: () => [...caps.keys()], hasCapability: (name: string) => caps.has(name),
        addCapability: async (name: string) => { caps.set(name, null); },
        removeCapability: async (name: string) => { caps.delete(name); },
        ensureCapabilityOptions: async () => {}, debug: () => {},
        registerCapabilityListener: (name: string, fn: any) => listeners.set(name, fn)});
    const cfg = fProfile.roomThermostat!;
    const raw = new Map([[cfg.sensor, 210], [cfg.enabled, 1], [cfg.target, 220]]);
    d.connection = {selectionChanged: () => {}, lastRawFor: () => assert.fail('poll consumer read the cache')};
    store.set('selection', {groups: {heating: true, energy: false}, overrides: {}});
    d.onPollComplete(snapshot([...raw.keys()], raw)); await d.thermostatSync;
    assert.equal(deviceClass, 'thermostat');
    assert.equal(caps.has('target_temperature'), true);
    assert.equal(typeof listeners.get('target_temperature'), 'function');
    d.onPollComplete(snapshot([cfg.target, cfg.enabled], raw)); await d.thermostatSync;
    assert.equal(deviceClass, 'thermostat', 'one missing room sample does not remove a working dial');
    raw.set(cfg.enabled, 0);
    d.onPollComplete(snapshot([...raw.keys()], raw)); await d.thermostatSync;
    assert.equal(deviceClass, 'heater');
    assert.equal(caps.has('target_temperature'), false);
});

test('hot water derives once per snapshot and discards missing sensor readings', () => {
    const {d, caps} = device();
    const {topRegister: top, lowerRegister: lower} = sProfile.hotwaterTank!;
    d.tankConfig = () => ({litres: 175, inletC: 10});
    const drops: number[] = [];
    d.fireHotwaterDropped = (_previous: number, litres: number) => drops.push(litres);
    const told: number[] = [];
    d.homey = {...d.homey, app: {cardsChanged: (what: string) => { assert.equal(what, 'litres'); told.push(caps.get(HOTWATER_VOLUME_CAPABILITY)); }}};
    const complete = (a: number, b: number) =>
        d.onPollComplete(snapshot([top, lower], new Map([[top, a * 10], [lower, b * 10]])));
    complete(55, 45);
    assert.equal(caps.get(HOTWATER_VOLUME_CAPABILITY), 210);
    complete(54.9, 45);
    complete(54.8, 45);
    assert.deepEqual(told, [], 'the first reading and standing loss are not news to open cards');
    drops.length = 0;
    complete(54, 46);
    assert.deepEqual(drops, []);
    d.onPollComplete(snapshot([top], new Map([[top, 540]])));
    assert.equal(caps.get(HOTWATER_VOLUME_CAPABILITY), null);
    assert.equal(caps.get(FUNCTION_COP_CAPABILITY), null);
    complete(54, 40);
    assert.deepEqual(drops, [], 'recovery must not cross a threshold from an old sample');
    complete(48, 20);
    assert.equal(told.at(-1), caps.get(HOTWATER_VOLUME_CAPABILITY), 'hot water used is told at once');
});

test('power sources reject unavailable, negative, non-finite and partial readings', () => {
    const connection: any = partialSession();
    connection.powerGroups = [[register('preferred', {size: 32})], [register('fallback')]];
    connection.notePowerGroup = () => {};
    for (const raw of [0x80000000, 0xffffffff, NaN, Infinity])
        assert.equal(connection.totalWatts(new Map([['preferred', raw], ['fallback', 400]])), 400);
    connection.powerGroups = [[register('compressor'), register('addition')]];
    assert.equal(connection.totalWatts(new Map([['compressor', 500]])), null);
    assert.equal(connection.totalWatts(new Map([['compressor', 500], ['addition', 0]])), 500);
});

test('a missing power sample resets the integration baseline', () => {
    const connection: any = partialSession();
    const samples: number[] = [];
    Object.assign(connection, {
        lastPowerReading: 1000, lastPollTime: performance.now() - 1000,
        profile: {role: {}}, totalWatts: () => null, notePowerAvailability: () => {},
        energySubscribers: () => [{onEnergyUnavailable: () => samples.push(-1)}]
    });
    connection.allocateEnergy(new Map());
    assert.equal(connection.lastPowerReading, null);
    assert.deepEqual(samples, [-1]);
});

// A connection far enough along to run poll() against hand-fed answers.
function pollable(registers: Register[], answer: (r: Register) => Promise<number | undefined>, extra: any = {}) {
    const connection: any = partialSession();
    Object.assign(connection, {profile: sProfile, transport: {}, connected: true, destroyed: false,
        polling: false, generation: 1, pollDeadlineMs: 1000, deadPolls: 0, problem: null,
        powerRegisters: [], unsupportedUntil: new Map(), knownAbsent: new Set(),
        backgroundAttempted: new Map(), lastRaw: new Map(), cachedAddress: new Map(), writeSeq: 0, writtenAtSeq: new Map(),
        unionRegisters: () => registers, readRegisterRaw: answer,
        applyEnergyLogPriorityOverride: () => {}, reportReadFailures: () => {}, reportEnergyLogSteps: () => {},
        traceSnapshot: () => {}, allocateEnergy: () => {}, log: () => {}, ...extra});
    return connection;
}

test('a stretch of 0xFFFF answers starts a new energy integration', async () => {
    const registers = sProfile.registers.filter((r) => r.direction === Dir.In && !r.internal).slice(0, 6);
    const downs: string[] = [];
    const connection = pollable(registers, async (r) => (r.size === 32 ? 0xffffffff : 0xffff), {
        lastPowerReading: 2000, lastPollTime: performance.now() - 2 * 3600_000,
        subscribers: [], diagnoseNoData: () => {}, notifyDown: (problem: string) => downs.push(problem),
        allocateEnergy: () => assert.fail('no energy is booked from a poll with no data')});
    connection.poll();
    await new Promise((resolve) => setImmediate(resolve));
    connection.pollDeadline?.();
    assert.deepEqual(downs, ['no_data']);
    // The first real reading after this must not be averaged with the one from before it.
    assert.equal(connection.lastPowerReading, null);
});

test('a poll does not publish a value it read before a write replaced it', async () => {
    const written = sProfile.registerByName['boolean_NIBE.h697_more_hotwater'];
    const other = sProfile.registerByName['measure_temperature.i1_outside'];
    const pump = new Map([[written.name, 0], [other.name, 55]]);
    let release: (() => void) | null = null;
    let readNames: PumpObservation = snapshot([]);
    const seen: string[] = [];
    const connection = pollable([written, other], (r) => new Promise((resolve) => {
        // The value is taken when the read reaches the pump; the poll gets it when released.
        const raw = pump.get(r.name);
        const previous = release;
        release = () => { previous?.(); resolve(raw); };
    }), {
        wire: fixtureWire({writeSingleRegister: async (_address, raw) => { pump.set(written.name, raw); }}),
        subscribers: [{wantedRegisters: () => [written, other],
            onPollComplete: (names: PumpObservation) => { readNames = names; },
            onRegisterRaw: (r: Register, raw: number) => seen.push(`${r.address}=${raw}`)}]});
    try {
        connection.poll();                                    // both reads reach the pump: 697 is 0
        await connection.writeSingleRegister(written.address, 1);   // the owner turns it on
        release!(); release = null;
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(seen, [`${other.address}=55`], 'the replaced value is not published');
        assert.equal(connection.lastRaw.has(written.name), false);
        assert.ok(!readNames.has(written.name), 'a superseded sample is not fresh');
        connection.poll();                                    // the next poll reads after the write
        release!();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(seen.slice(1), [`${written.address}=1`, `${other.address}=55`]);
    } finally {
        connection.pollDeadline?.();
    }
});

test('a catalogue tank chosen at pairing gets its volume when the device starts', async () => {
    const tank = sProfile.hotwaterTank!.tanks[0];
    const {d, store} = device();
    const writes: any[] = [];
    const setStoreValue = d.setStoreValue;
    d.setStoreValue = async (name: string, value: any) => { writes.push(value); await setStoreValue(name, value); };
    // What the pairing view stores for a catalogue tank: the id, and no volume.
    store.set('selection', {groups: {hotwater: true}, overrides: {}, hotwater: {tankId: tank.id, litres: null}});
    assert.equal(extraCapabilities(sProfile, 'hotwater', store.get('selection')).includes(HOTWATER_VOLUME_CAPABILITY), false);
    await d.restoreSetup();
    assert.deepEqual(store.get('selection').hotwater, {tankId: tank.id, litres: tank.litres});
    assert.equal(store.get('selection').groups.hotwater, true);
    assert.ok(extraCapabilities(sProfile, 'hotwater', store.get('selection')).includes(HOTWATER_VOLUME_CAPABILITY));
    // A choice that already has a volume, even for a tank the catalogue no longer lists, and a
    // declined tank are left as they are.
    await d.restoreSetup();
    for (const hotwater of [{tankId: 'custom', litres: 275, inletC: 9}, {tankId: 'gone', litres: 180}, {tankId: 'none', litres: null}]) {
        store.set('selection', {groups: {}, overrides: {}, hotwater});
        await d.restoreSetup();
        assert.deepEqual(store.get('selection').hotwater, hotwater);
    }
    assert.equal(writes.length, 1);
});

test('cancelled detection stops reading and cancels its between-pass wait', async () => {
    const controller = new AbortController();
    let reads = 0;
    const profile = {...sProfile, registers: [register('test')]};
    const result = sampleRegisters(profile, async () => { reads++; return 10; },
        () => { controller.abort(); }, 5, 6000, controller.signal);
    await assert.rejects(result, /cancelled/);
    assert.equal(reads, 1);
});

test('shutdown awaits the last durable energy write', async () => {
    const {d} = device();
    let finish!: () => void;
    d.meter.add(1.234);
    d.setSettings = () => new Promise<void>((resolve) => { finish = resolve; });
    let done = false;
    const closing = d.onUninit().then(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    finish();
    await closing;
    assert.equal(d.meter.needsSave(), false);
});

test('retiring a connection rejects queued writes and ignores an old in-flight result', async () => {
    const connection: any = partialSession();
    Object.assign(connection, {connected: true, destroyed: false, generation: 0,
        lastRaw: new Map(), unsupportedUntil: new Map(), knownAbsent: new Set(), backgroundAttempted: new Map()});
    let release!: () => void;
    let wrote = false;
    connection.wire = fixtureWire({
        readInputRegisters: () => new Promise<number[]>(resolve => { release = () => resolve([1]); }),
        writeSingleRegister: async () => { wrote = true; }
    });
    const running = connection.wire.read(true, 1, 1, 'read', () => {});
    const queued = connection.wire.write(1, 1, () => {});
    const stopped = assert.rejects(queued, /closed/);
    const stale = assert.rejects(running, /changed/);
    connection.invalidateWork();
    release();
    await Promise.all([stopped, stale]);
    assert.equal(wrote, false);
});

test('only explicit unsupported-register errors put background reads on cooldown', async () => {
    const connection: any = partialSession();
    const selected = register('selected');
    const stored: string[][] = [];
    Object.assign(connection, {generation: 1, profile: {}, transport: {},
        readDiagnostics: new Map(), captureCounts: new Map(), unsupportedUntil: new Map(), knownAbsent: new Set(),
        subscribers: new Set([{wantedRegisters: () => [selected], onAbsentRegisters: (n: string[]) => stored.push(n)}]),
        noteRead: () => {}});
    connection.wire.read = async () => { throw {body: {code: 2}}; };
    // Never confirmed on this pump (a reason input, an internal register): remembered as absent,
    // and handed to Main to keep across restarts, so it is never asked again until Repair.
    await connection.readRegisterRaw(register('missing'));
    assert.ok(connection.onCooldown('missing'));
    assert.deepEqual(stored, [['missing']]);
    await connection.readRegisterRaw(register('missing'));
    assert.equal(stored.length, 1, 'reported once, not on every failure');
    // A selected capability answered at detection, so it is retried: a setting may have blocked it.
    await connection.readRegisterRaw(selected);
    const retry = connection.unsupportedUntil.get('selected');
    assert.ok(retry > Date.now() && retry <= Date.now() + 5 * 60_000);
    connection.wire.read = async () => { throw {body: {code: 4}}; };
    await connection.readRegisterRaw(register('warming'));
    assert.equal(connection.unsupportedUntil.has('warming'), false);
    connection.wire.read = async () => { throw new Error('timeout'); };
    await connection.readRegisterRaw(register('temporary'));
    assert.equal(connection.unsupportedUntil.has('temporary'), false);
    connection.wire.read = async () => { throw {body: {code: 2}}; };
    await connection.readRegisterRaw(register('probe'), false);
    assert.equal(connection.unsupportedUntil.has('probe'), false);
    assert.equal(connection.knownAbsent.has('probe'), false, 'detection reads never mark anything absent');
});

// A priority change used to re-ask every reason input, including the ones the pump had just
// answered exception 1 for (pool and cooling on a pump without them), so each change added a
// fresh batch of "Illegal function" lines. An input on cooldown reads as missing instead.
test('a priority-change explanation does not re-read inputs on cooldown', async () => {
    const connection: any = partialSession();
    const seen: Record<string, number | undefined> = {};
    Object.assign(connection, {
        unsupportedUntil: new Map(), knownAbsent: new Set(['__reason.pool']),
        reasonState: {},
        profile: {role: {priorityToRole: {}}, reason: {explain: ({v}: any) => {
            seen.pool = v('pool');
            seen.dm = v('dm');
            return undefined;
        }}},
        reasonRegisters: [['pool', register('__reason.pool')], ['dm', register('__reason.dm')]]
    });
    const asked: string[] = [];
    connection.readRegisterRaw = async (r: any) => { asked.push(r.name); return 5; };
    await connection.explainPriorityChange(10, 30, 'heating');
    assert.deepEqual(asked, ['__reason.dm']);
    assert.equal(seen.pool, undefined);
    assert.equal(seen.dm, 5);
});

function commandConnection(writeRegisterValue: (...args: any[]) => Promise<void>) {
    return {sessionGeneration: () => 1, runCommand: (run: any) => run(), canWrite: () => true,
        waitForReadback: async () => {}, writeRegisterValue};
}

function indoorDevice() {
    const {d, store} = device();
    d.role = 'heating';
    d.getSettings = () => ({address: 'test-indoor-pump'});
    d.driver = {getDevices: () => [d]};
    d.unsetWarning = async () => {};
    d.unsetStoreValue = async (key: string) => { store.delete(key); };
    d.applySelection = async (s: any) => { store.set('selection', s); };
    store.set('selection', {groups: {heating: true}, overrides: {}, addresses: {measure_temperature: 111}});
    d.indoorRaw = async (address: number) => address === 5986 ? 1 : 220;
    d.readIndoorSensors = async () => [{deviceId: 'room', capabilityId: 'measure_temperature',
        value: 22, available: true, updatedAt: Date.now()}];
    const config = {sensors: [{deviceId: 'room', capabilityId: 'measure_temperature'}], maxAgeMinutes: 120};
    return {d, store, config};
}
test('initial BT50 verification failure leaves a durable retry owner, without claiming confirmed delivery', async (t) => {
    const {d, store, config} = indoorDevice();
    t.after(() => d.feed.stop());
    d.indoorDelivery.deliver = async () => {
        assert.equal(store.get('indoorSensors').state, 'active');
        throw new Error('BT50 has not confirmed');
    };
    await assert.rejects(d.activateIndoor(config), /not confirmed/);
    assert.equal(store.get('indoorSensors').state, 'active');
    assert.ok(d.feed.cancel);
    assert.notEqual(d.feed.status.state, 'active');
    assert.equal(store.get('selection').addresses.measure_temperature, 111);
});
test('replacement validation failure keeps the previous sensor selection and excludes competing writers', async (t) => {
    const {d, store, config} = indoorDevice(); t.after(() => d.feed.stop());
    const previous = {...config, state: 'active', sensors: [{deviceId: 'previous', capabilityId: 'measure_temperature'}]};
    store.set('indoorSensors', previous);
    d.indoorDelivery.deliver = async () => { throw new Error('No readback'); };
    await assert.rejects(d.activateIndoor(config), /No readback/);
    assert.deepEqual(store.get('indoorSensors'), previous);
    await assert.rejects(d.writeRegister(sProfile.registerByName['external_temperature.h5987_bt50'], 22), /automatic/);
});
test('BT50 activation uses effective input readback and preserves the native source for manual handover', async (t) => {
    const {d, store, config} = indoorDevice(); t.after(() => d.feed.stop());
    const writes: any[] = [];
    d.connection = commandConnection(async (r: Register, value: number) => { writes.push([r.address, value]); });
    const status = await d.activateIndoor(config);
    assert.deepEqual(writes, [[5987, 220]]);
    assert.equal(status.measured, 22);
    assert.equal(store.get('selection').addresses.measure_temperature, 26);
    assert.equal(store.get('indoorNativeAddress'), 111);
    await assert.rejects(d.deactivateIndoor(), /disable external/);
    assert.equal(store.get('indoorSensors').state, 'active');
    d.indoorRaw = async () => 0;
    await d.deactivateIndoor();
    assert.equal(store.get('indoorSensors'), undefined);
    assert.equal(store.get('selection').addresses.measure_temperature, 111);
    assert.equal(d.feed.cancel, undefined);
});
test('simultaneous Heating devices cannot both activate the same pump', async (t) => {
    const first = indoorDevice(); const second = indoorDevice();
    t.after(async () => { await first.d.feed.stop(); await second.d.feed.stop(); });
    first.d.indoorDelivery.deliver = async () => 22;
    const starting = first.d.activateIndoor(first.config);
    await assert.rejects(second.d.activateIndoor(second.config), /already supplies/);
    await starting;
});

test('BT50 verification allows delayed effective readback beyond the original three-second window', async (t) => {
    const {d, config} = indoorDevice(); t.after(() => d.feed.stop());
    let reads = 0;
    const waits: number[] = [];
    d.connection = commandConnection(async () => {});
    d.connection.waitForReadback = async (ms: number) => { waits.push(ms); };
    d.indoorRaw = async (address: number) => address === 5986 ? 1 : (++reads < 5 ? 234 : 220);
    const result = await d.activateIndoor(config);
    assert.equal(reads, 5);
    assert.deepEqual(waits, [750, 750, 750, 750, 750]);
    assert.equal(result.measured, 22);
});

test('BT50 repeatedly sends unchanged readings older than the legacy age limit', async (t) => {
    const {d, config} = indoorDevice(); t.after(() => d.feed.stop());
    const writes: number[] = [];
    d.connection = commandConnection(async (_r: Register, value: number) => { writes.push(value); });
    d.readIndoorSensors = async () => [{deviceId: 'room', capabilityId: 'measure_temperature',
        value: 22, available: true, updatedAt: Date.now() - 24 * 3600000}];
    await d.activateIndoor(config);
    await d.feed.send(config);
    assert.deepEqual(writes, [220, 220]);
    d.readIndoorSensors = async () => [{deviceId: 'room', capabilityId: 'measure_temperature',
        value: 22, available: false, updatedAt: Date.now()}];
    await assert.rejects(d.feed.send(config), /unavailable/);
    assert.deepEqual(writes, [220, 220]);
});

test('a briefly failing BT50 feed stays quiet; one that stays down notifies once', async (t) => {
    // The installed @types/node predates the options form and mocking Date; Node 20.4+ supports both.
    (t.mock.timers.enable as any)({apis: ['setTimeout', 'Date']});
    const {d, store, config} = indoorDevice(); t.after(() => d.feed.stop());
    store.set('indoorSensors', {...config, state: 'active'});
    const notices: string[] = []; const warnings: string[] = [];
    d.homey = {...d.homey, notifications: {createNotification: async (n: any) => { notices.push(n.excerpt); }}};
    d.setWarning = async (message: string) => { warnings.push(message); };
    let fail = true;
    d.indoorDelivery.deliver = async () => { if (fail) throw new Error('Timeout after 10000ms'); };
    const cycle = async () => {
        t.mock.timers.tick(30000);
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    d.feed.clock = {...d.feed.clock, elapsed: () => Date.now()};
    await d.feed.start();
    // Fail, recover, fail: the pattern that used to post a notice per blip.
    await cycle(); fail = false; await cycle(); fail = true; await cycle();
    assert.deepEqual(notices, []);
    assert.deepEqual(warnings, []);
    for (let i = 0; i < 10; i++) await cycle();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Timeout after 10000ms/);
    assert.equal(warnings.length, 1);
    for (let i = 0; i < 10; i++) await cycle();
    assert.equal(notices.length, 1);
    fail = false; await cycle(); fail = true;
    for (let i = 0; i < 9; i++) await cycle();
    assert.equal(notices.length, 1);
});

test('S and F controls decode to Homey capability types and picker ids take precedence over labels', () => {
    const {d} = device();
    for (const profile of [sProfile, fProfile]) {
        d.profile = profile;
        for (const r of profile.registers.filter((r) => r.bool || r.picker || r.enum)) {
            const raw = r.picker ? r.pickerValues![0] : r.enum ? Number(Object.keys(r.enum)[0]) : 0;
            const value = d.fromRegisterValue(r, raw);
            assert.equal(typeof value, r.bool ? 'boolean' : 'string', r.name);
            if (r.picker)
                for (const id of r.pickerValues!)
                    assert.equal(d.fromRegisterValue(r, id), String(id), r.name);
            if (r.bool) {
                assert.equal(d.fromRegisterValue(r, r.offValue ?? 0), false, r.name);
                assert.equal(d.fromRegisterValue(r, r.onValue ?? 1), true, r.name);
            }
        }
    }
    d.profile = fProfile;
    const solar = fProfile.registerByName['meter_power.solar'];
    assert.equal(d.fromRegisterValue(solar, 0xffff8000), null);
    assert.equal(d.fromRegisterValue(solar, 12345), 1234.5);
    const temp = fProfile.registers.find((r) => r.address === 40004);
    assert.equal(d.fromRegisterValue(temp, 161), 16.1);
});

test('debug toggles use new settings immediately across the pump while Homey still returns old settings', async () => {
    const {d} = device(); const {d: sibling} = device(); const {d: other} = device();
    const settings = {address: 'pump-a', debugLogging: false};
    const siblingSettings = {...settings};
    d.getSettings = () => settings;
    sibling.getSettings = () => siblingSettings;
    other.getSettings = () => ({address: 'pump-b', debugLogging: true});
    sibling.setSettings = async (next: any) => { await Promise.resolve(); Object.assign(siblingSettings, next); };
    d.driver = {getDevices: () => [d, sibling, other]};
    let dumps = 0;
    d.dumpRegisters = async () => { assert.equal(d.debugEnabled(), true); dumps++; };
    const logs: string[] = [];
    const c: any = partialSession();
    Object.assign(c, {subscribers: new Set([d, sibling]), debugOn: false,
        captureCounts: new Map(), transport: {port: 502, unitId: 1}, profile: fProfile,
        log: (s: string) => logs.push(s), logStandingFailures: () => {}});
    d.connection = c;
    const toggle = async (on: boolean) => {
        await d.onSettings({oldSettings: {...settings}, newSettings: {...settings, debugLogging: on},
            changedKeys: ['debugLogging']});
        // Homey commits the initiating device only after its callback completes.
        assert.equal(c.debugOn, on);
        assert.equal(d.debugEnabled(), on);
        assert.equal(sibling.debugEnabled(), on);
        assert.equal(other.debugEnabled(), true);
        settings.debugLogging = on;
    };
    // The dump reports what a poll read and makes no reads itself, so it waits for the next poll.
    const poll = () => d.onPollComplete(snapshot([]));
    await toggle(true);
    assert.equal(dumps, 0);
    poll();
    assert.equal(dumps, 1);
    poll();
    assert.equal(dumps, 1, 'once per enable, not per poll');
    assert.equal(logs.filter((s) => s.startsWith('Read capture started')).length, 1);
    await toggle(false);
    poll();
    assert.equal(dumps, 1);
    assert.equal(logs.filter((s) => s.startsWith('Read capture started')).length, 1);
    await toggle(true);
    poll();
    assert.equal(dumps, 2);
    assert.equal(logs.filter((s) => s.startsWith('Read capture started')).length, 2);
    const {d: restarted} = device(); restarted.getSettings = () => settings;
    assert.equal(restarted.debugEnabled(), true, 'restart uses the saved setting');
});

// The driver whitelist is the boundary that can drop a saved tank during Repair.
test('selection cleaning carries the saved tank through unrelated feature changes', () => {
    const hotwater = {tankId: 'vpb300', litres: 276, inletC: 12};
    const selection = resolveSetup(sProfile, 'hotwater', {mode: 'repair', samples: {}, choices: {groups: {hotwater: true, cooling: false}, hotwater}});
    const repaired = resolveSetup(sProfile, 'hotwater', {mode: 'repair', samples: {}, stored: selection, choices: {groups: {...selection.groups, cooling: true}}});
    assert.deepEqual(repaired.hotwater, hotwater);
    assert.equal(repaired.groups.cooling, true);
});

// Pro-Z's S1156: zone 1 only displays, zone 2 regulates. A Repair while zone 2 does not answer
// (the pump still starting after a power cut) offers no zone question, and must not move the
// thermostat to zone 1 on detection's say-so.
test('Repair keeps the chosen thermostat zone when detection did not offer it', () => {
    const stored = {target_temperature: 2507, measure_temperature: 116};
    const onlyZone1 = {target_temperature: 2505, measure_temperature: 116};
    const repair = (choices: any, addresses: Record<string, number>, saved?: Record<string, number>) =>
        resolveSetup(sProfile, 'heating', {mode: 'repair', choices, addresses, samples: {},
            stored: {groups: {}, overrides: {}, addresses: saved}});
    const kept = repair({groups: {heating: true}}, onlyZone1, stored);
    assert.equal(kept.addresses?.target_temperature, 2507);
    // A pick the owner actually made still wins, zone 1 included.
    const picked = repair({groups: {heating: true}, sources: {target_temperature: 2505}},
        {target_temperature: 2505}, stored);
    assert.equal(picked.addresses?.target_temperature, 2505);
    // No earlier choice: detection's answer stands, as at pairing.
    assert.equal(repair({groups: {heating: true}}, onlyZone1).addresses?.target_temperature, 2505);
    // A stored address the register does not offer is not carried.
    assert.equal(repair({groups: {heating: true}}, onlyZone1, {target_temperature: 9999})
        .addresses?.target_temperature, 2505);
});

test('production source changes cannot add unrelated lifetime totals or consume stale replies', () => {
    const {d, store} = device();
    d.profile = fProfile;
    d.role = 'heating';
    d.setValue = async () => {};
    const original = fProfile.registerByName[fProfile.role.producedRegisterForRole.heating!];
    const alternate = {...original, address: 44300};
    store.set('selection', {groups: {}, overrides: {}, addresses: {}});
    d.onEnergy(0, 1000);
    d.onRegisterRaw(original, 1000);
    d.onRegisterRaw(original, 1010);
    assert.equal(d.cop.productionKwh, 1);
    store.set('selection', {groups: {}, overrides: {}, addresses: {[original.name]: 44300}});
    d.onRegisterRaw(alternate, 266604);
    assert.equal(d.cop.productionKwh, 1, 'lifetime source difference is not new production');
    assert.equal(d.applyBaseline(alternate, 26660.4), 0);
    d.onRegisterRaw(original, 1020);
    assert.equal(d.cop.productionAddress, 44300, 'old in-flight reply cannot reset the new baseline');
    d.onRegisterRaw(alternate, 266614);
    assert.equal(d.cop.productionKwh, 2);
    store.set('selection', {groups: {}, overrides: {}, addresses: {}});
    d.onRegisterRaw(original, 1030);
    assert.equal(d.cop.productionKwh, 2, 'returning to an earlier source also starts a new interval');
    assert.equal(d.applyBaseline(original, 103), 3, 'existing canonical display baseline is preserved');
});

test('diagnostic retention is confined to Main and survives the Homey store boundary', async () => {
    const {d, store} = device();
    const snapshot = {startedAt: '2026-09-23T00:00:00Z', stopped: true,
        completed: 2, expected: 2, registers: []};
    d.onDiagnosticSummary(snapshot);
    assert.equal(store.get('fDiagnosticSummary'), undefined);
    d.role = 'main';
    d.onDiagnosticSummary(snapshot);
    assert.deepEqual(store.get('fDiagnosticSummary'), snapshot);
});

// ---- Moving a pump to another address ----

// A pump's devices on the Homey side, with a driver that owns them and the app's driver list.
function pumpAt(address: string, others: any[] = []) {
    const driver = new DriverClass();
    const devices: any[] = [];
    const make = (role: string, at = address) => {
        const {d, store} = device();
        const settings: any = {address: at, heatpump_type: '15'};
        d.role = role;
        d.getData = () => ({role, id: at + '#' + role});
        d.unsetStoreValue = async (key: string) => {store.delete(key);};
        d.getSettings = () => settings;
        d.setSettings = async (next: any) => { d.written.push(next); Object.assign(settings, next); };
        d.written = [] as any[];
        d.moves = [] as any[];
        d.reconnectTo = (to: string, from: string, s?: any) => { d.moves.push({to, from, s}); };
        d.driver = driver;
        devices.push(d);
        return {d, store, settings};
    };
    const notices: string[] = [];
    Object.assign(driver, {
        id: 'nibe_s', profile: sProfile, getDevices: () => [...devices, ...others], log: () => {}, error: () => {},
        homey: {
            __: (key: string, args?: any) => args ? `${key} ${JSON.stringify(args)}` : key,
            drivers: {getDrivers: () => ({nibe_s: driver})},
            cloud: {getLocalAddress: async () => '192.168.1.5:80'},
            notifications: {createNotification: async ({excerpt}: any) => { notices.push(excerpt); }}
        }
    });
    return {driver, make, notices};
}

test('changing one device\'s address moves the whole pump, never onto another pump\'s address', async () => {
    const {make} = pumpAt('192.168.1.29');
    const {d: main} = make('main');
    const {d: heating, store: heatingStore} = make('heating');
    const {d: other} = make('main', '192.168.1.60');

    await main.onSettings({oldSettings: {address: '192.168.1.29'}, newSettings: {address: '192.168.1.40'},
        changedKeys: ['address']});
    assert.deepEqual(heating.written, [{address: '192.168.1.40'}], 'the sibling follows');
    assert.deepEqual(main.written, [], 'Homey saves the edited device itself after onSettings');
    assert.deepEqual(main.moves.map((m: any) => m.to), ['192.168.1.40']);
    assert.equal(main.moves[0].s.address, '192.168.1.40', 'reconnects with the settings being saved');
    assert.deepEqual(heating.moves.map((m: any) => [m.from, m.to]), [['192.168.1.29', '192.168.1.40']]);
    assert.deepEqual(other.moves, [], 'another pump is left alone');

    main.getSettings().address = '192.168.1.40';
    main.moves = []; heating.moves = [];
    await assert.rejects(main.onSettings({oldSettings: {address: '192.168.1.40'},
        newSettings: {address: '192.168.1.60'}, changedKeys: ['address']}), /connection\.address_in_use/);
    assert.deepEqual([...main.moves, ...heating.moves], [], 'a refused move touches nothing');

    // The BT50 feed lives on Heating, but editing Main moves Heating too.
    heatingStore.set('indoorSensors', {state: 'active'});
    await assert.rejects(main.onSettings({oldSettings: {address: '192.168.1.40'},
        newSettings: {address: '192.168.1.41'}, changedKeys: ['address']}), /Return to your NIBE sensor/);
});

test('a sole same-model match is suggested and never authorizes relocation', async () => {
    const {driver, make, notices} = pumpAt('192.168.1.29');
    const {d: main} = make('main');
    const {d: heating} = make('heating');
    const transport = {port: 502, unitId: 1};
    let answer: any[] = [];
    const sweeps: any[] = [];
    driver.sweep = async (local: string, exclude: Set<string>, options: any) => {
        sweeps.push({local, exclude: [...exclude], options});
        return answer;
    };

    answer = [{address: '192.168.1.40', identity: 15}, {address: '192.168.1.41', identity: 15}];
    assert.equal(await driver.relocatePump('192.168.1.29', transport), undefined);
    assert.deepEqual(main.written, [], 'two candidates: nothing moves');
    assert.ok(sweeps[0].exclude.includes('192.168.1.29'), 'paired addresses are never candidates');
    assert.equal(sweeps[0].options.identityAddress, 1497, 'the model code is read from each responder');

    answer = [{address: '192.168.1.40', identity: 15}, {address: '192.168.1.41', identity: 99}];
    assert.equal(await driver.relocatePump('192.168.1.29', transport), '192.168.1.40');
    for (const d of [main, heating]) {
        assert.deepEqual(d.written, []);
        assert.deepEqual(d.moves, []);
    }
    assert.equal(notices.length, 1);
    assert.match(notices[0], /connection\.candidate .*192\.168\.1\.29.*192\.168\.1\.40/);
});

test('a device follows its pump to a new address, BT50 ownership included', async () => {
    const {d, store} = device();
    const settings: any = {address: '192.168.1.40'};
    d.role = 'heating';
    d.getSettings = () => settings;
    const attached: string[] = [];
    const fake = (host: string) => ({attach: () => attached.push(`attach ${host}`),
        detach: () => attached.push(`detach ${host}`)});
    d.connection = fake('192.168.1.29');
    settings.address = '192.168.1.29';
    const hotwater = device().d;
    hotwater.role = 'hotwater';
    hotwater.getSettings = () => ({address: '192.168.1.29'}); // Homey saves the edited device last
    let heard = 0;
    d.round().onCharges(() => heard++);
    store.set('indoorSensors', {state: 'active'});
    await d.feed.start();
    settings.address = '192.168.1.40';
    const realGet = PumpConnection.get;
    (PumpConnection as any).get = (host: string) => fake(host);
    try {
        d.reconnectTo('192.168.1.40', '192.168.1.29');
        hotwater.connection = fake('192.168.1.29');
        hotwater.reconnectTo('192.168.1.40', '192.168.1.29');
        attached.splice(2);
        hotwater.round().setHotwater([{at: 0, minutes: 30}]);
        assert.equal(heard, 1, 'heating replans around hot water at the new address');
        const other = device().d;
        other.getSettings = () => settings;
        assert.equal(other.feed.manualAllowed(0), false);
        settings.address = '192.168.1.29';
        assert.equal(other.feed.manualAllowed(0), true);

    } finally {
        (PumpConnection as any).get = realGet;
        await d.feed.stop();
    }
    assert.deepEqual(attached, ['detach 192.168.1.29', 'attach 192.168.1.40']);
});

test('a heating warning left on the device by the last run is cleared at start, another one is not', () => {
    for (const [left, expected] of [[true, 1], [undefined, 0]] as const) {
        const {d, store} = device();
        let cleared = 0;
        Object.assign(d, {role: 'heating', autopilot: {}, unsetWarning: async () => { cleared++; }, showHeatingStatus: async () => {}});
        if (left) store.set('autopilotFeedWarning', true);
        d.startHeatingFeed();
        assert.equal(cleared, expected);
        assert.equal(store.has('autopilotFeedWarning'), false);
        d.roundOff();
    }
});

test('delivered check compares the counter with the hourly log, skipping partial hours', () => {
    const {d} = device();
    const lines: string[] = [];
    Object.assign(d, {setValue: async () => {}, debugEnabled: () => true,
        log: (line: string) => { lines.push(line); }});
    const produced = sProfile.registerByName[sProfile.role.producedRegisterForRole.hotwater!];
    const read = (kwh: number) => d.onRegisterRaw(produced, Math.round(kwh * (produced.scale || 1)));
    read(100);
    read(101);
    d.onEnergyLogHour(0.5, 0.4); // partial hour since start: primes, compares nothing
    assert.equal(lines.filter((l) => l.startsWith('Delivered check')).length, 0);
    read(108);
    d.onEnergyLogHour(0.5, 1);
    d.onEnergyLogHour(0, 0); // idle hour: counted in the totals, not printed
    assert.equal(lines.filter((l) => l.startsWith('Delivered check')).length, 1);
    read(115);
    d.onEnergyLogHour(0.5, 1);
    const checks = lines.filter((l) => l.startsWith('Delivered check'));
    assert.equal(checks.length, 2);
    assert.match(checks[1], /moved 7\.00 kWh\. Over 3 h: log 2\.00 kWh, counter 14\.00 kWh \(counter ÷ log 7\.00\)/);
    d.onConnectionDown('unreachable');
    read(120);
    read(121);
    d.onEnergyLogHour(0.5, 1); // the hour around the gap is discarded, totals kept
    read(122);
    d.onEnergyLogHour(0.5, 1);
    assert.match(lines.filter((l) => l.startsWith('Delivered check')).pop()!, /Over 4 h: log 3\.00 kWh, counter 15\.00 kWh/);
});

test('ventilation hands over from heating to main in either init order, and Repair wins', async () => {
    const pump = (role: string, selection: any) => {
        const {d, store} = device();
        store.set('selection', selection);
        Object.assign(d, {role, getData: () => ({role}), getSettings: () => ({address: '10.0.0.9'}),
            syncCapabilities: async () => { d.synced = (d.synced ?? 0) + 1; return []; }});
        return {d, store};
    };
    const pair = (devices: any[]) => devices.forEach((x) => { x.d.driver = {getDevices: () => devices.map((y) => y.d)}; });
    const heatingSel = () => ({groups: {heating: true, ventilation: false}, overrides: {}});

    // Main first: no heating device seen yet, so it defaults off; heating then hands its state over.
    let main = pump('main', {groups: {diagnostics: true}, overrides: {}});
    let heating = pump('heating', {groups: {heating: true, ventilation: true}, overrides: {}});
    pair([main]);
    await main.d.migrateMovedGroups();
    assert.equal(main.store.get('selection').groups.ventilation, false);
    assert.equal(main.store.get('moved.ventilation'), 'default');
    main.d.capabilitiesSynced = true;
    pair([main, heating]);
    await heating.d.migrateMovedGroups();
    assert.equal(main.store.get('selection').groups.ventilation, true, 'heating had it on');
    assert.equal(main.store.get('moved.ventilation'), 'adopted');
    assert.equal(main.d.synced, 1, 'an already-running main re-syncs its capabilities');

    // Heating first: main adopts before its own init, which then leaves the selection alone.
    main = pump('main', {groups: {diagnostics: true}, overrides: {}});
    heating = pump('heating', heatingSel());
    pair([main, heating]);
    await heating.d.migrateMovedGroups();
    assert.equal(main.store.get('selection').groups.ventilation, false);
    assert.equal(main.d.synced, undefined, 'main syncs in its own onInit, not before');
    await main.d.migrateMovedGroups();
    assert.equal(main.store.get('moved.ventilation'), 'adopted');

    // A Repair on main is the owner's choice; a later heating start must not overwrite it.
    main = pump('main', {groups: {diagnostics: true}, overrides: {}});
    heating = pump('heating', {groups: {heating: true, ventilation: true}, overrides: {}});
    pair([main]);
    await main.d.migrateMovedGroups();
    Object.assign(main.d, {syncCapabilities: async () => []});
    await main.d.applySelection({groups: {diagnostics: true, ventilation: false}, overrides: {}});
    pair([main, heating]);
    await heating.d.migrateMovedGroups();
    assert.equal(main.store.get('selection').groups.ventilation, false);
    assert.equal(main.store.get('moved.ventilation'), 'set');
});

test('Heating keeps a moved indoor sensor address when Autopilot adds its registers', () => {
    const {d, store} = device();
    d.role = 'heating';
    store.set('selection', {groups: {heating: true}, overrides: {measure_temperature: true}, addresses: {measure_temperature: 26}});
    const indoor = d.wantedRegisters().filter((r: Register) => r.name === 'measure_temperature');
    assert.deepEqual(indoor.map((r: Register) => r.address), [26]);
});

test('Autopilot heating\'s feed follows heating\'s Smart mode, and owns BT1 while it runs', async () => {
    const {d, store} = device();
    d.role = 'heating';
    const timers: any[] = [];
    d.getData = () => ({id: 'heat-1'});
    d.homey = {...d.homey, setTimeout: (fn: any, ms: number) => { timers.push({fn, ms}); return timers.length; }, clearTimeout: () => undefined,
        flow: {getDeviceTriggerCard: () => ({trigger: async () => undefined})}};
    const writes: number[] = [];
    d.connection = {...commandConnection(async (r: Register) => { writes.push(r.address); }), readRegisterRaw: async () => undefined};
    d.autopilot = {liveInputs: () => undefined, outdoorNow: () => ({localHour: 0, bias: {mean: [], count: []}}),
        setFeeding: () => undefined, recordLive: () => undefined, houseSummary: () => undefined};
    d.startHeatingFeed();
    assert.equal(d.heatingFeed.running, false, 'off by default: nothing scheduled, nothing written');
    assert.equal(timers.length, 0);

    const bt1 = sProfile.registerByName['external_temperature.h5217_bt1'];
    await d.writeRegister(bt1, 5);
    assert.deepEqual(writes, [5217], 'a Flow may write BT1 while the feed is off');

    store.set('smartMode', 'test'); await d.applyAutopilot();
    assert.equal(d.heatingFeed.running, true, 'a test run runs the planner');
    store.set('smartMode', 'autopilot'); await d.applyAutopilot();
    await assert.rejects(d.writeRegister(bt1, 5), /managed by Autopilot heating/);

    store.set('smartMode', 'spa'); await d.applyAutopilot();
    await new Promise((r) => setImmediate(r));
    assert.equal(d.heatingFeed.running, false);
    await d.stopHeatingFeed();
    assert.equal(d.heatingFeed, null);
});

/** A pump with Main, Heating and Hot water, and SPA switches read from and written to `spa`. */
function smartPump() {
    const {d: main} = device(); const {d: heating, store} = device(); const {d: hotwater, store: hotwaterStore} = device();
    main.role = 'main'; heating.role = 'heating'; hotwater.role = 'hotwater';
    const devices = [main, heating, hotwater];
    const applied: string[] = [];
    for (const d of devices) {
        d.getSettings = () => ({address: 'pump-a'});
        d.getData = () => ({role: d.role});
        d.driver = {getDevices: () => devices};
        d.applyAutopilot = async () => { applied.push(d.role); };
    }
    hotwater.tankConfig = () => ({litres: 180, inletC: 10});
    const spa: Record<string, boolean> = {};
    const written: [string, boolean][] = [];
    const notes: string[] = [];
    for (const d of devices) {
        d.readRegister = async (r: Register) => spa[r.name];
        d.writeRegister = async (r: Register, v: boolean) => { written.push([r.name, v]); spa[r.name] = v; };
        d.homey = {...d.homey, notifications: {createNotification: async (n: any) => { notes.push(n.excerpt); }}};
    }
    return {main, heating, hotwater, store, hotwaterStore, spa, written, notes, applied};
}
const SPA_MASTER = 'boolean_NIBE.h843_spa_activated';
const SPA_HEATING = 'boolean_NIBE.h844_spa_heating_activated';

test('Smart mode: Autopilot heating only through Verify; SPA turns SPA on; a test run turns SPA heating off', async () => {
    const p = smartPump();
    await assert.rejects(p.heating.chooseSmartMode('autopilot'), /autopilot.smart.verify_first/);
    assert.deepEqual(p.written, []);
    await p.heating.chooseSmartMode('spa');
    assert.deepEqual(p.written, [[SPA_MASTER, true], [SPA_HEATING, true]]);
    assert.equal(p.store.get('smartMode'), 'spa');
    assert.deepEqual(p.applied.sort(), ['heating', 'hotwater', 'main'], 'every device of the pump applies it');
    await p.heating.chooseSmartMode('test');
    assert.deepEqual(p.written.at(-1), [SPA_HEATING, false], 'SPA heating off; the master stays for hot water');
    assert.equal(p.store.get('smartMode'), 'test');
});

test('a test run writes nothing when SPA heating is not on: the pump refuses that write with the master off', async () => {
    const p = smartPump();
    p.spa[SPA_MASTER] = false;
    p.heating.writeRegister = async () => { throw new Error('Modbus exception 1: Illegal function'); };
    for (const d of [p.main, p.hotwater]) d.writeRegister = p.heating.writeRegister;
    await p.heating.chooseSmartMode('test');
    assert.equal(p.store.get('smartMode'), 'test');
});

test('Smart mode for hot water lives on the Hot water device; Main follows it for the day type', async () => {
    const p = smartPump();
    await p.hotwater.chooseSmartMode('autopilot');
    assert.equal(p.hotwaterStore.get('smartMode'), 'autopilot', 'no Verify for hot water');
    assert.equal(p.main.autopilotMode(), 'live');
    assert.equal(p.main.capabilitySmartMode(), 'autopilot');
    assert.equal(p.heating.capabilitySmartMode(), 'off', 'heating keeps its own');
    p.hotwater.tankConfig = () => ({litres: null, inletC: 10});
    await assert.rejects(p.hotwater.chooseSmartMode('autopilot'), /no_tank/);
});

test('hot water Autopilot without hourly prices is refused before anything is written', async () => {
    const {PriceBook} = await import('../lib/gateway-prices');
    const info = PriceBook.prototype.info;
    const choose = async (answer: () => Promise<any>, before?: string) => {
        PriceBook.prototype.info = answer;
        const p = smartPump();
        if (before) p.hotwaterStore.set('smartMode', before);
        const failed = await p.hotwater.chooseSmartMode('autopilot').then(() => undefined, (e: Error) => e.message);
        return {failed, written: p.written.length, mode: p.hotwaterStore.get('smartMode')};
    };
    try {
        assert.deepEqual(await choose(async () => ({dynamic: false})), {failed: 'autopilot.energy.no_prices', written: 0, mode: undefined});
        assert.equal((await choose(async () => ({dynamic: false}), 'autopilot')).failed, undefined, 'one already running is left alone');
        assert.equal((await choose(async () => { throw new Error('busy'); })).mode, 'autopilot', 'Homey not answering stops no one');
        assert.equal((await choose(async () => ({dynamic: true}))).mode, 'autopilot');
    } finally { PriceBook.prototype.info = info; }
});

test('turning Autopilot on says what happens next, once, when it is known', async () => {
    const p = smartPump(), h = p.hotwater as any;
    await h.chooseSmartMode('autopilot');
    assert.deepEqual(p.notes, [], 'not before its history was looked at');
    await h.sendStartMessage('hotwater_learning');
    await h.sendStartMessage('hotwater_learning');
    assert.deepEqual(p.notes, ['autopilot.start.hotwater_learning']);
    await h.chooseSmartMode('off'); await h.chooseSmartMode('autopilot');
    await h.sendStartMessage('hotwater');
    assert.equal(p.notes.length, 1, 'the first time only');
    const heat = p.heating as any;
    p.store.set('smartMode', 'autopilot'); p.store.set('autopilotStartMessage', Date.now());
    await heat.heatingStarted({expect: 5});
    assert.equal(p.notes.length, 1, 'earlier readings are still being looked for');
    p.store.set('autopilotBackfill', {slots: 0});
    await heat.heatingStarted({expect: 3});
    assert.equal(p.notes.at(-1), 'autopilot.start.heating');
});

test('hot water has no Simulated mode: refused when chosen, and a stored one reads as Off', async () => {
    const p = smartPump();
    await assert.rejects(p.hotwater.chooseSmartMode('test'), /autopilot.smart.no_simulated/);
    assert.equal(p.hotwaterStore.get('smartMode'), undefined, 'nothing stored');
    assert.deepEqual(p.written, [], 'nothing written');
    p.hotwaterStore.set('smartMode', 'test');
    assert.equal(p.hotwater.smartMode(), 'off');
    assert.equal(p.main.autopilotMode(), 'off');
    // Heating keeps it.
    p.store.set('smartMode', 'test');
    assert.equal(p.heating.smartMode(), 'test');
});

test('leaving live Autopilot heating for Off clears Verify, so it is proved again next time', async () => {
    const p = smartPump();
    p.store.set('autopilotHeatingVerified', true); p.store.set('smartMode', 'autopilot');
    await p.heating.chooseSmartMode('off');
    assert.equal(p.store.get('autopilotHeatingVerified'), undefined);
    assert.equal(p.store.get('smartMode'), 'off');
});

test('the pump stays the truth: SPA turned on elsewhere flips Autopilot to SPA, said once, even with the tile hidden', async () => {
    const p = smartPump();
    p.store.set('smartMode', 'autopilot'); p.store.set('autopilotHeatingVerified', true);
    p.spa[SPA_MASTER] = true;
    p.heating.hasCapability = () => false;
    p.heating.publishMirrors = async () => undefined;
    await p.heating.setValue(sProfile.registerByName[SPA_HEATING], false);
    p.spa[SPA_HEATING] = true;
    await p.heating.setValue(sProfile.registerByName[SPA_HEATING], true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(p.store.get('smartMode'), 'spa');
    assert.equal(p.store.get('autopilotHeatingVerified'), undefined);
    assert.deepEqual(p.notes, ['autopilot.smart.spa_took_over.heating']);
    assert.deepEqual(p.written, [], 'nothing written back to the pump');
});


test('Away aims heating at the Away temperature, whatever the pump reports', async () => {
    const p = smartPump();
    const h = p.heating;
    const caps = new Map<string, any>([['target_temperature', 21.5], ['target_temperature.autopilot_away', 16]]);
    h.hasCapability = (n: string) => caps.has(n);
    h.getCapabilityValue = (n: string) => caps.get(n);
    h.setCapabilityValue = async (n: string, v: any) => { caps.set(n, v); };
    let dayType: any = {type: 'working', log: [], away: []};
    h.homey = {...h.homey, settings: {get: (k: string) => (k === 'autopilotDayType' ? dayType : undefined)}};
    assert.equal(h.heatingTarget(), 21.5);
    dayType = {type: 'working', log: [], away: [{at: 1, on: true}]};
    assert.equal(h.heatingTarget(), 16);
    // The pump reporting its own setpoint again (an S1155 did, four times on 2026-12-23) changes nothing.
    h.publishMirrors = async () => undefined; h.checkTrigger = () => undefined; h.checkChangedTrigger = () => undefined;
    await h.setValue(sProfile.registerByName['target_temperature'], 22.5);
    assert.equal(h.heatingTarget(), 16);
    caps.set('target_temperature.autopilot_away', null);
    assert.equal(h.heatingTarget(), 17, 'no Away temperature yet: the default, not 0');
    dayType = {type: 'working', log: [], away: [{at: 1, on: true}, {at: 2, on: false}]};
    assert.equal(h.heatingTarget(), 22.5, 'home again: the thermostat as it stands');
    caps.set('target_temperature', null);
    assert.ok(Number.isNaN(h.heatingTarget()), 'no reading is not 0 degrees');
    assert.deepEqual(p.written, []);
});

test('while Autopilot heats, the thermostat in Homey is the target: the pump\'s own copy is not read back', async () => {
    const p = smartPump();
    const h = p.heating;
    const caps = new Map<string, any>([['target_temperature', 21]]);
    h.hasCapability = (n: string) => caps.has(n);
    h.getCapabilityValue = (n: string) => caps.get(n);
    h.setCapabilityValue = async (n: string, v: any) => { caps.set(n, v); };
    h.publishMirrors = async () => undefined; h.checkTrigger = () => undefined; h.checkChangedTrigger = () => undefined;
    const target = sProfile.registerByName['target_temperature'];
    p.store.set('smartMode', 'autopilot');
    await h.setValue(target, 22.5);
    assert.equal(caps.get('target_temperature'), 21);
    // Set from Homey: the write comes back through here and counts.
    h.recentWrites.set('target_temperature', {value: 20, at: Date.now()});
    await h.setValue(target, 20);
    assert.equal(caps.get('target_temperature'), 20);
    // No value yet: the pump's is where it starts.
    h.recentWrites.clear(); caps.set('target_temperature', null);
    await h.setValue(target, 22.5);
    assert.equal(caps.get('target_temperature'), 22.5);
    // Simulated and Off: the pump heats by its own settings, and the thermostat follows it.
    for (const mode of ['test', 'off', 'spa']) {
        p.store.set('smartMode', mode); caps.set('target_temperature', 21);
        await h.setValue(target, 22.5);
        assert.equal(caps.get('target_temperature'), 22.5, mode);
    }
});

test('pool and cooling offer SPA and Off; Autopilot is not selectable yet', async () => {
    const {d: pool, store} = device();
    pool.role = 'pool';
    pool.getSettings = () => ({address: 'pump-a'});
    pool.driver = {getDevices: () => [pool]};
    pool.applyAutopilot = async () => undefined;
    const values: Record<string, any> = {'spa_influence_NIBE.h848_spa_pool_influence': '6', 'boolean_NIBE.h843_spa_activated': true};
    const written: [string, any][] = [];
    pool.readRegister = async (r: Register) => values[r.name];
    pool.writeRegister = async (r: Register, v: any) => { written.push([r.name, v]); values[r.name] = v; };
    await assert.rejects(pool.chooseSmartMode('autopilot'), /autopilot.smart.soon/);
    await assert.rejects(pool.chooseSmartMode('test'), /autopilot.smart.soon/);
    await pool.chooseSmartMode('off');
    assert.deepEqual(written, [['spa_influence_NIBE.h848_spa_pool_influence', '0']]);
    assert.equal(store.get('spaPoolInfluence'), 6, 'what the owner had is kept');
    await pool.chooseSmartMode('spa');
    assert.deepEqual(written.at(-1), ['spa_influence_NIBE.h848_spa_pool_influence', '6'], 'and comes back with SPA');
});

test('heat recovery is worked out once per poll, from the readings of that poll', () => {
    const {d, caps} = device();
    d.role = 'main';
    const [extract, supply, outdoor] = ['measure_temperature.i19_return_air',
        'measure_temperature.i42_ers_supply_air', 'measure_temperature.i107_ers_outdoor_air'];
    const raw = new Map([[extract, 220], [supply, 208], [outdoor, 88]]);
    d.connection = {lastRawFor: () => assert.fail('poll consumer read the cache')};
    let writes = 0;
    const set = d.setCapabilityValue;
    d.setCapabilityValue = async (name: string, value: any) => {
        if (name === HEAT_RECOVERY_CAPABILITY) writes++;
        return set(name, value);
    };
    const all = () => d.onPollComplete(snapshot([...raw.keys()], raw));
    all();
    assert.equal(caps.get(HEAT_RECOVERY_CAPABILITY), 91);
    assert.equal(d.currentRecovery(), 91);
    all();
    assert.equal(writes, 1, 'an unchanged figure is not written again');
    // A poll that missed one sensor keeps the last figure, like the sensor's own row does.
    raw.set(supply, 150);
    d.onPollComplete(snapshot([extract, outdoor], raw));
    assert.equal(caps.get(HEAT_RECOVERY_CAPABILITY), 91);
    assert.equal(d.currentRecovery(), undefined);
    all();
    assert.equal(caps.get(HEAT_RECOVERY_CAPABILITY), 47);
    // Outdoor air within 5 degrees of the house: nothing to recover, no figure.
    raw.set(outdoor, 190);
    all();
    assert.equal(caps.get(HEAT_RECOVERY_CAPABILITY), null);
    // BT23 answering the not-available sentinel is a missing reading, not -3276.8 degrees.
    raw.set(outdoor, 0x8000);
    all();
    assert.equal(caps.get(HEAT_RECOVERY_CAPABILITY), null);
    // No capability, no work: a Main without the ERS sensors is never written to.
    d.hasCapability = () => false;
    raw.set(outdoor, 88);
    all();
    assert.equal(writes, 3, '91, 47 and the cleared figure; nothing after the capability went');
});

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

test('priority correction survives gaps, drives run state without power and resets only on fresh confirmation', async () => {
    const priority = sProfile.registerByName[sProfile.role.priorityRegisterName!];
    const secondary = sProfile.registerByName['measure_priority_NIBE.i3804_energylog_priority'];
    const boost = sProfile.registerByName['boolean_NIBE.h697_more_hotwater'];
    const values = new Map([[priority.name, 10], [secondary.name, 20], [boost.name, 2]]);
    const {d} = device();
    const heating: (boolean | undefined)[] = [], transitions: number[] = [], resets: number[] = [];
    const c = pollable([priority, secondary, boost], async r => values.get(r.name), {
        priorityRegister: priority, energyLogPriorityRegister: secondary, reasonRegisters: [],
        applyEnergyLogPriorityOverride: (PumpConnection.prototype as any).applyEnergyLogPriorityOverride,
        subscribers: [{wantedRegisters: () => [priority, boost], onRegisterRaw: () => {},
            onPollComplete: (names: PumpObservation) => heating.push(d.hotwaterHeating(names)),
            onPriorityChange: (_from: number, to: number) => transitions.push(to)}],
        writeRegisterValue: async (r: Register, raw: number) => { assert.equal(raw, 0); resets.push(r.address); }});
    d.connection = c;
    for (const value of [20, undefined, 0x8000, 20, 10, 10]) {
        if (value === undefined) values.delete(secondary.name);
        else values.set(secondary.name, value);
        c.poll();
        await nextTurn();
    }
    assert.deepEqual(heating, [true, undefined, undefined, true, false, false]);
    assert.deepEqual(transitions, [20, 10]);
    assert.deepEqual(resets, [697]);
    values.set(priority.name, 20);
    c.poll(); await nextTurn();
    values.set(priority.name, 10);
    values.delete(boost.name);
    c.poll(); await nextTurn();
    assert.deepEqual(resets, [697], 'no reset on a stale boost');
});

test('a poll started under a previous selection cannot supply the new zone or its cache', async () => {
    const target = sProfile.registerByName.target_temperature;
    let address = 2505;
    const seen: number[] = [];
    const names: PumpObservation[] = [];
    const wanted = () => [{...target, address}];
    const c = pollable([], async () => 210, {configuration: 0, unionRegisters: wanted,
        subscribers: [{wantedRegisters: wanted, onRegisterRaw: (r: Register) => seen.push(r.address),
            onPollComplete: (fresh: PumpObservation) => names.push(fresh)}]});
    c.poll();
    address = 2507;
    c.selectionChanged();
    await nextTurn();
    assert.deepEqual(seen, []);
    assert.equal(names.length, 0);
    assert.equal(c.lastRawFor(target.name), undefined);
    c.poll(); await nextTurn();
    assert.deepEqual(seen, [2507]);
    assert.ok(names[0].has(target.name));
});

test('unavailable booleans and standing alarms produce no synthetic edges', async () => {
    const {d, caps} = device();
    const flag = sProfile.registerByName['boolean_NIBE.h697_more_hotwater'];
    const alarm = sProfile.registerByName[sProfile.alarm!.registerName];
    const edges: boolean[] = [], alarms: number[] = [];
    caps.set(flag.name, true);
    d.checkTrigger = (_r: Register, v: boolean) => edges.push(v);
    d.checkChangedTrigger = () => {};
    d.appendAlarmLog = async (code: number) => { alarms.push(code); };
    for (const raw of [438, 0x8000, 438]) {
        d.onRegisterRaw(alarm, raw);
        d.onRegisterRaw(flag, raw === 438 ? 2 : raw);
        await nextTurn();
    }
    assert.deepEqual(alarms, [438]);
    assert.deepEqual(edges, []);
    d.onRegisterRaw(alarm, 0);
    d.onRegisterRaw(flag, 0);
    await nextTurn();
    assert.deepEqual(edges, [false]);
    assert.equal(d.alarms.code, 0);
});

test('registered generic Flow listeners reject stale ids, input registers and the wrong command type', async () => {
    const driver = new DriverClass();
    const cards = new Map<string, any>();
    const get = (id: string) => {
        if (!cards.has(id)) cards.set(id, {
            id, registerArgumentAutocompleteListener() { return this; },
            registerRunListener(fn: any) { this.run = fn; return this; }
        });
        return cards.get(id);
    };
    Object.assign(driver, {profile: sProfile, log: () => {},
        homey: {flow: {getActionCard: get, getConditionCard: get, getDeviceTriggerCard: get}}});
    driver.registerFlows();
    const {d} = device();
    d.getName = () => 'Hot water';
    const writes: string[] = [];
    d.writeRegister = async (r: Register) => { writes.push(r.name); };
    const run = (card: string, id: string) => get(card).run({device: d, register: {id}, value: 21});
    const boost = 'boolean_NIBE.h697_more_hotwater';
    for (const id of ['unknown', boost, 'measure_temperature.i1_outside', 'measure_degree_minutes_NIBE.h11_degree_minutes'])
        await assert.rejects(run('set_numeric_value', id), /not available/);
    await assert.rejects(run('enable_feature', 'target_temperature'), /not available/);
    await run('enable_feature', boost);
    assert.deepEqual(writes, [boost]);
});

test('queued writes reject no-data, forged descriptors, and a zone change before confirmation', async () => {
    const {d, store} = device();
    d.role = 'heating';
    const calls: number[] = [];
    const c = pollable([], async r => { calls.push(r.address); return 210; }, {
        problem: 'no_data',
        wire: fixtureWire({writeMultipleRegisters: async (address: number) => {
            calls.push(address);
            store.set('selection', {addresses: {target_temperature: 2507}});
        }})});
    d.connection = c;
    const target = sProfile.registerByName.target_temperature;
    await assert.rejects(d.writeRegister(target, 21), /No current/);
    c.problem = null;
    c.hasData = false;
    await assert.rejects(d.writeRegister(target, 21), /Waiting for current/);
    c.hasData = true;
    const forged = {...sProfile.registerByName['measure_temperature.i1_outside'], direction: Dir.Out};
    await assert.rejects(d.writeRegister(forged, 21), /read-only/);
    await assert.rejects(c.writeRegisterValue(forged, 210), /read-only/);
    await assert.rejects(d.writeRegister(sProfile.registerByName['boolean_NIBE.h697_more_hotwater'], true), /not available/);
    assert.deepEqual(calls, []);
    await assert.rejects(d.writeRegister(target, 21), /configuration changed/);
    assert.deepEqual(calls, [2505]);
});

test('a second owner command waits through the first readback and recovers from rejection', async () => {
    const c = pollable([], async () => 1);
    const order: string[] = [];
    let finish!: () => void;
    const first = c.runCommand(async () => {
        order.push('write');
        await new Promise<void>(resolve => { finish = resolve; });
        order.push('readback');
        throw new Error('refused');
    });
    const second = c.runCommand(async () => { order.push('second'); });
    assert.deepEqual(order, ['write']);
    finish();
    await assert.rejects(first, /refused/);
    await second;
    assert.deepEqual(order, ['write', 'readback', 'second']);
});

test('failed sibling settings are rolled back before reconnect, and discovery ignores a recovered outage', async () => {
    const {driver, make, notices} = pumpAt('10.0.0.1');
    const {d: main} = make('main');
    const {d: heating} = make('heating');
    const {d: water} = make('hotwater');
    water.setSettings = async (next: any) => { if (next.address === '10.0.0.2') throw new Error('offline'); };
    await assert.rejects(main.onSettings({oldSettings: main.getSettings(), newSettings: {address: '10.0.0.2'},
        changedKeys: ['address']}), /offline/);
    assert.equal(heating.getSettings().address, '10.0.0.1');
    assert.deepEqual([...main.moves, ...heating.moves, ...water.moves], []);
    driver.sweep = async () => [{address: '10.0.0.2', identity: 15}];
    await driver.relocatePump('10.0.0.1', {port: 502, unitId: 1}, () => false);
    assert.deepEqual(notices, []);
});

test('pairing checks current addresses after a move and avoids immutable id collisions at the old IP', () => {
    const {driver, make} = pumpAt('10.0.0.1');
    const {settings} = make('heating');
    settings.address = '10.0.0.2';
    driver.homey.i18n = {getLanguage: () => 'en'};
    const offer = (ip: string) => driver.pairingCandidates(ip, null).find((c: any) => c.role === 'heating');
    assert.equal(offer('10.0.0.2'), undefined);
    assert.notEqual(offer('10.0.0.1').device.data.id, '10.0.0.1#heating');
});

test('the accepted poll interval drives the scheduler even before Homey saves the edited device', async () => {
    const {make} = pumpAt('10.0.0.1');
    const {d, settings} = make('main');
    const {d: heating} = make('heating');
    settings.pollInterval = 10;
    const c = pollable([], async () => 1, {connected: false, subscribers: [d], pollSeconds: 10});
    d.connection = c;
    await d.onSettings({oldSettings: settings, newSettings: {...settings, pollInterval: 30}, changedKeys: ['pollInterval']});
    assert.equal(d.pollSeconds(), 10);
    assert.equal(c.pollSeconds, 30);
    assert.equal(heating.getSettings().pollInterval, 30);
});

test('pausing a BT50 feed offline keeps the choice pending across a move and stops retries', async () => {
    const {d, config, store} = indoorDevice();
    store.set('indoorSensors', {...config, state: 'active'});
    d.connection = {isConnected: () => true};
    d.setWarning = async () => {};
    await assert.rejects(d.pauseIndoor(), /online/);
    d.connection = {isConnected: () => false};
    await d.pauseIndoor();
    assert.equal(store.get('indoorSensors').state, 'pending');
    await d.feed.start();
    assert.equal(d.feed.cancel, undefined);
});

test('an edited consumption meter starts a new COP reference and a low delta clears an old ratio', async () => {
    const {d, store, caps} = device();
    store.set('copSamples', [{t: Date.now(), p: 100, u: 50}]);
    caps.set(FUNCTION_COP_CAPABILITY, 5);
    d.cop.restoreProduction(120);
    d.cop.allocate(50);
    d.cop.functionCounter(300);
    d.updateRollingCop(Date.now());
    assert.equal(caps.get(FUNCTION_COP_CAPABILITY), null);
    await d.onSettings({oldSettings: {}, newSettings: {cumulativeEnergy: 80}, changedKeys: ['cumulativeEnergy']});
    assert.deepEqual(store.get('copSamples'), []);
    assert.equal(d.cop.estimate(Date.now(), () => []).save[0].u, 80);
});

test('F pairing and Repair use observed thermostat readiness and preserve it on incomplete reads', () => {
    const driver = new DriverClass();
    Object.assign(driver, {profile: fProfile, getDevices: () => [], log: () => {},
        homey: {__: (key: string) => key, i18n: {getLanguage: () => 'en'}}});
    const cfg = fProfile.roomThermostat!;
    const samples = Object.fromEntries(([[cfg.sensor, 21], [cfg.target, 22], [cfg.enabled, 1]] as const)
        .map(([name, value]) => [name, {read: true, moved: false, value: Number(value)}]));
    const choices = {groups: {heating: true}};
    const built = driver.deviceTemplate('10.0.0.5', 'heating', {}, samples, {}, {}, choices);
    assert.equal(built.class, 'thermostat');
    assert.ok(built.capabilities.includes('target_temperature'));
    const repaired = resolveSetup(fProfile, 'heating', {mode: 'repair', choices, samples: {}, stored: built.store.selection});
    assert.equal(repaired.roomThermostat, true);
    samples[cfg.enabled].value = 0;
    assert.equal(resolveSetup(fProfile, 'heating', {mode: 'repair', choices, samples, stored: repaired}).roomThermostat, false);
});

test('incomplete pump edits reconcile from the initiating device before a sibling connects', async () => {
    const {driver, make} = pumpAt('10.0.0.1');
    const {d: main, settings} = make('main');
    const {d: heating, store} = make('heating');
    heating.homey = driver.homey;
    const change = () => main.onSettings({oldSettings: settings, newSettings: {address: '10.0.0.2'}, changedKeys: ['address']});
    await change();
    assert.equal(heating.getSettings().address, '10.0.0.2');
    await recoverPumpEdit(heating);
    assert.equal(heating.getSettings().address, '10.0.0.1');
    assert.equal(store.has('pendingPumpEdit'), false);
    await change();
    settings.address = '10.0.0.2';
    await recoverPumpEdit(heating);
    assert.equal(heating.getSettings().address, '10.0.0.2');
});

test('zero answers fail detection, and the same session cannot reuse a previous endpoint', async () => {
    assert.throws(() => new RawAnswers().check(), NoAnswersError);
    const {driver} = pumpAt('10.0.0.1');
    driver.homey.i18n = {getLanguage: () => 'en'};
    const handlers: any = {};
    await driver.onPair({setHandler: (name: string, fn: any) => {handlers[name] = fn;}});
    await handlers.ip_address_entered({ipaddress: '10.0.0.1'});
    const first = await handlers.resolve_pairing_device({role: 'heating', groups: {heating: true}});
    assert.equal(first.settings.address, '10.0.0.1');
    await handlers.ip_address_entered({ipaddress: '10.0.0.2'});
    const next = await handlers.resolve_pairing_device({role: 'heating', groups: {heating: true}});
    assert.equal(next.settings.address, '10.0.0.2');
});

test('a gateway search cannot silently replace the accepted pairing transport', async () => {
    const {driver} = pumpAt('10.0.0.1');
    driver.profile = fProfile;
    driver.homey.i18n = {getLanguage: () => 'en'};
    driver.homey.cloud = {getLocalAddress: async () => { throw new Error('offline'); }};
    const handlers: any = {};
    await driver.onPair({setHandler: (name: string, fn: any) => {handlers[name] = fn;}});
    const ipaddress = '10.0.0.1';
    await handlers.ip_address_entered({ipaddress, addressMode: 'nibegw'});
    await assert.rejects(handlers.discover({addressMode: 'modbus40'}), /offline/);
    const mode = async () => (await handlers.resolve_pairing_device({role: 'heating'})).settings.addressMode;
    assert.equal(await mode(), 'nibegw');
    await handlers.ip_address_entered({ipaddress, addressMode: 'modbus40'});
    assert.equal(await mode(), 'modbus40');
});

test('humidity cannot keep a missing room temperature online, and expires independently', () => {
    const s = new SensorClass();
    const changes: any[] = [];
    Object.assign(s, {slot: {temperature: {name: 'temp'}, humidity: {name: 'rh'}},
        lastSeen: 0, humiditySeen: 0, homey: {__: (key: string) => key}, log: () => {},
        setAvailable: async () => changes.push('available'), setUnavailable: async () => changes.push('unavailable'),
        getCapabilityValue: () => 53, setCapabilityValue: async (name: string, v: unknown) => changes.push([name, v])});
    s.onPollComplete(snapshot(['rh']));
    assert.deepEqual(changes, ['unavailable']);
    s.humiditySeen = 0;
    s.onPollComplete(snapshot(['temp']));
    assert.deepEqual(changes.slice(1), [['measure_humidity', null], 'available']);
});

test('diagnostic-only S counters are off the normal poll while corroboration and power stay live', () => {
    const c: any = partialSession();
    Object.assign(c, {profile: sProfile, subscribers: new Set(), debugOn: false,
        energyLogPriorityRegister: sProfile.registerByName['measure_priority_NIBE.i3804_energylog_priority'],
        powerRegisters: sProfile.role.powerSources.flat().map(n => sProfile.registerByName[n])});
    const addresses = () => c.unionRegisters().map((r: Register) => r.address);
    const normal = addresses();
    assert.ok(normal.includes(3804) && normal.includes(2305));
    assert.ok(!normal.includes(2283) && !normal.includes(1585));
    c.debugOn = true;
    const diagnostics = addresses();
    // 13 counters, and room control (2978), which only heating with Autopilot asks for otherwise.
    assert.equal(diagnostics.length - normal.length, 14);
    assert.ok(diagnostics.includes(2283));
    assert.ok(!normal.includes(2019) && !diagnostics.includes(2019), 'passive cooling is sampled only at detection');
});

test('two successive edits from different devices cannot cause a rollback to the first address', async () => {
    const {driver, make} = pumpAt('10.0.0.1');
    const main = make('main'), heating = make('heating');
    main.d.homey = heating.d.homey = driver.homey;
    for (const [member, address] of [[main, '10.0.0.2'], [heating, '10.0.0.3']] as const) {
        await member.d.onSettings({oldSettings: member.settings, newSettings: {address}, changedKeys: ['address']});
        member.settings.address = address;
    }
    await recoverPumpEdit(main.d);
    await recoverPumpEdit(heating.d);
    assert.deepEqual([main.settings.address, heating.settings.address], ['10.0.0.3', '10.0.0.3']);
});

test('an F background read completing after a Repair is neither cached nor dispatched', async () => {
    const frequent = fProfile.registerByName[fProfile.role.priorityRegisterName!];
    const background = fProfile.registers.find(r => r.address === 47011)!;
    let finish!: (raw: number) => void;
    const delivered: string[] = [];
    const c = pollable([frequent, background], async r => r === frequent ? 10 :
        new Promise<number>(resolve => { finish = resolve; }), {
        profile: fProfile, configuration: 0,
        subscribers: [{wantedRegisters: () => [background], onRegisterRaw: (r: Register) => delivered.push(r.name)}]});
    c.poll(); await nextTurn();
    c.selectionChanged();
    finish(1); await nextTurn();
    assert.deepEqual(delivered, []);
    assert.equal(c.lastRawFor(background.name), undefined);
});

test('cancelled detection cannot overwrite or send progress into a replacement session', async () => {
    const {driver, make} = pumpAt('10.0.0.1');
    const {d, settings} = make('main');
    const handlers: Record<string, (arg?: any) => Promise<any>> = {};
    const events: string[] = [];
    const probes: {progress: (n: number, total: number) => void; signal: AbortSignal; finish: (r: any) => void}[] = [];
    d.probeForDetection = (progress: any, signal: AbortSignal) =>
        new Promise(resolve => probes.push({progress, signal, finish: resolve}));
    driver.trackDetection = () => {};
    await driver.onRepair({setHandler: (key: string, handler: any) => { handlers[key] = handler; },
        emit: async (name: string) => { events.push(name); }}, d);
    await handlers.start_detection();
    await handlers.start_detection();
    assert.equal(probes.length, 1);
    await handlers.showView('features');
    assert.equal(probes[0].signal.aborted, true);
    await handlers.start_detection();
    probes[0].progress(1, 2);
    probes[0].finish({samples: {}, recommendations: {}});
    await nextTurn();
    assert.deepEqual(events, []);
    probes[1].progress(2, 2);
    probes[1].finish({samples: {}, recommendations: {}});
    await nextTurn();
    assert.deepEqual(events, ['detection_progress', 'detection_done']);
    settings.address = '10.0.0.2';
    await assert.rejects(handlers.get_detection(), /pair.setup.restart/);
    await assert.rejects(handlers.start_detection(), /pair.setup.restart/);
});

test('a BT50 confirmation from a replacement connection cannot activate a feed', async t => {
    const {d, config, store} = indoorDevice();
    t.after(() => d.feed.stop());
    let writes = 0;
    const c = commandConnection(async () => { writes++; });
    c.waitForReadback = async () => { c.sessionGeneration = () => 2; };
    d.connection = c;
    await assert.rejects(d.activateIndoor(config), /changed before confirmation/);
    assert.equal(writes, 1);
    assert.equal(store.get('selection').addresses.measure_temperature, 111);
    assert.notEqual(d.feed.status.state, 'active');
});

test('a queued manual BT50 request expires across a complete indoor feed handover', async t => {
    const {d, config} = indoorDevice();
    t.after(() => d.feed.stop());
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const connection = commandConnection(async () => assert.fail('obsolete BT50 request'));
    connection.runCommand = run => gate.then(() => run());
    d.connection = connection;
    d.indoorDelivery.deliver = async () => 22;
    const manual = d.writeRegister(sProfile.registerByName['external_temperature.h5987_bt50'], 22);
    await d.activateIndoor(config);
    d.indoorRaw = async () => 0;
    await d.deactivateIndoor();
    release();
    await assert.rejects(manual, {status: 'superseded'});
});

test('slow Homey writes coalesce energy updates and flush both final fractions at shutdown', async () => {
    const {d} = device();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const meter: number[] = [];
    const production: number[] = [];
    d.setSettings = async ({cumulativeEnergy}: any) => { meter.push(cumulativeEnergy); await gate; };
    d.setStoreValue = async (name: string, value: number) => {
        assert.equal(name, 'copProducedAccum');
        production.push(value);
        await gate;
    };
    d.cop.allocate(0);
    d.cop.functionCounter(100);
    for (const value of [101, 102, 103]) {
        d.onEnergy(1, 1000);
        d.cop.functionCounter(value);
        d.persistProduction();
    }
    assert.deepEqual([meter, production], [[1], [1]]);
    release();
    await Promise.all([d.savingMeter, d.savingProduction]);
    assert.deepEqual([meter, production], [[1, 3], [1, 3]]);
    d.onEnergy(0.005, 1000);
    d.cop.functionCounter(103.005);
    await d.onUninit();
    assert.deepEqual(meter, [1, 3, 3.005]);
    assert.deepEqual(production, [1, 3, 103.005 - 100]);
});

test('failed meter saves remain eligible for retry', async () => {
    const {d} = device();
    d.setSettings = async () => { throw new Error('store unavailable'); };
    d.meter.add(1);
    await d.persistCumulativeEnergy();
    assert.equal(d.meter.needsSave(), true);
    d.setSettings = async () => {};
    await d.persistCumulativeEnergy();
    assert.equal(d.meter.needsSave(), false);
});

test('a Homey capability failure after pump confirmation does not invite a second command', async () => {
    const {d} = device();
    const writes: number[] = [];
    d.connection = commandConnection(async (_r, raw) => { writes.push(raw); });
    d.connection.readRegisterRaw = async () => 2;
    const errors: Error[] = [];
    d.error = (error: Error) => errors.push(error);
    d.setValue = async () => { throw new Error('Homey update failed'); };
    await d.writeRegister(sProfile.registerByName['boolean_NIBE.h697_more_hotwater'], true);
    assert.deepEqual(writes, [2]);
    assert.equal(errors[0].message, 'Homey update failed');
});

test('overlapping alarms persist in order in the device and app histories', async () => {
    const {d, store} = device();
    d.getName = () => 'Pump';
    d.getSettings = () => ({address: 'pump.invalid'});
    d.driver = {getDevices: () => [d]};
    d.homey.clock = {getTimezone: () => 'Europe/Stockholm'};
    let history: any[] = [];
    d.homey.settings = {get: () => history, set: (_key: string, value: any[]) => { history = value; }};
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    d.setStoreValue = async (name: string, value: any) => { await gate; store.set(name, value); };
    const first = d.appendAlarmLog(1, 'first');
    const second = d.appendAlarmLog(2, 'second');
    release();
    await Promise.all([first, second]);
    const records = store.get('alarmLog');
    assert.deepEqual(records.map((entry: any) => entry.code), [2, 1]);
    assert.deepEqual(history.map(({code, text, t}) => ({code, text, t})), records);
});

test('removing a duplicate BT50 configuration cannot release the active owner', async t => {
    const owner = indoorDevice(), duplicate = indoorDevice();
    t.after(async () => { await owner.d.feed.stop(); await duplicate.d.feed.stop(); });
    owner.d.indoorDelivery.deliver = async () => 22;
    await owner.d.activateIndoor(owner.config);
    const warnings: string[] = [];
    duplicate.d.setWarning = async (message: string) => { warnings.push(message); };
    duplicate.store.set('indoorSensors', {...duplicate.config, state: 'active'});
    await duplicate.d.feed.start();
    assert.match(warnings[0], /already supplies/);
    assert.equal(duplicate.d.feed.cancel, undefined);
    duplicate.d.indoorRaw = async () => 0;
    await duplicate.d.deactivateIndoor();
    await assert.rejects(duplicate.d.activateIndoor(duplicate.config), /already supplies/);
    await assert.rejects(duplicate.d.writeRegister(sProfile.registerByName['external_temperature.h5987_bt50'], 22), /automatic/);
    await owner.d.feed.stop();
    assert.equal(duplicate.d.feed.manualAllowed(duplicate.d.feed.version), true);
});

test('stopping an indoor feed during sensor validation leaves no owner, delivery or retry', async () => {
    const {d, config, store} = indoorDevice();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const read = d.readIndoorSensors;
    d.readIndoorSensors = async () => { await pending; return read(); };
    d.indoorDelivery.deliver = async () => assert.fail('stopped feed wrote to the pump');
    const attempt = assert.rejects(d.activateIndoor(config), /unavailable/);
    const stopping = d.feed.stop();
    release();
    await Promise.all([attempt, stopping]);
    assert.equal(d.feed.cancel, undefined);
    assert.equal(store.has('indoorSensors'), false);
    assert.equal(indoorDevice().d.feed.manualAllowed(0), true);
});

test('startup combines renames and tank migration in one retryable, idempotent store write', async () => {
    const {d, store} = device();
    d.profile = {...sProfile, renamedRegisters: {old: 'new'}};
    const tank = sProfile.hotwaterTank!.tanks[0];
    const original = {groups: {hotwater: true}, overrides: {old: true}, addresses: {old: 456},
        hotwater: {tankId: tank.id, litres: null, inletC: 9}};
    store.set('selection', original);
    const save = d.setStoreValue;
    let attempts = 0;
    d.setStoreValue = async (key: string, value: any) => {
        if (++attempts === 1) throw new Error('store unavailable');
        await save(key, value);
    };
    await d.restoreSetup();
    assert.equal(store.get('selection'), original);
    await d.restoreSetup();
    await d.restoreSetup();
    assert.equal(attempts, 2);
    assert.deepEqual(store.get('selection'), {groups: {hotwater: true}, overrides: {new: true},
        addresses: {new: 456}, hotwater: {tankId: tank.id, litres: tank.litres, inletC: 9}});
    assert.deepEqual(original.addresses, {old: 456});
});

test('Repair keeps valid saved sources, restricts retired registers and respects an active feed', () => {
    const retired = sProfile.registers.find(r => r.retired)!;
    const choices = {groups: {heating: true}, overrides: {[retired.name]: true},
        sources: {measure_temperature: 116, target_temperature: 9999}};
    const stored = {groups: {heating: true}, overrides: {}, addresses: {target_temperature: 2507}};
    const input = {mode: 'repair' as const, samples: {}, choices, stored};
    const result = resolveSetup(sProfile, 'heating', {...input, indoorActive: true});
    assert.equal(result.addresses?.target_temperature, 2507);
    assert.equal(result.addresses?.measure_temperature, 26);
    assert.equal(result.overrides.measure_temperature, true);
    assert.equal(result.overrides[retired.name], undefined);
    const legacy = resolveSetup(sProfile, 'heating', {...input,
        stored: {...stored, overrides: {[retired.name]: true}}});
    assert.equal(legacy.overrides[retired.name], true);
    assert.equal(legacy.addresses?.measure_temperature, 116);
});

async function repairSession(role: string) {
    const {driver, make} = pumpAt('192.0.2.1');
    const {d, store, settings} = make(role);
    const handlers: Record<string, (arg?: any) => Promise<any>> = {};
    const installed: string[] = [];
    const applied: any[] = [];
    d.getName = () => role;
    d.getCapabilities = () => installed;
    d.applySelectionChanges = async (value: any) => { applied.push(value); };
    driver.homey.i18n = {getLanguage: () => 'en'};
    driver.homey.settings = {get: () => false};
    driver.syncInstallProfile = () => {};
    await driver.onRepair({setHandler: (key: string, handler: any) => { handlers[key] = handler; }, emit: async () => {}}, d);
    return {handlers, installed, applied, store, settings, d, driver};
}

test('Repair binds one confirmation to the reviewed device, choices and actual removal list', async () => {
    const {handlers, installed, applied, store, settings} = await repairSession('pool');
    const key = 'measure_temperature.i27_pool';
    installed.push(key);
    const groups = {pool: true, energy: true};
    store.set('selection', {groups, overrides: {}});
    const draft = {groups, overrides: {[key]: false}};
    assert.deepEqual((await handlers.get_context()).installed, [key]);
    const preview = await handlers.preview_selection(draft);
    assert.equal(preview.remove.length, 1);
    assert.notEqual(preview.remove[0], key);
    const request = {...draft, token: preview.token, confirmRemoval: true};
    await assert.rejects(handlers.selection_done({...request, confirmRemoval: false}), /review_again/);
    await assert.rejects(handlers.selection_done({...request, overrides: {}}), /review_again/);
    installed.pop();
    await assert.rejects(handlers.selection_done(request), /review_again/);
    installed.push(key);
    assert.equal(applied.length, 0);
    await handlers.selection_done(request);
    assert.equal(applied[0].overrides[key], false);
    await assert.rejects(handlers.selection_done(request), /review_again/);
    settings.address = '192.0.2.2';
    await assert.rejects(handlers.preview_selection(draft), /pair.setup.restart/);
});

test('Repair marks what came after the last saved version and is not on the device, until it is saved', async () => {
    const {handlers, installed, store, d, driver} = await repairSession('main');
    d.hasCapability = (name: string) => installed.includes(name);
    driver.homey.manifest = {version: '1.6.5'};
    const marked = async () => {
        const context = await handlers.get_context();
        return [...context.groups.flatMap((g: any) => g.registers).filter((r: any) => r.isNew).map((r: any) => r.name),
            ...(context.powerLimit.isNew ? ['power limit'] : [])];
    };
    installed.push('fan_mode_NIBE.h104_fan_mode');
    const all = await marked();
    assert.equal(all.includes('fan_mode_NIBE.h104_fan_mode'), false);
    assert.ok(all.includes('measure_temperature.i42_ers_supply_air') && all.includes('power limit'));
    assert.equal(all.includes('target_percentage_NIBE.h997_humidity_setpoint'), false, 'a scan cannot tell');
    store.set('featuresSeen', '1.6.3');
    assert.deepEqual(await marked(), ['status_NIBE.i1805_defrosting', 'power limit']);
    const draft = {groups: {energy: true}, overrides: {}};
    const save = async () => {
        const {token} = await handlers.preview_selection(draft);
        await handlers.selection_done({...draft, token, confirmRemoval: true});
    };
    await save();
    assert.equal(store.get('featuresSeen'), '1.6.3', 'without a scan the owner has not seen the marks');
    d.probeForDetection = async () => ({samples: {}, recommendations: {}, addresses: {}, choices: {}});
    driver.trackDetection = () => {};
    await handlers.start_detection();
    await nextTurn();
    await save();
    assert.equal(store.get('featuresSeen'), '1.6.5');
    assert.deepEqual(await marked(), []);
});

test('Repair rejects an invalid custom volume before offering a preview', async () => {
    const {handlers} = await repairSession('hotwater');
    for (const litres of [2, 1001, 200.5, '250', null])
        await assert.rejects(handlers.preview_selection({hotwater: {tankId: 'custom', litres}}), /volume_range/);
    for (const litres of [50, 1000])
        assert.ok((await handlers.preview_selection({hotwater: {tankId: 'custom', litres}})).token);
});

test('a pending feed is discarded only on an explicit, successful save and never after activation', async () => {
    const {d, handlers, store, applied} = await repairSession('heating');
    store.set('selection', {groups: {heating: true}, overrides: {}, addresses: {measure_temperature: 26}});
    store.set('indoorNativeAddress', 111);
    let discarded = 0;
    d.discardPendingIndoor = async () => { discarded++; };
    store.set('indoorSensors', {state: 'pending', sensors: []});
    const draft = {discardPending: true};
    const {token, discard} = await handlers.preview_selection(draft);
    assert.equal(discard, true);
    assert.equal(discarded, 0);
    store.set('indoorSensors', {state: 'active', sensors: []});
    await assert.rejects(handlers.selection_done({...draft, token}), /review_again/);
    assert.equal(discarded, 0);
    store.set('indoorSensors', {state: 'pending', sensors: []});
    const next = await handlers.preview_selection(draft);
    await handlers.selection_done({...draft, token: next.token, confirmRemoval: true});
    assert.equal(discarded, 1);
    assert.equal(applied[0].addresses.measure_temperature, 111);
});

test('Repair refuses previews and saves while another session is applying capabilities', async () => {
    const {d, driver, handlers} = await repairSession('heating');
    const other: any = {};
    await driver.onRepair({setHandler: (name: string, fn: any) => { other[name] = fn; }}, d);
    const draft = {groups: {heating: true}};
    const {token} = await handlers.preview_selection(draft);
    const next = await other.preview_selection(draft);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    d.applySelectionChanges = () => pending;
    const first = handlers.selection_done({...draft, token});
    try {
        await assert.rejects(other.preview_selection(draft), /review_again/);
        await assert.rejects(other.selection_done({...draft, token: next.token}), /review_again/);
    } finally {
        release();
        await first;
    }
    assert.ok((await other.preview_selection(draft)).token);
});

test('pairing shares the durable ID of a surviving room sensor, including alongside a legacy role', async t => {
    const host = '192.0.2.24';
    const {driver, make} = pumpAt(host);
    const sensor = {getSettings: () => ({address: host}), getData: () => ({slot: 1}),
        getStoreValue: (key: string) => key === 'pumpId' ? 'original' : undefined, profile: sProfile,
        role: null, pumpIdentity: () => 'original', onConnectionDown() {}, pollSeconds: () => 15};
    driver.homey.drivers.getDrivers = () => ({nibe_s: driver, nibe_s_sensor: {getDevices: () => [sensor]}});
    driver.homey.i18n = {getLanguage: () => 'en'};
    const connection = PumpConnection.get(host, sProfile, sProfile.transport, {
        clock: offlineRuntime.clock, createLink: () => ({connect() {}, destroy() {}} as any)
    });
    t.after(() => connection.shutdown());
    connection.attach(sensor as any);
    const handlers: any = {};
    await driver.onPair({setHandler: (name: string, fn: any) => { handlers[name] = fn; }});
    await handlers.ip_address_entered({ipaddress: host});
    const template = await handlers.resolve_pairing_device({role: 'main'});
    assert.equal(template.store.pumpId, 'original');
    connection.attach({...sensor, role: 'main', pumpIdentity: () => template.store.pumpId} as any);
    const legacy = make('main');
    assert.equal((await handlers.resolve_pairing_device({role: 'heating'})).store.pumpId, 'original');
    legacy.store.set('pumpId', 'conflicting');
    await assert.rejects(handlers.resolve_pairing_device({role: 'heating'}), /different pumps/);
    await assert.rejects(handlers.ip_address_entered({ipaddress: host}), /different pumps/);
});

test('restart finds the correct edit owner across drivers after IP reuse, including legacy records', async () => {
    for (const committed of [false, true]) for (const legacy of [false, true]) for (const reverse of [false, true]) {
        const ip = '192.0.2.10';
        const s = pumpAt(ip), f = pumpAt(ip);
        const old = s.make('main'), owner = f.make('main'), sibling = f.make('heating');
        old.settings.address = '192.0.2.11';
        old.store.set('pumpId', 'other');
        s.driver.id = 'nibe_s';
        f.driver.id = 'nibe_f';
        f.driver.profile = fProfile;
        const drivers = reverse ? {f: f.driver, s: s.driver} : {s: s.driver, f: f.driver};
        f.driver.homey.drivers.getDrivers = () => drivers;
        sibling.d.homey = f.driver.homey;
        const next = {...owner.settings, pollInterval: 30};
        sibling.settings.pollInterval = owner.settings.pollInterval = 15;
        await owner.d.onSettings({oldSettings: owner.settings, newSettings: next, changedKeys: ['pollInterval']});
        const record = sibling.store.get('pendingPumpEdit');
        assert.equal(record.ownerDriver, 'nibe_f');
        if (legacy) delete record.ownerDriver;
        if (committed) owner.settings.pollInterval = 30;
        await recoverPumpEdit(sibling.d);
        assert.equal(sibling.settings.pollInterval, committed ? 30 : 15);
        assert.equal(sibling.store.has('pendingPumpEdit'), false);
    }
});

test('pairing binds AP verification to the current session and preserves the hot water setup', async () => {
    const {driver} = pumpAt('10.0.0.1');
    driver.homey.i18n = {getLanguage: () => 'en'};
    driver.homey.settings = {get: () => null, set() {}};
    const handlers: any = {};
    await driver.onPair({setHandler: (name: string, fn: any) => { handlers[name] = fn; }});
    await handlers.ip_address_entered({ipaddress: '10.0.0.1'});
    const smart = {mode: 'autopilot', verified: true, comfort: 'balanced'};
    await assert.rejects(handlers.resolve_pairing_device({role: 'heating', smart}), /Verify/);
    await assert.rejects(handlers.resolve_pairing_device({role: 'hotwater', smart, hotwater: {tankId: 'none'}}));
    const input = {role: 'hotwater', smart, hotwater: {tankId: 'vpb200'}};
    const result = await handlers.resolve_pairing_device(input);
    assert.equal(result.store.selection.hotwater.litres, 175);
    assert.equal(result.store.pairedSmartMode.mode, 'autopilot');
    assert.equal(result.store.pairedSmartMode.verified, false);
    assert.equal(result.store.autopilotHotwaterComfort, 'balanced');
    await handlers.disconnect();
    await assert.rejects(handlers.resolve_pairing_device(input), /no longer available/);
});

test('repair cannot change a different pump or reuse approval after an AP mode change', async () => {
    const {d, handlers, settings, applied} = await repairSession('heating');
    let smart = 'off';
    d.previewCapabilities = () => ({wanted: [], smart});
    const draft = {groups: {heating: true}};
    const {token} = await handlers.preview_selection(draft);
    smart = 'autopilot';
    await assert.rejects(handlers.selection_done({...draft, token}), /review_again/);
    assert.deepEqual(applied, []);
    settings.address = '192.0.2.77';
    await assert.rejects(handlers.smart_choose({value: 'off'}), /restart/);
});

function awayPump() {
    const p = smartPump();
    const h = p.heating;
    const caps = new Map<string, any>([['target_temperature', 22.5], ['target_temperature.autopilot_away', 15]]);
    const errors: any[] = [];
    let away = false, replans = 0;
    p.store.set('smartMode', 'autopilot');
    delete h.writeRegister;
    Object.assign(h, {
        hasCapability: (n: string) => caps.has(n), getCapabilityValue: (n: string) => caps.get(n),
        setCapabilityValue: async (n: string, v: any) => { caps.set(n, v); },
        setStoreValue: async (n: string, v: any) => { p.store.set(n, v); }, unsetStoreValue: async (n: string) => { p.store.delete(n); },
        replanHeating: () => { replans++; }, log: () => undefined, error: (...e: any[]) => { errors.push(e); },
        submitRegister: async (r: Register, v: any) => { p.written.push([r.name, v]); },
        triggerCapabilityListener: async (n: string, v: any) => { caps.set(n, v); await h.followTarget(); },
        homey: {...h.homey, __: (k: string) => k, i18n: {getLanguage: () => 'en'}, settings: {get: (k: string) =>
            (k === 'autopilotDayType' ? {type: 'working', log: [], away: [{at: 1, on: away}]} : undefined)}},
    });
    return {...p, h, caps, errors, replans: () => replans, setAway: (on: boolean) => { away = on; }};
}

test('while Away the dial shows and sets the Away temperature, and the home temperature is back after', async () => {
    const p = awayPump(), {h, caps} = p;
    const target = sProfile.registerByName['target_temperature'];
    p.setAway(true);
    await h.followTarget();
    assert.equal(caps.get('target_temperature'), 15);
    assert.deepEqual([h.heatingTarget(), h.homeThermostat()], [15, 22.5]);
    await h.followTarget();
    assert.equal(h.homeThermostat(), 22.5, 'a restart while Away keeps the home temperature');
    h.recentWrites.set('target_temperature', {value: 22.5, at: Date.now()});
    await h.setValue(target, 22.5);
    assert.equal(caps.get('target_temperature'), 15, 'a home temperature set just before Away does not come back');
    // The dial, a Flow and the Away tile are one setting; the heat pump is not written.
    await h.writeRegister(target, 17);
    assert.deepEqual([caps.get('target_temperature'), caps.get('target_temperature.autopilot_away'), h.homeThermostat()], [17, 17, 22.5]);
    await assert.rejects(h.writeRegister(target, 5), /away_range/);
    assert.deepEqual(p.written, []);
    // The companion app sets the home temperature for the return.
    await h.setSetpoint(21);
    assert.deepEqual([caps.get('target_temperature'), h.homeThermostat(), p.replans()], [17, 21, 1]);
    p.store.set('autopilotWarmedFor', 5);
    await h.followTarget();
    assert.equal(p.store.get('autopilotWarmedFor'), 5, 'kept while Away');
    p.setAway(false);
    await h.followTarget();
    assert.equal(p.store.has('autopilotWarmedFor'), false, 'gone with Away');
    assert.deepEqual([caps.get('target_temperature'), h.homeThermostat(), h.heatingTarget()], [21, 21, 21]);
    assert.equal(p.store.has('autopilotHomeTarget'), false);
    await h.writeRegister(target, 22);
    assert.deepEqual(p.written, [['target_temperature', 22]], 'home: the dial writes as ever');
    // Autopilot turned off while Away: the dial is the heat pump's again.
    p.setAway(true); await h.followTarget();
    p.store.set('smartMode', 'off'); await h.followTarget();
    assert.equal(caps.get('target_temperature'), 21);
    assert.deepEqual(p.errors, []);
});

test('an expensive day shows its lower target on the dial, and the dial still sets the normal thermostat', async (ctx) => {
    (ctx.mock.timers as any).enable({apis: ['Date'], now: Date.parse('2026-12-05T11:00:00Z')});
    const p = awayPump(), {h, caps} = p;
    const target = sProfile.registerByName['target_temperature'];
    const later: (() => void)[] = [];
    h.homey.clock = {getTimezone: () => 'Europe/Stockholm'};
    h.homey.setTimeout = (fn: () => void) => { later.push(fn); return later.length; };
    const back = async () => { for (const fn of later.splice(0)) fn(); await new Promise((r) => setImmediate(r)); };
    p.store.set('autopilotRange', 'save');
    p.store.set('autopilotExpensive', {limit: 3, target: 20});
    p.store.set('autopilotDayPrices', {'2026-12-05': 3.4, '2026-12-06': 2.1});
    await h.followTarget();
    assert.deepEqual([caps.get('target_temperature'), h.heatingTarget(), h.homeThermostat()], [20, 20, 22.5]);
    // Tomorrow is a normal day: the plan warms up for it from midnight local time (23:00Z).
    const slot = Date.parse('2026-12-05T22:45:00Z') / 900_000;
    assert.deepEqual(h.targetsFrom(slot, 2), [20, 22.5]);
    // The owner turns it up: that is the normal thermostat, on the heat pump too, and the dial goes back.
    await h.writeRegister(target, 23);
    caps.set('target_temperature', 23);
    await back();
    assert.deepEqual([caps.get('target_temperature'), h.homeThermostat(), p.written.at(-1)], [20, 23, ['target_temperature', 23]]);
    // Set below the expensive day's target: the thermostat wins.
    await h.writeRegister(target, 19);
    caps.set('target_temperature', 19);
    await back();
    assert.deepEqual([caps.get('target_temperature'), h.heatingTarget(), p.store.has('autopilotHomeTarget')], [19, 19, false]);
    await h.writeRegister(target, 22);
    caps.set('target_temperature', 22);
    await h.followTarget();
    assert.equal(caps.get('target_temperature'), 20);
    // Away on an expensive day, and back on the next: each its own.
    p.setAway(true); await h.followTarget();
    assert.deepEqual([caps.get('target_temperature'), h.homeThermostat()], [15, 22]);
    p.setAway(false);
    (ctx.mock.timers as any).setTime(Date.parse('2026-12-05T23:00:00Z'));
    await h.followTarget();
    assert.deepEqual([caps.get('target_temperature'), h.homeThermostat(), p.store.has('autopilotHomeTarget')], [22, 22, false]);
    assert.deepEqual(p.errors, []);
});

test('while Away the minimum supply temperature is lowered, and put back when Away or Autopilot ends', async (ctx) => {
    const p = awayPump(), {h} = p;
    const name = sProfile.autopilotFeed!.minSupply!;
    let pump = 20, now = Date.now();
    ctx.mock.method(Date, 'now', () => now);
    h.submitRegister = async (r: Register, v: any) => { p.written.push([r.name, v]); pump = v; };
    const poll = async () => {
        now += 11 * 60_000;
        h.syncMinSupply({raw: (n: string) => (n === name ? pump * 10 : undefined)});
        await new Promise((r) => setImmediate(r));
    };
    await poll();
    assert.deepEqual(p.written, [], 'home: left alone');
    p.setAway(true);
    await poll(); await poll();
    assert.deepEqual(p.written, [[name, 15]]);
    p.setAway(false);
    await poll(); await poll();
    assert.deepEqual(p.written, [[name, 15], [name, 20]]);
    assert.equal(p.store.has('autopilotMinSupply'), false);
    p.setAway(true); await poll();
    p.store.set('smartMode', 'off'); await poll();
    assert.equal(pump, 20, 'Autopilot off');
    assert.deepEqual(p.errors, []);
});

test('a confirmed Flow write wins over a pending dial restoration, even across midnight', async ctx => {
    let now = Date.parse('2026-12-05T22:59:55Z');
    ctx.mock.method(Date, 'now', () => now);
    const {h, caps, store} = awayPump();
    const target = sProfile.registerByName['target_temperature'];
    h.homey.clock = {getTimezone: () => 'Europe/Stockholm'};
    const timers: (() => void)[] = [];
    h.homey.setTimeout = (f: () => void) => timers.push(f);
    h.submitRegister = async (r: Register, v: number) => { caps.set(r.name, v); };
    store.set('autopilotRange', 'save');
    store.set('autopilotExpensive', {limit: 3, target: 20});
    store.set('autopilotDayPrices', {'2026-12-05': 3.4, '2026-12-06': 2.1});
    await h.followTarget();
    await Promise.all([h.writeRegister(target, 19, 'flow'), h.writeRegister(target, 23, 'flow')]);
    for (const f of timers.splice(0)) f();
    await h.followTarget();
    assert.deepEqual([caps.get(target.name), h.homeThermostat()], [20, 23]);
    now += 6000;
    await h.writeRegister(target, 18, 'flow');
    await h.followTarget();
    assert.deepEqual([caps.get(target.name), h.homeThermostat(), store.has('autopilotHomeTarget')], [18, 18, false]);
});

test('leaving savings during a thermostat write restores the confirmed temperature, even after a failed command', async () => {
    const {h, caps, store} = awayPump();
    const target = sProfile.registerByName['target_temperature'];
    h.homey.clock = {getTimezone: () => 'UTC'};
    h.homey.setTimeout = () => 1;
    store.set('autopilotRange', 'save');
    store.set('autopilotExpensive', {limit: 3, target: 20});
    store.set('autopilotDayPrices', {[new Date().toISOString().slice(0, 10)]: 4});
    await h.followTarget();
    assert.equal(caps.get(target.name), 20);
    let resolve!: () => void;
    const pending = new Promise<void>(r => { resolve = r; });
    h.submitRegister = async (_: Register, v: number) => {
        if (v === 24) throw new Error('refused');
        await pending;
    };
    await assert.rejects(h.writeRegister(target, 24, 'flow'));
    assert.equal(h.homeThermostat(), 22.5);
    const command = h.writeRegister(target, 21, 'flow');
    await Promise.resolve();
    store.set('autopilotRange', 'balanced');
    const restored = h.followTarget();
    resolve();
    await Promise.all([command, restored]);
    assert.deepEqual([caps.get(target.name), h.homeThermostat(), store.has('autopilotHomeTarget')], [21, 21, false]);
});

const SPA_SWITCH = 'boolean_NIBE.h844_spa_heating_activated';
const SPA_LEVEL = 'spa_heating_level_NIBE.h844_spa_heating_level';
const COOLING_LEVEL = 'spa_cooling_level_NIBE.h850_spa_cooling_level';
const COOLING_NUMBER = 'spa_influence_NIBE.h850_spa_cooling_influence';

function priceDevice(role: string, address: number, start: number, refuse = false) {
    const made = device();
    const pump = {raw: start, writes: [] as number[]};
    made.d.role = role;
    made.d.connection = {
        sessionGeneration: () => 1, runCommand: (work: any) => work(), waitForReadback: async () => {},
        readRegisterRaw: async (r: any) => r.address === 843 ? (refuse ? 0 : 1)
            : r.address === address && !refuse ? pump.raw : undefined,
        writeRegisterValue: async (_r: any, raw: number) => {
            if (refuse) throw new Error('Modbus exception 1');
            pump.writes.push(raw); pump.raw = raw;
        }
    };
    return {...made, pump};
}

test('turning heating price adaption on returns to the last level, and never raises one in force', async () => {
    const {d, store, pump} = priceDevice('heating', 844, 0);
    const spa = sProfile.registerByName[SPA_SWITCH];
    await d.writeRegister(spa, true, 'flow');
    assert.deepEqual(pump.writes, [3], 'no level seen yet: as before 1.6.5');

    d.onRegisterRaw(spa, 1); // Comfort, set on the display
    await d.writeRegister(spa, false, 'flow');
    pump.raw = 0;
    d.onRegisterRaw(spa, 0);
    pump.writes.length = 0;
    store.set('switchLevels', {[SPA_SWITCH]: 1});
    await d.writeRegister(spa, true, 'flow');
    assert.deepEqual(pump.writes, [1]);

    // Changed on the display since the latest poll, then switched off and on.
    pump.raw = 2; pump.writes.length = 0;
    await d.writeRegister(spa, true, 'flow');
    await d.writeRegister(spa, false, 'flow');
    await d.writeRegister(spa, true, 'flow');
    assert.deepEqual(pump.writes, [2, 0, 2]);

    // Set and turned off through the level itself, with no poll in between.
    const level = sProfile.registerByName[SPA_LEVEL];
    pump.writes.length = 0;
    await d.writeRegister(level, 1, 'flow');
    await d.writeRegister(level, '0', 'flow');
    await d.writeRegister(spa, true, 'flow');
    assert.deepEqual(pump.writes, [1, 0, 1]);
});

test('every level but Off reads as on, and the level picker shows which', () => {
    const {d} = priceDevice('heating', 844, 0);
    for (const raw of [0, 1, 2, 3]) {
        assert.equal(d.fromRegisterValue(sProfile.registerByName[SPA_SWITCH], raw), raw !== 0);
        assert.equal(d.fromRegisterValue(sProfile.registerByName[SPA_LEVEL], raw), String(raw));
    }
});

test('a cooling number between the levels empties the level picker and keeps the number', async () => {
    const {d, caps} = priceDevice('cooling', 850, 6);
    d.checkTrigger = d.checkChangedTrigger = () => {};
    const [level, number] = [COOLING_LEVEL, COOLING_NUMBER].map((name) => sProfile.registerByName[name]);
    await d.setValue(level, '6');
    assert.equal(caps.get(COOLING_LEVEL), '6');
    await d.setValue(level, '5');
    await d.setValue(number, '5');
    assert.equal(caps.get(COOLING_LEVEL), null, 'Saving would be wrong');
    assert.equal(caps.get(COOLING_NUMBER), '5');
});

test('the price level cards take a number, and a refused one says what to turn on', async () => {
    const heating = priceDevice('heating', 844, 0);
    await heating.d.writeRegister(sProfile.registerByName[SPA_LEVEL], 2, 'flow');
    const cooling = priceDevice('cooling', 850, 0);
    await cooling.d.writeRegister(sProfile.registerByName[COOLING_NUMBER], 5, 'flow');
    assert.deepEqual([heating.pump.writes, cooling.pump.writes], [[2], [5]]);

    const off = priceDevice('heating', 844, 0, true);
    await assert.rejects(off.d.writeRegister(sProfile.registerByName[SPA_LEVEL], 2, 'flow'),
        /Turn on Smart Price Adaption on the Main device first/);
});

test('a price setting taken off the device keeps its Flows, and the levels follow the saved choice', () => {
    const {capabilitiesOptions, actions} = {...sProfile.compose, capabilitiesOptions: sProfile.compose.capabilitiesOptions as any,
        actions: sProfile.compose.actions as any[]};
    const card = (id: string) => actions.find((action) => action.id === id);
    for (const [name, suffix] of [[SPA_SWITCH, 'onoff'], ['spa_heating_influence_NIBE.h845_spa_heating_influence', 'enum'],
        [COOLING_NUMBER, 'enum']]) {
        assert.equal(capabilitiesOptions[name].uiComponent, null, `${name} still shows`);
        assert.equal(card(`${name}.${suffix}`).deprecated, true);
    }
    for (const name of [SPA_LEVEL, COOLING_NUMBER]) assert.ok(!card(`${name}.set`).deprecated);
    assert.equal(sProfile.pickerPrimary[SPA_LEVEL], SPA_SWITCH);
    assert.equal(sProfile.pickerPrimary[COOLING_LEVEL], COOLING_NUMBER);
    const groups = {heating: true, cooling: true};
    for (const [level, saved] of [[SPA_LEVEL, SPA_SWITCH], [COOLING_LEVEL, COOLING_NUMBER]]) {
        const enabled = (overrides: any) => isRegisterEnabled(sProfile.registerByName[level], {groups, overrides} as any, sProfile.pickerPrimary);
        assert.equal(enabled({}), true);
        assert.equal(enabled({[saved]: false}), false);
    }
});

test('the plan log is kept across a start and printed at start, on a new day and when debug logging is turned on', async (t) => {
    const T0 = Date.parse('2027-01-01T20:00:00Z');
    t.mock.timers.enable({apis: ['Date'], now: T0} as any);
    const {d, store} = device();
    const logs: string[] = [];
    d.homey.clock = {getTimezone: () => 'Europe/Stockholm'};
    d.log = (...args: any[]) => logs.push(args.join(' '));
    d.printPlanLog('the app started');
    assert.deepEqual(logs, [], 'nothing planned yet, nothing printed');
    d.notePlan('shift +2.0 now, prices changed');
    d.notePlan('indoor 22.3', true);
    assert.deepEqual(logs, ['Autopilot hotwater plan: shift +2.0 now, prices changed'], 'the hourly state has its own line in the log');
    const again = device().d;
    Object.assign(again, {homey: d.homey, log: d.log, getStoreValue: d.getStoreValue, setStoreValue: d.setStoreValue});
    assert.equal(store.get('autopilotPlanLog').length, 2);
    logs.length = 0;
    again.printPlanLog('the app started');
    assert.match(logs[1], /2027-01-01 21:00 shift \+2\.0 now, prices changed \| 21:00 indoor 22\.3/);
    logs.length = 0;
    (t.mock.timers as any).setTime(T0 + 4 * 3_600_000);
    again.notePlan('a run moved');
    assert.match(logs[0], /\(a new day\), 2 notes/);
    assert.equal(logs.at(-1), 'Autopilot hotwater plan: a run moved');
    // A broken store must never stop a start.
    Object.assign(again, {planNotes: undefined, error: () => {}, getStoreValue: () => { throw new Error('store'); }});
    assert.doesNotThrow(() => { again.printPlanLog('the app started'); again.notePlan('x'); });
});

test('setup choices for analytics are groups, counts and choices, never an hour or a weekday', () => {
    const {d} = device();
    const stored: any = {autopilotHotwaterHousehold: {people: 4, morningHour: 7, freeDay: 'daytime', workShower: 'both', busyEvenings: [1, 3]},
        indoorSensors: {state: 'active', sensors: [{}, {}]}, autopilotHeatCurve: {choice: 'auto'}};
    d.getStoreValue = (key: string) => stored[key];
    d.tankConfig = () => ({litres: 178});
    d._ownership = {legionellaStatus: () => ({legionella: {c: 60, days: 14}})};
    d.curveControl = {heatCurveStore: () => ({choice: 'auto'})};
    d.homey.settings = {get: () => ({deviceId: 'x', capabilityId: 'y'})};
    d.autopilot = {houseSummary: () => ({ready: true, insights: {tau: 70}})};
    d.expensiveSettings = () => undefined;
    assert.deepEqual(d.waterFacts(), {tank_size: '150-200', household_size: '3-4', shower_time: 'both', free_day_use: 'daytime',
        busy_evenings: 2, legionella_days: 14});
    assert.deepEqual(d.houseFacts(), {house_holds_heat: '48-96h', heat_curve: 'auto', indoor_sensors: 2, outdoor_sensor: true, expensive_days: false});
    d.autopilot.houseSummary = () => ({ready: false, insights: {tau: 70}});
    assert.equal('house_holds_heat' in d.houseFacts(), false, 'not while it is being learned');
});
