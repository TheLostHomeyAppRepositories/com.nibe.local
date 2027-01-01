import test from 'node:test';
import assert from 'node:assert/strict';
import {decisionSnapshot} from '../lib/autopilot/hotwater-snapshot';
import {localClock} from '../lib/autopilot/hotwater-learner';
import {chargeDecision, hotwaterShadowStep, ShadowStepInput} from '../lib/autopilot/hotwater-plan';
import {MINUTE} from '../dev/lib/hotwater-draw';
import {episodes, timingAudit, reservation, Tick} from '../dev/hw-timing';
import {runLedger, explainRun} from '../dev/hw-run-ledger';

function cycle(offset = 0, duration = 40, delay = 0): Tick[] {
    return Array.from({length: duration + delay + 2}, (_, i) => {
        const more = i > 0 && i <= duration + delay;
        return {at: (i + offset) * MINUTE, more: Number(more), prio: more && i > delay ? 20 : 30,
            bt6: Math.min(50, 50 - (duration + delay + 1 - Math.max(i, delay)) / 2), bt7: 46, stop62: 50};
    });
}

test('time spent waiting for priority is separate from target and compressor time', () => {
    const rows = cycle(0, 40, 169);
    const [run] = episodes(rows);
    assert.deepEqual(run.flags, []);
    assert.equal(run.delayMinutes, 169);
    assert.equal(run.priorityMinutes, 40);
    assert.equal(run.reached, run.end);
    rows[180].prio = 30;
    const [paused] = episodes(rows);
    assert.equal(paused.switches.length, 2);
    assert.equal(paused.stops.length, 2);
    assert.equal(paused.priorityMinutes, null);
    assert.ok(paused.flags.includes('priority interrupted'));
});

test('missing start, changed target, restart, pause, abort and missing end cannot teach ordinary duration', () => {
    const flags = (rows: Tick[]) => {
        const r = timingAudit(rows);
        assert.equal(r.checkpoints[0].eligible, 0);
        return r.runs[0].flags;
    };
    assert.ok(flags(cycle().slice(1)).includes('unknown onset'));
    assert.ok(flags(cycle().slice(0, -1)).includes('unknown end'));
    const aborted = cycle();
    aborted[41].bt6 = 42;
    assert.ok(flags(aborted).includes('original stop unconfirmed'));
    const extended = cycle();
    extended[32].stop62 = 54;
    assert.ok(flags(extended).includes('target changed'));
    const gap = cycle();
    gap.splice(22, 1);
    assert.ok(flags(gap).includes('gap'));
    const reboot = cycle().map((t, i) => ({...t, seq: i % 20}));
    assert.ok(flags(reboot).includes('restart'));
    const maintenance = cycle().map(t => ({...t, stop62: 60}));
    assert.ok(flags(maintenance).includes('outside ordinary range'));
    assert.throws(() => episodes(cycle().reverse()), /strictly increasing/);
});

test('forecasts and overrun margins only learn from earlier completed episodes', () => {
    const past = Array.from({length: 17}, (_, i) => cycle(i * 100, 25 + i)).flat();
    const next = cycle(1700);
    const first = (rows: Tick[]) => timingAudit([...past, ...rows]).checkpoints[0];
    const start = first(next.slice(0, 2));
    assert.equal(start.eligible, 17);
    assert.equal(start.probes.count, 9);
    assert.equal(start.buffered.count, 1);
    const f = start.forecasts[start.forecasts.length - 1];
    assert.equal(f.remaining, null);
    assert.equal(f.samples, 17);
    assert.ok(f.predicted > 30 && f.predicted < 45 && f.buffer != null);
    assert.deepEqual(first(next).forecasts.slice(-1), [{...f, remaining: 40}]);
    next[10].stop62 = 51;
    const changed = timingAudit([...past, ...next]);
    assert.deepEqual(changed.checkpoints[0].forecasts.slice(-1), [f]);
    assert.equal(changed.checkpoints[1].forecasts.some(p => p.on === f.on), false);
    assert.equal(changed.checkpoints[3].eligible, 0);
});

const iso = (at: number) => new Date(at).toISOString();
const poll = (seq: number, at: number, charging: boolean, bt6 = 45) => ({
    topic: 'hw.probes', seq, t: iso(at), data: {at, bt6, bt7: 48, charging},
});
const request = (seq: number, at: number) => ({
    topic: 'hw.charge', seq, t: iso(at), data: {at: 0, by: 'autopilot', reason: 'reserve',
        phase: 'requested', targetC: 49, minutes: 45},
});

test('log times, the stop read back, switch, readiness proxy, and end are independent observations', () => {
    const ledger = runLedger([poll(1, 0, false), request(2, 30000), poll(3, 31000, false),
        poll(4, 50000, true), {topic: 'hw.tank', seq: 5, t: iso(55000), data: {t: iso(54000), more: 1, stop62: 49}},
        poll(6, 110000, true), poll(7, 170000, true), poll(8, 200000, false, 49)]);
    const [entry] = ledger.entries;
    assert.equal(entry.request?.plannedAt, 0);
    assert.equal(entry.request?.loggedAt, 30000);
    assert.equal(entry.switchBy, 50000);
    assert.equal(entry.confirmedAboveMix, 170000);
    assert.equal(entry.reachedTarget, 200000);
    assert.equal(entry.endBy, 200000);
    assert.deepEqual(entry.stopReadings, [{at: 54000, stopC: 49}]);
    assert.equal(ledger.comparisons[0].result, 'unverified decision');
    assert.match(explainRun(entry, 'UTC'), /Request logged at 00:00:30/);
});

test('restarts and missing records never join a request to a later completion', () => {
    for (const [seq, status] of [[1, 'restart'], [5, 'gap']] as const) {
        const r = runLedger([poll(1, 0, false), request(2, 1000), poll(3, 2000, true),
            poll(seq, 3000, true), poll(seq + 1, 4000, false, 51)]);
        assert.equal(r.entries[0].status, status);
        assert.equal(r.entries[0].endBy, undefined);
        assert.equal(r.entries[1].request, undefined);
        assert.equal(r.entries[1].switchBy, undefined);
        assert.match(explainRun(r.entries[0], 'UTC'), /Completion is unknown/);
    }
    const gap = runLedger([poll(1, 0, false), request(2, 1000), poll(3, 100000, true)]);
    assert.equal(gap.entries[0].status, 'gap');
});

test('an observation or a simulated event cannot claim a start, and a later request supersedes one still waiting', () => {
    const simulated = request(2, 1000);
    simulated.data.phase = 'simulated';
    const observed = request(3, 2000);
    observed.data.phase = 'observed';
    observed.data.by = 'pump';
    const r = runLedger([poll(1, 0, false), simulated, observed,
        request(4, 3000), request(5, 4000), poll(6, 5000, true), request(7, 6000)]);
    assert.deepEqual([r.simulated, r.pumpNotices], [1, 1]);
    assert.deepEqual(r.entries.map(e => e.status), ['superseded', 'heating', 'already running']);
    assert.equal(r.entries[1].switchBy, 5000);
    assert.equal(runLedger([request(1, 0)]).entries[0].status, 'unknown baseline');
});

test('reserve wall-clock quarters, counting only definite misses or unused quarters across a polling gap', () => {
    const t = (m: number) => m * MINUTE;
    assert.deepEqual(reservation(t(2), 13, t(29), t(30)), {uncovered: 1, excess: 0, ambiguous: false});
    assert.deepEqual(reservation(t(2), 14, t(29), t(30)), {uncovered: 0, excess: 0, ambiguous: false});
    assert.deepEqual(reservation(t(2), 28, t(29.5), t(30.5)), {uncovered: 0, excess: 0, ambiguous: true});
    assert.deepEqual(reservation(t(2), 43, t(29.5), t(30.5)), {uncovered: 0, excess: 0, ambiguous: true});
    assert.deepEqual(reservation(t(2), 44, t(29.5), t(30.5)), {uncovered: 0, excess: 1, ambiguous: true});
    assert.deepEqual(reservation(t(15), 0, t(15), t(16)), {uncovered: 0, excess: 0, ambiguous: false});
});

test('only an unambiguous reproducible request in the same process segment can match a decision', () => {
    const hours = new Array(24).fill(0.3);
    const input: ShadowStepInput = {slot: 0, clock: localClock('UTC'), reserveLitres: 40,
        now: {litres: 0, top: 30, charge: 8}, tank: {litres: 175, inletC: 8},
        model: {days: 20, away: [], loss: {base: 0.04, perKwh: 0, samples: 40},
            charge: {heatPerHour: 6, cop: 2.9, copPerK: 0, atTop: 48, samples: 30},
            profiles: {any: {days: 20, hours, p80: hours, daily: 7.2, dailyP80: 7.2}}},
        prices: new Map(Array.from({length: 40}, (_, i) => [i, {price: 2}]))};
    const d = chargeDecision(input);
    assert.ok(!('skip' in d));
    const data = JSON.parse(JSON.stringify(decisionSnapshot(input, hotwaterShadowStep(input), 'UTC')));
    const planned = {topic: 'hw.decision', seq: 1, t: iso(0), data};
    const command = {topic: 'hw.charge', seq: 2, t: iso(500), data: {...d.event, phase: 'requested'}};
    assert.equal(runLedger([planned, command]).comparisons[0].result, 'matched request');
    assert.equal(runLedger([planned, {...command, seq: 4}]).comparisons[0].result, 'disconnected');
    assert.equal(runLedger([planned, command, {...command, seq: 3}]).comparisons[0].result, 'ambiguous requests');
    assert.equal(runLedger([planned]).comparisons[0].result, 'no request observed');
    const changed = {...command, data: {...command.data, targetC: d.event.targetC! + 1}};
    assert.equal(runLedger([planned, changed]).comparisons[0].result, 'different stop');
    data.available[0][0] = null;
    assert.equal(runLedger([planned, command]).comparisons[0].result, 'unverified decision');
});
