import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DiagnosticCapture} from '../lib/diagnostic-capture';
import {fProfile} from '../drivers/nibe_f/profile';
import {toNumericValue} from '../lib/registers';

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
    // 1037 is the one deliberate overlap: the table's own register is watched, never a copy.
    const shared = sweep.registers.filter((r) => tableNames.has(r.name));
    assert.deepEqual(shared.map((r) => r.address), [1037]);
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
