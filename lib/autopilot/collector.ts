import {HouseParams} from './model';
/** Collects the Autopilot history for one pump: poll samples from the Heating device, prices
 *  from Homey Energy and weather from Open-Meteo; refits the house model hourly; and runs the
 *  controller in shadow every slot. Reads only; nothing here writes to the pump.
 *  Design: docs/autopilot-plan.md §5.2–5.4, §6, §7.5. */
import {dateFormat} from '../intl';
import {SensorRef, selectedReadings} from '../indoor-sensors';
import {Aggregator, FLAG, Field, History, Sample, SlotContext, encodeRecord} from './history';
import {DayPrices, PriceSlot, SLOT_MS, localDate, nextPriceFetchMs, slotOf} from './prices';
import {pricesFor} from '../gateway-prices';
import {weatherFor} from '../gateway-weather';
import {Place, WEATHER_STALE_MS, WeatherSlot, placeSearchUrl, placesFrom, weatherSlots} from './weather';
import {
    appendJournal, appendLine, deleteHistory, loadHistory, loadJson, modelFileName, saveHistory, saveJson, shadowLogName,
    shadowStateName, trimLines,
} from './store-file';
import {DailyFit, HouseAnswers, HouseFit, drifting, fitHistory, learningDays, READY_DAYS, Readiness, readiness, recordDailyFit, sunReady} from './house';
import {HouseInsights, houseInsights, insightsLine} from './insights';
import {ForecastBias, forecastCorrection, learnForecastBias, newForecastBias, usableSensor} from './outdoor';
import {SHADOW_PRESETS, ShadowMemory, curveViewOf, shadowForecast, shadowStep, wiredOf} from './shadow';
import {DP_PRESET, shadowOptimise} from './optimiser';
import {PumpThresholds} from './actuator';
import {INDOOR_PLAUSIBLE, LiveEntry, ShiftInput, indoorMean} from './live';
import {gainBetween} from './curve';
import {RECOMMEND_WINDOW_DAYS} from './curve-advice';
import {comfortBias} from './trim';
import {SHIFT_MISSING, ShiftEffect, ShiftSlot, shiftEffect} from './shift-cost';
import {PumpCurve} from './planner';
import {DayReading} from './settling';
import {BackfillLogs, backfillSummary, backfillWindow, insertBackfill, slotsFromInsights, withWeather} from './heating-insights';

const HOUR = 60 * 60 * 1000;
/** App setting: the Homey sensor the owner picked for outdoor, a SensorRef. Setup will write it
 *  (plan §4.2); until then it is set by hand, `homey api apps set-app-setting`. */
export const OUTDOOR_SENSOR_SETTING = 'autopilotOutdoorSensor';
/** App setting: a `Place` the owner searched for, used when the Homey has no location. */
export const LOCATION_SETTING = 'autopilotLocation';
/** App settings named before the feature was Autopilot (2026-11-05), carried over at start: the
 *  rename shipped without this, and the maintainer's Homey lost its outdoor sensor on install. */
export const RENAMED_SETTINGS: [string, string][] = [['smartOutdoorSensor', OUTDOOR_SENSOR_SETTING], ['smartLocation', LOCATION_SETTING]];

/** Moves each old setting to its new name unless the new one is already set; drops the old. */
export function carryRenamedSettings(settings: {get(key: string): unknown; set(key: string, value: unknown): void; unset(key: string): void}) {
    for (const [old, name] of RENAMED_SETTINGS) {
        const value = settings.get(old);
        if (value == null) continue;
        if (settings.get(name) == null) settings.set(name, value);
        settings.unset(old);
    }
}

/** Setup's place search, for a Homey without a location (plan §8). */
export async function searchPlaces(query: string, language = 'en'): Promise<Place[]> {
    if (query.trim().length < 2) return [];
    return placesFrom(await getJson(placeSearchUrl(query, language)));
}
/** Minute readings a slot needs before its sensor mean stands for the slot. */
const SENSOR_MIN_READINGS = 5;
/** Shadow log lines kept: 28 days of slots, trimmed once it passes 30. */
const SHADOW_KEEP = 28 * 96;

/** The pump settings the controller reads, as of the latest poll. */
export interface Controls {
    /** Indoor setpoint (2505), °C. */
    comfort?: number;
    /** Operating mode (237): 0 Auto, 1 Manual, 2 immersion heater only. */
    mode?: number;
    thresholds: PumpThresholds;
}

import {getJson} from '../web';
export {getJson};

/** A saved fit is used at start only while its state is recent: the plan starts from that air
 *  and mass, and the refit two minutes later replaces it anyway. */
export const RESTORE_FIT_SLOTS = 8;

export function restoredFit(saved: HouseFit | undefined, slot: number): HouseFit | undefined {
    const at = saved?.state?.slot;
    if (!saved?.params || !(saved.lever! > 0) || typeof at !== 'number') return undefined;
    return slot - at <= RESTORE_FIT_SLOTS ? saved : undefined;
}

/** Learning as the owner sees it: valid days against those needed, whether live heating may
 *  start, what the readiness test still misses, and the house's numbers once plausible. */
export interface HouseSummary {
    days: number;
    needed: number;
    /** Learning's day, from the first daily fit (1 on that day), and about how many it takes
     *  (house.ts `learningDays`). */
    day: number;
    expect: number;
    ready: boolean;
    missing: Readiness['missing'];
    insights?: HouseInsights;
}

export class AutopilotCollector {
    private history = new History();
    private aggregator: Aggregator;
    private prices = new Map<number, PriceSlot>();
    private costsApplied = false;
    private weather = new Map<number, WeatherSlot>();
    private weatherAt = 0;
    private pricesAt = 0;
    /** The timers still pending. Each removes itself when it fires, so this holds only the live ones
     *  (it used to keep every timer ever started: thousands a day). */
    private timers = new Set<any>();
    private later(fn: () => void, ms: number) {
        const timer = this.homey.setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
        this.timers.add(timer);
    }
    private stopped = false;
    private dailyFits: DailyFit[] = [];
    private fit?: HouseFit;
    /** When the house model first met the readiness test (house.ts `readiness`). Live heating
     *  starts then and does not stop if a later day's fit misses it. Undefined while learning. */
    private readyAt?: number;
    /** The saved model has been read: before that, nothing is known about learning. */
    private loaded = false;
    private controls: Controls = {thresholds: {}};
    private shadowMemory: ShadowMemory = {};
    private forecastBias: ForecastBias = newForecastBias();
    private shadowSlot?: number;
    private shadowLines = 0;
    private shadowSkipped = new Map<string, number>();
    private lastShadow?: any;
    private sensorSums = new Map<number, {sum: number; n: number}>();
    private sensorState = '';
    /** The last usable outdoor sensor reading and when it was read, for the live feed. */
    private sensorNow?: {value: number; at: number};
    /** Slots the live feed fed BT1 in (live.ts), so the history never takes input 1 for outdoor. */
    private fedSlots = new Set<number>();
    private liveEntry?: LiveEntry;
    private locationState = '';

    constructor(private readonly homey: any, private readonly fileName: string,
                private readonly log: (...args: any[]) => void,
                private readonly answers: HouseAnswers = {system: 'unknown', era: 'unknown'}) {
        this.aggregator = this.newAggregator();
    }

    private newAggregator() {
        return new Aggregator(this.history, (slot) => this.context(slot), (slot, values) => this.journal(slot, values));
    }

    private journal(slot: number, values: Record<Field, number>) {
        appendJournal(this.fileName, encodeRecord(slot, values))
            .catch((error) => this.log('Autopilot history: journal write failed:', error?.message ?? error));
        // Off the poll's call stack: three plans take a moment on a Homey.
        this.homey.setTimeout(() => this.shadow(slot, values), 0);
    }

    async start() {
        carryRenamedSettings(this.homey.settings);
        const loaded = await loadHistory(this.fileName).catch((error) => {
            this.log('Autopilot history: could not read the saved file, starting a new one:', error?.message ?? error);
            return undefined;
        });
        if (loaded) {
            this.history = loaded;
            this.aggregator = this.newAggregator();
        }
        // Save before the first journal record: a journal is read with the saved file's field
        // count, so a file from before a field was appended must not gain new-format records.
        await this.save().catch((error) => this.log('Autopilot history: save failed:', error?.message ?? error));
        const model = await loadJson<{dailyFits?: DailyFit[]; fit?: HouseFit; at?: string; ready?: Readiness; readyAt?: number}>(
            modelFileName(this.fileName)).catch(() => undefined);
        this.dailyFits = Array.isArray(model?.dailyFits) ? model!.dailyFits : [];
        // The last fit, so a restart plans at once instead of showing "learning" until the refit.
        this.fit = restoredFit(model?.fit, slotOf(Date.now()));
        // A model saved before `readyAt` was kept: its last fit's verdict, dated by that fit.
        this.readyAt = typeof model?.readyAt === 'number' ? model.readyAt
            : model?.ready?.ready ? (Date.parse(model.at ?? '') || Date.now()) : undefined;
        this.loaded = true;
        // `outdoorBias`, not the earlier `forecastBias`: that one learned from the BT1 test feeds of
        // 2026-11-02 before fed slots were recognised, and starts over.
        const shadow = await loadJson<{memory?: ShadowMemory; outdoorBias?: ForecastBias; slot?: number}>(
            shadowStateName(this.fileName)).catch(() => undefined);
        if (shadow?.memory) this.shadowMemory = shadow.memory;
        if (shadow?.outdoorBias?.mean?.length === 24) this.forecastBias = shadow.outdoorBias;
        this.shadowSlot = shadow?.slot;
        this.shadowLines = await trimLines(shadowLogName(this.fileName), SHADOW_KEEP).catch(() => 0);
        this.log(`Autopilot history: ${this.history.range().length} slots in /userdata/${this.fileName}.`);
        this.loop(() => this.fetchPrices(), 5_000);
        this.loop(() => this.fetchWeather(), 20_000);
        this.loop(() => this.readOutdoorSensor(), 30_000);
        // First fit soon after start, so shadow doesn't wait an hour for a model.
        this.loop(async () => {
            await this.save();
            this.logStatus();
            await this.fitModel();
            await this.saveShadow();
            return HOUR;
        }, 2 * 60 * 1000);
    }

    /** The latest poll's settings. A setting this poll didn't read keeps its last value. */
    setControls(controls: Controls) {
        const keep = <T>(next: T | undefined, last: T | undefined) => next ?? last;
        const t = controls.thresholds, last = this.controls.thresholds;
        this.controls = {comfort: keep(controls.comfort, this.controls.comfort), mode: keep(controls.mode, this.controls.mode),
            thresholds: {stopHeating: keep(t.stopHeating, last.stopHeating), stopAddHeat: keep(t.stopAddHeat, last.stopAddHeat),
                startCooling: keep(t.startCooling, last.startCooling)}};
    }

    /** One completed poll of the pump. */
    sample(pollSeconds: number, sample: Sample) {
        if (!this.stopped) this.aggregator.sample(Date.now(), pollSeconds, sample);
    }

    markReconnect() {
        this.aggregator.markReconnect();
    }

    async stop(pollSeconds: number) {
        this.stopped = true;
        this.timers.forEach((timer) => this.homey.clearTimeout(timer));
        this.timers.clear();
        this.aggregator.flush(pollSeconds);
        await this.save();
    }

    async remove() {
        this.stopped = true;
        this.timers.forEach((timer) => this.homey.clearTimeout(timer));
        await deleteHistory(this.fileName);
    }

    snapshot(): History {
        return this.history;
    }

    /** The slots an Insights backfill could still fill; undefined when there are none. */
    backfillWindow(): {from: number; until: number} | undefined {
        return this.stopped ? undefined : backfillWindow(this.history, slotOf(Date.now()));
    }

    /** Fill the history before its first polled slot from the Heating device's Insights
     *  (heating-insights.ts), with the recent past's weather, then save and refit at once so the
     *  owner sees a model without waiting for the hourly fit. Returns how many slots went in. */
    async backfill(logs: BackfillLogs, sensorId?: string): Promise<number> {
        const window = this.backfillWindow();
        if (!window) return 0;
        let slots = slotsFromInsights(logs, window.from, window.until, sensorId);
        if (!slots.length) return 0;
        const days = Math.min(31, Math.ceil((Date.now() - slots[0].slot * SLOT_MS) / (24 * HOUR)) + 1);
        const weather = await this.pastWeather(days).catch((error) => {
            this.log('Autopilot history: no past weather for the backfill:', error?.message ?? error);
            return new Map<number, WeatherSlot>();
        });
        slots = withWeather(slots, weather, (slot) => forecastCorrection(this.forecastBias, this.localHour(slot)));
        if (this.stopped) return 0;
        const put = insertBackfill(this.history, slots, slotOf(Date.now()));
        const summary = backfillSummary(slots);
        this.log(`Autopilot history: backfilled ${put} slots from Insights (${summary.days} days, ${summary.hourly} from hourly means, `
            + `${slots.filter((s) => weather.has(s.slot)).length} with weather).`);
        if (!put) return 0;
        await this.save();
        await this.fitModel();
        return put;
    }

    /** The live feed (live.ts) fed BT1 now, or stopped: the current slot is ours either way once
     *  it fed in it. */
    setFeeding(on: boolean) {
        if (on) this.fedSlots.add(slotOf(Date.now()));
    }

    /** What the owner sees of the model: learning progress and, once plausible, the house's
     *  heat loss and how long it holds a degree. */
    houseSummary(): HouseSummary | undefined {
        if (!this.loaded) return undefined;
        const missing = this.fit ? readiness(this.fit, this.dailyFits).missing : ['days', 'accuracy', 'stability'] as Readiness['missing'];
        const today = Math.floor(Date.now() / (24 * HOUR));
        const first = this.dailyFits[0]?.day;
        const backfilled = new Set(this.history.range().filter((s) => this.history.get(s)!.flags & FLAG.backfill)
            .map((s) => Math.floor(s / 96))).size;
        return {days: this.fit?.validDays ?? 0, needed: READY_DAYS, day: first === undefined ? 1 : today - first + 1,
            expect: learningDays(backfilled), ready: this.readyAt !== undefined, missing,
            insights: this.fit ? houseInsights(this.fit) : undefined};
    }

    /** For the start recommendation (curve-advice.ts `startRecommendation`): the level that would
     *  hold `setpoint` on the curve as the fit has it (at `fitOffset`, the offset its newest points ran at), from the house model and the learned heat curve at the
     *  mean outdoor temperature of the last `RECOMMEND_WINDOW_DAYS` (trim.ts `comfortBias`), the
     *  curve's gain and step there, and what the fit stands on. Undefined without a model, a learned
     *  curve or a day of outdoor readings. For Heating setup also what it stands on: `readings`,
     *  quarter-hours of the window with indoor, outdoor and heating all read (not partial);
     *  `windowDays`, the days the window spans (at most `RECOMMEND_WINDOW_DAYS`); `heatLoss`, W per
     *  K once plausible (insights.ts); `offsets`, the offsets `stepK` was measured across. Reads only. */
    curveEstimate(setpoint: number): {level: number; te: number; curveGain: number; stepK?: number; fitOffset?: number; days: number;
        ready: boolean; readings: number; windowDays: number; heatLoss?: number; offsets?: number[]} | undefined {
        const fit = this.fit;
        const pump = fit?.pump;
        if (!fit?.params || !fit.curve || !pump?.supply || !(pump.heatPerSupplyK! > 0) || !Number.isFinite(setpoint)) return undefined;
        const range = this.history.range();
        const last = range[range.length - 1];
        const window = last === undefined ? [] : range.filter((s) => s > last - RECOMMEND_WINDOW_DAYS * 96);
        const te = window.map((s) => this.history.get(s)!.te).filter(Number.isFinite);
        if (te.length < 96) return undefined;
        const mean = te.reduce((a, b) => a + b, 0) / te.length;
        const level = comfortBias(fit.params, {supply: pump.supply, heatPerSupplyK: pump.heatPerSupplyK}, setpoint, mean);
        const readings = window.filter((s) => {
            const v = this.history.get(s)!;
            return Number.isFinite(v.ti) && Number.isFinite(v.te) && Number.isFinite(v.qmeter) && !(v.flags & FLAG.partial);
        }).length;
        const heatLoss = houseInsights(fit)?.heatLoss;
        return {level, te: mean, curveGain: gainBetween(fit.curve, mean - 5, mean + 5), stepK: fit.curve.offsetGain,
            ...fit.curve.offset !== undefined ? {fitOffset: fit.curve.offset} : {}, days: fit.validDays, ready: this.readyAt !== undefined,
            readings, windowDays: Math.min(RECOMMEND_WINDOW_DAYS, Math.ceil((last - window[0] + 1) / 96)),
            ...heatLoss !== undefined ? {heatLoss} : {},
            ...fit.curve.offsetGain !== undefined && fit.curve.offsets?.length ? {offsets: fit.curve.offsets} : {}};
    }

    /** Whether Homey Energy gives this home dynamic prices (anything to shift against). */
    hasPrices(): boolean {
        return this.prices.size > 0;
    }

    /** The indoor mean over the last `days` days, for Setup's comfort default. */
    indoorMeanOver(days: number): number | undefined {
        const range = this.history.range();
        if (!range.length) return undefined;
        const from = range[range.length - 1] - days * 96;
        const values = range.filter((s) => s > from).map((s) => this.history.get(s)!.ti).filter(Number.isFinite);
        return values.length >= 48 ? values.reduce((a, b) => a + b, 0) / values.length : undefined;
    }

    /** The indoor mean of each local day over the last `days` days before `today`, in one pass:
     *  Autopilot Setup's graph. Days with under `minShare` of their quarter-hours read are left
     *  out, as settling.ts scores them. Reads only. */
    indoorDays(today: string, days: number, timeZone: string, minShare: number): {date: string; mean: number}[] {
        const range = this.history.range();
        if (!range.length) return [];
        const from = range[range.length - 1] - (days + 2) * 96;
        const byDay = new Map<string, {sum: number; n: number}>();
        for (const slot of range) {
            if (slot < from) continue;
            const ti = this.history.get(slot)!.ti;
            if (!Number.isFinite(ti)) continue;
            const date = localDate(slot * SLOT_MS, timeZone);
            if (date >= today) continue;
            const d = byDay.get(date) ?? {sum: 0, n: 0};
            d.sum += ti; d.n++;
            byDay.set(date, d);
        }
        return [...byDay].filter(([, d]) => d.n >= 96 * minShare).sort(([a], [b]) => a.localeCompare(b))
            .slice(-days).map(([date, d]) => ({date, mean: d.sum / d.n}));
    }

    /** One local day's indoor mean, the setpoint's range and its mean over the same slots, and
     *  whether Away was on in it (`away(slot)`), for settling.ts. Reads only. */
    indoorDay(date: string, timeZone: string, away?: (slot: number) => boolean): DayReading {
        let sum = 0, slots = 0, setMin = Infinity, setMax = -Infinity, setSum = 0, setN = 0, wasAway = false;
        for (const slot of this.history.range()) {
            if (localDate(slot * SLOT_MS, timeZone) !== date) continue;
            const v = this.history.get(slot)!;
            if (Number.isFinite(v.ti)) { sum += v.ti; slots++; }
            if (Number.isFinite(v.tset)) { setMin = Math.min(setMin, v.tset); setMax = Math.max(setMax, v.tset); }
            // The thermostat over the slots the mean counts: a schedule's day scored against its own.
            if (Number.isFinite(v.ti) && Number.isFinite(v.tset)) { setSum += v.tset; setN++; }
            if (away?.(slot)) wasAway = true;
        }
        return {date, slots, ...slots ? {mean: sum / slots} : {}, ...Number.isFinite(setMax) ? {setMin, setMax} : {},
            ...setN ? {target: setSum / setN} : {}, ...wasAway ? {away: true} : {}};
    }

    /** Called after each hourly refit, for the owner-facing labels. */
    onFit?: () => void;

    /** The live feed's record for the slot it planned, logged with that slot's shadow line. */
    recordLive(entry: LiveEntry) {
        this.liveEntry = entry;
    }

    /** What the shift-only plan needs for the slot starting at `slot`; undefined until the model,
     *  its lever, a day of indoor readings and 2 h of forecast exist, and once the model has been
     *  ready (`readyAt`). Reads only. */
    liveInputs(slot: number): ShiftInput | undefined {
        const fit = this.fit;
        if (this.readyAt === undefined || !fit?.params || !fit.state || !(fit.lever! > 0)) return undefined;
        const range = this.history.range();
        const last = range.length ? this.history.get(range[range.length - 1])! : undefined;
        const mean = indoorMean(range.filter((s) => s >= slot - 96).map((s) => this.history.get(s)!.ti));
        const curve = curveViewOf(this.history);
        if (!last || !Number.isFinite(last.ti) || mean === undefined || curve === undefined) return undefined;
        const fresh = Date.now() - this.weatherAt < WEATHER_STALE_MS ? this.weather : new Map<number, WeatherSlot>();
        const forecast = shadowForecast(slot, fresh, this.prices, (s) => forecastCorrection(this.forecastBias, this.localHour(s)));
        if (forecast.length < 8) return undefined;
        return {house: fit.params, lever: fit.lever!, ti: last.ti, tm: fit.state.tm, mean, curve, bias: 0, forecast,
            supply: fit.pump?.supply, heatPerSupplyK: fit.pump?.heatPerSupplyK, cop: fit.pump?.cop};
    }

    /** The electricity heating's shifts added or saved from `fromMs` to `toMs`, against the same
     *  hours with Autopilot's average feed held steady (shift-cost.ts). `fed` says, per hour start,
     *  whether Autopilot fed BT1 to shift heat. Undefined before the model is ready, or with more
     *  than SHIFT_MISSING slots of the span unread (a gap is held at the slot before it). */
    shiftEffect(fromMs: number, toMs: number, fed: (hourMs: number) => boolean): ShiftEffect | undefined {
        const fit = this.fit;
        if (this.readyAt === undefined || !fit?.params) return undefined;
        const pump: PumpCurve = fit.pump?.supply && fit.pump.heatPerSupplyK! > 0
            ? {supply: fit.pump.supply, heatPerSupplyK: fit.pump.heatPerSupplyK, shiftOnly: true, ...(fit.pump.cop ? {cop: fit.pump.cop} : {})}
            : fit.lever! > 0 ? {lever: fit.lever} : {};
        const range = this.history.range();
        if (!range.length) return undefined;
        // Up to the last slot recorded: today's hour in progress is not in the history yet.
        const end = Math.min(toMs, (range[range.length - 1] + 1) * SLOT_MS);
        const slots: ShiftSlot[] = [];
        let missing = 0;
        for (let slot = slotOf(fromMs); slot * SLOT_MS < end; slot++) {
            const v = this.history.get(slot);
            const hour = Math.floor(slot * SLOT_MS / HOUR) * HOUR;
            if (v && Number.isFinite(v.te) && Number.isFinite(v.bt1)) {
                slots.push({slot, te: v.te, bt1: v.bt1, ti: v.ti, busy: v.dhw >= 0.5, fed: fed(hour)});
            } else {
                const before = slots[slots.length - 1];
                if (++missing > SHIFT_MISSING || !before) return undefined;
                slots.push({...before, slot, ti: NaN, fed: fed(hour)});
            }
        }
        return shiftEffect(fit.params, pump, slots);
    }

    /** What heat curve advice reads (curve-advice.ts): when the model became ready, the learned
     *  curve's gain where the house has been over the last day, its supply per offset step if
     *  measured, and the last day's mean outdoor temperature. */
    curveFacts(): {readyAt?: number; curveGain?: number; stepK?: number; te?: number} {
        const range = this.history.range();
        const last = range.length ? range[range.length - 1] : undefined;
        const te = last === undefined ? [] : range.filter((s) => s > last - 96)
            .map((s) => this.history.get(s)!.te).filter(Number.isFinite);
        const mean = te.length >= 48 ? te.reduce((a, b) => a + b, 0) / te.length : undefined;
        const curve = this.fit?.curve;
        return {readyAt: this.readyAt, te: mean,
            curveGain: curve && mean !== undefined ? gainBetween(curve, mean - 5, mean + 5) : undefined,
            stepK: curve?.offsetGain};
    }

    /** Slot `slot`'s indoor and whether hot water ran in it, for the level (live.ts `advanceLevel`):
     *  history's record of exactly that slot, one source for planned and unplanned runs. `ti`
     *  undefined: no plausible reading in it. Undefined until the slot is recorded (the first poll
     *  in the next slot closes it), so a reading is never taken for a slot it does not belong to. */
    indoorAt(slot: number): {ti?: number; busy: boolean} | undefined {
        const v = this.history.get(slot);
        if (!v) return undefined;
        const ok = Number.isFinite(v.ti) && v.ti >= INDOOR_PLAUSIBLE[0] && v.ti <= INDOOR_PLAUSIBLE[1];
        return {...ok ? {ti: v.ti} : {}, busy: v.dhw >= 0.5};
    }

    /** The real outdoor temperature's sources for now: the sensor's latest reading (≤ 2 min old,
     *  it is read every minute) and the forecast for this slot, with the correction to apply. */
    /** Prices and forecast outdoor temperature for `n` slots from `from`, as far as known: what the
     *  Autopilot widget draws when there is no plan yet. */
    outlook(from: number, n: number): {price?: number; te?: number}[] {
        const fresh = Date.now() - this.weatherAt < WEATHER_STALE_MS;
        return Array.from({length: n}, (_, k) => {
            const te = fresh ? this.weather.get(from + k)?.te : undefined;
            return {price: this.prices.get(from + k)?.price, te: Number.isFinite(te) ? te : undefined};
        });
    }

    /** Indoor and BT1 offset (what was fed minus the real outdoor, 0 in slots nobody fed) for `n`
     *  slots from `from`, as recorded: the widget's past. */
    recent(from: number, n: number): {indoor?: number; offset?: number}[] {
        return Array.from({length: n}, (_, k) => {
            const v = this.history.get(from + k);
            if (!v) return {};
            const fed = (v.flags & FLAG.fedOutdoor) !== 0 && Number.isFinite(v.bt1) && Number.isFinite(v.te);
            return {indoor: Number.isFinite(v.ti) ? v.ti : undefined, offset: fed ? v.bt1 - v.te : 0};
        });
    }

    /** Whether the sun term has predicted sunny days better than leaving it out (house.ts). */
    sunReady(): boolean {
        return sunReady(this.dailyFits);
    }

    /** The fitted house and how many days it rests on; undefined before the first fit. */
    house(): {params?: HouseParams; validDays: number} | undefined {
        return this.fit ? {params: this.fit.params, validDays: this.fit.validDays} : undefined;
    }

    outdoorNow() {
        const now = Date.now();
        const sensor = this.sensorNow && now - this.sensorNow.at < 2 * 60 * 1000 ? this.sensorNow.value : undefined;
        const fresh = now - this.weatherAt < WEATHER_STALE_MS;
        const forecast = fresh ? this.weather.get(slotOf(now))?.te : undefined;
        return {sensor, forecast: Number.isFinite(forecast) ? forecast : undefined, localHour: this.localHour(slotOf(now)),
            bias: this.forecastBias};
    }

    private context(slot: number): SlotContext {
        const context: SlotContext = {};
        const price = this.prices.get(slot);
        if (price) context.price = {price: price.price, spot: price.spot, costsApplied: this.costsApplied};
        const weather = Date.now() - this.weatherAt < WEATHER_STALE_MS ? this.weather.get(slot) : undefined;
        if (weather) context.weather = {gtiS: weather.gtiS, gtiE: weather.gtiE, gtiW: weather.gtiW, ghi: weather.ghi, wind: weather.wind,
            rh: weather.rh, cloud: weather.cloud};
        const sensor = this.sensorSums.get(slot);
        if (sensor && sensor.n >= SENSOR_MIN_READINGS) {
            context.sensor = sensor.sum / sensor.n;
            const ref = this.homey.settings.get(OUTDOOR_SENSOR_SETTING) as SensorRef | null;
            if (ref?.deviceId) context.sensorId = `${ref.deviceId}/${ref.capabilityId}`;
        }
        context.wired = wiredOf(this.history);
        if (this.fedSlots.has(slot)) context.fedByUs = true;
        for (const s of [...this.fedSlots]) if (s <= slot) this.fedSlots.delete(s);
        for (const s of [...this.sensorSums.keys()]) if (s <= slot) this.sensorSums.delete(s);
        if (weather && Number.isFinite(weather.te))
            context.outdoor = weather.te + forecastCorrection(this.forecastBias, this.localHour(slot));
        return context;
    }

    /** Runs `job` after `firstMs`, then again after the delay it returns; a failure retries in 15 min. */
    private loop(job: () => Promise<number>, firstMs: number) {
        const run = async () => {
            if (this.stopped) return;
            let next = 15 * 60 * 1000;
            try { next = await job(); } catch (error: any) { this.log('Autopilot history:', error?.message ?? error); }
            if (!this.stopped) this.later(run, next);
        };
        this.later(run, firstMs);
    }

    /** One minute's reading of the owner's outdoor sensor, if one is picked. Logged only when
     *  its state changes, never once a minute. */
    private async readOutdoorSensor(): Promise<number> {
        const ref = this.homey.settings.get(OUTDOOR_SENSOR_SETTING) as SensorRef | null;
        let state: string;
        if (!ref?.deviceId || !ref.capabilityId) state = 'none';
        else {
            const reading = (await selectedReadings(this.homey, [ref]))[0];
            const value = usableSensor(reading, Date.now());
            this.sensorNow = value === undefined ? undefined : {value, at: Date.now()};
            if (value !== undefined) {
                const slot = slotOf(Date.now());
                const sum = this.sensorSums.get(slot) ?? {sum: 0, n: 0};
                this.sensorSums.set(slot, {sum: sum.sum + value, n: sum.n + 1});
                state = `using ${reading.name} (${reading.capabilityId})`;
            } else state = `${reading?.name ?? ref.deviceId} not usable (missing, unavailable, stale or out of range)`;
        }
        if (state !== this.sensorState) {
            this.log(`Autopilot history: outdoor sensor ${state === 'none' ? 'not picked; the pump and the forecast stand in' : state}.`);
            this.sensorState = state;
        }
        return 60 * 1000;
    }

    private async fetchPrices(): Promise<number> {
        const now = Date.now();
        const timeZone = this.homey.clock.getTimezone();
        // The Gateway's price book: one fetch shared with hot water and the savings widgets.
        const book = pricesFor(this.homey);
        const days: DayPrices[] = (await book.info()).dynamic
            ? await Promise.all([book.day(localDate(now, timeZone)), book.day(localDate(now, timeZone, 1))]) : [];
        const keepFrom = slotOf(now - 2 * 24 * HOUR);
        for (const slot of [...this.prices.keys()]) if (slot < keepFrom) this.prices.delete(slot);
        for (const day of days) {
            for (const slot of day.slots) this.prices.set(slot.slot, slot);
            if (day.slots.length) this.costsApplied = day.costsApplied;
        }
        this.pricesAt = now;
        const haveTomorrow = (days[1]?.slots.length ?? 0) > 0;
        return nextPriceFetchMs(now, timeZone, haveTomorrow);
    }

    /** Open-Meteo's hourly weather for the last `days` days, for a backfill. Empty without a
     *  location. */
    private async pastWeather(days: number): Promise<Map<number, WeatherSlot>> {
        const slots = weatherSlots(await weatherFor(this.homey, LOCATION_SETTING).past(days).catch((error: any) => {
            this.log('Autopilot history: past weather not read:', error?.message ?? error);
            return undefined;
        }));
        return new Map(slots.map((s) => [s.slot, s]));
    }

    private async fetchWeather(): Promise<number> {
        const jitter = (Math.random() - 0.5) * 10 * 60 * 1000;
        // The Gateway's weather book: one location and one forecast, shared with solar surplus.
        const book = weatherFor(this.homey, LOCATION_SETTING);
        const chosen = this.homey.settings.get(LOCATION_SETTING) as Place | null;
        const location = await book.location();
        const state = location?.source === 'chosen' ? `the chosen place ${chosen!.name}` : location ? 'the Homey\'s location' : 'none';
        if (state !== this.locationState) {
            this.log(`Autopilot history: weather for ${location ? state
                : 'nowhere: the Homey has no location and no place is chosen (Setup will ask)'}.`);
            this.locationState = state;
        }
        if (!location) return HOUR;
        const slots = weatherSlots(await book.forecast());
        if (slots.length) {
            this.weather = new Map(slots.map((s) => [s.slot, s]));
            // When the forecast was fetched, not now: a service that is down keeps the last one,
            // and its age must still show (WEATHER_STALE_MS).
            this.weatherAt = book.forecastAt() ?? Date.now();
        }
        return HOUR + jitter;
    }

    /** Refit the house model over the whole history and keep the result beside it. Reads only:
     *  nothing here reaches the pump or the owner yet. */
    private async fitModel() {
        const started = Date.now();
        const fit = fitHistory(this.history, this.answers);
        this.fit = fit;
        const day = Math.floor(started / (24 * HOUR));
        this.dailyFits = recordDailyFit(this.dailyFits, day, fit);
        const ready = readiness(fit, this.dailyFits);
        if (ready.ready && this.readyAt === undefined) this.readyAt = started;
        const insights = houseInsights(fit);
        const drift = drifting(this.dailyFits);
        this.log(`${insightsLine(fit, insights, ready)}${drift ? '; DRIFT' : ''} (${Date.now() - started} ms)`);
        this.onFit?.();
        await saveJson(modelFileName(this.fileName), {
            at: new Date(started).toISOString(), answers: this.answers, fit, ready, readyAt: this.readyAt, insights, drift,
            dailyFits: this.dailyFits,
        });
    }

    private async save() {
        await saveHistory(this.fileName, this.history);
    }

    private localHour(slot: number): number {
        const parts = dateFormat('en-GB', {timeZone: this.homey.clock.getTimezone(), hour: 'numeric', hourCycle: 'h23'})
            .formatToParts(new Date(slot * SLOT_MS));
        return Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    }

    /** A slot closed: learn the forecast's outdoor error from it, then plan the next slot in
     *  shadow (§7.5). The app feeds nothing, and a slot BT1 was fed from elsewhere already carries
     *  the forecast's outdoor temperature (history.ts FLAG.fedOutdoor). */
    private shadow(slot: number, values: Record<Field, number>) {
        if (this.stopped) return;
        const forecastTe = this.weather.get(slot)?.te;
        // Learn from a real reading (the sensor, or an unfed input 1), never from the forecast itself.
        if (Number.isFinite(values.te) && forecastTe !== undefined && !(values.flags & FLAG.forecastOutdoor))
            this.forecastBias = learnForecastBias(this.forecastBias, this.localHour(slot), values.te, forecastTe);
        const skip = (why: string) => this.shadowSkipped.set(why, (this.shadowSkipped.get(why) ?? 0) + 1);
        const fit = this.fit;
        const c = this.controls;
        if (!fit?.params || !fit.state) return skip('no model');
        if (!Number.isFinite(values.ti) || !Number.isFinite(values.te)) return skip('no reading');
        // The setpoint: Autopilot holds it itself (trim.ts), with room-sensor control off.
        const comfort = c.comfort;
        if (comfort === undefined || c.mode === undefined) return skip('no settings');
        if (c.mode === 2) return skip('immersion only');
        const next = slot + 1;
        const fresh = Date.now() - this.weatherAt < WEATHER_STALE_MS ? this.weather : new Map<number, WeatherSlot>();
        const forecast = shadowForecast(next, fresh, this.prices,
            (s) => forecastCorrection(this.forecastBias, this.localHour(s)));
        if (forecast.length < 8) return skip('no forecast');
        const started = Date.now();
        const before = this.shadowMemory[DP_PRESET];
        const curveNow = curveViewOf(this.history);
        const slots = this.shadowSlot !== undefined && slot > this.shadowSlot ? Math.min(4, slot - this.shadowSlot) : 1;
        const out = shadowStep({
            house: fit.params, pump: fit.pump, ti: values.ti,
            // The mass moves slowly: the hourly fit's is close enough, the air is the reading.
            tm: fit.state.tm, comfort, real: values.te, auto: c.mode === 0, thresholds: c.thresholds,
            forecast, memory: this.shadowMemory, wired: wiredOf(this.history), curveNow, slots,
        });
        this.shadowMemory = out.memory;
        this.shadowSlot = slot;
        // tm: the model's mass (walls, floors), logged to judge a felt indoor temperature against air.
        this.lastShadow = {slot: next, at: new Date(next * SLOT_MS).toISOString(), ti: values.ti, tm: Math.round(fit.state.tm * 100) / 100, te: values.te,
            comfort, setpoint: c.comfort, mode: c.mode, horizon: forecast.length, ms: Date.now() - started,
            fitSlot: fit.state.slot, baseline: out.baseline, presets: out.presets,
            ...(this.liveEntry ? {live: this.liveEntry} : {})};
        this.liveEntry = undefined;
        const line = this.lastShadow;
        // The predictive optimiser (§13) beside the default preset: logged, never fed. It yields
        // as it goes and falls back to the planner after 5 s; the line waits for it.
        shadowOptimise({house: fit.params, pump: fit.pump, ti: values.ti, tm: fit.state.tm, comfort, forecast,
            memory: before, curveNow: curveNow ?? values.te, slots})
            .then((dp) => { line.dp = dp; }, (error) => { line.dp = {error: error?.message ?? String(error)}; })
            .then(() => appendLine(shadowLogName(this.fileName), line))
            .then(() => { this.shadowLines++; })
            .catch((error) => this.log('Autopilot shadow: log write failed:', error?.message ?? error));
    }

    private async saveShadow() {
        await saveJson(shadowStateName(this.fileName), {memory: this.shadowMemory, outdoorBias: this.forecastBias,
            slot: this.shadowSlot});
        if (this.shadowLines > SHADOW_KEEP + 2 * 96)
            this.shadowLines = await trimLines(shadowLogName(this.fileName), SHADOW_KEEP);
        const last = this.lastShadow;
        const skipped = [...this.shadowSkipped].map(([why, n]) => `${n} ${why}`).join(', ');
        this.shadowSkipped.clear();
        if (!last) {
            this.log(`Autopilot shadow: nothing planned yet${skipped ? ` (${skipped})` : ''}.`);
            return;
        }
        const presets = SHADOW_PRESETS.map((id) => {
            const p = last.presets[id];
            return p ? `${id} ${p.bias > 0 ? '+' : ''}${p.bias} K → ${p.fed} °C (${(p.saving * 100).toFixed(1)} %)` : `${id} -`;
        }).join(', ');
        const dp = last.dp && Number.isFinite(last.dp.cost)
            ? `; DP ${last.dp.bias > 0 ? '+' : ''}${last.dp.bias} K, cost ${last.dp.cost} vs planner ${last.dp.planner}`
                + ` (${last.dp.ms} ms${last.dp.fallback ? `, ${last.dp.fallback}` : ''})` : '';
        this.log(`Autopilot shadow: ${presets}${dp}; doing nothing ${last.baseline.join('/')} °C in 1/6 h; `
            + `${last.horizon} slots ahead, ${last.ms} ms${skipped ? `; skipped ${skipped}` : ''}.`);
    }

    private logStatus() {
        const since = slotOf(Date.now() - 24 * HOUR);
        const day = this.history.range().filter((s) => s >= since).map((s) => this.history.get(s)!);
        const partial = day.filter((v) => v.flags & FLAG.partial).length;
        const fed = day.filter((v) => v.flags & FLAG.fedOutdoor).length;
        const sensed = day.filter((v) => v.flags & FLAG.sensorOutdoor).length;
        const priced = day.filter((v) => Number.isFinite(v.price)).length;
        const weathered = day.filter((v) => Number.isFinite(v.gtiS)).length;
        const age = (at: number) => at ? `${Math.round((Date.now() - at) / 60000)} min` : 'never';
        this.log(`Autopilot history: last 24 h ${day.length}/96 slots, ${partial} partial, ${priced} priced, `
            + `${fed ? `${fed} with BT1 fed from elsewhere, ` : ''}${sensed ? `${sensed} outdoor from the sensor, ` : ''}`
            + `${weathered} with weather; prices ${age(this.pricesAt)} old (owner costs ${this.costsApplied ? 'on' : 'off'}), `
            + `weather ${age(this.weatherAt)} old; ${this.history.range().length} slots on file.`);
    }
}

