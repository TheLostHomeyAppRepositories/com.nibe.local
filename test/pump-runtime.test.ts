import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import path from 'node:path';
import {deviceClass, makeDevice} from '../dev/qualification/homey';
import {sProfile} from '../drivers/nibe_s/profile';
import {PumpConnection, PumpSubscriber, RETRY_DELAYS_MS} from '../lib/connection';
import {pumpRefused} from '../lib/autopilot/live';
import {CommandError, requestedRegister, writeAndConfirm} from '../lib/pump-command';
import {ManualClock} from './fixtures/pump-session';
import {PumpRuntime} from '../lib/pump-runtime';
import {forSelection, PumpObservation} from '../lib/pump-observation';

const outside = sProfile.registerByName['measure_temperature.i1_outside'];
const mode = sProfile.registerByName['hotwater_demand_NIBE.h56_hotwater_demand_mode'];
const boost = sProfile.registerByName['boolean_NIBE.h697_more_hotwater'];
const hours = sProfile.registerByName['hotwater_increase_NIBE.h697_onetimeincrease_hotwater'];
const host = 'recording.invalid';

function fixture(afterWrite?: () => void, beforeRead?: (address: number) => Promise<void>) {
    const clock = new ManualClock();
    const events: Parameters<PumpRuntime['createLink']>[3][] = [];
    const writes: number[][] = [];
    const readings = new Map([[1, 42], [1028, 10], [3804, 20], [2305, 120]]);
    const read = async (address: number, count: number) => {
        if (beforeRead) await beforeRead(address);
        return [readings.get(address) ?? 0, 0].slice(0, count);
    };
    const runtime: PumpRuntime = {
        clock,
        createLink(_host, _transport, _timeout, listener) {
            events.push(listener);
            return {
                connect: listener.connected,
                destroy: listener.closed,
                readInputRegisters: read, readHoldingRegisters: read,
                async writeSingleRegister(address, raw) {
                    writes.push([address, raw]);
                    readings.set(address, raw);
                    afterWrite?.();
                },
                async writeMultipleRegisters() { assert.fail('Unexpected multi-word command'); }
            };
        }
    };
    const observations: PumpObservation[] = [];
    const energy: number[] = [];
    const connection = PumpConnection.get(host, sProfile, sProfile.transport, runtime);
    const subscriber: PumpSubscriber = {
        role: 'main', pumpIdentity: () => 'pump-a',
        pollSeconds: () => 5, wantedRegisters: () => [outside, mode, boost],
        onConnectionUp() {}, onConnectionDown() {}, onRegisterRaw() {},
        onPollComplete: poll => observations.push(poll)
    };
    connection.attach(subscriber);
    connection.attach({...subscriber, role: 'hotwater', onPollComplete: undefined,
        onEnergy: kwh => energy.push(kwh)});
    return {connection, subscriber, clock, observations, events, writes, readings, energy};
}

test('accepted observations retain the original timing, address, priority and values across polls', async t => {
    const {connection, subscriber, clock, observations, readings} = fixture();
    t.after(() => connection.shutdown());
    assert.throws(() => connection.attach({...subscriber, role: 'heating', pumpIdentity: () => 'pump-b'}),
        /different pumps/);
    await clock.step(200);
    const first = observations[0];
    assert.equal(first.pumpId, 'pump-a');
    assert.equal(first.sequence, 1);
    assert.equal(first.priority, 20);
    assert.equal(first.completedAt, clock.now());
    assert.deepEqual(first.sample(outside.name), {address: 1, direction: outside.direction,
        receivedAt: clock.now(), raw: 42});
    assert.ok(Object.isFrozen(first) && Object.isFrozen(first.sample(outside.name)));
    const other = forSelection(first, [{...outside, address: 2}]);
    assert.equal(other.has(outside.name), false);
    assert.equal(other.raw(outside.name), undefined);
    assert.equal(other.sample(outside.name), undefined);
    assert.equal(other.priority, first.priority);
    connection.selectionChanged();
    readings.set(1, 0x8000);
    readings.set(3804, 10);
    await clock.step(4800);
    assert.equal(observations[1].sequence, 2);
    assert.equal(observations[1].configuration, first.configuration + 1);
    assert.equal(observations[1].has(outside.name), false);
    assert.equal(observations[1].priority, 10);
    assert.equal(first.raw(outside.name), 42);
    assert.equal(first.priority, 20);
});

test('replacing a transport retires the first poll, late callbacks and all retry timers', async t => {
    const {connection, clock, events, observations} = fixture();
    t.after(() => connection.shutdown());
    await clock.step(100);
    connection.applyTransport({...sProfile.transport, port: 1502});
    await clock.step(100);
    assert.equal(observations.length, 0);
    events[0].connected();
    events[0].closed();
    await clock.step(100);
    assert.equal(observations.length, 1);
    assert.equal(clock.tasks.size, 1);
    events[1].closed();
    assert.equal(connection.isConnected(), false);
    await clock.step(RETRY_DELAYS_MS[0] + 200);
    assert.equal(events.length, 3);
    assert.equal(observations.length, 2);
    assert.ok(observations[1].generation > observations[0].generation);
    connection.shutdown();
    assert.equal(clock.tasks.size, 0);
});

test('two callers share command order and reject a stale queued request without an SDK or socket', async t => {
    const {connection, clock, writes, observations} = fixture();
    t.after(() => connection.shutdown());
    await clock.step(200);
    const initial = observations[0].raw(mode.name);
    let allowed = true;
    const set = (value: number, valid: () => boolean) => connection.runCommand(async () => {
        const setting = requestedRegister(sProfile, 'hotwater', mode);
        const receipt = await writeAndConfirm(setting, String(value), {
            valid,
            decode: (_register, raw) => raw,
            write: (register, raw, check) => connection.writeRegisterValue(register, raw, check),
            read: register => connection.readRegisterRaw(register, true, 'write'),
            wait: async () => assert.fail('Unexpected retry')
        });
        assert.deepEqual(receipt, {status: 'confirmed', value});
    });
    const first = set(2, () => true);
    const second = set(1, () => allowed);
    allowed = false;
    await first;
    await assert.rejects(second, {status: 'superseded'});
    assert.deepEqual(writes, [[56, 2]]);
    assert.equal(observations[0].raw(mode.name), initial);
    await clock.step(4800);
    assert.equal(observations[1].raw(mode.name), 2);
});

test('energy integration follows monotonic time through forward and backward wall clock steps', async t => {
    const {connection, clock, energy} = fixture();
    t.after(() => connection.shutdown());
    await clock.step(200);
    clock.epoch += 3 * 3600_000;
    await clock.step(4800);
    clock.epoch -= 4 * 3600_000;
    await clock.step(5000);
    assert.equal(energy.length, 3);
    assert.equal(energy[0], 0);
    assert.ok(Math.abs(energy[1] - 1.2 * 4.8 / 3600) < 1e-12);
    assert.ok(Math.abs(energy[2] - 1.2 * 5 / 3600) < 1e-12);
});

test('missing confirmation retries only the read and a mailbox stops at acknowledgement', async () => {
    const operations: string[] = [];
    const access = {
        valid: () => true,
        decode: () => 1,
        write: async () => { operations.push('write'); },
        read: async () => { operations.push('read'); return undefined; },
        wait: async (ms: number) => { operations.push('wait ' + ms); }
    };
    await assert.rejects(writeAndConfirm(mode, '1', access), /did not confirm/);
    assert.deepEqual(operations, ['write', 'read', 'wait 100', 'read', 'wait 100', 'read']);
    operations.length = 0;
    const mailbox = sProfile.registerByName['external_temperature.h5987_bt50'];
    assert.deepEqual(await writeAndConfirm(mailbox, 22, access), {status: 'acknowledged'});
    assert.deepEqual(operations, ['write']);
});

for (const override of [true, false]) {
    test('a priority reset waits for other writes and yields only to a new boost, override=' + override, async t => {
        const {connection, clock, writes, readings, observations} = fixture();
        t.after(() => connection.shutdown());
        readings.set(697, 2);
        await clock.step(200);
        let release!: () => void;
        const blocker = connection.runCommand(() => new Promise<void>(resolve => { release = resolve; }),
            {source: 'flow', address: mode.address, setting: mode.name});
        readings.set(3804, 10);
        await clock.step(4800);
        assert.equal(observations[1].priority, 10);
        const setting = override ? hours : mode;
        const manual = connection.runCommand(() => connection.writeRegisterValue(setting, 2),
            {source: 'tile', address: setting.address, setting: setting.name});
        release();
        await Promise.all([blocker, manual]);
        assert.deepEqual(writes, override ? [[697, 2]] : [[697, 0], [56, 2]]);
        assert.equal(connection.commandPending(), false);
    });
}

test('a lost boost acknowledgement is reconciled across controls before a repeat', async t => {
    let loseAck = true;
    const {connection, clock, writes, readings} = fixture(() => {
        if (loseAck) throw new Error('timeout');
    });
    t.after(() => connection.shutdown());
    await clock.step(200);
    const set = (setting: typeof hours, value: string | boolean) => connection.runCommand(() =>
        writeAndConfirm(setting, value, {
            valid: () => true,
            decode: (_register, raw) => raw,
            write: (register, raw, check) => connection.writeRegisterValue(register, raw, check),
            read: register => connection.readRegisterRaw(register, false, 'write'),
            wait: async () => assert.fail('Unexpected retry')
        }), {source: 'flow', address: setting.address, setting: setting.name});
    await assert.rejects(set(boost, true), {status: 'uncertain'});
    assert.equal(readings.get(697), 2);
    loseAck = false;
    readings.set(697, 0xffff);
    await assert.rejects(set(hours, '2'), {status: 'uncertain'});
    readings.set(697, 2);
    await set(hours, '2');
    assert.deepEqual(writes, [[697, 2]]);
    await set(hours, '3');
    assert.deepEqual(writes, [[697, 2], [697, 3]]);
    loseAck = true;
    await assert.rejects(set(boost, true), {status: 'uncertain'});
    loseAck = false;
    readings.set(697, 0);
    await set(boost, true);
    assert.deepEqual(writes.slice(-2), [[697, 2], [697, 2]]);
    await assert.rejects(connection.writeRegisterValue({...boost, address: 555}, 2), {status: 'rejected'});
});

test('a late read on a retired link cannot occupy or release the replacement wire', async () => {
    const {PumpWire} = await import('../lib/pump-wire');
    const wire = new PumpWire();
    const clock = new ManualClock();
    let closed = 0;
    const events = {connected() {}, closed() { closed++; }, error: assert.fail};
    const order: string[] = [];
    const replies: ((value: number[]) => void)[] = [];
    const runtime: PumpRuntime = {clock, createLink(_host, _transport, _timeout, listener) {
        return {
            connect: listener.connected, destroy: listener.closed,
            readInputRegisters: async address => {
                order.push('read ' + address);
                return new Promise<number[]>(resolve => replies.push(resolve));
            },
            readHoldingRegisters: assert.fail,
            writeSingleRegister: async address => { order.push('write ' + address); },
            writeMultipleRegisters: assert.fail
        };
    }};
    const open = () => wire.open(runtime, host, sProfile.transport, 5000, events);
    const read = (address: number) => wire.read(true, address, 1, 'read', () => {});
    open();
    const stale = assert.rejects(read(1), /changed/);
    const queued = assert.rejects(read(2), /closed/);
    open();
    await Promise.all([stale, queued]);
    assert.equal(closed, 0);
    const first = read(3);
    const second = read(4);
    const write = wire.write(5, 1, () => {});
    replies[0]([1]);
    await tick();
    assert.deepEqual(order, ['read 1', 'read 3']);
    assert.equal(wire.queued, 2);
    replies[1]([3]);
    await write;
    assert.deepEqual(await first, [3]);
    await tick();
    assert.deepEqual(order, ['read 1', 'read 3', 'write 5', 'read 4']);
    replies[2]([4]);
    assert.deepEqual(await second, [4]);
    assert.equal(wire.busy, false);
    wire.disconnect();
    assert.equal(closed, 1);
});

function hotWaterDevice(connection: PumpConnection) {
    return makeDevice(deviceClass(path.resolve(__dirname, '..')), sProfile, connection, 'hotwater');
}

// Use the real Homey action path through the device and command queue. The simulated
// peer retains its register values over a disconnect, even if its reply was lost.
for (const stage of ['queued', 'dispatch', 'ack', 'read', 'retry', 'confirmed'] as const) {
    test('a disconnect at ' + stage + ' cannot replay a timed boost', async t => {
        let armed = false;
        let release!: () => void;
        const {connection, clock, events, writes, readings} = fixture(() => {
            if (armed && stage === 'dispatch') events[0].closed();
        }, async address => {
            if (!armed) return;
            if (stage === 'queued' && address === outside.address)
                await new Promise<void>(resolve => { release = resolve; });
            if (address !== boost.address) return;
            if (stage === 'read') events[0].closed();
            if (stage === 'retry') throw new Error('Temporary missing readback');
        });
        t.after(() => connection.shutdown());
        const d = hotWaterDevice(connection);
        await clock.step(200);
        armed = true;
        const read = d.readRegister.bind(d);
        d.readRegister = (register: typeof boost) => {
            if (armed && stage === 'ack') events[0].closed();
            return read(register);
        };
        const blocking = stage === 'queued' ? connection.readRegisterRaw(outside) : undefined;
        const request = d.writeRegister(boost, true, 'flow');
        if (stage === 'confirmed') {
            await request;
            events[0].closed();
        } else {
            const rejected = assert.rejects(request, {status: stage === 'queued' ? 'rejected' : 'uncertain'});
            if (stage === 'queued' || stage === 'retry') {
                await tick();
                assert.equal(connection.commandPending(), true);
                events[0].closed();
                if (stage === 'queued') release();
                else await clock.step(100);
            }
            await rejected;
        }
        await blocking;
        armed = false;
        assert.equal(connection.isConnected(), false);
        assert.equal(connection.commandPending(), false);
        const expected = stage === 'queued' ? [] : [[697, 2]];
        assert.deepEqual(writes, expected);
        await clock.step(RETRY_DELAYS_MS[0] + 200);
        assert.ok(connection.canWrite());
        assert.deepEqual(writes, expected, 'no replay on reconnect');
        if (stage !== 'confirmed') {
            await d.writeRegister(hours, '2', 'tile');
            assert.deepEqual(writes, [[697, 2]], 'a cross-control retry must not restart the timer');
        }
        assert.equal(readings.get(697), 2);
    });
}

test('reconnect discards the queued tile, Flow and automatic reset and accepts fresh commands', async t => {
    const {connection, clock, events, writes, readings} = fixture();
    t.after(() => connection.shutdown());
    readings.set(697, 2);
    await clock.step(200);
    const d = hotWaterDevice(connection);
    let release!: () => void;
    const pending = connection.runCommand(() => new Promise<void>(resolve => { release = resolve; }));
    const log: string[] = [];
    (connection as any).debug = (line: string) => log.push(line);
    const tile = assert.rejects(d.writeRegister(mode, '2', 'tile'), {status: 'superseded'});
    const flow = assert.rejects(d.writeRegister(mode, '1', 'flow'), {status: 'superseded'});
    readings.set(3804, 10);
    await clock.step(4800);
    assert.ok(log.some(line => line.includes('resetting ')));
    events[0].closed();
    await clock.step(RETRY_DELAYS_MS[0]);
    const premature = assert.rejects(d.writeRegister(mode, '2', 'flow'), /current heat pump data/);
    release();
    await Promise.all([pending, tile, flow, premature]);
    await clock.step(200);
    assert.deepEqual(writes, []);
    assert.ok(log.some(line => line.includes('priority-reset') && line.includes('superseded')));
    await Promise.all([d.writeRegister(mode, '2', 'tile'), d.writeRegister(mode, '1', 'flow')]);
    assert.deepEqual(writes, [[56, 2], [56, 1]]);
    assert.equal(connection.commandPending(), false);
});

test('AP can distinguish a BT1 exception reply from a lost acknowledgement through the queue', async t => {
    let failure: unknown = {response: {body: {code: 3}}};
    const {connection, clock, writes} = fixture(() => { throw failure; });
    t.after(() => connection.shutdown());
    await clock.step(200);
    const bt1 = sProfile.registerByName['external_temperature.h5217_bt1'];
    const send = () => connection.runCommand(() => connection.writeRegisterValue(bt1, 45));
    await assert.rejects(send(), e => e instanceof CommandError && e.status === 'rejected'
        && e.code === 3 && pumpRefused(e));
    failure = Object.assign(new Error('timeout'), {code: 'ETIMEDOUT'});
    await assert.rejects(send(), e => e instanceof CommandError && e.status === 'uncertain'
        && !pumpRefused(e));
    assert.deepEqual(writes, [[5217, 45], [5217, 45]]);
});
