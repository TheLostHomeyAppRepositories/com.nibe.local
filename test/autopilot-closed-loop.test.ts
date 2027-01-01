import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Loop} from './autopilot-closed-loop';
import {RADIATOR_HOUSE, SIM_START_SLOT, SLAB_HOUSE} from './autopilot-house-sim';
import {SLOT_MS} from '../lib/autopilot/prices';
import {PresetId} from '../lib/autopilot/presets';
import {heatingStatus} from '../lib/autopilot/heating-status';
import {CurveStore, curveVerdict, noteDay} from '../lib/autopilot/curve-advice';

// The real heating feed (base offset, planner, actuator) on a simulated house whose heat curve is 3 K of
// bias short of the thermostat, one hot water run a day, a fixed daily price shape
// (test/autopilot-closed-loop.ts). Numbers in the comments are the run's own (2026-11-28).

const HOUSES = [['radiator', RADIATOR_HOUSE], ['slab', SLAB_HOUSE]] as const;
const PROFILES: PresetId[] = ['comfort', 'balanced', 'save'];
const DAY = 96;

for (const [name, house] of HOUSES) {
    test(`${name}: a curve 3 K short is learned, every profile holds the thermostat by day 4`, async (t) => {
        for (const profile of PROFILES) {
            const loop = new Loop({house, profile, target: 22});
            await loop.run(10 * DAY);
            // The 24 h mean, hour by hour, from the end of the first day.
            const means: {day: number; error: number}[] = [];
            for (let s = SIM_START_SLOT + DAY; s <= SIM_START_SLOT + 10 * DAY; s += 4)
                means.push({day: (s - SIM_START_SLOT) / DAY, error: loop.dayMean(s) - 22});
            const first = means.find((m) => Math.abs(m.error) <= 0.2)?.day;
            const worst = Math.max(...means.filter((m) => m.day >= 4).map((m) => Math.abs(m.error)));
            const over = Math.max(...means.map((m) => m.error));
            t.diagnostic(`${profile}: within 0.2 K from day ${first?.toFixed(2)}, worst from day 4 ${worst.toFixed(2)} K, `
                + `most above ${over.toFixed(2)} K, b ${loop.state.baseOffset!.b.toFixed(2)}`);
            // Slab Comfortable 0.22 on day 4 (2026-12-26): b learns from the day as measured, at most 0.5 K at a time.
            assert.ok(worst <= (house === SLAB_HOUSE ? 0.25 : 0.2), `${profile}: the 24 h mean is ${worst.toFixed(2)} K off after day 4`);
            assert.ok(over <= 0.4, `${profile}: the 24 h mean ran ${over.toFixed(2)} K above the thermostat`);
        }
    });

    test(`${name}: a thermostat raised 1 K is reached within a day at every profile, the new home target a day on`, async (t) => {
        for (const profile of PROFILES) {
            const loop = new Loop({house, profile, target: 22});
            await loop.run(5 * DAY);
            const at = loop.state.slot;
            loop.setTarget(23);
            await loop.run(3 * DAY);
            const after = loop.log.filter((l) => l.slot >= at);
            const hour = (k: number) => after.slice(k, k + 4).reduce((a, l) => a + l.ti, 0) / 4;
            let reached: number | undefined;
            for (let k = 0; k + 4 <= after.length && reached === undefined; k += 4) if (Math.abs(hour(k) - 23) <= 0.3) reached = k / 4;
            const second = loop.dayMean(at + 2 * DAY) - 23, third = loop.dayMean(at + 3 * DAY) - 23;
            const b = loop.log.find((l) => l.slot === at + DAY + 8)!.b - loop.log.find((l) => l.slot === at + DAY - 8)!.b;
            const home = loop.state.baseOffset!.changed!;
            t.diagnostic(`${profile}: within 0.3 K after ${reached} h, b moved ${b.toFixed(2)} K a day on, `
                + `the second day's mean ${second.toFixed(2)} K, the third's ${third.toFixed(2)} K`);
            assert.ok(reached !== undefined && reached <= 24, `${profile}: reached after ${reached} h`);
            // A value not had before opens the Comfortable window at once (live.ts `TARGET_SETTLE_SLOTS`);
            // held a day it is the new home target, and b moves to it then.
            assert.equal(home, at, 'the window from the move');
            assert.equal(loop.state.baseOffset!.homeTarget, 23);
            assert.ok(b > 1, `b moved ${b.toFixed(2)} K`);
            // Once: no other step of more than half that in the three days.
            const steps = after.slice(1).filter((l, k) => Math.abs(l.b - after[k].b) > 0.5 / 0.45);
            assert.equal(steps.length, 1, `b stepped ${steps.length} times`);
            // The day after, the 24 h mean holds it at every profile.
            // Slab Comfortable's second day −0.38 (2026-12-26): the day of the rise is not b's to learn from.
            assert.ok(Math.abs(second) <= (house === SLAB_HOUSE ? 0.4 : 0.3) && Math.abs(third) <= 0.3, `${profile}: the second day's mean is ${second.toFixed(2)} K off, the third's ${third.toFixed(2)} K`);
        }
    });

    test(`${name}: back from 7 days Away at 17 °C at the time given`, async (t) => {
        const loop = new Loop({house, profile: 'comfort', target: 22});
        await loop.run(5 * DAY);
        const back = (loop.state.slot + 7 * DAY) * SLOT_MS;
        loop.setTarget(17, {back: {at: back, setpoint: 22}});
        await loop.run(7 * DAY);
        const atReturn = loop.state.ti;
        loop.setTarget(22);
        await loop.run(DAY);
        t.diagnostic(`indoor at the return ${atReturn.toFixed(2)} °C, the day after ${loop.dayMean(loop.state.slot).toFixed(2)} °C`);
        assert.ok(Math.abs(atReturn - 22) <= 0.5, `indoor at the return ${atReturn.toFixed(2)} °C`);
    });

    test(`${name}: a sensor stuck 9 K low holds the base offset`, async () => {
        let stuck = false;
        const loop = new Loop({house, profile: 'comfort', target: 22, sensor: (ti) => (stuck ? ti - 9 : ti)});
        // Learned first: until the bad day fills the ring, b goes on closing the gap of the good one.
        await loop.run(10 * DAY);
        const before = loop.state.baseOffset!.b;
        stuck = true;
        await loop.run(DAY);
        assert.ok(Math.abs(loop.state.baseOffset!.b - before) < 0.1, `b ${before.toFixed(2)} → ${loop.state.baseOffset!.b.toFixed(2)}`);
    });

    test(`${name}: a slot without the model's inputs mid coast moves nothing`, async (t) => {
        for (const profile of ['comfort', 'save'] as PresetId[]) {
            // Day 5, 19:00, in the evening coast: the slot before has no reading, so the next has no
            // model inputs either (as `liveInputs`), and the one after plans on a stale forecast.
            const gone = SIM_START_SLOT + 5 * DAY + 76;
            const base = new Loop({house, profile, target: 22});
            const hit = new Loop({house, profile, target: 22, noReading: (s) => s === gone, stale: (s) => s === gone + 2});
            await base.run(10 * DAY);
            await hit.run(10 * DAY);
            const moved = Math.max(...hit.log.map((l, k) => Math.abs(l.b - base.log[k].b)));
            const means = [6, 7, 8, 9, 10].map((d) => hit.dayMean(SIM_START_SLOT + d * DAY) - 22);
            t.diagnostic(`${profile}: b at most ${moved.toFixed(2)} K from the run without it; day means ${means.map((m) => m.toFixed(2)).join(', ')} K`);
            assert.ok(moved <= 0.3, `${profile}: b moved ${moved.toFixed(2)} K`);
            assert.ok(means.every((m) => Math.abs(m) <= 0.3), `${profile}: day means ${means.map((m) => m.toFixed(2)).join(', ')}`);
        }
    });

    test(`${name}: one such slot every day for 10 days holds the thermostat`, async (t) => {
        for (const profile of PROFILES) {
            const day = (s: number) => (s - SIM_START_SLOT) % DAY;
            const loop = new Loop({house, profile, target: 22, noReading: (s) => day(s) === 76, stale: (s) => day(s) === 30});
            await loop.run(10 * DAY);
            const means: number[] = [];
            for (let s = SIM_START_SLOT + 4 * DAY; s <= SIM_START_SLOT + 10 * DAY; s += 4) means.push(loop.dayMean(s) - 22);
            const worst = Math.max(...means.map(Math.abs));
            t.diagnostic(`${profile}: worst 24 h mean from day 4 ${worst.toFixed(2)} K, b ${loop.state.baseOffset!.b.toFixed(2)}`);
            // Slab Comfortable 0.22 on day 4 (2026-12-26): b learns from the day as measured, at most 0.5 K at a time.
            assert.ok(worst <= (house === SLAB_HOUSE ? 0.25 : 0.2), `${profile}: the 24 h mean is ${worst.toFixed(2)} K off after day 4`);
        }
    });

    test(`${name}: a restart across a slot boundary mid coast, the model loading, feeds what no restart would`, async (t) => {
        for (const profile of ['comfort', 'save'] as PresetId[]) {
            const a = new Loop({house, profile, target: 22});
            // Day 5, 19:30, in the evening coast. The restart's first slot plans without the model.
            await a.run(5 * DAY + 78);
            const stored = JSON.parse(JSON.stringify({...a.state, history: [...a.state.history]}));
            const b = new Loop({house, profile, target: 22, loading: 2}, {...stored, history: new Map(stored.history)});
            await a.run(2 * DAY);
            await b.run(2 * DAY);
            const fa = a.log.slice(-2 * DAY);
            const fed = Math.max(...b.log.map((l, k) => Math.abs(l.fed - fa[k].fed)));
            const bApart = Math.max(...b.log.map((l, k) => Math.abs(l.b - fa[k].b)));
            t.diagnostic(`${profile}: fed up to ${fed.toFixed(2)} K apart, b ${bApart.toFixed(3)} K`);
            assert.ok(fed <= 0.1 + 1e-9, `${profile}: fed up to ${fed.toFixed(2)} K apart`);
            assert.ok(bApart <= 0.01, `${profile}: b ${bApart.toFixed(3)} K apart`);
        }
    });

    test(`${name}: 7 days Away at 17 °C with Curve check running: no sample, no offset change`, async (t) => {
        const loop = new Loop({house, profile: 'comfort', target: 22});
        let store: CurveStore = {choice: 'auto', samples: []};
        const writes: number[] = [];
        // Curve check, hourly, as device.ts `checkHeatCurve` runs it (a model ready for a month,
        // offset 0, the S1155's curve gain).
        const check = async (slots: number) => {
            for (let k = 0; k < slots; k += 4) {
                await loop.run(4);
                const away = loop.state.away === true;
                const today = Math.floor(loop.state.slot / DAY);
                store = noteDay(store, {today, away, baseOffset: loop.feed.learnedBaseOffset, te: 0, target: loop.state.target, gap: loop.feed.baseOffsetGap});
                if (away) continue;
                const verdict = curveVerdict({today, samples: store.samples, offset: 0, readyDays: 30, curveGain: 1.5, target: loop.state.target});
                if (verdict && verdict.to !== verdict.from) writes.push(loop.state.slot);
            }
        };
        // From a base offset settled: its first days overshoot a little (radiator b 4.46 on day 3, 3.92 from day 9).
        await check(8 * DAY);
        const before = curveVerdict({today: Math.floor(loop.state.slot / DAY), samples: store.samples, offset: 0, readyDays: 30, curveGain: 1.5, target: 22});
        const from = loop.state.slot;
        loop.setTarget(17, {back: {at: (from + 7 * DAY) * SLOT_MS, setpoint: 22}});
        await check(7 * DAY);
        const until = loop.state.slot;
        loop.setTarget(22);
        await check(4 * DAY);
        const after = curveVerdict({today: Math.floor(loop.state.slot / DAY), samples: store.samples, offset: 0, readyDays: 30, curveGain: 1.5, target: 22});
        const awayDays = store.samples.filter((s) => s.day >= Math.floor(from / DAY) && s.day <= Math.floor(until / DAY));
        t.diagnostic(`offset before Away ${before?.to}, after ${after?.to}; samples on Away days ${awayDays.length}`);
        assert.equal(awayDays.length, 0, 'no sample on a day with Away');
        // A check is dated by the slot it ran at, after its hour: the one at `from` ran before Away.
        assert.ok(!writes.some((s) => s > from && s <= until), 'no offset change during Away');
        assert.equal(after?.to, before?.to, 'after Away, the advice reads the home base offset again');
    });

    test(`${name}: a restart mid catch-up and mid hot water run feeds what no restart would`, async () => {
        for (const profile of ['comfort', 'save'] as PresetId[]) {
            const a = new Loop({house, profile, target: 22});
            // Day 2's second hot water slot: the catch-up is still under way.
            await a.run(DAY + 21);
            const stored = JSON.parse(JSON.stringify({...a.state, history: [...a.state.history]}));
            const b = new Loop({house, profile, target: 22}, {...stored, history: new Map(stored.history)});
            await a.run(DAY);
            await b.run(DAY);
            const fa = a.log.slice(-DAY).map((l) => l.fed);
            const gap = Math.max(...b.log.map((l, k) => Math.abs(l.fed - fa[k])));
            // The pump's held value is read back to 0.1 K.
            assert.ok(gap <= 0.1 + 1e-9, `${profile}: fed up to ${gap.toFixed(2)} K apart`);
        }
    });
}

// ---- Resilience (review 2026-11-28): what the house does when something around it fails ----

const mean = (xs: number[]) => xs.reduce((a, v) => a + v, 0) / xs.length;
/** Day means of the `days` days from `from`, K off `target`. */
const dayErrors = (loop: Loop, from: number, days: number, target: number) =>
    Array.from({length: days}, (_, d) => loop.dayMean(from + (d + 1) * DAY) - target);

for (const [name, house, lead] of [['radiator', RADIATOR_HOUSE, 1.5], ['slab', SLAB_HOUSE, 3.5]] as const) {
    test(`${name}: 7 days Away with hot water at the horizon's end: the warm-up starts within the lead, the house at Away's temperature until then`, async (t) => {
        const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true});
        // The same Away with no end time: what the house does when nothing warms it early.
        const open = new Loop({house, profile: 'comfort', target: 22, ownSensor: true});
        await loop.run(5 * DAY);
        await open.run(5 * DAY);
        const from = loop.state.slot;
        const back = from + 7 * DAY;
        loop.setTarget(17, {back: {at: back * SLOT_MS, setpoint: 22}});
        open.setTarget(17, {});
        await open.run(7 * DAY);
        let warm: number | undefined;
        while (loop.state.slot < back) {
            await loop.step();
            if (warm === undefined && loop.feed.state.back !== undefined) warm = loop.state.slot - 1;
        }
        const early = (back - warm!) / DAY;
        // Until the warm-up the house does what it does with no return set: Away's temperature (a
        // slab is still cooling towards it).
        const k0 = loop.log.findIndex((l) => l.slot === from);
        const apart = Math.max(...loop.log.slice(k0, k0 + warm! - from).map((l, k) => Math.abs(l.ti - open.log[k0 + k].ti)));
        t.diagnostic(`warm-up ${early.toFixed(2)} d before the return; indoor up to ${apart.toFixed(3)} K from Away without a return `
            + `before it; at the return ${loop.state.ti.toFixed(2)} °C`);
        assert.ok(early <= lead, `the warm-up started ${early.toFixed(2)} days early`);
        assert.ok(apart <= 0.1, `indoor ${apart.toFixed(2)} K warmer before the warm-up`);
        assert.ok(Math.abs(loop.state.ti - 22) <= 0.5, `indoor at the return ${loop.state.ti.toFixed(2)} °C`);
    });

    test(`${name}: the indoor sensor offline for 48 h: the base offset is fed on, the owner is warned`, async (t) => {
        let off = [Infinity, -Infinity];
        const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true, noReading: (s) => s >= off[0] && s < off[1]});
        await loop.run(6 * DAY);
        const b = loop.state.baseOffset!.b;
        off = [loop.state.slot, loop.state.slot + 2 * DAY];
        await loop.run(2 * DAY + DAY);
        // After the plan expires the normal feed covers the half hour lost to hot water.
        // b may still step on the day of readings before the outage (a gap under 12 h does not hold
        // it), so each slot is checked against the base offset in force then, and b barely moves.
        const during = loop.log.filter((l) => l.slot >= off[0] + 16 && l.slot < off[1]);
        const fed = during.map((l) => l.bias);
        const means = dayErrors(loop, off[0], 3, 22);
        const drift = Math.max(...during.map((l) => Math.abs(l.b - b)));
        t.diagnostic(`fed ${Math.min(...fed).toFixed(1)}…${Math.max(...fed).toFixed(1)} K (b ${b.toFixed(2)}, moved up to ${drift.toFixed(2)} K); day errors ${means.map((m) => m.toFixed(2)).join(', ')} K`);
        assert.ok(during.every(l => l.bias >= l.b - 0.1 && l.bias <= l.b + 1.3), 'only the half hour of lost heat is covered');
        assert.ok(Math.abs(means[1]) <= 0.2, 'the second day offline stays near target');
        assert.ok(drift <= 0.25, `b moved ${drift.toFixed(2)} K while the sensor was offline`);
        assert.ok(means.every((m) => Math.abs(m) <= 0.5), `day errors ${means.map((m) => m.toFixed(2)).join(', ')}`);
        assert.ok(loop.warnings.includes('no_indoor'), 'the owner is warned');
        assert.equal(loop.warnings.at(-1), undefined, 'and the warning clears once readings are back');
        assert.ok(loop.feed.running && !loop.feed.state.stopped);
    });

    test(`${name}: the heat pump unreachable for 2 days: Autopilot waits, then holds as before`, async (t) => {
        let down = [Infinity, -Infinity];
        const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true, down: (s) => s >= down[0] && s < down[1]});
        await loop.run(6 * DAY);
        const b = loop.state.baseOffset!.b;
        down = [loop.state.slot, loop.state.slot + 2 * DAY];
        await loop.run(2 * DAY);
        assert.equal(loop.feed.state.stopped, 'no_pump');
        assert.ok(loop.feed.running, 'a wait, not an end');
        await loop.run(7 * DAY);
        const means = dayErrors(loop, down[1], 7, 22);
        const moved = loop.state.baseOffset!.b - b;
        t.diagnostic(`day errors after ${means.map((m) => m.toFixed(2)).join(', ')} K; b moved ${moved.toFixed(2)} K`);
        assert.ok(loop.warnings.includes('no_pump') && !loop.warnings.includes('feed_failed'));
        // The first day still carries the two days on the pump's own curve (a slab: −0.42 K), and b
        // makes up for it for a while (a slab +0.91 K), the days within 0.03 K from the third on.
        assert.ok(Math.abs(means[0]) <= 0.45, `the first day ${means[0].toFixed(2)} K`);
        assert.ok(means.slice(1).every((m) => Math.abs(m) <= 0.3), `day errors ${means.map((m) => m.toFixed(2)).join(', ')}`);
        assert.ok(Math.abs(moved) <= 1, `b moved ${moved.toFixed(2)} K`);
    });

    test(`${name}: 7 days Away at 15 °C: back to the home level, the week after on target`, async (t) => {
        const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true});
        await loop.run(6 * DAY);
        const b = loop.state.baseOffset!.b;
        const back = loop.state.slot + 7 * DAY;
        loop.setTarget(15, {back: {at: back * SLOT_MS, setpoint: 22}});
        await loop.run(7 * DAY);
        loop.setTarget(22);
        await loop.run(7 * DAY);
        const means = dayErrors(loop, back, 7, 22);
        const moved = loop.state.baseOffset!.b - b;
        t.diagnostic(`day errors ${means.map((m) => m.toFixed(2)).join(', ')} K; b moved ${moved.toFixed(2)} K`);
        assert.ok(means.every((m) => Math.abs(m) <= 0.3), `day errors ${means.map((m) => m.toFixed(2)).join(', ')}`);
        assert.ok(Math.abs(moved) <= 0.5, `b moved ${moved.toFixed(2)} K`);
    });
}

test('a thermostat raised shows Warming up, lowered Coasting; Away\'s return warm-up stays Pre-heating', async (t) => {
    const status = (loop: Loop) => heatingStatus(loop.feed.state, loop.state.slot * SLOT_MS + 60_000, (k) => k, () => '').status;
    // From the second slot: the first still ramps from the bias in force.
    const seen = async (loop: Loop, slots: number) => {
        const out = new Set<string>();
        await loop.step();
        for (let k = 0; k < slots; k++) { await loop.step(); out.add(status(loop)); }
        return [...out];
    };
    for (const [name, house] of HOUSES) {
        const loop = new Loop({house, profile: 'comfort', target: 22});
        await loop.run(7 * DAY);
        loop.setTarget(23);
        const up = await seen(loop, 8);
        await loop.run(2 * DAY);
        loop.setTarget(21);
        const down = await seen(loop, 12);
        const away = new Loop({house, profile: 'comfort', target: 22});
        await away.run(5 * DAY);
        away.setTarget(17, {back: {at: (away.state.slot + 3 * DAY) * SLOT_MS, setpoint: 22}});
        await away.run(3 * DAY - 24);
        const warm = await seen(away, 8);
        t.diagnostic(`${name}: raised ${up.join('/')}; lowered ${down.join('/')}; Away's warm-up ${warm.join('/')}`);
        // The plan may hold a while before it moves (both plans agree then): never a price status.
        assert.ok(up.includes('warming_up') && up.every((v) => v === 'warming_up' || v === 'holding'), `${name}: raised`);
        assert.ok(down.includes('coasting') && down.every((v) => v === 'coasting' || v === 'holding'), `${name}: lowered`);
        assert.deepEqual(warm, ['preheating'], `${name}: Away's warm-up`);
    }
});

test('a 90 s write outage (three cycles) does not stop Autopilot', async () => {
    let at = Infinity;
    // Cycle 1 of one slot and both of the next: three failed cycles in a row.
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'comfort', target: 22, ownSensor: true,
        down: (s, c) => (s === at && c === 1) || s === at + 1});
    await loop.run(3 * DAY);
    at = loop.state.slot;
    await loop.run(DAY);
    assert.ok(loop.feed.running, 'still running');
    assert.equal(loop.feed.state.stopped, undefined);
    assert.ok(!loop.warnings.includes('feed_failed'));
    assert.ok(loop.log.slice(-90).every((l) => l.fed !== undefined) && loop.log.at(-1)!.bias !== 0, 'feeding again');
});

// ---- Resilience re-review (2026-11-28): what must not hold the base offset, and the pump coming back ----

/** The hour of the day `slot` is in. */
const hourOf = (slot: number) => Math.floor(((slot - SIM_START_SLOT) % DAY) / 4);

for (const [name, house] of HOUSES) {
    // A nightly setback (22–06) never holds learning.
    for (const drop of [1, 2]) {
        test(`${name}: a ${drop} K night setback every night: b learns, the days hold the thermostat`, async (t) => {
            const loop = new Loop({house, profile: 'comfort', target: 22});
            const days: {b: number; error: number}[] = [];
            for (let d = 0; d < 14; d++) {
                for (let k = 0; k < DAY; k++) {
                    const h = hourOf(loop.state.slot);
                    const want = h >= 22 || h < 6 ? 22 - drop : 22;
                    if (want !== loop.state.target) loop.setTarget(want);
                    await loop.step();
                }
                const day = loop.log.slice(-DAY);
                const b = day.find((l) => hourOf(l.slot) === 15)!.b;
                const lit = day.filter((l) => hourOf(l.slot) >= 7 && hourOf(l.slot) < 22);
                days.push({b, error: mean(lit.map((l) => l.ti)) - 22});
            }
            t.diagnostic(days.map((d, k) => `day ${k + 1} b ${d.b.toFixed(2)} ${d.error.toFixed(2)} K`).join('; '));
            // Learned, not frozen at its start (0 here): every setback held it for good before.
            assert.ok(days[13].b > 2, `b ${days[13].b.toFixed(2)}`);
            const late = days.slice(7).map((d) => Math.abs(d.error));
            // b learns from the hours at the home target, the morning's recovery included, so their
            // mean holds. Numbers 2026-12-26: from day 8 at most 0.07 K, a slab at 2 K 0.12 K.
            assert.ok(Math.max(...late) <= 0.15, `daytime errors ${late.map((e) => e.toFixed(2)).join(', ')}`);
            if (drop === 1) assert.ok(Math.abs(days[6].b - days[13].b) <= 0.5, `b ${days[6].b.toFixed(2)} on day 7, ${days[13].b.toFixed(2)} on day 14`);
        });
    }

    // A daily gap of 3.5 h, in the feed or in the readings: its slots do not count, nothing holds.
    for (const kind of ['pump', 'sensor'] as const) {
        test(`${name}: a 3.5 h ${kind} gap every day: b learns, the days hold the thermostat`, async (t) => {
            const gap = (s: number) => (s - SIM_START_SLOT) % DAY >= 40 && (s - SIM_START_SLOT) % DAY < 54;
            const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true,
                ...kind === 'pump' ? {down: gap} : {noReading: gap}});
            const days: {b: number; error: number}[] = [];
            for (let d = 0; d < 14; d++) {
                await loop.run(DAY);
                days.push({b: loop.state.baseOffset!.b, error: loop.dayMean(loop.state.slot) - 22});
            }
            t.diagnostic(days.map((d, k) => `day ${k + 1} b ${d.b.toFixed(2)} ${d.error.toFixed(2)} K`).join('; '));
            assert.ok(days[13].b > 2, `b ${days[13].b.toFixed(2)}`);
            // A slab with the pump gap starts 1 K cold and is still learning on day 7 (4.50, then 5.34).
            assert.ok(Math.abs(days[6].b - days[13].b) <= (house === SLAB_HOUSE && kind === 'pump' ? 1 : 0.5), `b ${days[6].b.toFixed(2)} on day 7, ${days[13].b.toFixed(2)} on day 14`);
            // The 24 h mean, gap hours included (the pump on its own curve, which b cannot reach).
            // Numbers 2026-12-26: from day 9 at most 0.03 K, a slab with the pump gap 0.08 K.
            const late = days.slice(8).map((d) => Math.abs(d.error));
            assert.ok(Math.max(...late) <= 0.15, `day errors ${late.map((e) => e.toFixed(2)).join(', ')}`);
        });
    }

    test(`${name}: back from an unreachable heat pump mid pre-heat: the feed ramps up from the pump's own sensor`, async (t) => {
        let down = [Infinity, -Infinity];
        const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true, down: (s) => s >= down[0] && s < down[1]});
        // Day 5, 01:30: the night's pre-heat, 13.8 K on the radiator house.
        await loop.run(5 * DAY + 6);
        const before = loop.log.at(-1)!.bias;
        down = [loop.state.slot, loop.state.slot + 8];
        await loop.run(8 + 8);
        const after = loop.log.slice(-8).map((l) => l.bias);
        t.diagnostic(`bias ${before.toFixed(1)} K before; after: ${after.map((v) => v.toFixed(1)).join(', ')}`);
        assert.ok(before > 8, `a pre-heat before (${before.toFixed(1)} K)`);
        // Each slot at most the ramp (2 K) from the one before, from 0: the pump's own sensor.
        assert.ok(Math.abs(after[0]) <= 2 + 0.15, `the first write ${after[0].toFixed(1)} K from the real outdoor`);
        assert.ok(after.every((v, k) => k === 0 || Math.abs(v - after[k - 1]) <= 2 + 0.15), 'ramped');
    });

    test(`${name}: a second restart a minute after the first carries on from the same plan`, async (t) => {
        const clone = (s: any) => { const j = JSON.parse(JSON.stringify({...s, history: [...s.history]})); return {...j, history: new Map(j.history)}; };
        const a = new Loop({house, profile: 'comfort', target: 22});
        await a.run(5 * DAY + 6);
        const stored = clone(a.state);
        const ref = new Loop({house, profile: 'comfort', target: 22, loading: 2}, clone(stored));
        await ref.run(10);
        // The first restart feeds one cycle on the stored plan (the model still loading), then the
        // app restarts again.
        const first = new Loop({house, profile: 'comfort', target: 22, loading: 2}, clone(stored));
        await first.feed.cycle();
        assert.ok(first.state.resume!.biases.length > 0, 'the stored plan is kept');
        const second = new Loop({house, profile: 'comfort', target: 22, loading: 2}, clone(first.state));
        await second.run(10);
        const apart = Math.max(...second.log.map((l, k) => Math.abs(l.bias - ref.log[k].bias)));
        t.diagnostic(`fed up to ${apart.toFixed(2)} K apart`);
        assert.ok(apart <= 0.1 + 1e-9, `fed up to ${apart.toFixed(2)} K apart`);
    });

    test(`${name}: 7 days Away at 15 °C without a return time: the days after hold the thermostat, b back where it was`, async (t) => {
        const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true});
        const ref = new Loop({house, profile: 'comfort', target: 22, ownSensor: true});
        // b learned first, so what b does after Away is Away's, not the learning's.
        await loop.run(14 * DAY);
        await ref.run(21 * DAY);
        loop.setTarget(15, {});
        await loop.run(7 * DAY);
        loop.setTarget(22);
        const days: number[] = [];
        const off: number[] = [];
        for (let d = 0; d < 14; d++) {
            await loop.run(DAY);
            await ref.run(DAY);
            days.push(loop.dayMean(loop.state.slot));
            off.push(loop.state.baseOffset!.b - ref.state.baseOffset!.b);
        }
        t.diagnostic(`day means ${days.map((m) => m.toFixed(2)).join(', ')}; b less b without Away ${off.map((v) => v.toFixed(2)).join(', ')}`);
        // b takes the cold days for its own, at most half a kelvin of them (base-offset.ts `MAX_GAP`): the
        // house comes back up to 0.19 K warm for some days (2026-12-26), and b goes back by itself, a
        // slab's more slowly. With an end time the warm-up is planned and none of this happens (above).
        assert.ok(days.every((m) => m <= 22.25), `day means ${days.map((m) => m.toFixed(2)).join(', ')}`);
        assert.ok(Math.abs(days[13] - 22) <= 0.1, `the last day ${days[13].toFixed(2)}`);
        const peak = Math.max(...off);
        assert.ok(peak <= 4 && off[13] <= (house === SLAB_HOUSE ? 0.65 : 0.1) * peak, `b less b without Away ${off.map((v) => v.toFixed(2)).join(', ')}`);
    });
}

test('a pump refusing the write is a failed feed, not an unreachable one', async () => {
    let at = Infinity;
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'comfort', target: 22, ownSensor: true, refuse: (s) => s >= at});
    await loop.run(3 * DAY);
    at = loop.state.slot;
    await loop.run(2);
    assert.ok(!loop.feed.running, 'stopped');
    assert.equal(loop.feed.state.stopped, 'feed_failed');
    assert.ok(loop.warnings.includes('feed_failed') && !loop.warnings.includes('no_pump'));
});

test('an unreachable heat pump keeps the status for the grace minutes, then pauses it', async () => {
    let at = Infinity;
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'comfort', target: 22, ownSensor: true,
        down: (s, c) => (s === at && c === 1) || s > at});
    await loop.run(3 * DAY);
    at = loop.state.slot;
    await loop.step();
    // 30 s unreachable: the plan still shows, nothing is told.
    assert.equal(loop.feed.state.stopped, undefined);
    assert.ok(loop.feed.state.biases?.length, 'the plan still shows');
    assert.ok(!loop.warnings.includes('no_pump'));
    await loop.step();
    assert.equal(loop.feed.state.stopped, 'no_pump');
    assert.ok(loop.warnings.includes('no_pump'));
});

test('back from an unreachable heat pump within a slot: its facts are read again before the first write', async () => {
    let at = Infinity;
    // Down from cycle 0 of one slot to cycle 0 three slots on; back at that slot's cycle 1, where
    // Smart price adaption has been turned on meanwhile.
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'comfort', target: 22, ownSensor: true,
        down: (s, c) => s >= at && (s < at + 3 || (s === at + 3 && c === 0)),
        facts: (s, c) => (s > at + 3 || (s === at + 3 && c === 1) ? {spaHeating: true} : {})});
    await loop.run(3 * DAY);
    at = loop.state.slot;
    await loop.run(4);
    assert.equal(loop.feed.state.stopped, 'spa_on');
    assert.equal(loop.log.at(-1)!.bias, 0, 'nothing written: the pump on its own sensor');
});

test('the indoor sensor offline: the status says so from the first slot on the base offset alone', async () => {
    let off = Infinity;
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'comfort', target: 22, ownSensor: true, noReading: (s) => s >= off});
    await loop.run(6 * DAY);
    off = loop.state.slot;
    let alone: number | undefined, told: number | undefined;
    for (let k = 0; k < 24; k++) {
        await loop.step();
        const st = loop.feed.state;
        if (alone === undefined && st.baseOffsetOnly) alone = k;
        if (told === undefined && st.noIndoor) told = k;
    }
    assert.ok(alone !== undefined && alone <= 10, `the base offset alone from slot ${alone}`);
    assert.equal(told, alone);
});

test('a forecast gone stale after the feed has planned: the base offset alone says no forecast, not starting', async () => {
    let stale = Infinity;
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'comfort', target: 22, ownSensor: true, stale: (s) => s >= stale});
    await loop.run(3 * DAY);
    stale = loop.state.slot;
    await loop.run(12);
    const st = loop.feed.state;
    assert.ok(st.baseOffsetOnly && st.started && !st.noIndoor, JSON.stringify({baseOffsetOnly: st.baseOffsetOnly, started: st.started, noIndoor: st.noIndoor}));
});

// ---- The home target (2026-11-28 review): a schedule is not a new normal ----

for (const [name, house] of HOUSES) {
    test(`${name}: a 21/17 schedule every night for 14 days: the days on target, no curve advice from it, then stopped`, async (t) => {
        const loop = new Loop({house, profile: 'balanced', target: 21});
        let store: CurveStore = {choice: 'auto', samples: []};
        const homes = new Set<number | undefined>(), windows = new Set<number>(), lit: number[] = [], after: number[] = [];
        for (let d = 0; d < 28; d++) {
            const from = loop.log.length;
            for (let k = 0; k < DAY; k++) {
                const h = hourOf(loop.state.slot);
                const want = d >= 4 && d < 18 && (h >= 22 || h < 6) ? 17 : 21;
                if (want !== loop.state.target) loop.setTarget(want);
                await loop.step();
                if (d >= 4) homes.add(loop.feed.homeTarget);
                if (loop.state.baseOffset!.changed !== undefined) windows.add(loop.state.baseOffset!.changed);
                // Curve check, hourly, as device.ts `checkHeatCurve` runs it: b at the home target.
                if (k % 4 === 3 && d < 18) store = noteDay(store, {today: Math.floor(loop.state.slot / DAY), away: false,
                    baseOffset: loop.feed.learnedBaseOffset, te: 0, target: loop.feed.homeTarget, gap: loop.feed.baseOffsetGap});
            }
            const day = loop.log.slice(from);
            if (d >= 14 && d < 18) lit.push(mean(day.filter((l) => l.target === 21).map((l) => l.ti)) - 21);
            if (d >= 18) after.push(mean(day.map((l) => l.ti)) - 21);
        }
        t.diagnostic(`hours at 21 °C ${lit.map((v) => v.toFixed(2)).join(' ')}; after the schedule stopped ${after.map((v) => v.toFixed(2)).join(' ')}`);
        assert.ok(lit.every((v) => Math.abs(v) <= 0.2), `the hours at 21 °C ${lit.map((v) => v.toFixed(2)).join(' ')}`);
        // b carried the mornings: with the schedule gone the house is warm until b has come back.
        assert.ok(after.every((v) => v <= 0.65) && Math.abs(after.at(-1)!) <= 0.3, `after ${after.map((v) => v.toFixed(2)).join(' ')}`);
        // b is high for the schedule's sake, no fault of the heat curve's: no day with it is a sample.
        assert.ok(store.samples.every((x) => x.day <= Math.floor(SIM_START_SLOT / DAY) + 5), `samples on days ${store.samples.map((x) => x.day).join(' ')}`);
        assert.deepEqual([...homes], [21], 'the home target stays 21: Setup says nothing about a lowered thermostat');
        // Only the first night's 17, never seen before, opens the Comfortable window; the profile's weight after it.
        assert.equal(windows.size, 1);
    });

    test(`${name}: while the model learns the loop is damped: within 0.3 K from day 4, never 0.2 K above`, async (t) => {
        // A new install: a curve 3 K short, no house model for the first 7 days.
        const loop = new Loop({house, profile: 'comfort', target: 22, noModel: (s) => s < SIM_START_SLOT + 7 * DAY});
        await loop.run(12 * DAY);
        const means: {day: number; error: number}[] = [];
        for (let s = SIM_START_SLOT + DAY; s <= SIM_START_SLOT + 12 * DAY; s += 4)
            means.push({day: (s - SIM_START_SLOT) / DAY, error: loop.dayMean(s) - 22});
        const worst = Math.max(...means.filter((m) => m.day >= 4).map((m) => Math.abs(m.error)));
        const over = Math.max(...means.map((m) => m.error));
        t.diagnostic(`worst from day 4 ${worst.toFixed(2)} K, most above ${over.toFixed(2)} K; day means `
            + means.filter((m) => Number.isInteger(m.day)).map((m) => m.error.toFixed(2)).join(' '));
        // Numbers 2026-12-26: radiator 0.16 / 0.09, slab 0.26 / 0.10.
        assert.ok(worst <= 0.3, `the 24 h mean ${worst.toFixed(2)} K off from day 4`);
        assert.ok(over <= 0.2, `the 24 h mean ran ${over.toFixed(2)} K above`);
    });
}

// The app down for hours (Homey rebooting, an update): the pump's write lapses after about 5 min
// and it runs on its own sensor. Stepping the missed slots at the bias last fed credited heat the
// house never got, and b climbed 1-3 K (2026-11-28).
for (const [name, house] of HOUSES) {
    for (const hours of [8, 24]) {
        test(`${name}: the app down ${hours} h, the pump on its own sensor: b does not climb`, async (t) => {
            const loop = new Loop({house, profile: 'comfort', target: 22, ownSensor: true});
            await loop.run(6 * DAY);
            const before = loop.state.baseOffset!.b;
            await loop.feed.stop('mode_off', false);
            await loop.run(hours * 4);
            loop.start();
            const at = loop.state.slot;
            await loop.run(3 * DAY);
            const most = Math.max(...loop.log.filter((l) => l.slot >= at).map((l) => l.b));
            t.diagnostic(`b ${before.toFixed(2)} before, at most ${most.toFixed(2)} after, ${loop.state.baseOffset!.b.toFixed(2)} at the end`);
            // The cold day after 24 h is in the mean (a radiator house 0.56 K, 2026-12-26); it goes again.
            assert.ok(most - before <= 0.6, `b climbed ${(most - before).toFixed(2)} K`);
            assert.ok(Math.abs(loop.dayMean(at + 3 * DAY) - 22) <= 0.15, `day 3 mean ${loop.dayMean(at + 3 * DAY).toFixed(2)}`);
        });
    }
}

// ---- A schedule for the night and the workday: 8 h a day at the thermostat ----

test('radiator: 17 °C at night and 19 °C in the workday: the hours at 21 °C hold it', async (t) => {
    const loop = new Loop({house: RADIATOR_HOUSE, profile: 'balanced', target: 21});
    const lit: number[] = [];
    for (let d = 0; d < 21; d++) {
        const from = loop.log.length;
        for (let k = 0; k < DAY; k++) {
            const h = hourOf(loop.state.slot);
            const want = d < 4 ? 21 : h >= 22 || h < 6 ? 17 : h >= 8 && h < 16 ? 19 : 21;
            if (want !== loop.state.target) loop.setTarget(want);
            await loop.step();
        }
        lit.push(mean(loop.log.slice(from).filter((l) => l.target === 21).map((l) => l.ti)) - 21);
    }
    t.diagnostic(`the hours at 21 °C, day by day: ${lit.map((v) => v.toFixed(2)).join(' ')}, b ${loop.state.baseOffset!.b.toFixed(2)}`);
    assert.ok(lit.slice(16).every((v) => Math.abs(v) <= 0.15), `the hours at 21 °C ${lit.slice(16).map((v) => v.toFixed(2)).join(' ')}`);
});

// ---- Hot water, as a family uses it ----

for (const [name, house] of HOUSES) {
    test(`${name}: 2½ h of hot water a day, planned or not, holds the thermostat`, async (t) => {
        // 05:00–06:30 and 20:00–21:00: known 6 h ahead (Autopilot's own runs), or not at all.
        const water = (s: number) => { const k = (s - SIM_START_SLOT) % DAY; return (k >= 20 && k < 26) || (k >= 80 && k < 84); };
        for (const profile of ['comfort', 'balanced'] as const) for (const known of [24, 0]) {
            const loop = new Loop({house, profile, target: 22, water, waterKnown: known});
            // Learned first, from a curve 3 K short: a slab takes 11 days with this much hot water.
            await loop.run(21 * DAY);
            const days = Array.from({length: 9}, (_, d) => loop.dayMean(SIM_START_SLOT + (13 + d) * DAY) - 22);
            t.diagnostic(`${profile}, ${known ? 'known 6 h ahead' : 'unplanned'}: day means ${days.map((d) => d.toFixed(2)).join(' ')}, b ${loop.state.baseOffset!.b.toFixed(2)}`);
            assert.ok(days.every((d) => Math.abs(d) <= 0.15), `${profile}: ${days.map((d) => d.toFixed(2)).join(' ')}`);
        }
    });
}
