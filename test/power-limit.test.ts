import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as tick} from 'node:timers/promises';
import path from 'node:path';
import {deviceClass, makeDevice} from '../dev/qualification/homey';
import {sProfile} from '../drivers/nibe_s/profile';
import {fProfile} from '../drivers/nibe_f/profile';
import {PumpConnection} from '../lib/connection';
import {PumpRuntime} from '../lib/pump-runtime';
import {allRoles, registersForRole} from '../lib/roles';
import {encodeRegisterValue, isPollable} from '../lib/registers';
import {ManualClock} from './fixtures/pump-session';

const DeviceClass = deviceClass(path.resolve(__dirname, '..'));
const FUNCTION = 2740, ACTIVE = 2741, LIMIT = 6007;
let hosts = 0;

// A pump as measured: 6007 answers only while the function is selected, and only on a connection
// opened after it was. `offers: false` is software that ignores the function's code.
function pump(t: any, {code = 0, active = 0, limit = 42, offers = true, answers = true, lost = 0} = {}) {
    const clock = new ManualClock();
    const registers = new Map([[FUNCTION, code], [ACTIVE, active], [LIMIT, limit], [1028, 10], [3804, 10], [2305, 120]]);
    const writes: number[][] = [];
    let links = 0;
    const refuse = () => Promise.reject(Object.assign(new Error('Modbus exception'), {
        response: {_body: {_code: 2}}, err: 'ModbusException'}));
    const runtime: PumpRuntime = {clock, createLink(_host, _transport, _timeout, listener) {
        links++;
        const selected = registers.get(FUNCTION) === 66;
        const read = async (address: number, count: number) => {
            if (address === FUNCTION && lost-- > 0) return Promise.reject(new Error('timeout'));
            if ([FUNCTION, ACTIVE].includes(address) && !answers) return refuse();
            if (address === LIMIT && !(selected && registers.get(FUNCTION) === 66)) return refuse();
            return [registers.get(address) ?? 0, 0].slice(0, count);
        };
        return {connect: listener.connected, destroy: listener.closed, readInputRegisters: read, readHoldingRegisters: read,
            async writeSingleRegister(address, raw) {
                writes.push([address, raw]);
                if (address === FUNCTION && raw === 66 && !offers) return;
                registers.set(address, raw);
            },
            async writeMultipleRegisters() { assert.fail('Unexpected multi-word write'); }};
    }};
    const connection = PumpConnection.get(`power${++hosts}.invalid`, sProfile, sProfile.transport, runtime);
    const device = makeDevice(DeviceClass, sProfile, connection, 'main') as any;
    const lines: string[] = [];
    const logs = new Map<string, {options: any; entries: any[]}>();
    const english = JSON.parse(readFileSync('locales/en.json', 'utf8'));
    Object.assign(device, {
        log: (...words: any[]) => lines.push(words.join(' ')), debug() {}, getData: () => ({id: 'pump#main'}), getName: () => 'Main',
        getSettings: () => ({address: `power${hosts}.invalid`}), driver: {getDevices: () => [device]},
        homey: {...device.homey, __: (key: string) => key.split('.').reduce((o: any, k) => o?.[k], english) ?? key,
            insights: {
                getLog: async (id: string) => logs.get(id) ? handle(id) : Promise.reject(new Error('Not found')),
                createLog: async (id: string, options: any) => {
                    // As the real Homey answers.
                    if (options.type !== 'number') throw new Error(`Invalid Log Type: ${options.type}. Expected: number`);
                    logs.set(id, {options, entries: []});
                    return handle(id);
                },
                deleteLog: async (log: any) => { logs.delete(log.id); }
            }}
    });
    const handle = (id: string) => ({id, createEntry: async (value: any) => { logs.get(id)!.entries.push(value); }});
    device.startPowerLimit();
    device.powerLimit.now = () => clock.elapsed();
    connection.attach({role: 'main', pollSeconds: () => 5, wantedRegisters: () => [], onRegisterRaw() {}, onConnectionDown() {},
        onConnectionUp: () => device.powerLimit.connected(),
        onPollComplete: () => { device.powerLimit.poll().catch(() => {}); }} as any);
    t.after(() => connection.shutdown());
    // Time moves only when a test moves it; work that waits for a poll needs both.
    const until = async (job: Promise<any>) => {
        let done = false;
        const settled = job.then(value => ({value}), error => ({error})).finally(() => { done = true; });
        for (let i = 0; !done && i < 200; i++) { await clock.step(500); await tick(); }
        const result: any = await settled;
        if ('error' in result) throw result.error;
        return result.value;
    };
    const settle = async (ms = 0) => { await clock.step(ms); for (let i = 0; i < 30; i++) await tick(); };
    const set = (name: string, value: any) => until(device.writeRegister(sProfile.registerByName[name], value, 'flow'));
    const said = (start: string) => lines.filter(line => line.startsWith(start));
    return {clock, registers, writes, device, lines, logs, until, settle, set, said, links: () => links};
}

test('the registers belong to their own cards on Main: no capability, no polling, no model without them', () => {
    const cards = new Map(sProfile.compose.actions.map((a: any) => [a.id, a]));
    for (const [name, card] of [['power_limit.h2741_active', '.onoff'], ['power_limit.h6007_limit', '.set']]) {
        const register = sProfile.registerByName[name];
        assert.equal((cards.get(name + card) as any).$filter, 'capabilities=measure_enum_NIBE.i1028_priority');
        assert.ok(!isPollable(register));
        for (const role of allRoles)
            assert.ok(!registersForRole(sProfile, role, null).some(r => r.name === name));
    }
    assert.equal(fProfile.powerLimit, undefined);
});

test('a limit is rounded down to 100 W, never up, and refused below 1,100 W', () => {
    const limit = sProfile.registerByName['power_limit.h6007_limit'];
    for (const [watts, raw] of [[1100, 11], [1450, 14], [1499.9, 14], [2900, 29], [5700, 57], [100000, 1000]])
        assert.equal(encodeRegisterValue(limit, watts), raw);
    for (let raw = 11; raw <= 1000; raw++) assert.equal(encodeRegisterValue(limit, raw * 100), raw);
    assert.throws(() => encodeRegisterValue(limit, 1000), /between 1100 and 100000/);
});

test('setting it up selects the function with the limit off, reconnects and reads the limit', async t => {
    const p = pump(t, {active: 1});
    await p.settle(300);
    assert.deepEqual(p.said('Power limit'), ['Power limit: not set up. AUX from Modbus is not used.']);
    const status = await p.until(p.device.setUpPowerLimit(true));
    assert.deepEqual(status, {setUp: true, on: false, watts: 4200});
    assert.deepEqual(p.writes, [[ACTIVE, 0], [FUNCTION, 66]], 'a switch left on must not start a limit');
    assert.equal(p.links(), 2);
    await p.settle(60_000);
    assert.equal(p.links(), 2, 'one reconnect is enough');
});

test('the two cards set the limit and turn it on and off, and the log says who did', async t => {
    const p = pump(t, {code: 66});
    await p.settle(300);
    assert.deepEqual(p.said('Power limit'), ['Power limit: off, limit 4.2 kW.'], 'a restart reads and changes nothing');
    assert.deepEqual(p.writes, []);
    await p.set('power_limit.h6007_limit', 1450);
    await p.set('power_limit.h2741_active', true);
    await p.settle();
    assert.deepEqual(p.writes, [[LIMIT, 14], [ACTIVE, 1]]);
    assert.deepEqual(p.said('Power limit').slice(1),
        ['Power limit: changed from 4.2 kW to 1.4 kW from Homey.', 'Power limit: turned on at 1.4 kW from Homey.']);
    p.registers.set(ACTIVE, 0);
    await p.settle(70_000);
    assert.equal(p.said('Power limit').at(-1), 'Power limit: turned off at 1.4 kW, not from Homey.');
});

test('one Insights log holds the limit in force, 0 while it is off, and goes with the device', async t => {
    const p = pump(t, {code: 66, active: 1, limit: 14});
    await p.settle(300);
    assert.equal(p.logs.size, 1);
    const [[id, log]] = [...p.logs];
    assert.match(id, /^[a-z0-9]+$/);
    assert.deepEqual(log.options, {title: 'Power limit', type: 'number', units: 'W', decimals: 0});
    await p.settle(65_000);
    assert.ok(log.entries.length >= 2 && log.entries.every(v => v === 1400));
    await p.set('power_limit.h2741_active', false);
    await p.settle();
    assert.equal(log.entries.at(-1), 0);
    await p.set('power_limit.h6007_limit', 2000);
    await p.settle();
    assert.equal(log.entries.at(-1), 0, 'a limit set while off is not in force');
    await p.set('power_limit.h2741_active', true);
    await p.settle();
    assert.equal(log.entries.at(-1), 2000);
    await p.until(p.device.setUpPowerLimit(false));
    await p.settle();
    assert.equal(log.entries.at(-1), 0, 'no longer set from Homey');
    await p.device.deletePowerLimitLog();
    assert.equal(p.logs.size, 0);
});

test('a pump that is not set up is never written to and leaves no Insights logs', async t => {
    const p = pump(t);
    await p.settle(300);
    await assert.rejects(p.set('power_limit.h2741_active', true), /^CommandError: Open Repair on the Main device and select Power limit under Energy/);
    await assert.rejects(p.set('power_limit.h6007_limit', 2000), /Open Repair/);
    assert.deepEqual(p.writes, []);
    assert.equal(p.logs.size, 0);
});

test('another function on the AUX input is left alone', async t => {
    const p = pump(t, {code: 12, active: 1});
    await p.settle(300);
    await assert.rejects(p.until(p.device.setUpPowerLimit(true)), /used for another function/);
    await assert.rejects(p.set('power_limit.h2741_active', false), /Open Repair/);
    assert.deepEqual(p.writes, []);
    assert.equal((await p.until(p.device.powerLimitStatus())).reason, 'other_function');
});

test('software without the function is told apart and left as it was', async t => {
    const old = pump(t, {offers: false});
    await old.settle(300);
    await assert.rejects(old.until(old.device.setUpPowerLimit(true)), /doesn’t offer a power limit/);
    assert.equal(old.registers.get(FUNCTION), 0);
    const none = pump(t, {answers: false});
    await none.settle(300);
    assert.deepEqual(await none.until(none.device.powerLimitStatus()), {setUp: false, reason: 'not_offered'});
    await assert.rejects(none.until(none.device.setUpPowerLimit(true)), /doesn’t offer/);
    assert.deepEqual(none.writes, []);
});

test('no longer setting it from Homey turns the limit off before the function is released', async t => {
    const p = pump(t, {code: 66, active: 1, limit: 14});
    await p.settle(300);
    assert.deepEqual(await p.until(p.device.setUpPowerLimit(false)), {setUp: false, reason: 'not_used', code: 0});
    assert.deepEqual(p.writes, [[ACTIVE, 0], [FUNCTION, 0]]);
});

test('a function selected on the pump itself is noticed, with one reconnect to read the limit', async t => {
    const p = pump(t);
    await p.settle(300);
    p.registers.set(FUNCTION, 66);
    await p.settle(11 * 60_000);
    await p.settle(70_000);
    assert.equal(p.links(), 2);
    assert.deepEqual(p.said('Power limit').slice(1), ['Power limit: off, limit unknown.', 'Power limit: the limit is 4.2 kW.']);
});

test('one lost reply after a start is not taken for a pump without the function', async t => {
    const p = pump(t, {code: 66, lost: 1});
    await p.settle(300);
    assert.deepEqual(p.said('Power limit'), ['Power limit: off, limit 4.2 kW.']);
});
