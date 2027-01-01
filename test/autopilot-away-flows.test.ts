import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AWAY_LIMITS, planLive} from '../lib/autopilot/live';
import {steadyState} from '../lib/autopilot/planner';
import {SLOT_MS} from '../lib/autopilot/prices';
import {awayEnded, localDateTime, readAwayUntil} from '../lib/autopilot/away';
import {PeriodWatch, periodDue, pricePeriods, startedTrigger, statusIs} from '../lib/autopilot/heating-flows';
import {heatingStatus} from '../lib/autopilot/heating-status';
import {FeedSnapshot} from '../lib/autopilot/live';
import {RADIATOR_HOUSE} from './autopilot-house-sim';

// ---- Warm-up before Away ends ----
// (the warm-up itself: autopilot-return-warmup.test.ts)

const TE = 2;
const AWAY = 17;

test('without an end time Away keeps the house at its own temperature', () => {
    const {ti, tm} = steadyState(RADIATOR_HOUSE, AWAY, TE);
    const plan = planLive({house: RADIATOR_HOUSE, lever: 0.5 * RADIATOR_HOUSE.heatLoss, ti, tm, mean: AWAY, curve: TE, bias: 0,
        forecast: Array.from({length: 96}, () => ({te: TE, sun: 0, price: 1}))}, AWAY_LIMITS);
    assert.ok(Math.max(...plan.plan.ti) < AWAY + 1, 'no warm-up');
});

test('the status names the return while it pre-heats for it', () => {
    const slot0 = 1_000_000;
    const t = (key: string, tokens?: Record<string, string | number>) =>
        key + (tokens ? `(${Object.entries(tokens).map(([k, v]) => `${k}=${v}`).join(',')})` : '');
    const time = (ms: number) => `s${ms / SLOT_MS - slot0}`;
    const s: FeedSnapshot = {mode: 'live', bias: 2, target: 2, slot: slot0, biases: [2, 2, 0, 0],
        forecast: [1, 1, 1, 5].map((price) => ({te: 3, sun: 0, price})), back: (slot0 + 3) * SLOT_MS};
    assert.equal(heatingStatus(s, slot0 * SLOT_MS, t, time).reason, 'preheating(until=s2), before(why=back(at=s3))');
});

test('Away\'s end time: stored, read and due', () => {
    assert.equal(readAwayUntil(undefined), undefined);
    assert.equal(readAwayUntil(null), undefined);
    assert.equal(readAwayUntil('x'), undefined);
    assert.equal(readAwayUntil(1_800_000_000_000), 1_800_000_000_000);
    assert.equal(awayEnded(undefined, 5), false);
    assert.equal(awayEnded(10, 5), false);
    assert.equal(awayEnded(10, 10), true);
});

test('a Flow card\'s date and time are read in the home\'s time zone', () => {
    assert.equal(localDateTime('24-12-2026', '18:30', 'Europe/Stockholm'), Date.UTC(2026, 11, 24, 17, 30));
    assert.equal(localDateTime('01-07-2026', '06:00', 'Europe/Stockholm'), Date.UTC(2026, 6, 1, 4, 0), 'summer time');
    assert.equal(localDateTime('1-7-2026', '6:00', 'UTC'), Date.UTC(2026, 6, 1, 6, 0));
    assert.equal(localDateTime('31-02-2026', '06:00', 'UTC'), undefined, 'no such day');
    assert.equal(localDateTime('2026-07-01', '06:00', 'UTC'), undefined);
    assert.equal(localDateTime('01-07-2026', '25:00', 'UTC'), undefined);
    assert.equal(localDateTime(undefined, '06:00', 'UTC'), undefined);
});

// ---- Price periods ----

const MIN = 60_000;

test('the periods are the status\'s peak and its mirror, from now on', () => {
    const slot = 1000;
    const prices = [2, 2, 1, 1, 2, 5, 5, 2];
    assert.deepEqual(pricePeriods(prices, slot, slot * SLOT_MS), [
        {kind: 'expensive', start: (slot + 5) * SLOT_MS, end: (slot + 7) * SLOT_MS},
        {kind: 'cheap', start: (slot + 2) * SLOT_MS, end: (slot + 4) * SLOT_MS},
    ]);
    // Two slots on: the plan's first slots are behind, as the status leaves them.
    const later = pricePeriods(prices, slot, (slot + 3) * SLOT_MS + MIN);
    assert.deepEqual(later.find((p) => p.kind === 'cheap'), {kind: 'cheap', start: (slot + 3) * SLOT_MS, end: (slot + 4) * SLOT_MS});
    assert.deepEqual(pricePeriods([1, 1, 1], slot, slot * SLOT_MS), [], 'flat prices: no period');
});

/** Every minute from `from` to `to`, which Flows (by minutes ahead) fired, and when. */
function run(watch: PeriodWatch, periods: () => {kind: 'expensive' | 'cheap'; start: number; end: number}[], from: number, to: number,
    leads: number[]) {
    const fired: {lead: number; at: number; kind: string}[] = [];
    for (let now = from; now <= to; now += MIN)
        for (const trigger of watch.check(periods(), now))
            for (const lead of leads) if (periodDue(trigger, lead)) fired.push({lead, at: now, kind: trigger.kind});
    return fired;
}

test('each Flow fires once per period, at its lead', () => {
    const start = 10 * 60 * MIN;
    const period = {kind: 'expensive' as const, start, end: start + 2 * 60 * MIN};
    const fired = run(new PeriodWatch(), () => [period], 0, start + 3 * 60 * MIN, [0, 30, 120]);
    assert.deepEqual(fired.map((f) => [f.lead, f.at]), [[120, start - 120 * MIN], [30, start - 30 * MIN]]);
    // 0 minutes would be the start itself, when the period has begun: nothing to warn of.
});

test('a period edge moving a slot does not fire it again', () => {
    const start = 10 * 60 * MIN;
    let shift = 0;
    const watch = new PeriodWatch();
    const periods = () => [{kind: 'cheap' as const, start: start + shift, end: start + shift + 60 * MIN}];
    const first = run(watch, periods, 0, start - 40 * MIN, [60]);
    assert.equal(first.length, 1);
    shift = 15 * MIN; // new prices: the cheap run now starts a slot later
    const again = run(watch, periods, start - 39 * MIN, start + 60 * MIN, [60]);
    assert.equal(again.length, 0);
});

test('a period that appears inside a Flow\'s lead fires it late, once; a restart fires nothing again', () => {
    const start = 10 * 60 * MIN;
    const watch = new PeriodWatch();
    let shown = false;
    const periods = () => (shown ? [{kind: 'expensive' as const, start, end: start + 60 * MIN}] : []);
    run(watch, periods, 0, start - 50 * MIN, [60]);
    shown = true; // tomorrow's prices land 49 minutes before the peak
    const late = run(watch, periods, start - 49 * MIN, start, [60, 30]);
    assert.deepEqual(late.map((f) => [f.lead, f.at]), [[60, start - 49 * MIN], [30, start - 30 * MIN]]);
    // After a restart the first check only learns what is there.
    const restarted = run(new PeriodWatch(), periods, start - 20 * MIN, start, [60, 30]);
    assert.equal(restarted.length, 0);
});

test('expensive and cheap fire on their own', () => {
    const watch = new PeriodWatch();
    const periods = () => [{kind: 'expensive' as const, start: 300 * MIN, end: 360 * MIN}, {kind: 'cheap' as const, start: 120 * MIN, end: 180 * MIN}];
    const fired = run(watch, periods, 0, 400 * MIN, [60]);
    assert.deepEqual(fired.map((f) => [f.kind, f.at]), [['cheap', 60 * MIN], ['expensive', 240 * MIN]]);
});

test('pre-heating and easing off fire on entering them, never on staying', () => {
    assert.equal(startedTrigger('holding', 'preheating'), 'preheating');
    assert.equal(startedTrigger('preheating', 'easing_off'), 'easing_off');
    assert.equal(startedTrigger('preheating', 'preheating'), undefined);
    assert.equal(startedTrigger('easing_off', 'holding'), undefined);
    assert.equal(startedTrigger(undefined, 'preheating'), undefined, 'the first status after a start is not a change');
    assert.equal(startedTrigger('paused', 'learning'), undefined);
    // Two reasons, one word: no new start when only the reason changes.
    assert.equal(startedTrigger('holding', 'warming_up'), 'preheating');
    assert.equal(startedTrigger('warming_up', 'preheating'), undefined);
    assert.equal(startedTrigger('easing_off', 'coasting'), undefined);
    assert.ok(statusIs('coasting', 'easing_off') && statusIs('preheating', 'warming_up') && !statusIs('holding', 'easing_off'));
});

test('a one-slot spike that moves a slot is still the same period', () => {
    const watch = new PeriodWatch();
    const start = 10 * 60 * MIN;
    let shift = 0;
    const periods = () => [{kind: 'expensive' as const, start: start + shift, end: start + shift + 15 * MIN}];
    const first = run(watch, periods, 0, start - 50 * MIN, [60]);
    assert.equal(first.length, 1);
    shift = 15 * MIN; // touches the old one, no longer overlaps it
    assert.equal(run(watch, periods, start - 49 * MIN, start + 30 * MIN, [60]).length, 0);
});

test('after a pause the first check only learns: moments in the gap do not all fire at once', () => {
    const watch = new PeriodWatch();
    const start = 10 * 60 * MIN;
    const periods = () => [{kind: 'cheap' as const, start, end: start + 60 * MIN}];
    run(watch, periods, 0, 60 * MIN, [120, 30]);
    watch.pause();
    const after = run(watch, periods, start - 60 * MIN, start, [120, 30]);
    assert.deepEqual(after.map((f) => f.lead), [30], 'the 2 h Flow fell in the pause; the 30 min one still fires on time');
});

test('the status names the day of a return that is not today', () => {
    const slot0 = 1_000_000;
    const t = (key: string, tokens?: Record<string, string | number>) =>
        key + (tokens ? `(${Object.entries(tokens).map(([k, v]) => `${k}=${v}`).join(',')})` : '');
    const s: FeedSnapshot = {mode: 'live', bias: 2, target: 2, slot: slot0, biases: [2, 2, 0, 0],
        forecast: [1, 1, 1, 5].map((price) => ({te: 3, sun: 0, price})), back: (slot0 + 300) * SLOT_MS};
    const reason = heatingStatus(s, slot0 * SLOT_MS, t, () => '18:00', undefined, () => 'Thu 18:00').reason;
    assert.match(reason, /back\(at=Thu 18:00\)/);
});
