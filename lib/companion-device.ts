/** What the companion API (app.ts `companion`) reads from one device. The device's methods of the
 *  same names call these. */
import type {NibePumpDevice} from './device';
import {PRIORITY} from './gateway';
import {withApi, IndoorConfig} from './indoor-sensors';
import {OUTDOOR_SENSOR_SETTING} from './autopilot/collector';
import {BackfillField, LogSource, backfillSources} from './autopilot/heating-insights';
import {Ledger, monthReport} from './autopilot/report';
import {Baseline} from './autopilot/savings';
import {PLAN_KEY, SavedPlan} from './autopilot/hotwater-controller';
import {FeedSnapshot} from './autopilot/live';
import {autopilotRuns} from './autopilot/smart-mode';
import {localDateTime} from './autopilot/away';
import {SLOT_MS, localDate} from './autopilot/prices';
import {timelineForDay} from './companion-timeline';
import {CompanionError, PlanCharge, dayPayload, heatingReason, planPayload, slotsOfDate} from './companion';
import {insightsPoints, insightsResolution, readRoomSeries} from './companion-logs';
import {DailyCounters, InsightsWindow, OlderLogs, coolestRoom, hotwaterCostPerDay, insightsPayload, perDay, seasonStart, SensorSeries} from './companion-insights';
import {METER_CAPABILITY} from './roles';
import {SAVINGS_STORE, FIRST_LIVE_STORE, BASELINE_STORE} from './autopilot/device-keys';

// Send the rest of the monthly report promptly while Homey paces the sensor reads.
const ROOM_WAIT_MS = 1_000;

const LOGS_WAIT_MS = 6_000;

export interface InsightsLogs { counters: DailyCounters; sensors: SensorSeries[]; older: OlderLogs }

/** Heating: the status the Heating device shows, as codes. */
export function heatingNow(device: NibePumpDevice, now: number) {
    const setpoint = device.heatingTarget();
    const indoor = Number(device.getCapabilityValue('measure_temperature'));
    const range = device.heatingRange();
    const state = device.smartMode() !== 'off' ? device.heatingFeed?.state : undefined;
    const house = device.autopilot?.houseSummary();
    const {status, reason} = state ? statusReason(device, state, now)
        : {status: 'off' as const, reason: {code: 'off', params: {}, text: device.homey.__('autopilot.heating.status_name.off')}};
    return {
        indoor: Number.isFinite(indoor) ? Math.round(indoor * 10) / 10 : null,
        setpoint: Number.isFinite(setpoint) ? setpoint : null,
        status, reason, range,
        ...status === 'learning' && house ? {learning: {day: house.day, of: house.expect}} : {},
        ...status === 'paused' && state?.stopped ? {paused: {code: state.stopped, text: reason.text}} : {},
    };
}

function statusReason(device: NibePumpDevice, state: FeedSnapshot, at: number) {
    return heatingReason(state, at, device.autopilot?.houseSummary(), {
        t: (key, tokens) => device.homey.__(`autopilot.heating.status.${key}`, tokens),
        time: device.clock, on: (ms) => device.clockOn(ms), temp: (c) => device.celsius(c)});
}

/** Heating: the plan in force, with hot water's heatings beside it. Undefined without one. */
export function heatingPlan(device: NibePumpDevice, now: number, hotwater: PlanCharge[], pricesUntil?: number) {
    const state = device.smartMode() !== 'off' ? device.heatingFeed?.state : undefined;
    const setpoint = device.heatingTarget();
    if (!state || !Number.isFinite(setpoint)) return undefined;
    const plan = planPayload({state, now, setpoint, limits: device.heatingLimits(), pricesUntil, hotwater,
        reason: (at) => statusReason(device, state, at).reason});
    if (!plan) return undefined;
    // The planner starts with the indoor reading from the last closed quarter.
    const initial = device.autopilot?.indoorAt(plan.start / SLOT_MS - 1)?.ti;
    return {...plan, indoorStart: initial == null ? null : Number(initial.toFixed(2))};
}

/** Heating: the month's hot water cost and the lowest reading of any selected indoor sensor.
 *  Read just the room logs here, without waiting for Analysis's meters and counters. */
export async function monthFindings(device: NibePumpDevice, month: string, now: number) {
    const timeZone = device.homey.clock.getTimezone();
    const dateOf = (ms: number) => localDate(ms, timeZone);
    const history = device.autopilot?.snapshot();
    const dates = new Set<string>();
    const [y, m] = month.split('-').map(Number);
    for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) dates.add(`${month}-${String(d).padStart(2, '0')}`);
    const slots = [...dates].flatMap((date) => slotsOfDate(date, dateOf)).filter((s) => s * SLOT_MS < now);
    const hotwater = history && slots.length ? hotwaterCostPerDay(slots, (s) => history.get(s), dateOf) : null;
    const refs = (device.getStoreValue('indoorSensors') as IndoorConfig | undefined)?.sensors ?? [];
    const empty = {hotwater, coolestRoom: null};
    if (!refs.length) return {...empty, coolestRoomStatus: 'no_sensors'};
    if (!slots.length) return {...empty, coolestRoomStatus: 'unavailable'};

    const from = slots[0] * SLOT_MS, until = (slots[slots.length - 1] + 1) * SLOT_MS;
    const resolution = insightsResolution(now - from, 'month');
    const selection = JSON.stringify(refs);
    let cached = device.monthRooms.get(resolution);
    if (!cached || cached.selection !== selection || now - cached.at > 15 * 60_000) {
        const logs = withApi(device.homey, async (api) => {
            const devices = await api.devices.getDevices({$cache: false, $timeout: 10_000});
            return readRoomSeries(api, resolution, refs, devices);
        }, PRIORITY.owner).catch((error: any) => {
            device.log('Companion app: could not read room history:', error?.message ?? error);
            if (device.monthRooms.get(resolution)?.logs === logs) device.monthRooms.delete(resolution);
            return [];
        });
        cached = {at: now, selection, logs};
        device.monthRooms.set(resolution, cached);
    }
    const sensors = await Promise.race([cached.logs, new Promise<null>((resolve) => device.homey.setTimeout(() => resolve(null), ROOM_WAIT_MS))]);
    if (!sensors) return {...empty, coolestRoomStatus: 'loading'};
    const room = coolestRoom(sensors, from, until);
    return {hotwater, coolestRoom: room, coolestRoomStatus: room ? 'ready' : 'unavailable'};
}

function reportLedger(device: NibePumpDevice): Ledger {
    const days = device.getStoreValue(SAVINGS_STORE);
    const start = device.getStoreValue(FIRST_LIVE_STORE);
    const firstLive = typeof start === 'number' ? start : undefined;
    const frozen = device.getStoreValue(BASELINE_STORE) as Baseline | null;
    return {
        role: device.role === 'hotwater' ? 'hotwater' : 'heating',
        days: Array.isArray(days) ? days : [],
        currency: device.priceCurrency(), firstLive,
        firstLiveDate: firstLive === undefined ? undefined : localDate(firstLive, device.homey.clock.getTimezone()),
        baseline: device.role === 'hotwater' ? frozen?.matchedWater : frozen ?? undefined,
        comfort: device.role === 'heating' ? device.comfortLog() : [],
    };
}

/** Heating or hot water: the savings ledger's month. */
export function monthSavings(device: NibePumpDevice, month: string, combined = true) {
    const devices = combined ? device.pumpDevices().filter(d => d.role === 'heating' || d.role === 'hotwater') : [device];
    return monthReport(devices.map(d => reportLedger(d)), month, localDate(Date.now(), device.homey.clock.getTimezone()));
}

/** Heating: a local date's hours from the 15-minute history. */
export async function dayHistory(device: NibePumpDevice, date: string, timelineAt?: number) {
    const history = device.autopilot?.snapshot();
    if (!history) throw new CompanionError('unavailable', 'no heating history on this heat pump');
    const timeZone = device.homey.clock.getTimezone();
    const slots = slotsOfDate(date, (ms) => localDate(ms, timeZone));
    const day = dayPayload(slots, slot => history.get(slot));
    if (timelineAt === undefined) return day;
    const water = device.pumpDevices().find(d => d.role === 'hotwater');
    const recorded = await timelineForDay(slots, timelineAt, slot => history.get(slot),
        device.getStoreValue('autopilotHistoryFile'), water?.getStoreValue('autopilotHotwaterFile'),
        water?.getStoreValue(PLAN_KEY) as SavedPlan | undefined);
    return {...day, recorded};
}

/** This heating season's start for this Homey: 1 September, or 1 March south of the equator. */
export function heatingSeasonStart(device: NibePumpDevice, now: number): number {
    const timeZone = device.homey.clock.getTimezone();
    let southern = false;
    try { southern = Number(device.homey.geolocation?.getLatitude?.()) < 0; } catch { /* no location: north */ }
    return seasonStart(now, southern, (ms) => { const [y, m] = localDate(ms, timeZone).split('-').map(Number); return {y, m}; },
        (y, m) => localDateTime(`1-${m}-${y}`, '00:00', timeZone) ?? Date.UTC(y, m - 1, 1));
}

/** Heating: the Insights screen for a period or a chosen range. The 15-minute history covers the
 *  last 28 days; Homey Insights adds what it doesn't reach (older temperatures and meters), the
 *  function meters, compressor starts and run hours, and the indoor sensors, at the finest
 *  resolution that reaches back to the range's start. Logs that can't be read are left out. */
export async function insightsHistory(device: NibePumpDevice, window: InsightsWindow, now: number, mainDataId: string | undefined) {
    const history = device.autopilot?.snapshot();
    if (!history) throw new CompanionError('unavailable', 'no heating history on this heat pump');
    const timeZone = device.homey.clock.getTimezone();
    const dateOf = (ms: number) => localDate(ms, timeZone);
    const resolution = insightsResolution(now - window.from, 'analysis');
    let cached = device.insightsLogs.get(resolution);
    if (!cached || now - cached.at > 15 * 60_000) {
        cached = {at: now, logs: readInsightsLogs(device, resolution, mainDataId, dateOf).catch((error: any) => {
            device.log('Companion app insights: could not read Insights:', error?.message ?? error);
            device.insightsLogs.delete(resolution); // try again next time
            return {counters: {}, sensors: [], older: {}};
        })};
        device.insightsLogs.set(resolution, cached);
    }
    // Reading the logs takes a while (Homey paces Insights): wait a few seconds, then answer with
    // the history alone and `complete: false`; the read goes on and the companion app asks again.
    const logs = await Promise.race([cached.logs, new Promise<null>((resolve) => device.homey.setTimeout(() => resolve(null), LOGS_WAIT_MS))]);
    const {counters, sensors, older} = logs ?? {counters: {}, sensors: [], older: {}};
    const num = (name: string) => { const v = device.hasCapability(name) ? Number(device.getCapabilityValue(name)) : NaN; return Number.isFinite(v) ? v : undefined; };
    return {...insightsPayload({window, get: (slot) => history.get(slot), localDate: dateOf, counters, sensors, older,
        dmStart: num('measure_degree_minutes_NIBE.h97_dm_start_compressor'),
        dmAdditionDiff: num('measure_degree_minutes_NIBE.h679_dm_diff_start_addition')}), complete: logs !== null};
}

async function readInsightsLogs(device: NibePumpDevice, resolution: string, mainDataId: string | undefined, dateOf: (ms: number) => string): Promise<InsightsLogs> {
    const config = device.getStoreValue('indoorSensors') as IndoorConfig | undefined;
    const numeric: Record<string, string | undefined> = device.profile.autopilotHistory?.numeric ?? {};
    const outdoorRef = device.homey.settings.get(OUTDOOR_SENSOR_SETTING) as LogSource | null;
    const roleOf = (role: string) => device.pumpDevices().find((d) => d.role === role);
    return withApi(device.homey, async (api) => {
        const devices = await api.devices.getDevices({$cache: false, $timeout: 10_000});
        const points = (deviceId?: string, capabilityId?: string) => insightsPoints(api, resolution, deviceId, capabilityId);
        const ownId = await device.homeyDeviceId(api);
        const own = await device.pumpDevicesById(api);
        // Where each history field's capability lives among this pump's devices.
        const src = ownId ? backfillSources(own, ownId, Object.keys(own), {bt1: numeric.te, ti: numeric.ti, tsup: numeric.tsup, tcalc: numeric.tcalc,
            qmeter: numeric.qmeter} as Partial<Record<BackfillField, string>>) : {};
        // Total produced heat isn't a backfill field; find it the same way, under another name.
        const pm = ownId ? backfillSources(own, ownId, Object.keys(own), {emeter: numeric.pmeter}).emeter : undefined;
        const at = (f: BackfillField) => points(src[f]?.deviceId, src[f]?.capabilityId);
        const sent = await at('bt1');
        const older: OlderLogs = {
            sent,
            // The real outdoor temperature: the owner's outdoor sensor, else input 1 itself.
            outdoor: outdoorRef?.deviceId && outdoorRef.capabilityId ? await points(outdoorRef.deviceId, outdoorRef.capabilityId) : sent,
            indoor: await at('ti'), supply: await at('tsup'), calcSupply: await at('tcalc'),
            qmeter: await at('qmeter'), pmeter: await points(pm?.deviceId, pm?.capabilityId),
            meterHeating: await points(await roleOf('heating')?.homeyDeviceId(api), METER_CAPABILITY),
            meterHotwater: await points(await roleOf('hotwater')?.homeyDeviceId(api), METER_CAPABILITY),
        };
        const counters: DailyCounters = {};
        const mainId = await device.pumpDevices().find((d) => String(d.getData().id) === mainDataId)?.homeyDeviceId(api);
        if (mainId) {
            counters.starts = perDay(await points(mainId, 'measure_count_NIBE.i1083_compressor_starts'), dateOf);
            counters.runHours = perDay(await points(mainId, 'measure_hour_NIBE.i1087_compressor_usage_total'), dateOf);
        }
        const sensors = await readRoomSeries(api, resolution, config?.sensors ?? [], devices);
        return {counters, sensors, older};
    }, PRIORITY.owner); // someone has the companion app open and is waiting for it
}

/** Hot water: the tank now and the next heating. */
export function hotwaterNow(device: NibePumpDevice, now: number) {
    const o = autopilotRuns(device.smartMode()) ? device.hotwaterAutopilot?.outlook(Math.floor(now / SLOT_MS), 1) : undefined;
    const litres = device.tankLitresNow(o?.litres);
    const n = o?.next;
    return {
        litres: Number.isFinite(litres) ? Math.round(litres!) : null,
        next: n ? {at: n.at, until: n.at + n.minutes * 60_000, targetC: n.targetC ?? null, reason: n.reason, running: n.running} : null,
    };
}

/** Hot water: the plan's heatings, and where its known prices end. */
export function hotwaterCharges(device: NibePumpDevice, now: number): {charges: PlanCharge[]; pricesUntil?: number} {
    if (!autopilotRuns(device.smartMode()) || !device.hotwaterAutopilot) return {charges: []};
    const charges = device.hotwaterAutopilot.plannedCharges(now).map((c) => ({from: c.at, to: c.at + c.minutes * 60_000,
        targetC: Number.isFinite(c.targetC) ? c.targetC : null, reason: c.reason, nextBigDrawAt: c.nextBigDrawAt,
        solar: c.surplusShare, done: c.done}));
    return {charges, pricesUntil: device.hotwaterAutopilot.pricesUntil()};
}
