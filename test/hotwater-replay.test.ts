import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localClock} from '../lib/autopilot/hotwater-learner';
import {hotwaterShadowStep, ShadowStepInput, ShadowEntry} from '../lib/autopilot/hotwater-plan';
import {decisionSnapshot} from '../lib/autopilot/hotwater-snapshot';
import {slotOf, SLOT_MS} from '../lib/autopilot/prices';
import {restoreSnapshot, replayDecision, auditCoast, uniqueSlots, waitConflicts} from '../dev/hw-replay';

const zone = 'Europe/Stockholm';
const slot = slotOf(Date.UTC(2026, 11, 17, 20));
const hours = Array.from({length: 24}, (_, h) => h === 21 ? 3 : 0.1);
function capture(count = 40) {
    const input: ShadowStepInput = {
        slot, clock: localClock(zone), now: {litres: 80, top: 45, charge: 38}, tank: {litres: 175, inletC: 8},
        model: {days: 20, away: ['2026-12-01'], loss: {base: 0.03, perKwh: 0.01, samples: 50},
            charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50},
            profiles: {any: {days: 20, hours, p80: hours, daily: 5.3, dailyP80: 5.3}}},
        prices: new Map(Array.from({length: count}, (_, i) => [slot + i, {price: i % 4, spot: -0.1}])),
        surplus: new Map([[slot, 0]]), preheat: new Set([slot + 2]), dueAt: (slot + 1) * SLOT_MS,
        dayType: 'working', dayTypeOf: ms => ms < (slot + 12) * SLOT_MS ? 'working' : 'free',
    };
    input.prices.set(slot + count + 1, {price: -100});
    return JSON.parse(JSON.stringify(decisionSnapshot(input, hotwaterShadowStep(input), zone)));
}

test('replay uses the contiguous, as-known horizon including zero prices and a calendar change', () => {
    const s = capture();
    assert.ok(s.observed.action);
    assert.equal(s.forecast.away, undefined);
    const input = restoreSnapshot(s);
    assert.equal(input.prices.size, 40);
    assert.equal(input.prices.get(slot)?.price, 0);
    assert.equal(input.surplus?.get(slot), 0);
    assert.equal(input.dayTypeOf?.((slot + 12) * SLOT_MS), 'free');
    assert.ok(input.preheat?.has(slot + 2));
    assert.ok(replayDecision(s).match);
    const before = replayDecision(s).actual;
    s.observed.cost = -999;
    s.meters = {house: 1e6};
    assert.deepEqual(replayDecision(s).actual, before);
    assert.equal(replayDecision(s).match, false);
});

test('missing prices reproduce a skip and bad snapshots fail closed', () => {
    const s = capture(0);
    assert.ok(s.observed.skip && replayDecision(s).match);
    assert.throws(() => restoreSnapshot({...s, schema: 2}));
    assert.throws(() => restoreSnapshot({...s, available: [[null, null, null, null]]}));
});

test('a short charge, missing quarter, missing counter or conflicting duplicate invalidates a coast window', () => {
    const rows: ShadowEntry[] = Array.from({length: 5}, (_, i) => ({slot: slot + i,
        at: new Date((slot + i) * SLOT_MS).toISOString(), action: 'wait', cost: 0, shortfall: 0, horizon: 12,
        litres: 100, coast: [80], produced: 500, charging: false}));
    assert.equal(auditCoast(rows, zone, 1).bias, -20);
    assert.equal(auditCoast(rows.slice(1), zone, 1).scored, 0);
    assert.equal(uniqueSlots([...rows, rows[1]]).duplicates, 1);
    const conflict = [...rows, {...rows[1], litres: 10}];
    assert.equal(auditCoast(conflict, zone, 1).scored, 0);
    rows[2].produced = undefined;
    assert.equal(auditCoast(rows, zone, 1).noCounter, 1);
    rows[2].produced = 501;
    assert.equal(auditCoast(rows, zone, 1).changedCounter, 1);
    const due = rows.map(r => ({...r, next: {at: r.at, cost: 1, heat: 2, targetC: 50}}));
    due[2].action = 'rescue';
    assert.deepEqual(waitConflicts(due).map(r => r.quarters), [2, 2]);
});
