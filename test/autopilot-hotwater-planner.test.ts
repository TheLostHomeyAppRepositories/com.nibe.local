import {test} from 'node:test';
import assert from 'node:assert';
import {DEFAULT_RESERVE_LITRES, DUE_SLOTS, MIN_CHARGE_KWH, MIN_FULL_RUN_KWH, PlanInput, PlanSlot, SLOT_H, drawsFor, heatAt, plan, plannedHours, reserveKwh, tankHeat, tempOf} from '../lib/autopilot/hotwater-planner';
import {DayProfile, RUN_FLOOR_SHARE, chargeMinutes, runRate} from '../lib/autopilot/hotwater-learner';

const near = (actual: number, expected: number, tolerance: number, what: string) =>
    assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: expected ${expected} ± ${tolerance}, got ${actual}`);

// The S1155's numbers: 176 L tank, 6 kWh heat an hour, COP 2.9 at 48 °C falling 0.02 per K.
const tank = {litres: 176, inletC: 10};
const charge = {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50};
const loss = {base: 0.03, perKwh: 0.01, samples: 50};

/** 24 h from midnight, 15-min slots: price by hour, draw kWh per hour by hour. */
function day(price: (h: number) => number, draw: (h: number) => number, extra: (h: number) => Partial<PlanSlot> = () => ({})): PlanSlot[] {
    return Array.from({length: 96}, (_, k) => {
        const h = Math.floor(k / 4);
        return {price: price(h), draw: draw(h) / 4, ...extra(h)};
    });
}
const input = (slots: PlanSlot[], over: Partial<PlanInput> = {}): PlanInput => ({
    slots, stored: heatAt(tank, 45), charging: false, tank, charge, loss, reserve: reserveKwh(60), minC: 45, maxC: 60, ...over,
});
const hourOf = (slot: number) => Math.floor(slot / 4);

// Night cheap, a cheap midday, an expensive evening: the S1155's November shape.
const price = (h: number) => h < 6 ? 1.9 : h >= 11 && h < 15 ? 2.2 : h >= 16 && h < 21 ? 3.3 : 2.7;
const evening = (h: number) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.6 : 0;

test('heatAt and tempOf are inverses', () => {
    near(tempOf(tank, heatAt(tank, 55)), 55, 1e-9, 'round trip');
    near(heatAt(tank, 60), 176 * 50 * 4.186 / 3600, 1e-9, 'heat at 60 °C');
});

test('charges land in cheap hours before the peaks, never in the expensive evening', () => {
    const p = plan(input(day(price, evening)));
    assert.ok(p.charges.length >= 1);
    for (const c of p.charges)
        for (let k = c.start; k < c.end; k++) assert.ok(!(hourOf(k) >= 16 && hourOf(k) < 21), `charge in the evening at slot ${k}`);
    assert.strictEqual(p.shortfall, 0, 'the reserve holds');
    assert.ok(p.stored.every((s) => s >= reserveKwh(60) - 1e-6), 'never below the reserve');
});

test('the target follows what has to be covered: a bigger evening needs a hotter charge', () => {
    // Start near the reserve, so both evenings need a charge before them.
    const low = {stored: reserveKwh(80)};
    const small = plan(input(day(price, (h) => h >= 18 && h <= 19 ? 1.2 : 0), low));
    const big = plan(input(day(price, (h) => h >= 17 && h <= 21 ? 1.9 : 0), low));
    const lastBefore = (p: ReturnType<typeof plan>) => p.charges.filter((c) => hourOf(c.start) < 17).pop()!;
    assert.ok(lastBefore(big).targetC > lastBefore(small).targetC,
        `big ${lastBefore(big).targetC} °C vs small ${lastBefore(small).targetC} °C`);
    for (const c of [...small.charges, ...big.charges]) assert.ok(c.targetC >= 45 && c.targetC <= 60);
});

test('solar surplus pulls the charge into the sunny hours and makes it hotter', () => {
    const sunny = day(() => 2.5, evening, (h) => h >= 11 && h < 15 ? {surplusKw: 3, exportPrice: 0.6} : {});
    const p = plan(input(sunny));
    const midday = p.charges.find((c) => hourOf(c.start) >= 11 && hourOf(c.start) < 15);
    assert.ok(midday, 'a charge in the surplus');
    assert.ok(midday!.surplusShare > 0.9, `surplus share ${midday!.surplusShare}`);
    const cloudy = plan(input(day(() => 2.5, evening)));
    const hottest = (q: ReturnType<typeof plan>) => Math.max(...q.charges.map((c) => c.targetC));
    assert.ok(hottest(p) >= hottest(cloudy), 'surplus is stored hotter, never cooler');
    assert.ok(p.cost < cloudy.cost);
});

test('no charge starts in a reserved slot', () => {
    const slots = day(price, evening, (h) => h < 6 || (h >= 11 && h < 15) ? {reserved: true} : {});
    const p = plan(input(slots));
    for (const c of p.charges) assert.ok(!slots[c.start].reserved, `started in reserved slot ${c.start}`);
});

test('a charge already running goes on to the Large stop in force', () => {
    const p = plan(input(day(() => 3.3, () => 0), {charging: true, runningTargetC: 55, stored: heatAt(tank, 40)}));
    assert.strictEqual(p.charges[0].start, 0);
    near(p.charges[0].targetC, 55, 1, 'ends at the running stop');
    assert.strictEqual(p.startNow, false, 'nothing new to start');
});

test('a running charge ends at its stop instead of holding the tank there through the day\'s draws', () => {
    const p = plan(input(day(() => 2.7, evening), {charging: true, runningTargetC: 50, stored: heatAt(tank, 30)}));
    const run = p.charges[0];
    assert.strictEqual(run.start, 0);
    assert.ok(run.end <= 8, `ran until slot ${run.end}`);
    near(run.targetC, 50, 1, 'ends at the running stop');
});

test('a tank under the reserve charges now at any price; one above it waits for the hour it is needed', () => {
    const draws = (h: number) => h < 3 ? 2 : 0;
    const under = plan(input(day(() => 3.3, draws), {stored: reserveKwh(50)}));
    assert.ok(under.startNow, 'below the reserve: now');
    const above = plan(input(day(() => 3.3, draws), {stored: reserveKwh(80)}));
    assert.ok(above.charges[0].start < 4, 'within the hour');
    assert.strictEqual(above.shortfall, 0, 'and the reserve holds');
});

test('a small top-up waits for a proper charge', () => {
    // Prices flat, a slow trickle of draws: the plan would add a sliver now; it is not started.
    const p = plan(input(day(() => 2.5, () => 0.3), {stored: reserveKwh(66)}));
    if (p.charges[0]?.start === 0) assert.ok(p.charges[0].heat >= 4 || p.startNow === false);
});

test('a need under the minimum is heated as one minimum run in the cheapest hour, not slid later', () => {
    // 2026-11-19: night prices rising gently towards the morning, showers at 7 and 8. The charge
    // the morning needs is under the 4 kWh minimum; held each replan, it slid from about 03:00 to
    // the morning and cost more. The plan now prices only runs that can start, so it heats the
    // minimum at 03:00. Replanned slot by slot here, as the device does.
    const night = (h: number) => h < 7 ? 1 + h * 0.02 - (h === 3 ? 0.03 : 0) : 1.2;
    const slots = day(night, (h) => h === 7 ? 2.5 : h === 8 ? 1.5 : 0).map((s, k) => ({...s, price: s.price + (k % 4) * 0.001}));
    let stored = heatAt(tank, 30), started: number | undefined, heat = 0;
    for (let k = 0; k < 40 && started === undefined; k++) {
        const p = plan(input(slots.slice(k, k + 40), {stored, reserve: reserveKwh(40), minC: 40}));
        if (p.startNow) { started = k; heat = p.charges[0].heat; }
        stored = Math.max(0, stored - slots[k].draw - (loss.base + loss.perKwh * stored) * SLOT_H);
    }
    assert.ok(started !== undefined && hourOf(started) === 3, `started in hour ${started === undefined ? '-' : hourOf(started)}`);
    assert.ok(heat >= MIN_CHARGE_KWH, `a run of at least the minimum (${heat} kWh)`);
});

test('a plan holds no run smaller than the minimum unless it heats the tank to the top', () => {
    // 2026-12-11: the plan priced 13:00 plus a 2.7 kWh top-up at 18:30 that the start rule would
    // never have started. Midday dip, evening showers, a tank from nearly empty to nearly full.
    const slots = day((h) => (h >= 11 && h < 15 ? 2.9 : 3.4) + (h >= 17 && h < 20 ? 0.1 : 0),
        (h) => h === 7 ? 1.5 : h === 19 ? 2.5 : h === 21 ? 1.5 : 0);
    for (let c = 35; c <= 58; c += 1) {
        const p = plan(input(slots, {stored: heatAt(tank, c), reserve: reserveKwh(40), topC: c}));
        for (const ch of p.charges) {
            assert.ok(ch.heat >= MIN_CHARGE_KWH - 1e-9 || (ch.targetC >= 59 && ch.heat >= MIN_FULL_RUN_KWH - 1e-9),
                `from ${c} °C: ${ch.heat.toFixed(2)} kWh at slot ${ch.start} to ${ch.targetC} °C`);
        }
    }
});

test('a charge planned for now either starts or is planned for later: it never slides', () => {
    // 2026-12-06 and 12-07, 18:15: each round put a 2–4 kWh run in the current slot and held it as
    // too small, while the status said it was heating. Evening showers from 19:00, the evening
    // dearer than the night, a well-filled tank: replanned slot by slot.
    const slots = Array.from({length: 48}, (_, k) => {
        const h = (19 + k / 4) % 24;
        return {price: 3 + (h < 21 && h >= 17 ? 1 : h < 6 ? -1 : 0) + (k % 3) * 0.1, draw: h >= 19 && h < 22 ? 0.6 : h >= 6 && h < 8 ? 0.6 : 0};
    });
    let slid = 0;
    for (let litres = 120; litres <= 180; litres += 5) for (let k = 0; k < 8; k++) {
        const p = plan(input(slots.slice(k), {stored: reserveKwh(litres), reserve: reserveKwh(40), topC: 50}));
        if (p.charges[0]?.start === 0 && !p.startNow) slid++;
    }
    assert.strictEqual(slid, 0);
});

test('a nearly full tank is not topped up for being in the cheapest slot', () => {
    const slots = day((h) => h === 0 ? 1 : 1.5, (h) => h === 6 ? 6 : h === 7 ? 4 : 0);
    const p = plan(input(slots, {stored: heatAt(tank, 59.5), reserve: reserveKwh(40)}));
    if (p.charges[0]?.start === 0 && p.charges[0].heat < 1) assert.strictEqual(p.startNow, false);
});

test('equal prices up to the need keep the minimum: waiting costs nothing', () => {
    const slots = day(() => 1, (h) => h === 7 ? 2.5 : h === 8 ? 1.5 : 0).slice(12, 40);
    const p = plan(input(slots, {stored: heatAt(tank, 40), reserve: reserveKwh(40), minC: 40}));
    if (p.charges[0]?.start === 0 && p.charges[0].heat < 4) assert.strictEqual(p.startNow, false);
});

test('a full tank and no draws: nothing to do', () => {
    const p = plan(input(day(price, () => 0), {stored: heatAt(tank, 58)}));
    assert.strictEqual(p.charges.length, 0);
    assert.strictEqual(p.startNow, false);
});

test('a hot top vouches for the reserve: a settling estimate is not rescued at a peak price', () => {
    // After the bath: the estimate under the reserve, the top still at 49 °C, a cheap slot later.
    const slots = day((h) => h < 3 ? 3.3 : 1.5, (h) => h === 20 ? 1.5 : 0);
    const low = {stored: reserveKwh(30), reserve: reserveKwh(DEFAULT_RESERVE_LITRES)};
    assert.ok(plan(input(slots, low)).startNow, 'trusting the estimate alone: charge now');
    const p = plan(input(slots, {...low, topC: 49}));
    assert.strictEqual(p.startNow, false, 'the top says the water is there: wait');
    assert.ok(p.charges.length >= 1 && hourOf(p.charges[0].start) >= 3, 'and charge when it is cheap');
    assert.ok(plan(input(slots, {...low, topC: 40})).startNow, 'a cold top: the reserve really is gone');
});

test('the reserve is on by default at about a shower, and 0 turns it off', () => {
    assert.strictEqual(DEFAULT_RESERVE_LITRES, 40);
    const p = plan(input(day(() => 3.3, () => 0), {stored: reserveKwh(10), reserve: 0}));
    assert.strictEqual(p.startNow, false, 'off: nothing bought at a peak to hold a floor');
});

/** A day with a morning and an evening peak whose hours sum past the day totals, as clipped
 *  hourly draws do (measured: 21.8 kWh of hours against a 13.9 kWh mean day). */
const noisyDay = (): DayProfile => {
    const hours = new Array(24).fill(0.4), p80 = new Array(24).fill(1.2);
    hours[7] = hours[19] = 3; p80[7] = p80[19] = 6;
    return {days: 20, hours, p80, daily: 14, dailyP80: 21};
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test('a planned day adds up to between the mean day and the busy day, not to every hour busy at once', () => {
    const p = noisyDay();
    assert.ok(sum(p.hours) + 0.5 * sum(p.p80.map((v, h) => v - p.hours[h])) > 25, 'read hour by hour it plans over 25 kWh');
    const planned = plannedHours(p);
    assert.ok(Math.abs(sum(planned) - (14 + 0.5 * 7)) < 1e-9, `planned ${sum(planned)}`);
    assert.ok(Math.abs(sum(plannedHours(p, 0)) - 14) < 1e-9, 'blend 0 is the mean day');
    assert.ok(Math.abs(sum(plannedHours(p, 1)) - 21) < 1e-9, 'blend 1 is the busy day');
});

test('the planned draws keep the profile\'s shape: the peaks stay the peaks', () => {
    const planned = plannedHours(noisyDay());
    const order = planned.map((v, h) => [v, h]).sort((a, b) => b[0] - a[0]).map(([, h]) => h);
    assert.deepStrictEqual(order.slice(0, 2).sort((a, b) => a - b), [7, 19]);
});

test('without day totals the hours are planned as they are', () => {
    const p = {...noisyDay(), daily: NaN, dailyP80: NaN};
    assert.deepStrictEqual(plannedHours(p), p.hours.map((m, h) => m + 0.5 * (p.p80[h] - m)));
});

test('drawsFor gives each slot a quarter of its hour, and nothing on an away day', () => {
    const p = noisyDay(), planned = plannedHours(p);
    assert.deepStrictEqual(drawsFor([p, p, undefined], [7, 19, 7]), [planned[7] * SLOT_H, planned[19] * SLOT_H, 0]);
});

test('with quarters, an hour\'s draw lands in its first slot; a mid-hour start keeps what is left', () => {
    const p = noisyDay(), planned = plannedHours(p);
    assert.deepStrictEqual(drawsFor([p, p, p, p, p], [7, 7, 7, 8, 8], undefined, [2, 3, 0, 0, 1]),
        [planned[7] * 2 * SLOT_H, 0, planned[7], planned[8], 0]);
    const spread = drawsFor(Array(8).fill(p), [7, 7, 7, 7, 8, 8, 8, 8]);
    const front = drawsFor(Array(8).fill(p), [7, 7, 7, 7, 8, 8, 8, 8], undefined, [0, 1, 2, 3, 0, 1, 2, 3]);
    near(front.reduce((a, b) => a + b, 0), spread.reduce((a, b) => a + b, 0), 1e-9, 'same total');
});

test('a due charge starts now instead of sliding behind late draws', () => {
    // Flat prices, a big draw expected in an hour: the plan wants to charge just before it.
    const slots = day(() => 2, (h) => h === 1 ? 8 : 0).slice(0, 32);
    const low = {stored: reserveKwh(80), reserve: reserveKwh(40), maxC: 60};
    const later = plan(input(slots, low));
    const first = later.charges[0];
    assert.ok(first && first.start > 0 && first.start <= DUE_SLOTS, `planned at slot ${first?.start}`);
    assert.strictEqual(later.startNow, false, 'not yet due: wait');
    assert.strictEqual(plan(input(slots, {...low, due: true})).startNow, true, 'due: start now');
    const far = day(() => 2, (h) => h === 4 ? 8 : 0).slice(0, 32);
    const p = plan(input(far, {...low, due: true}));
    assert.ok(p.charges[0].start > DUE_SLOTS, 'the need moved hours away');
    assert.strictEqual(p.startNow, false, 'a charge the plan no longer wants soon is not forced');
});

test('a due charge does not start early when the tank is already above its target', () => {
    // 2026-11-15 13:15: a full tank, a big draw expected in an hour, the charge after it due. Its
    // target is for the tank after the draw, under the tank now: starting now would heat nothing.
    const slots: PlanSlot[] = Array.from({length: 32}, (_, k) => ({price: 2, draw: k === 1 ? 6 : k === 5 ? 4 : 0}));
    const full = {stored: heatAt(tank, 55), reserve: reserveKwh(40), maxC: 56};
    const p = plan(input(slots, {...full, due: true}));
    const first = p.charges[0];
    assert.ok(first && first.start > 0 && first.start <= DUE_SLOTS, `planned at slot ${first?.start}`);
    assert.ok(heatAt(tank, first.targetC) <= full.stored, `target ${first.targetC} °C under the tank now`);
    assert.strictEqual(p.startNow, false, 'waits for the draw');
});

test('a charge is planned at the tank\'s own rate, so it runs as long as a real one and a warm top-up is slow', () => {
    // The S1155 learned 2026-11-14: the tank gains 6.5 kWh/h half empty, under 2 near full, at 2.3 kW.
    const tankRate = {heatPerHour: 6.1, perKwh: -1.4, atStored: 7, producedPerHour: 6.5, kw: 2.3, cop: 2, copPerK: 0, atTop: 50, samples: 20};
    // Cheap for 4 h, then dear, with the morning's showers after: charge now, and fill it.
    const morning = day((h) => (h < 4 ? 1 : 4), (h) => (h >= 6 && h < 10 ? 2 : 0)).slice(0, 48);
    const run = (over: Partial<PlanInput>) => plan(input(morning, {charge: tankRate, reserve: 0, minC: 45, maxC: 58, ...over}));
    // From cold (a top under 40 °C reads 0) to the top: the counter's 6 kWh/h says 1.6 h, the
    // tank's own rate about 1.75 h; real charges from cold took 1.4–2.2 h.
    const cold = run({stored: 0, minChargeKwh: 0});
    const first = cold.charges[0];
    assert.ok(first, 'a charge');
    const hours = (first.end - first.start) * SLOT_H;
    assert.ok(hours >= 1.5 && hours <= 2.5, `cold to ${first.targetC} °C in ${hours} h`);
    // Electricity is what the compressor draws while it runs: 2.3 kW for the run.
    near(first.electricity, 2.3 * hours, 0.6, 'electricity');
    // A top-up from 50 °C to the top costs more per kWh stored than the cold charge (about 40 % here).
    const warm = run({stored: heatAt(tank, 50), minChargeKwh: 0}).charges[0];
    assert.ok(warm, 'a top-up');
    assert.ok(warm.electricity / warm.heat > 1.25 * first.electricity / first.heat, 'a warm top-up is dearer per kWh');
    assert.ok(cold.charges.every((c) => c.targetC <= 58), 'never past the ceiling');
});

test('a planned charge ends when it fills the tank: no holding it full for hours to skip a start', () => {
    // Cheap evening, dear night and morning, showers at 07 and 08: one charge fills the tank and
    // stops; the morning gets its own charge if it needs one, never one run from 21 to the morning.
    const slots = day((h) => (h >= 18 && h < 22 ? 1 : 3), (h) => (h === 7 || h === 8 ? 3 : 0));
    const p = plan(input(slots, {stored: reserveKwh(60), maxC: 58}));
    const top = heatAt(tank, 58);
    for (const c of p.charges) {
        for (let k = c.start + 1; k < c.end; k++)
            assert.ok(p.stored[k] < top - 0.1 + 1e-9, `charge ${c.start}–${c.end} still running at slot ${k} with the tank full`);
    }
});

test('risk: expected overrun fills more before a dear evening, and only then', () => {
    // 15:00, stored just above the reserve, a dear evening draw: the plain plan fills what the forecast needs.
    const slots = day(price, (h) => h >= 18 && h <= 19 ? 1.4 : 0).slice(60);
    const base = input(slots, {stored: reserveKwh(60) + 0.3});
    const plain = plan(base), risky = plan({...base, risk: {overrun: 4}});
    const heat = (p: ReturnType<typeof plan>) => p.charges.reduce((s, c) => s + c.heat, 0);
    assert.ok(heat(risky) > heat(plain) + 0.5, `risky ${heat(risky)} vs plain ${heat(plain)} kWh`);
    assert.ok(risky.charges[0].targetC > plain.charges[0].targetC, 'hotter fill');
    for (const c of risky.charges) assert.ok(hourOf(c.start + 60) < 16, `charge starts in the dear block at slot ${c.start}`);
});

test('risk: flat prices make the margin free, so the plan is unchanged', () => {
    const slots = day(() => 2.5, evening);
    const a = plan(input(slots)), b = plan({...input(slots), risk: {overrun: 2}});
    assert.deepStrictEqual(b.charges.map((c) => [c.start, c.end]), a.charges.map((c) => [c.start, c.end]));
});

test('risk: off by default and with zero chance', () => {
    const slots = day(price, evening);
    const a = plan(input(slots)), b = plan({...input(slots), risk: {overrun: 0}});
    assert.deepStrictEqual(b.charges.map((c) => [c.start, c.end]), a.charges.map((c) => [c.start, c.end]));
});

test('a lukewarm tank plans a shorter, cheaper run: its heat above the inlet counts once the run starts', () => {
    // 2026-12-10, 08:00: BT6 35 °C, top 40 °C, 6 L usable. The litres alone planned the run as from cold.
    const slots = day(() => 2, (h) => h === 7 ? 1 : 0);
    const cold = {...input(slots), stored: 6 * 30 * 4.186 / 3600, reserve: reserveKwh(40), minC: 47, maxC: 56};
    const warm = {...cold, heat: tankHeat(tank, 40, 35)};
    const a = plan(cold), b = plan(warm);
    assert.ok(a.startNow && b.startNow, 'under the reserve, both heat now');
    const [ca, cb] = [a.charges[0], b.charges[0]];
    assert.ok(cb.end - cb.start < ca.end - ca.start, `lukewarm run ${cb.end - cb.start} slots, from cold ${ca.end - ca.start}`);
    assert.ok(cb.electricity < ca.electricity && cb.heat < ca.heat);
    // The draw before the run is met from the usable litres only: the hidden heat waits for a run.
    assert.equal(b.stored[0], cold.stored);
});

test('without both sensors, or with the litres already above them, the plan is as before', () => {
    const slots = day(price, evening);
    const base = plan(input(slots));
    assert.deepEqual(plan(input(slots, {heat: undefined})), base);
    assert.deepEqual(plan(input(slots, {heat: heatAt(tank, 30)})).charges, base.charges);
    assert.equal(tankHeat(tank, 40, undefined), undefined);
});

test('a run near full still goes at a share of the compressor rate, not toward zero', () => {
    // A learned line: 0.3 kWh/h at 9.5 kWh, so 56 °C took four hours.
    const learned = {heatPerHour: 5.25, perKwh: -1.65, atStored: 6.42, producedPerHour: 5.64, cop: 2.6, copPerK: 0, atTop: 46, samples: 24};
    assert.ok(Math.abs(runRate(learned, 9.5) - RUN_FLOOR_SHARE * 5.64) < 1e-9);
    assert.equal(runRate(learned, 4), 5.64);
    const t = {litres: 175, inletC: 8};
    const minutes = chargeMinutes(learned, tankHeat(t, 40, 35)!, heatAt(t, 56));
    assert.ok(minutes >= 60 && minutes <= 110, `lukewarm to 56 °C: ${minutes} min, measured about 80`);
});


test('water about to go under 40 °C is heated for a use after that, not for one before', () => {
    const flat = {loss: {base: 0, perKwh: 0, samples: 1}, stored: heatAt(tank, 41), reserve: 0};
    const at = (hour: number) => plan(input(day(() => 2, (h) => h === hour ? 3 : 0), {...flat, coldFrom: 40}));
    assert.equal(at(8).shortfall, 0);
    assert.deepEqual(at(8).charges, [], 'the use at 08:00 comes before it is cold');
    assert.ok(at(16).charges.some((c) => c.start < 64), 'the use at 16:00 needs a run');
    assert.equal(at(16).shortfall, 0);
    assert.ok(!plan(input(day(() => 2, (h) => h === 16 ? 3 : 0), flat)).charges.some((c) => c.start < 64), 'which the litres alone would not show');
});

test('the reserve is heated before the water goes cold, at the best hour', () => {
    const base = {loss: {base: 0, perKwh: 0, samples: 1}, stored: heatAt(tank, 42), reserve: reserveKwh(40)};
    const p = plan(input(day(price, () => 0), {...base, coldFrom: 60}));
    assert.ok(p.charges[0].start < 60 && p.shortfall === 0);
    assert.ok(p.charges.every((c) => slotsCheap(c.start)), 'in the cheap night');
    assert.ok(!p.rescue && !p.startNow === (p.charges[0].start > 0));
});
const slotsCheap = (k: number) => hourOf(k) < 6;

test('the reserve holds from reserveFrom only', () => {
    const low = {stored: 0, heat: heatAt(tank, 40)};
    assert.ok(plan(input(day(price, () => 0), low)).rescue);
    const p = plan(input(day(price, () => 0), {...low, reserveFrom: 96, awayAtEnd: true}));
    assert.deepEqual([p.rescue, p.startNow, p.charges.length, p.shortfall], [false, false, 0, 0]);
});
