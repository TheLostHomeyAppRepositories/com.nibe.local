/** Slice 4: solar surplus, the live lever and the day type. */
import {test} from 'node:test';
import assert from 'node:assert';
import {HotwaterModel, localClock} from '../lib/autopilot/hotwater-learner';
import {dailyPlan, hotwaterShadowStep} from '../lib/autopilot/hotwater-plan';
import {slotOf} from '../lib/autopilot/prices';
import {ExportBucket, LIVE_MIN_READINGS, MIN_SUNNY_HOURS, SUNNY_GHI, exportBuckets, fitSurplus, gridMeter,
    gridMeters, hourlyGhi, mergeBuckets, peakExportKw, solarDevices, liveSurplusKw, liveSurplusW, sunNow,
    surplusForecast} from '../lib/autopilot/hotwater-surplus';
import {BELOW_TARGET_K, DEMAND_LARGE, DEMAND_SMART, MAX_RESCUE_STARTS_PER_DAY, MAX_STARTS_PER_DAY, MAX_STOP_WRITES_PER_DAY, countFor, leverDecision} from '../lib/autopilot/hotwater-lever';
import {awayOn, dayTypeAt, defaultDayType, plannedDayTypeAt, readDayType, readDaysOff, recordAway, recordDayType, recordDaysOff, typeSet} from '../lib/autopilot/day-type';
import {AWAY_CAPABILITY, DAY_TYPE_CAPABILITY, allRoles, autopilotInputs, capabilitySyncPlan, extraCapabilities,
    extraCapabilityOptions, possibleExtraCapabilities} from '../lib/roles';
import {sProfile} from '../drivers/nibe_s/profile';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 5, 9); // a June midnight, UTC

// ---- Surplus ----

test('Open-Meteo radiation is the mean over the hour before its timestamp', () => {
    const ghi = hourlyGhi({hourly: {time: [T0 / 1000 + 3600, T0 / 1000 + 7200], shortwave_radiation: [120, null]}});
    assert.deepStrictEqual([...ghi], [[T0, 120]]);
});

test('coarse Insights buckets keep their span, and finer ones win where both cover a time', () => {
    const step = 6 * HOUR;
    const at = (k: number) => new Date(T0 + k * step).toISOString();
    const coarse = exportBuckets({step, values: [{t: at(0), v: 0}, {t: at(1), v: 6}, {t: at(2), v: 9}]});
    assert.deepStrictEqual(coarse, [{start: T0 + 3 * HOUR, hours: 6, kwh: 6}, {start: T0 + 9 * HOUR, hours: 6, kwh: 3}]);
    const fine = [{start: T0 + 12 * HOUR, hours: 1, kwh: 1}];
    assert.deepStrictEqual(mergeBuckets([fine, coarse]).map((b) => b.start), [T0 + 3 * HOUR, T0 + 12 * HOUR],
        'the 6-hour bucket overlapping the hourly data is dropped');
    assert.strictEqual(peakExportKw([...coarse, ...fine, {start: T0, hours: 1, kwh: 2.4}]), 2.4);
    assert.strictEqual(peakExportKw(coarse), undefined, 'no hourly data, no peak to show');
});

test('the fit recovers export against sun, and refuses without enough sunny hours or a rising line', () => {
    const ghi = new Map<number, number>();
    const buckets: ExportBucket[] = [];
    for (let h = 0; h < 40; h++) {
        const g = 100 + 20 * h;
        ghi.set(T0 + h * HOUR, g);
        buckets.push({start: T0 + h * HOUR, hours: 1, kwh: 0.006 * g - 0.8});
    }
    ghi.set(T0 + 50 * HOUR, 10); buckets.push({start: T0 + 50 * HOUR, hours: 1, kwh: 3}); // a battery selling at night: ignored
    const fit = fitSurplus(ghi, buckets, T0 + 60 * HOUR)!;
    assert.ok(Math.abs(fit.a - 0.006) < 1e-9 && Math.abs(fit.b + 0.8) < 1e-9, JSON.stringify(fit));
    assert.strictEqual(fit.hours, 40);
    assert.strictEqual(fitSurplus(ghi, buckets.slice(0, MIN_SUNNY_HOURS - 1)), undefined);
    assert.strictEqual(fitSurplus(ghi, buckets.map((b) => ({...b, kwh: 0}))), undefined, 'more sun, no more export: no panels to plan with');
    const ahead = surplusForecast(fit, new Map([[T0, 800], [T0 + HOUR, SUNNY_GHI - 1]]), [T0 + 15 * 60_000, T0 + HOUR, T0 + 2 * HOUR]);
    assert.deepStrictEqual(ahead.map((v) => Math.round(v * 100) / 100), [4, 0, 0]);
});

test('older, coarser history extends the fit: a 6-hour bucket counts only when sunny all through', () => {
    const ghi = new Map<number, number>();
    const buckets: ExportBucket[] = [];
    // Two weeks of winter: 5 sunny hours, too few on their own.
    const now = T0 + 90 * 24 * HOUR;
    for (let h = 0; h < 5; h++) {
        const t = now - 24 * HOUR + h * HOUR, g = 100 + 40 * h;
        ghi.set(t, g); buckets.push({start: t, hours: 1, kwh: 0.005 * g - 0.3});
    }
    assert.strictEqual(fitSurplus(ghi, buckets, now), undefined);
    // Autumn, 6-hour buckets: sunny all through on 4 days, one with a dark hour (left out).
    for (let d = 0; d < 5; d++) {
        const start = now - (60 - d) * 24 * HOUR;
        let kwh = 0;
        for (let h = 0; h < 6; h++) {
            const g = d === 4 && h === 5 ? 20 : 150 + 50 * h + 30 * d;
            ghi.set(start + h * HOUR, g); kwh += 0.005 * g - 0.3;
        }
        buckets.push({start, hours: 6, kwh: d === 4 ? kwh + 5 : kwh});
    }
    const fit = fitSurplus(ghi, buckets, now)!;
    assert.strictEqual(fit.hours, 29);
    assert.ok(Math.abs(fit.a - 0.005) < 1e-9 && Math.abs(fit.b + 0.3) < 1e-9, JSON.stringify(fit));
});

test('live surplus is the export the sun made: a battery selling or no grid meter is none', () => {
    assert.strictEqual(liveSurplusW({totalCumulative: {W: -2500}, totalGenerated: {W: 4000}}), 2500);
    assert.strictEqual(liveSurplusW({totalCumulative: {W: -2500}, totalGenerated: {W: 0}}), 2500, 'export is export, whatever the inverter says');
    assert.strictEqual(liveSurplusW({totalCumulative: {W: 6260}, totalGenerated: {W: 3423}}), 0, 'the sun all going into a battery is no surplus');
    assert.strictEqual(liveSurplusW({totalCumulative: {W: 800}, totalGenerated: {W: 3000}}), 0, 'importing');
    assert.strictEqual(liveSurplusW({totalGenerated: {W: 3000}}), undefined);
    const now = T0 + HOUR;
    const readings = Array.from({length: LIVE_MIN_READINGS}, (_, k) => ({at: now - k * 60_000, w: 2000}));
    assert.strictEqual(liveSurplusKw(readings, now), 2);
    assert.strictEqual(liveSurplusKw(readings.slice(1), now), undefined, 'too few readings yet');
});

test('the grid meter is the one Homey Energy counts; a home without a generator has no surplus', () => {
    const devices = {
        dongle: {energyObj: {cumulative: true, cumulativeExportedCapability: 'meter_power.exported', W: -314}},
        battery: {energyObj: {homeBattery: true, W: -2534}},
        sensor: {energyObj: {cumulative: true, cumulativeExportedCapability: 'meter_power.exported', W: -1199}},
        panels: {energyObj: {generator: true, W: 0}},
    };
    assert.deepStrictEqual(gridMeter(devices, {totalCumulative: {W: -327}}), {id: 'dongle', exported: 'meter_power.exported'});
    assert.strictEqual(gridMeter({battery: devices.battery}, {}), undefined);
    assert.deepStrictEqual(gridMeter(devices, {totalCumulative: {W: -327}}, 'sensor'), {id: 'sensor', exported: 'meter_power.exported'},
        'the owner picked the other meter in setup');
    assert.deepStrictEqual(gridMeter(devices, {totalCumulative: {W: -327}}, 'gone'), {id: 'dongle', exported: 'meter_power.exported'});
    assert.deepStrictEqual(gridMeters(devices, {totalCumulative: {W: -327}}).map((m) => m.id), ['dongle', 'sensor']);
    assert.deepStrictEqual(solarDevices(devices), [{id: 'panels', name: 'panels', w: 0}]);
});

// ---- The planner with surplus ----

const clock = localClock('UTC');
const S0 = slotOf(T0);
const tank = {litres: 176, inletC: 10};
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const model: HotwaterModel = {
    loss: {base: 0.03, perKwh: 0.01, samples: 50},
    charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50},
    profiles: {any: {days: 30, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10},
        working: {days: 20, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10}},
    away: [], days: 30,
};
const prices = new Map(Array.from({length: 96}, (_, k) => [S0 + k, {price: 1.9, spot: 0.6}]));

test('flat prices and a sunny midday: the evening charge moves into the surplus', () => {
    const now = {litres: 150, top: 52};
    const input = {slot: S0 + 28, prices, model, tank, clock, now, dayType: 'working' as const};
    const surplus = new Map(Array.from({length: 96}, (_, k) => {
        const h = Math.floor(k / 4);
        return [S0 + k, h >= 10 && h < 15 ? 3 : 0];
    }));
    const sunny = dailyPlan({...input, surplus});
    assert.ok(!('skip' in sunny));
    const solar = sunny.charges.find((c) => c.reason === 'surplus');
    assert.ok(solar, `a surplus charge: ${JSON.stringify(sunny.charges)}`);
    const h = new Date(solar!.at).getUTCHours();
    assert.ok(h >= 10 && h < 15, `in the sun, at ${h}`);
    assert.ok(solar!.surplusShare >= 0.5);
    const dull = dailyPlan(input);
    assert.ok(!('skip' in dull) && !dull.charges.some((c) => c.reason === 'surplus'));
    assert.ok(sunny.cost < dull.cost, `surplus is cheaper: ${sunny.cost} against ${dull.cost}`);
});

test('surplus right now starts a charge when the tank has room', () => {
    const slot = S0 + 48; // 12:00
    const surplus = new Map([[slot, 3], [slot + 1, 3]]);
    const step = hotwaterShadowStep({slot, prices, model, tank, clock, now: {litres: 90, top: 46}, surplus});
    assert.ok('entry' in step);
    assert.strictEqual(step.entry.action, 'start');
    const none = hotwaterShadowStep({slot, prices, model, tank, clock, now: {litres: 90, top: 46}});
    assert.ok('entry' in none);
    assert.strictEqual(none.entry.action, 'wait');
});

// ---- The lever ----

const fresh = countFor(undefined, '2026-06-09');
const facts = {top: 44, largeStopC: 50, demandMode: 0, allowed: true, spaHotwater: false};

test('a start writes 62 to the planned temperature when it differs, then 697', () => {
    assert.deepStrictEqual(leverDecision(55, facts, fresh), {targetC: 55, writeStop: true});
    assert.deepStrictEqual(leverDecision(50.2, facts, fresh), {targetC: 50.2, writeStop: false}, 'within half a degree: no write');
});

test('in demand mode Large the owner\'s stop is never written: Autopilot chooses when only', () => {
    assert.deepStrictEqual(leverDecision(58, {...facts, demandMode: DEMAND_LARGE}, fresh), {targetC: 50, writeStop: false});
    assert.deepStrictEqual(leverDecision(58, {...facts, demandMode: DEMAND_LARGE, largeStopC: undefined}, fresh),
        {skip: 'no stop reading'});
});

test('the writes are capped per day; past the 62 cap a charge runs to the stop already set', () => {
    const stops = {...fresh, stops: MAX_STOP_WRITES_PER_DAY};
    assert.deepStrictEqual(leverDecision(58, facts, stops), {targetC: 50, writeStop: false});
    assert.deepStrictEqual(leverDecision(58, facts, {...fresh, starts: MAX_STARTS_PER_DAY}), {skip: 'daily limit'});
    assert.deepStrictEqual(countFor({date: '2026-06-08', starts: 3, stops: 3}, '2026-06-09'), fresh, 'a new day resets');
});

test('a rescue under the minimum is not refused by the planned cap, and has a bound of its own', () => {
    const full = {...fresh, starts: MAX_STARTS_PER_DAY};
    assert.ok(MAX_RESCUE_STARTS_PER_DAY > MAX_STARTS_PER_DAY);
    assert.deepStrictEqual(leverDecision(58, facts, full, {rescue: true}), {targetC: 58, writeStop: true});
    assert.deepStrictEqual(leverDecision(58, facts, {...fresh, starts: MAX_RESCUE_STARTS_PER_DAY}, {rescue: true}),
        {skip: 'rescue limit'}, 'its own reason, so it is told and counted apart from the planned cap');
});

test('it stays out of the pump\'s way, and skips a charge that buys nothing', () => {
    assert.deepStrictEqual(leverDecision(55, {...facts, allowed: false}, fresh), {skip: 'hot water off'});
    for (const key of ['allowed', 'spaHotwater', 'demandMode'])
        assert.deepEqual(leverDecision(55, {...facts, [key]: undefined}, fresh, {rescue: true}), {skip: 'unknown permission'});
    assert.deepStrictEqual(leverDecision(55, {...facts, spaHotwater: true}, fresh), {skip: 'smart price adaption'});
    assert.deepStrictEqual(leverDecision(55, {...facts, demandMode: DEMAND_SMART}, fresh), {skip: 'smart control'});
    assert.deepStrictEqual(leverDecision(55, {...facts, top: undefined}, fresh), {skip: 'no tank reading'});
    assert.deepStrictEqual(leverDecision(55, {...facts, top: 55 - BELOW_TARGET_K + 0.5}, fresh), {skip: 'tank hot enough'});
    assert.deepStrictEqual(leverDecision(47, {...facts, top: 47.6, charge: 38, largeStopC: 47}, fresh), {targetC: 47, writeStop: false},
        'after a large draw the top stays hot over cold water: the charge sensor still has a charge to make');
    assert.deepStrictEqual(leverDecision(47, {...facts, top: 47.6, charge: 46, largeStopC: 47}, fresh), {skip: 'tank hot enough'});
});

// ---- The day type ----

const stockholm = localClock('Europe/Stockholm');
const at = (iso: string) => Date.parse(iso);

test('a day type set lasts that local day, then the default days off decide', () => {
    const tue = at('2026-11-10T11:00:00Z');
    let state = recordDayType(undefined, 'free', tue, stockholm);
    assert.strictEqual(dayTypeAt(state, tue - 1, stockholm), 'working', 'earlier the same day: the default');
    assert.strictEqual(dayTypeAt(state, tue, stockholm), 'free');
    assert.strictEqual(dayTypeAt(state, at('2026-11-10T22:59:00Z'), stockholm), 'free', '23:59 local');
    assert.strictEqual(dayTypeAt(state, at('2026-11-10T23:00:00Z'), stockholm), 'working', 'midnight local, still Tuesday in UTC');
    assert.strictEqual(dayTypeAt(state, at('2026-11-14T10:00:00Z'), stockholm), 'free', 'Saturday');
    assert.strictEqual(recordDayType(state, 'free', tue + 1000, stockholm), state, 'the same again the same day changes nothing');
    state = recordDayType(state, 'working', tue + 5000, stockholm);
    assert.strictEqual(dayTypeAt(state, tue + 4999, stockholm), 'free');
    assert.strictEqual(dayTypeAt(state, tue + 5000, stockholm), 'working', 'the last one set that day');
    // A Flow that sets the same type every night: each day is as set.
    for (const day of ['2026-12-23T23:05:00Z', '2026-12-24T23:05:00Z']) state = recordDayType(state, 'free', at(day), stockholm);
    assert.strictEqual(state.log.length, 4);
    assert.strictEqual(dayTypeAt(state, at('2026-12-25T10:00:00Z'), stockholm), 'free', 'the second holiday in a row');
    assert.strictEqual(readDayType({type: 'away', log: []}), undefined);
    assert.strictEqual(readDayType(null), undefined);
    assert.deepStrictEqual(readDayType({type: 'free', log: [{at: 1, type: 'free'}, {at: 'x', type: 'free'}, {at: 2, type: 'away'}]}),
        {type: 'free', log: [{at: 1, type: 'free'}]}, 'away is not a day type');
});

test('the default days off are Saturday and Sunday until others are picked, and a day set stays as set', () => {
    const fri = at('2026-11-13T22:30:00Z'), sat = at('2026-11-13T23:30:00Z');
    assert.strictEqual(defaultDayType(undefined, fri, stockholm), 'working', 'Friday 23:30 local');
    assert.strictEqual(defaultDayType(undefined, sat, stockholm), 'free', 'Saturday 00:30 local, still Friday in UTC');
    assert.strictEqual(dayTypeAt({type: 'working', log: []}, sat, stockholm), 'free', 'the stored placeholder is not a choice');
    // Working that Friday, set by a Flow; then Friday becomes a day off.
    const set = recordDayType(undefined, 'working', at('2026-11-12T23:05:00Z'), stockholm);
    const picked = readDayType(JSON.parse(JSON.stringify(recordDaysOff(set, [5, 0]))))!;
    assert.deepStrictEqual(picked.daysOff, [5, 0], 'kept in the store');
    assert.strictEqual(dayTypeAt(picked, fri, stockholm), 'working', 'the day set stays as set');
    assert.strictEqual(dayTypeAt(picked, at('2026-11-20T10:00:00Z'), stockholm), 'free', 'the next Friday');
    assert.strictEqual(dayTypeAt(picked, sat, stockholm), 'working', 'Saturday is a working day now');
    assert.strictEqual(plannedDayTypeAt(picked, at('2026-11-20T10:00:00Z'), fri, stockholm), 'free', 'the plan reads them ahead');
    assert.strictEqual(defaultDayType(recordDaysOff(undefined, []), sat, stockholm), 'working', 'no days off is an answer');
    assert.deepStrictEqual(readDaysOff([0, 6, 3, 3]), [3, 6, 0], 'week order, once each');
    for (const bad of [undefined, 'x', [7], [1.5], ['1']]) assert.strictEqual(readDaysOff(bad), undefined);
    // Away beside it.
    let away = recordAway({type: 'working', log: []}, true, fri);
    away = recordAway(away, false, sat);
    assert.strictEqual(dayTypeAt(away, fri + 1, stockholm), 'away');
    assert.strictEqual(dayTypeAt(away, sat + 1, stockholm), 'free');
    assert.ok(!typeSet(away), 'Away sets no day type');
});

test('the day type and Away are on Main only, the day type with Autopilot hot water, Away with either', () => {
    for (const role of allRoles) {
        assert.strictEqual(possibleExtraCapabilities(sProfile, role).includes(DAY_TYPE_CAPABILITY), role === 'main', role);
        assert.strictEqual(possibleExtraCapabilities(sProfile, role).includes(AWAY_CAPABILITY), role === 'main', role);
    }
    assert.ok(!extraCapabilities(sProfile, 'main', null).includes(DAY_TYPE_CAPABILITY));
    assert.ok(extraCapabilities(sProfile, 'main', null, 'autopilot').includes(DAY_TYPE_CAPABILITY));
    assert.ok(extraCapabilities(sProfile, 'main', null, 'autopilot').includes(AWAY_CAPABILITY));
    const heatingOnly = extraCapabilities(sProfile, 'main', null, 'off', true);
    assert.ok(heatingOnly.includes(AWAY_CAPABILITY) && !heatingOnly.includes(DAY_TYPE_CAPABILITY), 'heating alone: Away, no day type');
    assert.ok(!extraCapabilities(sProfile, 'hotwater', null, 'autopilot').includes(DAY_TYPE_CAPABILITY));
    assert.ok(!extraCapabilities(sProfile, 'heating', null, 'autopilot').includes(AWAY_CAPABILITY), 'Away is not on Heating');
    assert.ok(extraCapabilityOptions('main', DAY_TYPE_CAPABILITY)?.title?.en);
    assert.strictEqual(extraCapabilityOptions('main', AWAY_CAPABILITY)?.title?.en, 'Away', 'a short title: it has to fit a tile');
    const off = capabilitySyncPlan(sProfile, 'main', null, [DAY_TYPE_CAPABILITY, AWAY_CAPABILITY], 'off');
    assert.ok(off.toRemove.includes(DAY_TYPE_CAPABILITY) && off.toRemove.includes(AWAY_CAPABILITY), 'turning Autopilot off takes them away again');
    assert.ok(sProfile.compose.capabilities.includes(DAY_TYPE_CAPABILITY), 'in the compose superset');
    assert.ok(sProfile.compose.capabilities.includes(AWAY_CAPABILITY), 'in the compose superset');
});

test('Away is a trip beside the day type: a nightly working/free Flow does not end it, and Away leaves the day type as set', () => {
    let state = recordDayType(undefined, 'free', 1000, stockholm);
    state = recordAway(state, true, 2000);
    assert.ok(awayOn(state));
    assert.strictEqual(state.type, 'free', 'the day type is kept');
    state = recordDayType(state, 'working', 3000, stockholm);
    assert.ok(awayOn(state), 'the nightly card keeps Away');
    assert.strictEqual(dayTypeAt(state, 3500, stockholm), 'away', 'the learner files the day as away');
    state = recordAway(state, false, 4000);
    assert.ok(!awayOn(state));
    assert.strictEqual(dayTypeAt(state, 4000, stockholm), 'working', 'back to the type set while away');
    assert.strictEqual(dayTypeAt(state, 2500, stockholm), 'away', 'the trip stays in the history');
    assert.strictEqual(recordAway(state, false, 5000), state, 'off when not away changes nothing');
    assert.ok(awayOn(recordAway(undefined, true, 1)), 'Away with nothing stored');
    assert.deepStrictEqual(readDayType({type: 'free', log: [], away: [{at: 1, on: true}, {at: 2, on: 'x'}]})?.away, [{at: 1, on: true}]);
});

test('live export is the sun\'s only while the forecast has sun', () => {
    const hour = Date.UTC(2026, 10, 14, 9);
    const ghi = new Map([[hour, 180], [hour + 3_600_000, 0]]);
    assert.ok(sunNow(ghi, hour + 20 * 60_000));
    assert.ok(!sunNow(ghi, hour + 70 * 60_000), 'night: a battery selling');
    assert.ok(!sunNow(ghi, hour + 3 * 3_600_000), 'no forecast for the hour');
});

test('a running Autopilot keeps what it reads, whatever was ticked, and gives the owner\'s choice back when off', () => {
    const inputs = autopilotInputs(sProfile, 'hotwater', 'autopilot');
    const spec = sProfile.autopilotHotwater!;
    for (const name of [spec.tank.top, spec.tank.produced, spec.tank.used, spec.tank.litres]) assert.ok(inputs.includes(name), name);
    // The owner switched the whole hot water group and the energy pair off, but chose a tank.
    const selection = {groups: {hotwater: false, energy: false}, overrides: {}, hotwater: {tankId: 'custom', litres: 180}} as any;
    const on = capabilitySyncPlan(sProfile, 'hotwater', selection, [], 'autopilot').wanted;
    for (const name of [spec.tank.top, spec.tank.produced, spec.tank.used, spec.tank.litres, spec.power])
        assert.ok(on.includes(name), `${name} kept while Autopilot runs`);
    const test = capabilitySyncPlan(sProfile, 'hotwater', selection, [], 'test').wanted;
    assert.ok(test.includes(spec.tank.top), 'Simulation reads the same');
    const off = capabilitySyncPlan(sProfile, 'hotwater', selection, on, 'off');
    assert.ok(!off.wanted.includes(spec.tank.top) && off.toRemove.includes(spec.tank.top), 'off: the owner\'s choice is back');
    assert.deepStrictEqual(selection.overrides, {}, 'the stored selection is untouched');
    // Heating keeps what it acts on that lives on the Heating device; Main's readings stay Main's.
    const heat = autopilotInputs(sProfile, 'heating', 'autopilot');
    for (const name of ['measure_degree_minutes_NIBE.h11_degree_minutes', 'measure_temperature.i5_heating_supply', 'target_temperature'])
        assert.ok(heat.includes(name), name);
    assert.ok(!heat.includes('measure_frequency.i1046_compressor'), 'compressor speed is on Main');
    assert.deepStrictEqual(autopilotInputs(sProfile, 'hotwater', 'spa'), []);
});

test('the plan reads days after today from the default days off, whatever type is set today', () => {
    const clock = stockholm;
    // A Flow set working at 00:05 on Friday 11 Dec; the plan runs Friday evening.
    const state = recordDayType(undefined, 'working', at('2026-12-10T23:05:00Z'), clock);
    const fridayEvening = at('2026-12-11T21:00:00Z');
    assert.strictEqual(plannedDayTypeAt(state, at('2026-12-11T22:45:00Z'), fridayEvening, clock), 'working', 'Friday 23:45: today, as set');
    assert.strictEqual(plannedDayTypeAt(state, at('2026-12-11T23:15:00Z'), fridayEvening, clock), 'free', 'Saturday 00:15: the default');
    assert.strictEqual(plannedDayTypeAt(state, at('2026-12-14T07:00:00Z'), fridayEvening, clock), 'working', 'Monday');
    // Once Saturday has come and the Flow set free, today is as set again.
    const set = recordDayType(state, 'free', at('2026-12-11T23:05:00Z'), clock);
    assert.strictEqual(plannedDayTypeAt(set, at('2026-12-12T08:00:00Z'), at('2026-12-11T23:15:00Z'), clock), 'free');
    // Away on now holds for the days ahead.
    const away = recordAway(state, true, at('2026-12-11T10:00:00Z'));
    assert.strictEqual(plannedDayTypeAt(away, at('2026-12-13T08:00:00Z'), fridayEvening, clock), 'away');
    // Until its return time: Sunday 18:00, and the same day once that is today.
    const until = {...away, awayUntil: at('2026-12-13T17:00:00Z')};
    assert.strictEqual(plannedDayTypeAt(until, at('2026-12-13T16:45:00Z'), fridayEvening, clock), 'away');
    assert.strictEqual(plannedDayTypeAt(until, at('2026-12-13T17:00:00Z'), fridayEvening, clock), 'free');
    assert.strictEqual(plannedDayTypeAt(until, at('2026-12-14T07:00:00Z'), fridayEvening, clock), 'working');
    assert.strictEqual(plannedDayTypeAt(until, at('2026-12-13T16:45:00Z'), at('2026-12-13T09:00:00Z'), clock), 'away');
    assert.strictEqual(plannedDayTypeAt(until, at('2026-12-13T18:00:00Z'), at('2026-12-13T09:00:00Z'), clock), 'free', 'back on a Sunday: Friday\'s type ended at midnight');
});
