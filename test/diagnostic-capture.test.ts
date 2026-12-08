import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DiagnosticCapture} from '../lib/diagnostic-capture';
import {fProfile} from '../drivers/nibe_f/profile';
import {Dir, toNumericValue} from '../lib/registers';

const r = fProfile.registers.find((r) => r.address === 43141)!;
const sample = (now: number, words = [57], error?: string) => ({receivedAt: new Date(now).toISOString(),
    address: 3140, functionCode: 3 as const, count: 1, words, error, durationMs: 10, queueMs: 0});

test('F compressor units are 10 watts per raw unit for both inputs', () => {
    for (const address of [43141, 43375])
        assert.equal(toNumericValue(fProfile.registers.find((r) => r.address === address)!, 57), 570);
});

test('sweep deduplicates addresses, excludes commands, records two passes then stops', () => {
    const logs: string[] = [];
    const c = new DiagnosticCapture({registers: [r, {...r, name: 'duplicate'}, {...r, address: 60000, writeOnly: true}], watch: []}, (s) => logs.push(s), 0);
    for (let i = 0; i < 2; i++) {
        const job = c.next(100)!;
        assert.equal(job.pass, i + 1);
        c.complete(job, sample(110), 110);
    }
    assert.equal(c.next(200), undefined);
    assert.ok(logs.some((l) => l.includes('sweeps complete')));
    assert.ok(logs.some((l) => l.includes('decoded=570')));
    c.stop('debug disabled');
    assert.equal(c.next(300), undefined);
});

test('watch capture throttles repeated reads but preserves errors and successful delta baseline', () => {
    const logs: string[] = [];
    const c = new DiagnosticCapture({registers: [], watch: [r]}, (s) => logs.push(s), 0);
    c.observe(r, sample(0), 0);
    c.observe(r, sample(1000), 1000);
    assert.equal(logs.filter((l) => l.startsWith('Diagnostic watch sample')).length, 1);
    c.observe(r, sample(60_000, [], 'timeout'), 60_000);
    c.observe(r, sample(120_000, [60]), 120_000);
    assert.ok(logs.some((l) => l.includes('error=timeout') && l.includes('decoded=unavailable')));
    assert.ok(logs.some((l) => l.includes('delta=30')));
    assert.equal(c.next(2 * 3600_000), undefined);
    c.observe(r, sample(2 * 3600_000), 2 * 3600_000);
    assert.ok(logs.at(-1)!.includes('two-hour limit'));
});

test('reconnect cannot label an old reply as a new sweep observation', () => {
    const logs: string[] = [];
    const c = new DiagnosticCapture({registers: [r], watch: []}, (s) => logs.push(s), 0);
    c.complete(c.next(1000)!, sample(999), 1001);
    assert.ok(logs.at(-1)!.includes('no new reply'));
    assert.ok(!logs.some((l) => l.includes('decoded=')));
});

test('all eight production candidates are diagnostic inputs without selecting new COP sources', () => {
    for (const address of [42437, 42439, 42445, 42447, 44298, 44300, 44306, 44308])
        assert.ok(fProfile.diagnosticSweep!.watch.some((r) => r.address === address && r.size === 32 && r.scale === 10));
    assert.equal(fProfile.role.producedRegisterForRole.hotwater, 'meter_kwh_NIBE.h42437_hotwater_produced');
});

test('retained capture keeps bounded first/last evidence, failures and decreases after the capture ends', () => {
    const logs: string[] = [];
    const retained: any[] = [];
    const c = new DiagnosticCapture({registers: [r], watch: [r]}, (s) => logs.push(s), 0,
        (summary) => retained.push(summary));
    c.observe(r, sample(0, [57]), 0);
    c.observe(r, sample(60_000, [], 'timeout'), 60_000);
    c.observe(r, sample(120_000, [60]), 120_000);
    c.observe(r, sample(180_000, [50]), 180_000);
    c.report(300_000);
    const entry = retained[0].registers[0];
    assert.equal(entry.first.value, 570);
    assert.equal(entry.last.value, 500);
    assert.equal(entry.min, 500);
    assert.equal(entry.max, 600);
    assert.equal(entry.errors, 1);
    assert.equal(entry.decreases, 1);
    assert.equal(entry.lastError, 'timeout');
    c.stop('debug disabled');
    assert.equal(retained.at(-1).stopped, true);
    assert.equal(c.snapshot().registers.length, 1);
    c.report(Date.now() + 300_000);
    assert.ok(logs.at(-1)!.includes('"first"'));
    assert.equal(retained.at(-1).registers[0].last.at, sample(180_000).receivedAt);
    retained[0].registers[0].first.value = 99;
    assert.equal(c.snapshot().registers[0].first!.value, 570, 'retained snapshots are independent');
});

test('S humidity and ERS candidates stay diagnostic: no capability, no Flow, never in the table', async () => {
    const {sProfile} = await import('../drivers/nibe_s/profile');
    const {capabilities} = await import('../drivers/nibe_s/driver.compose.json');
    const sweep = sProfile.diagnosticSweep!;
    const names = sweep.registers.map((r) => r.name);
    assert.equal(new Set(names).size, names.length, 'candidate names are unique');
    const tableNames = new Set(sProfile.registers.map((r) => r.name));
    const tableAt = new Set(sProfile.registers.map((r) => `${r.direction}:${r.address}`));
    // The deliberate overlaps are the table's own registers, never a copy: the wireless slots
    // (opt-in, so often unpolled), 104 and 1037 (watched).
    const shared = sweep.registers.filter((r) => tableNames.has(r.name));
    assert.deepEqual(shared.map((r) => r.address), [2800, 2802, 2804, 2806, 2808, 2810, 2812, 2814, 104, 1037]);
    for (const r of sweep.registers.filter((r) => !shared.includes(r))) {
        assert.ok(!tableAt.has(`${r.direction}:${r.address}`), `${r.name} does not duplicate a table address`);
        assert.ok(r.internal && r.noAction, `${r.name} is internal and not writable`);
        assert.ok(!(capabilities as string[]).includes(r.name), `${r.name} is not a capability`);
        assert.ok(!r.size, `${r.name} reads one word`);
    }
    for (const r of sweep.watch)
        assert.ok(names.includes(r.name), `watched ${r.name} is also swept`);
    // What the owner asked for: BT22/BT23, the humidity setpoint, every per-mode fan speed.
    const swept = new Set(sweep.registers.map((r) => r.address));
    for (const address of [42, 107, 997, 998, 1021, 1022, 1023, 1024, 1025, 1038, 1039, 1040, 1041, 1042])
        assert.ok(swept.has(address), `${address} is swept`);
    // The HTS humidity slots follow the wireless temperature slots at +330 (S1156 CSV).
    assert.deepEqual(sweep.registers.filter((r) => r.name.includes('humidity_slot')).map((r) => r.address),
        [3130, 3132, 3134, 3136]);
});

test('S humidity candidate decodes one word at scale 10 in the capture log', async () => {
    const {sProfile} = await import('../drivers/nibe_s/profile');
    const slot = sProfile.diagnosticSweep!.registers.find((r) => r.address === 3130)!;
    const logs: string[] = [];
    const c = new DiagnosticCapture({registers: [slot], watch: []}, (s) => logs.push(s), 0);
    c.complete(c.next(100)!, sample(110, [523]), 110);
    assert.ok(logs.some((l) => l.startsWith('Diagnostic sweep 1/2 NIBE=3130') && l.includes('decoded=52.3')));
});

test('hunt reads each register once after the sweeps, logs only hits and watches the first ones', () => {
    const logs: string[] = [];
    const at = (address: number) => ({...r, address, name: `hunt_${address}`, size: undefined, scale: 10});
    const hunt = [at(1), at(2), at(3), at(4)];
    const c = new DiagnosticCapture({registers: [r], watch: [], hunt: {registers: hunt, min: 35, max: 50, maxWatch: 1}},
        (s) => logs.push(s), 0);
    const kinds: string[] = [];
    // Raw 400 decodes to 40.0 (hit, watched); 41 is a hit only as raw (not watched, cap 1);
    // 900 is outside; the last register answers an exception.
    const replies: Record<number, [number[], string?]> = {
        [r.address]: [[57]], 1: [[400]], 2: [[41]], 3: [[900]], 4: [[], 'Modbus exception 2']};
    for (let job = c.next(100); job; job = c.next(100)) {
        kinds.push(job.kind);
        const [words, error] = replies[job.register.address];
        c.complete(job, sample(110, words, error), 110);
    }
    // A hit is read again at once as a watch, between the remaining hunt reads.
    assert.deepEqual(kinds, ['sweep', 'sweep', 'hunt', 'hunt', 'watch', 'hunt', 'hunt']);
    assert.equal(logs.filter((l) => l.startsWith('Diagnostic hunt hit, now watched NIBE=1')).length, 1);
    assert.equal(logs.filter((l) => l.startsWith('Diagnostic hunt hit NIBE=2')).length, 1);
    assert.ok(!logs.some((l) => l.includes('NIBE=3 ') || l.includes('NIBE=4 ')), 'misses and errors are not logged');
    assert.ok(logs.at(-1)!.startsWith('Diagnostic hunt complete: 4 read, 1 without a value, 2 hit(s)'));
    assert.deepEqual(c.snapshot().hunt, {read: 4, expected: 4, errors: 1,
        hits: [{address: 1, raw: 400, value: 40}, {address: 2, raw: 41, value: 4.1}]});
    // The watched hit is read again about once a minute; the unwatched one is not.
    const job = c.next(60_100)!;
    assert.equal(job.kind, 'watch');
    assert.equal(job.register.address, 1);
    assert.equal(c.next(60_100), undefined);
});

test('S hunt covers the unnamed room-unit candidates and never repeats a table or sweep address', async () => {
    const {sProfile} = await import('../drivers/nibe_s/profile');
    const {capabilities} = await import('../drivers/nibe_s/driver.compose.json');
    const sweep = sProfile.diagnosticSweep!;
    const hunt = sweep.hunt!.registers;
    const taken = new Set([...sProfile.registers, ...sweep.registers]
        .filter((r) => r.direction === Dir.In).map((r) => r.address));
    assert.equal(new Set(hunt.map((r) => r.address)).size, hunt.length);
    for (const r of hunt) {
        assert.ok(!taken.has(r.address), `${r.address} is already read elsewhere`);
        assert.ok(r.direction === Dir.In && r.internal && r.noAction && !r.size && r.scale === 10);
        assert.ok(!(capabilities as string[]).includes(r.name));
    }
    const addresses = new Set(hunt.map((r) => r.address));
    for (const address of [21, 3120, 3138, 3160, 2410])
        assert.ok(addresses.has(address), `${address} is searched`);
    for (const address of [323, 2399, 2400, 3131])
        assert.ok(sweep.registers.some((r) => r.address === address), `${address} is a named candidate`);
});
