import {publishDiagnostic} from '../dev-syslog';
import {HouseParams} from './model';
/** Collects the Autopilot history for one pump: poll samples from the Heating device, prices
 *  from Homey Energy and weather from Open-Meteo; refits the house model hourly; and runs the
 *  controller in shadow every slot. Reads only; nothing here writes to the pump. */
import {dateFormat} from '../intl';
import {SensorRef, selectedReadings} from '../indoor-sensors';
import {Aggregator, FLAG, Field, History, Sample, SlotContext, encodeRecord} from './history';
import {DayPrices, PriceSlot, SLOT_MS, localDate, nextPriceFetchMs, slotOf} from './prices';
import {pricesFor} from '../gateway-prices';
import {weatherFor} from '../gateway-weather';
import {Place, WEATHER_STALE_MS, WeatherSlot, weatherSlots} from './weather';
import {
    appendJournal, saveReading, deleteHistory, loadHistory, loadJson, loadReadings, modelFileName, saveHistory, saveJson, shadowStateName,
} from './store-file';
import {profileAt, slotHour} from './daily-profile';
import {fitHouseOffThread} from './fit-worker';
import {DailyFit, HouseAnswers, HouseFit, drifting, profileReady, learningDays, MIN_WINDOWS, steadyFits, READY_DAYS, Readiness, readiness, recordDailyFit, sunReady} from './house';
import {HouseInsights, houseInsights, insightsLine} from './insights';
import {ForecastBias, SENSOR_LOST_MS, forecastCorrection, learnForecastBias, newForecastBias, usableSensor} from './outdoor';
import {curveViewOf, heatingForecast, wiredOf} from './heating-forecast';
import {PumpThresholds} from './actuator';
import {INDOOR_PLAUSIBLE, LiveEntry, ShiftInput, indoorMean} from './live';
import {SetpointRun} from './base-offset';
import {copAt} from './cop';
import {gainBetween, supplyAt} from './curve';
import {RECOMMEND_WINDOW_DAYS} from './curve-advice';
import {curveSince, slopeReading} from './curve-slope';
import {comfortBias} from './trim';
import {PriceDay, priceDays} from './expensive-days';
import {PreviewHouse} from './expensive-preview';
import {HeatSlot, KeptShift, SHIFT_SLOTS, shiftParts} from './plan-steps';
import {SHIFT_MISSING, ShiftEffect, ShiftSlot, shiftEffect} from './shift-cost';
import {NO_HEATING_C} from './savings';
import {LowerSlot, lowerFrom, lowerTargetKwh} from './lower-target';
import {COP, PumpCurve} from './planner';
import {DayReading} from './settling';
import {BackfillLogs, backfillSummary, backfillWindow, insertBackfill, slotsFromInsights, withWeather} from './heating-insights';

const HOUR = 60 * 60 * 1000;
/** App setting: the Homey sensor the owner picked for outdoor, a SensorRef. Setup will write it;
 *  until then it is set by hand, `homey api apps set-app-setting`. */
export const OUTDOOR_SENSOR_SETTING = 'autopilotOutdoorSensor';
/** App setting: a `Place` the owner searched for, used when the Homey has no location. */
export const LOCATION_SETTING = 'autopilotLocation';
/** App settings named before the feature was Autopilot (2026-11-05), carried over at start: the
 *  rename shipped without this, and a Homey lost its outdoor sensor on install. */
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

/** Minute readings a slot needs before its sensor mean stands for the slot. */
const SENSOR_MIN_READINGS = 5;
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

/** A saved fit is used at start only when it was made this recently: the house has moved on after a
 *  longer stop. Fits are hourly, so one from before a restart is always newer. */
export const RESTORE_FIT_MS = 2 * HOUR;

/** The fit to plan from at start, until the first refit. Its age is counted from when it was made
 *  (`at`, ISO), as the running app uses it, not from its state's slot: that is the last slot it could
 *  learn from, and a long hot water run gives none (1 January 2027: a fit 20 minutes old was dropped). */
export function restoredFit(saved: HouseFit | undefined, at: string | undefined, now: number): HouseFit | undefined {
    if (!saved?.params || !(saved.lever! > 0) || !saved.state) return undefined;
    return now - Date.parse(at ?? '') <= RESTORE_FIT_MS ? saved : undefined;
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
    /** How far off the 6 h indoor forecast is, K, once there are enough of them to score; and the last
     *  daily fits that agree (house.ts `steadyFits`). */
    offBy?: number;
    steady?: number;
    insights?: HouseInsights;
}

const NO_ANSWERS: HouseAnswers = {system: 'unknown', era: 'unknown'};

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
    /** Why the last fit ran on the app's thread, '' when it ran in a worker; logged on change. */
    private fitFallback?: string;
    /** When the house model first met the readiness test (house.ts `readiness`). Live heating
     *  starts then and does not stop if a later day's fit misses it. Undefined while learning. */
    private readyAt?: number;
    /** The saved model has been read: before that, nothing is known about learning. */
    private loaded = false;
    private controls: Controls = {thresholds: {}};
    private forecastBias: ForecastBias = newForecastBias();
    private sensorSums = new Map<number, {sum: number; n: number}>();
    private sensorState = '';
    /** The last usable outdoor sensor reading and when it was read, for the live feed. */
    private sensorNow?: {value: number; at: number};
    /** When the chosen sensor last gave a usable reading, or none was chosen. */
    private sensorSeenAt = Date.now();
    /** Slots the live feed fed BT1 in (live.ts), so the history never takes input 1 for outdoor. */
    private fedSlots = new Set<number>();
    private liveEntry?: LiveEntry;
    private locationState = '';
    /** Where the fits start: setup's answers about the home, until the model has learned once. After that
     *  a new answer would only move a learned model, so the ones it learned from stay. */
    private answers = NO_ANSWERS;

    constructor(private readonly homey: any, private readonly fileName: string,
                private readonly log: (...args: any[]) => void,
                private readonly homeAnswers: () => HouseAnswers = () => NO_ANSWERS) {
        this.aggregator = this.newAggregator();
    }

    private newAggregator() {
        return new Aggregator(this.history, (slot) => this.context(slot), (slot, values) => this.journal(slot, values));
    }

    private journal(slot: number, values: Record<Field, number>) {
        appendJournal(this.fileName, encodeRecord(slot, values))
            .catch((error) => this.log('Autopilot history: journal write failed:', error?.message ?? error));
        this.closeSlot(slot, values);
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
        const model = await loadJson<{dailyFits?: DailyFit[]; fit?: HouseFit; at?: string; ready?: Readiness; readyAt?: number; answers?: HouseAnswers}>(
            modelFileName(this.fileName)).catch(() => undefined);
        this.dailyFits = Array.isArray(model?.dailyFits) ? model!.dailyFits : [];
        // The last fit, so a restart plans at once instead of showing "learning" until the refit.
        this.fit = restoredFit(model?.fit, model?.at, Date.now());
        // A model saved before `readyAt` was kept: its last fit's verdict, dated by that fit.
        this.readyAt = typeof model?.readyAt === 'number' ? model.readyAt
            : model?.ready?.ready ? (Date.parse(model.at ?? '') || Date.now()) : undefined;
        if (model?.answers) this.answers = model.answers;
        this.loaded = true;
        // `outdoorBias`, not the earlier `forecastBias`: that one learned from the BT1 test feeds of
        // 2026-11-02 before fed slots were recognised, and starts over.
        const state = await loadJson<{outdoorBias?: ForecastBias}>(shadowStateName(this.fileName)).catch(() => undefined);
        if (state?.outdoorBias?.mean?.length === 24) this.forecastBias = state.outdoorBias;
        await this.loadShifts().catch(error => this.log('Heating history unavailable:', error?.message ?? error));
        this.log(`Autopilot history: ${this.history.range().length} slots.`);
        this.loop(() => this.fetchPrices(), 5_000);
        this.loop(() => this.fetchWeather(), 20_000);
        this.loop(() => this.readOutdoorSensor(), 30_000);
        // First fit soon after start, so the live feed doesn't wait an hour for a model.
        this.loop(async () => {
            await this.save();
            this.logStatus();
            await this.fitModel();
            await this.saveState();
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
            ...this.fit && this.fit.windows >= MIN_WINDOWS ? {offBy: this.fit.rmse} : {}, steady: steadyFits(this.dailyFits),
            insights: this.fit ? houseInsights(this.fit) : undefined};
    }

    /** For the start recommendation (curve-advice.ts `startRecommendation`): the base offset that would
     *  hold `setpoint` on the curve as the fit has it (at `fitOffset`, the offset its newest points ran at), from the house model and the learned heat curve at the
     *  mean outdoor temperature of the last `RECOMMEND_WINDOW_DAYS` (trim.ts `comfortBias`), the
     *  curve's gain and step there, and what the fit stands on. Undefined without a model, a learned
     *  curve or a day of outdoor readings. For Heating setup also what it stands on: `readings`,
     *  quarter-hours of the window with indoor, outdoor and heating all read (not partial);
     *  `windowDays`, the days the window spans (at most `RECOMMEND_WINDOW_DAYS`); `heatLoss`, W per
     *  K once plausible (insights.ts); `offsets`, the offsets `stepK` was measured across. Reads only. */
    curveEstimate(setpoint: number): {baseOffset: number; te: number; curveGain: number; stepK?: number; fitOffset?: number; days: number;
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
        const baseOffset = comfortBias(fit.params, {supply: pump.supply, heatPerSupplyK: pump.heatPerSupplyK}, setpoint, mean);
        const readings = window.filter((s) => {
            const v = this.history.get(s)!;
            return Number.isFinite(v.ti) && Number.isFinite(v.te) && Number.isFinite(v.qmeter) && !(v.flags & FLAG.partial);
        }).length;
        const heatLoss = houseInsights(fit)?.heatLoss;
        return {baseOffset, te: mean, curveGain: gainBetween(fit.curve, mean - 5, mean + 5), stepK: fit.curve.offsetGain,
            ...fit.curve.offset !== undefined ? {fitOffset: fit.curve.offset} : {}, days: fit.validDays, ready: this.readyAt !== undefined,
            readings, windowDays: Math.min(RECOMMEND_WINDOW_DAYS, Math.ceil((last - window[0] + 1) / 96)),
            ...heatLoss !== undefined ? {heatLoss} : {},
            ...fit.curve.offsetGain !== undefined && fit.curve.offsets?.length ? {offsets: fit.curve.offsets} : {}};
    }

    /** Prices were fetched: tomorrow's may be new. */
    onPrices?: () => void;

    /** Each known day's average price, from yesterday or so to tomorrow (expensive-days.ts). */
    dayAverages(timeZone: string): PriceDay[] {
        return priceDays([...this.prices.values()].map((p) => ({slot: p.slot, price: p.price, costs: this.costsApplied})), timeZone);
    }

    /** A recorded slot as heating setup's estimate reads it (expensive-setup.ts). */
    pastSlot(slot: number): {price?: number; te?: number; costs?: boolean; busy?: boolean} | undefined {
        const v = this.history.get(slot);
        return v && {price: v.price, te: v.te, costs: (v.flags & FLAG.costs) !== 0, busy: v.dhw >= 0.5};
    }

    /** The house and heat pump as learned, for that estimate; undefined until the model is ready. */
    previewHouse(): PreviewHouse | undefined {
        const fit = this.fit;
        if (this.readyAt === undefined || !fit?.params || !(fit.lever! > 0) || !readiness(fit, this.dailyFits).ready) return undefined;
        return {house: fit.params, lever: fit.lever!, supply: fit.pump?.supply, heatPerSupplyK: fit.pump?.heatPerSupplyK, cop: fit.pump?.cop};
    }

    /** Whether Homey Energy gives this home dynamic prices (anything to shift against). */
    hasPrices(): boolean {
        return this.prices.size > 0;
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

    /** The live feed's record for the slot it planned, logged when the slot closes (`closeSlot`). */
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
        const forecast = heatingForecast(slot, fresh, this.prices, (s) => forecastCorrection(this.forecastBias, this.localHour(s)),
            undefined, this.profileGains());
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

    /** How much heating the weather asked for in each of `hours`, as degrees under NO_HEATING_C. Hours
     *  without an outdoor reading are left out. */
    weatherNeed(hours: number[]): Map<number, number> {
        const need = new Map<number, number>();
        for (const at of hours) {
            const te = [0, 1, 2, 3].map((k) => this.history.get(slotOf(at) + k)?.te ?? NaN).filter(Number.isFinite);
            if (te.length) need.set(at, Math.max(0, NO_HEATING_C - te.reduce((a, b) => a + b, 0) / te.length));
        }
        return need;
    }

    /** The electricity an expensive day's lower target left out from `fromMs` to `toMs` (lower-target.ts), by
     *  the setpoints kept (`runs`). Undefined when it has no part in them, or before the model is ready. */
    lowerTarget(fromMs: number, toMs: number, runs: SetpointRun[]) {
        const fit = this.fit, first = lowerFrom(runs);
        // How long the house holds heat swings from fit to fit, and hardly moves this: 7.2 to 7.5 kWh over the
        // a few measured Away days for 60 to 150 h. Only a fit that is off, or has too few days, is refused.
        if (this.readyAt === undefined || !fit?.params || first === undefined
            || readiness(fit, this.dailyFits).missing.some((m) => m !== 'stability')) return undefined;
        const {supply, cop} = fit.pump ?? {};
        const slots: LowerSlot[] = [];
        let te = NaN;
        for (let slot = first; slot * SLOT_MS < toMs; slot++) {
            const v = this.history.get(slot);
            if (v && Number.isFinite(v.te)) te = v.te;
            const ti = v && v.ti >= INDOOR_PLAUSIBLE[0] && v.ti <= INDOOR_PLAUSIBLE[1] ? v.ti : NaN;
            slots.push({slot, ti, cop: supply && cop && Number.isFinite(te) ? copAt(cop, supplyAt(supply, te), te) : COP});
        }
        const debt = {opening: 0, closing: 0};
        const raw = lowerTargetKwh(fit.params, runs, slots, slotOf(fromMs), slotOf(toMs), debt);
        if (raw === undefined || !Number.isFinite(raw)) return undefined;
        // A standalone day settles its own debt. The month can move it to the next day only
        // when both sides of the comparison survived all exclusions.
        const round = (v: number) => Math.round(v * 1000) / 1000;
        return {lower: round(raw + debt.opening - debt.closing),
            ...debt.opening > 0 ? {lowerIn: round(debt.opening)} : {},
            ...debt.closing > 0 ? {lowerOut: round(debt.closing)} : {}};
    }

    /** What heat curve advice reads (curve-advice.ts): when the model became ready, the learned
     *  curve's gain where the house has been over the last day, its supply per offset step if
     *  measured, the last day's mean outdoor temperature, and the first day on this curve
     *  number when it has changed. */
    curveFacts(): {readyAt?: number; curveGain?: number; stepK?: number; te?: number; curveSince?: number} {
        const range = this.history.range();
        const last = range.length ? range[range.length - 1] : undefined;
        const te = last === undefined ? [] : range.filter((s) => s > last - 96)
            .map((s) => this.history.get(s)!.te).filter(Number.isFinite);
        const mean = te.length >= 48 ? te.reduce((a, b) => a + b, 0) / te.length : undefined;
        const curve = this.fit?.curve;
        return {readyAt: this.readyAt, te: mean,
            curveGain: curve && mean !== undefined ? gainBetween(curve, mean - 5, mean + 5) : undefined,
            stepK: curve?.offsetGain, curveSince: curveSince(this.dailyFits)};
    }

    /** Slot `slot`'s indoor, for the base offset (live.ts `advanceBaseOffset`): history's record of
     *  exactly that slot. `ti` undefined: no plausible reading in it. Undefined until the slot is recorded (the first poll
     *  in the next slot closes it), so a reading is never taken for a slot it does not belong to. */
    indoorAt(slot: number): {ti?: number; te?: number; busy: boolean} | undefined {
        const v = this.history.get(slot);
        if (!v) return undefined;
        const ok = Number.isFinite(v.ti) && v.ti >= INDOOR_PLAUSIBLE[0] && v.ti <= INDOOR_PLAUSIBLE[1];
        return {...ok ? {ti: v.ti} : {}, te: v.te, busy: v.dhw >= 0.5};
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

    /** Indoor, the thermostat and what heating shifted for `n` slots from `from`, as recorded: the
     *  plan card's past. */
    recent(from: number, n: number): HeatSlot[] {
        return Array.from({length: n}, (_, k) => {
            const v = this.history.get(from + k);
            return {indoor: Number.isFinite(v?.ti) ? v!.ti : undefined, setpoint: Number.isFinite(v?.tset) ? v!.tset : undefined,
                ...this.shifts.get(from + k)};
        });
    }

    /** What heating shifted, slot by slot, for the plan card's two days. */
    private shifts = new Map<number, HeatSlot>();

    private keepShift(live: KeptShift) {
        const parts = shiftParts(live);
        if (parts) this.shifts.set(live.slot, parts);
        for (const slot of this.shifts.keys()) if (slot < live.slot - SHIFT_SLOTS) this.shifts.delete(slot);
    }

    private async loadShifts() {
        const now = slotOf(Date.now());
        for (const {live} of await loadReadings<{slot: number; live?: KeptShift}>(this.fileName, now - SHIFT_SLOTS, now + 2))
            if (live && !this.shifts.has(live.slot)) this.keepShift(live);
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
        return {sensor, sensorLost: now - this.sensorSeenAt >= SENSOR_LOST_MS, forecast: Number.isFinite(forecast) ? forecast : undefined, localHour: this.localHour(slotOf(now)),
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
        if (!ref?.deviceId || !ref.capabilityId) {
            state = 'none';
            this.sensorSeenAt = Date.now();
        } else {
            const reading = (await selectedReadings(this.homey, [ref]))[0];
            const value = usableSensor(reading, Date.now());
            this.sensorNow = value === undefined ? undefined : {value, at: Date.now()};
            if (value !== undefined) {
                this.sensorSeenAt = Date.now();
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
        this.onPrices?.();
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
        if (this.readyAt === undefined) this.answers = this.homeAnswers();
        const outcome = await fitHouseOffThread(this.history, this.answers, this.homey.clock.getTimezone());
        if (this.stopped) return;
        const fallback = outcome.fallback ?? '';
        if (fallback !== this.fitFallback) {
            this.log(fallback ? `Autopilot model: fitting on the app's thread (${fallback}).` : 'Autopilot model: fitting in a worker thread.');
            this.fitFallback = fallback;
        }
        const fit = outcome.fit;
        this.fit = fit;
        const day = Math.floor(started / (24 * HOUR));
        this.dailyFits = recordDailyFit(this.dailyFits, day, fit, this.slopeToday(fit));
        const ready = readiness(fit, this.dailyFits);
        if (ready.ready && this.readyAt === undefined) this.readyAt = started;
        const insights = houseInsights(fit);
        const drift = drifting(this.dailyFits);
        this.log(`${insightsLine(fit, insights, ready, profileReady(this.dailyFits))}${drift ? '; DRIFT' : ''} (${Date.now() - started} ms)`);
        this.onFit?.();
        await saveJson(modelFileName(this.fileName), {
            at: new Date(started).toISOString(), answers: this.answers, fit, ready, readyAt: this.readyAt, insights, drift,
            dailyFits: this.dailyFits,
        });
    }

    /** The slope the house needs against the one its curve gives, for today's fit (curve-slope.ts). */
    private slopeToday(fit: HouseFit) {
        const range = this.history.range();
        const last = range[range.length - 1];
        const window = last === undefined ? [] : range.filter((s) => s > last - RECOMMEND_WINDOW_DAYS * 96).map((s) => this.history.get(s)!);
        const te = window.map((v) => v.te).filter(Number.isFinite);
        const setting = (field: 'hcurve' | 'supmin' | 'supmax') => window.map((v) => v[field]).filter(Number.isFinite).at(-1);
        return slopeReading(fit, te.length < 96 ? undefined : te.reduce((a, b) => a + b, 0) / te.length,
            {curve: setting('hcurve'), min: setting('supmin'), max: setting('supmax')});
    }

    private async save() {
        await saveHistory(this.fileName, this.history);
    }

    /** The daily profile per slot, kW, once it has earned a place in plans (daily-profile.ts). */
    private profileGains(): ((slot: number) => number) | undefined {
        const profile = this.fit?.profile;
        if (!profile || !profileReady(this.dailyFits)) return undefined;
        const hourOf = slotHour(this.homey.clock.getTimezone());
        return (slot) => profileAt(profile!, hourOf(slot));
    }

    private localHour(slot: number): number {
        const parts = dateFormat('en-GB', {timeZone: this.homey.clock.getTimezone(), hour: 'numeric', hourCycle: 'h23'})
            .formatToParts(new Date(slot * SLOT_MS));
        return Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    }

    /** A slot closed: learn the forecast's outdoor error from it (a real reading only, never the
     *  forecast itself or a slot BT1 was fed in), and log the live feed's record for it. */
    private closeSlot(slot: number, values: Record<Field, number>) {
        if (this.stopped) return;
        const forecastTe = this.weather.get(slot)?.te;
        if (Number.isFinite(values.te) && forecastTe !== undefined && !(values.flags & FLAG.forecastOutdoor))
            this.forecastBias = learnForecastBias(this.forecastBias, this.localHour(slot), values.te, forecastTe);
        const live = this.liveEntry;
        this.liveEntry = undefined;
        if (!live) return;
        const next = slot + 1;
        // fc: the forecast as fetched, so its error against a real `te` can be read from the log.
        // tm: the model's mass (walls, floors), kept to judge a felt indoor temperature against air.
        const tm = this.fit?.state?.tm;
        const line = {slot: next, at: new Date(next * SLOT_MS).toISOString(), ti: values.ti, te: values.te,
            ...Number.isFinite(forecastTe) ? {fc: Math.round(forecastTe! * 10) / 10} : {},
            ...Number.isFinite(tm) ? {tm: Math.round(tm! * 100) / 100} : {}, setpoint: this.controls.comfort, mode: this.controls.mode, live};
        publishDiagnostic('heating', line);
        const {phase, expected, shift, back} = live;
        const planned = live.stopped ? [] : live.planned.slice(0, 1);
        // Learning never shifts for the price. A shift whose parts are not known, such as a stored
        // plan's after a restart, stays unknown.
        const flat = !planned[0] || live.reason === 'learning';
        const kept = {slot: live.slot, phase, expected, planned, ...live.stopped ? {} : {shift: shift ?? (flat ? 0 : undefined), back}};
        this.keepShift(kept);
        saveReading(this.fileName, {slot: next, live: kept})
            .catch(error => this.log('Heating history unavailable:', error?.message ?? error));
    }

    /** The outdoor correction, kept across restarts. */
    private async saveState() {
        await saveJson(shadowStateName(this.fileName), {outdoorBias: this.forecastBias});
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
