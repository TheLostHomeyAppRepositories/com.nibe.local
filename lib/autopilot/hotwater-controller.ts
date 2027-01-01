/** Hot water Autopilot: every 15 minutes, plan from the tank as it is and log what the planner
 *  does. As a test run it only reports; live it also starts the planned charges through
 *  hotwater-lever.ts, the only writes.
 *
 *  Standalone on purpose. Hot water is likely to ship before heating, so it does not wait for the
 *  collector split (autopilot-plan.md, shared inputs): it learns from the device's own Insights,
 *  which already hold the tank's history, and fetches prices itself. When the split lands, the
 *  price fetch moves to the home service and the tank fields to the per-pump history. */
import {startUpDone} from './start-up';
import {localeTime} from '../intl';
import {withApi} from '../indoor-sensors';
import {DayPrices, PriceSlot, SLOT_MS, localDate, nextPriceFetchMs, slotOf} from './prices';
import {pricesFor} from '../gateway-prices';
import {PRIORITY, Priority} from '../gateway';
import {todaySlots} from './widget';
import {DayDraw, DayType, EVENING_FROM, EVENING_TO, HotwaterModel, Household, KWH_PER_LITRE, LocalClock, MORNING_FROM, MORNING_TO, TankPoint, busyExtra, chargeMinutes, chargeRate, copAt, drawsByHour, intervals, learn, localClock, morningEvening, profileFor, similarEvening, weekdayOf, LEARN_HEATED, LEARN_HOURS, heatedHours} from './hotwater-learner';
import {TankCapabilities, fetchTankInsights, pointsFromInsights} from './hotwater-insights';
import {DEFAULT_RESERVE_LITRES, TankSpec, heatAt, plannedHours, tankHeat} from './hotwater-planner';
import {DEFAULT_HOTWATER_COMFORT, HotwaterComfort} from './hotwater-comfort';
import {heldTop, layerLitres, layersOf} from './hotwater-layers';
import {moneyText} from './savings';
import {publishHotwater} from '../dev-syslog';
import {logDecision} from './hotwater-snapshot';
import {HotwaterPlanFacts, hotwaterChange} from './plan-change';
import {FactoryRun, extraLoss, reheated} from './hotwater-without';
import {deleteHistory, loadJson, loadReadings, modelFileName, READING_SLOTS, saveJson, saveReading} from './store-file';
import {DayAcc, EveningForecast, LateEvening, daySample} from './hotwater-days';
import {WATCHED_SLOTS, WATER_DAYS_KEPT, WaterDay} from './results';
import {WATER_DAYS_STORE} from './device-keys';
import {DayTypeState, dayTypeAt, plannedDayTypeAt} from './day-type';
import {DEMAND_LARGE, MAX_RESCUE_STARTS_PER_DAY, MAX_STARTS_PER_DAY, MAX_STOP_WRITES_PER_DAY, PumpFacts, controlBlock, countFor, leverDecision} from './hotwater-lever';
import {EXTEND_AFTER_MS, EXTEND_HOURS, LegionellaState, NOTE_EVERY_MS, REACHED_K, RUN_MS, dueAt, extraCost, legionellaStep, noteDays, noteTop, raises, ranThisInterval, readState} from './legionella';
import {BlockedBy, COLD_TOP_C, Edge, TankDay, hotwaterDayScore, leverBlock, tankDayUpdate} from './analytics';
import {Ceiling, CeilingObservation, ChargeWatch, ONSET_MIN_C, PollReading, ceilingFromHistory, learnCeiling, mergeObservations, watchCharge} from './hotwater-ceiling';
import {MAX_C, TankNow, ShadowStepInput, ShadowEntry, SlotContext, ShadowSkip, ShadowStep, startsResumeAt, comfortInputs, layerInputs, usedWhileLow, minimumNow, dryTonight, pointsFromLog, withOwnReadings, mergeHistory, chargedSlots, extendTarget, nextCharge, offPlanCharge, movedFrom, decisionPlan, hotwaterShadowStep, ChargeReason, trackedReason, ChargeFacts, nextBigDrawAt, DailyPlan, DAY_MS, dailyPlan, ChargeEvent, chargeDecision, pumpCharge, immersionInCharge, planChanges} from './hotwater-plan';
import {Translate, dailyPlanText, Money, MORE_USED_LITRES, WAIT_PAID, manualStart, startReason, chargeText, chargeShort, chargeTokens, chargeLine, recapLines, planUpdateText, summary} from './hotwater-texts';

const HOUR = 3_600_000;

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
/** Local hour the morning plan is sent. */
export const DAILY_HOUR = 7;
/** The model is relearned this often from Insights. */
const LEARN_EVERY_MS = 6 * HOUR;
/** A learn that found too few readings tries again after this. */
const LEARN_RETRY_MS = 15 * 60_000;
/** A saved model resumed at start must be this fresh: the relearn replaces it within minutes. */
const MODEL_KEEP_MS = 2 * 24 * HOUR;

/** How far back the tank widget looks: today from midnight, at any hour. */
const HISTORY_MS = 36 * HOUR;

/** Whether a reading says how much the tank holds. 0 L with the top still hot is a reading gone wrong,
 *  not an empty tank. */
const tankRead = (p: {litres?: number | null; top?: number | null}) =>
    typeof p.litres === 'number' && (p.litres > 0 || (p.litres === 0 && !(typeof p.top === 'number' && p.top >= 40)));

/** The Homey device id of this app's device with pairing id `dataId`. */
export function ownDeviceId(devices: Record<string, any>, appId: string, dataId: string): string | undefined {
    return Object.entries(devices ?? {}).find(([, d]) => String(d?.driverId ?? '').startsWith(`homey:app:${appId}:`)
        && String(d?.data?.id) === dataId)?.[0];
}

/** A test run plans and reports; live also starts the charges it plans. */
export type HotwaterMode = 'shadow' | 'live';

/** What the device gives the running Autopilot. Read on every use, so a settings change takes
 *  effect at the next slot without a restart. */
export interface HotwaterHooks {
    /** A fresh installation stays under pump control until a usable plan and live readings agree. */
    takeover?: {
        needed(): boolean;
        acquire(current: () => boolean): Promise<boolean>;
    };
    /** This device's Homey id for Insights, looked up once and kept (device.ts homeyDeviceId). */
    homeyId?(api: any): Promise<string | undefined>;
    /** Since the app started, the heat pump has been read and heating has made the plan it will make. */
    settled?(): boolean;
    mode(): HotwaterMode;
    reserveLitres(): number;
    /** The owner's hot water comfort; Prioritize comfort when undefined. */
    comfort?(): HotwaterComfort;
    solar(): boolean;
    /** Solar surplus left for hot water from `slot`, kW per slot (solar-surplus.ts), or undefined
     *  without a generator. */
    surplus(slot: number): Map<number, number> | undefined;
    /** The same from the forecast alone, for the widget's expected area (no live reading). */
    expectedSurplus?(slot: number): Map<number, number> | undefined;
    /** What the plan's charges take from the surplus, kW per slot, so later users see the rest. */
    reserveSurplus(kw: Map<number, number>): void;
    dayType(): DayTypeState | undefined;
    /** The pump's state read just before a start, live from the pump. */
    pumpFacts(): Promise<PumpFacts>;
    /** The two writes of a start: the Large stop (62) in °C, then More hot water (697 = 2), or
     *  a running legionella run, More hot water for `value` hours more ('boost'). */
    write(what: 'stop' | 'more' | 'boost', value: number | boolean): Promise<void>;
    /** The legionella run's temperature and interval while Autopilot holds the pump's periodic
     *  boost (hotwater-takeover.ts); undefined otherwise. */
    legionella?(): {targetC: number; intervalDays: number; pumpC?: number} | undefined;
    /** The tank started or stopped heating, as a poll saw it. */
    runChanged?(): void;
    /** Legionella runs did not get there in time: the pump's own periodic boost back on
     *  (true), or off again once a charge got there (false). Throws when the write fails.
     *  False: the pump has no such setting over Modbus, and its own boost is as the owner set it. */
    periodicBoost?(on: boolean): Promise<boolean | void>;
    store: {get(key: string): any; set(key: string, value: any): Promise<void>};
    /** Autopilot is about to switch on More hot water: why, in the owner's language, for the
     *  operating state's reason (profile.ts `AUTOPILOT_HOTWATER_NOTE`). `forMs`: how long it holds for
     *  a start still to come, if not the usual few minutes. */
    starting?(why: string, forMs?: number): void;
    /** A real charge started, Autopilot's or the pump's: the Flow trigger. */
    charged(tokens: ReturnType<typeof chargeTokens>): void;
    /** A problem the owner must see on the device, or undefined to clear it. */
    warn(text: string | undefined): void;
    /** The plan round (orchestrator.ts): the slots from `slot` heating pre-heats in, and this
     *  slot's planned charges, published after each replan. */
    preheat?(slot: number): Set<number> | undefined;
    replanned?(charges: ChargeFacts[]): void;
    /** What setup asked a home with a short history, the learner's prior; undefined if not asked. */
    household(): Household | undefined;
    /** The history was looked at: whether it is enough to plan on. */
    looked?(plans: boolean): void;
    /** An analytics event (lib/analytics.ts `track`): a no-op without the owner's consent. */
    track(event: string, properties: Record<string, string | number | boolean>): void;
    /** A line for the plan log (plan-log.ts). `hourly`: the state, at most once an hour. */
    note?(text: string, hourly?: true): void;
    /** The plan's charges after each replan, for Plan vs actual (cost-check.ts), which keeps a
     *  date's first: the plan at local midnight. */
    planned?(from: number, charges: ChargeFacts[]): void;
}

/** Device store keys: the charge Autopilot started last, and the day's writes. Both are written
 *  before the pump is: after a restart the charge is still Autopilot's and the writes still count. */
export const CHARGE_KEY = 'autopilotHotwaterCharge';
export const WRITES_KEY = 'autopilotHotwaterWrites';
/** Device store key: the plan in force, the date its morning message went out and the charges
 *  since, so a restart neither loses them (no plan to compare a charge with, an empty widget and
 *  recap until the next morning) nor sends the morning message twice. */
export const PLAN_KEY = 'autopilotHotwaterPlan';
/** Device store key: how far the learning before the first plan had come, for the card after a restart. */
export const LEARNING_KEY = 'autopilotHotwaterLearning';
/** Device store key: the last slot planned, so a restart mid-slot does not plan that slot twice. */
export const STEP_KEY = 'autopilotHotwaterStep';
/** Keep STEP_KEY numeric, including on rollback. A snapshot only belongs to its matching step. */
const OBSERVATION_KEY = 'autopilotHotwaterObservation';
interface SavedStep {
    slot: number;
    litres?: number;
    heat?: number;
    dueAt?: number;
    /** The held top then (hotwater-layers.ts `heldTop`), for the plans a restart makes before it has read the history. */
    held?: HeldTop;
    /** When a run was first put off, and the price then (hotwater-comfort.ts `wait`): kept until one starts. */
    wait?: {at: number; price: number};
}
type HeldTop = {t: number; top: number; produced?: number};

function savedStep(raw: unknown): SavedStep | undefined {
    const s = raw as SavedStep | null;
    if (!s || !Number.isSafeInteger(s.slot)) return undefined;
    return {slot: s.slot, ...Number.isFinite(s.litres) ? {litres: s.litres} : {},
        ...Number.isFinite(s.heat) ? {heat: s.heat} : {}, ...Number.isFinite(s.dueAt) ? {dueAt: s.dueAt} : {},
        ...Number.isFinite(s.held?.t) && Number.isFinite(s.held?.top) ? {held: s.held} : {},
        ...Number.isFinite(s.wait?.at) && Number.isFinite(s.wait?.price) ? {wait: s.wait} : {}};
}
/** At start, the first step waits for the pump's readings and heating's first plan (`settled`), at most
 *  this long: the device's last values survive a restart, so the power reads as it was before it
 *  until the first polls are in. */
export const START_STEP_SETTLE_MS = 60_000;
const START_CHECK_MS = 5_000;
/** With the next slot this close, a run is left to that slot's step. */
export const START_STEP_MARGIN_MS = 2 * 60_000;

/** What planning at start does: wait for its inputs (`wait`), take the slot's step (`step`), or only
 *  plan (`replan`) where a run is not this slot's to start: it was planned before the restart, or
 *  the next slot is close. Pure. */
export function startStep(o: {slot: number; stepped?: unknown; msToNext: number; sinceStart: number; ready: boolean; settled?: boolean}):
    'step' | 'wait' | 'replan' {
    if (!o.ready || (!o.settled && o.sinceStart < START_STEP_SETTLE_MS)) return 'wait';
    return o.stepped === o.slot || o.msToNext < START_STEP_MARGIN_MS ? 'replan' : 'step';
}

/** Device store key: what taught the compressor ceiling (hotwater-ceiling.ts). */
export const CEILING_KEY = 'autopilotHotwaterCeiling';
/** Device store key: the legionella state (legionella.ts), set when Autopilot takes over. */
export const LEGIONELLA_STATE_KEY = 'autopilotLegionellaState';
/** Local dates Autopilot started a legionella run on, or turned the heat pump's own boost back on
 *  for one, newest last (the savings widget leaves those days out of the comparison, as it does the
 *  heat pump's own boosts before Autopilot). */
export const LEGIONELLA_DATES_KEY = 'autopilotLegionellaDates';
const LEGIONELLA_DATES_KEPT = 40;
/** A real charge started this long ago is still the one running. */
const CHARGE_RUN_MS = 4 * HOUR;
/** How long a press on the card is shown as starting before it says the heat pump has not. It took 2 s on an S1155. */
const START_WAIT_MS = 60_000;

/** What the tank does now, as its card says it. `waiting`: More hot water is on and the heat pump has not started. */
export type RunState = 'heating' | 'starting' | 'waiting' | undefined;

/** What PLAN_KEY holds. */
export interface SavedPlan {
    /** Real starts from prior daily recaps. Kept apart from the events used for planning. */
    pastStarts?: Pick<ChargeEvent, 'at' | 'targetC' | 'reason' | 'more' | 'asked'>[];
    dailySent?: string;
    plan?: DailyPlan;
    events: ChargeEvent[];
    /** The tank since that morning, for the day's score (analytics.ts). */
    day?: TankDay;
    /** The slots (start ms / SLOT_MS) the polls saw the tank charging, for the charges already
     *  done. (`ran` until 2026-11-15 also held hourly guesses from Insights; it is ignored.) */
    charged?: number[];
}

/** The saved plan to resume from, or nothing when it is too old to be the plan in force: a plan
 *  covers at most the prices known when it was made, two days. Pure. */
export function resumePlan(saved: SavedPlan | undefined, now: number): SavedPlan | undefined {
    if (!saved || !Array.isArray(saved.events)) return undefined;
    const fresh = saved.plan && saved.plan.until > now ? saved.plan : undefined;
    const day = Number.isFinite(saved.day?.from) && saved.day!.from <= now ? {day: saved.day} : {};
    const charged = Array.isArray(saved.charged) ? saved.charged.filter((slot) => Number.isFinite(slot) && now - slot * SLOT_MS < 2 * DAY_MS) : [];
    return {...Array.isArray(saved.pastStarts) ? {pastStarts: saved.pastStarts.filter(e => now - e.at < 28 * DAY_MS)} : {},
        dailySent: saved.dailySent, plan: fresh, events: saved.events.filter((e) => now - e.at < 2 * DAY_MS), ...day,
        ...charged.length ? {charged} : {}};
}

/** Lever skips the owner must fix on the pump, and their locale key. */
const BLOCKED: Partial<Record<string, string>> = {'hot water off': 'hot_water_off', 'smart price adaption': 'spa', 'smart control': 'smart_control',
    // The pump's own start is held out of the way, so a refused rescue leaves nothing heating the
    // water until midnight: the owner hears it.
    'rescue limit': 'rescue_limit'};

/** The evening at 16:00: the day type's, and the challengers that need the day so far (plan steps
 *  5.2 and 5.3), from today's draws per local hour. Undefined without a profile. Pure. */
export function lateEvening(model: HotwaterModel, dayType: DayType | undefined, today: number[]): LateEvening | undefined {
    const p = profileFor(model, dayType);
    if (!p) return undefined;
    const sum = (a: number[], from: number, to: number) => round(a.slice(from, to).reduce((x, y) => x + y, 0));
    const morning = sum(today, MORNING_FROM, MORNING_TO);
    const morn = morningEvening(model, dayType, morning), similar = similarEvening(model, dayType, today, EVENING_FROM);
    return {morning, base: sum(p.hours, EVENING_FROM, EVENING_TO), baseP80: sum(p.p80, EVENING_FROM, EVENING_TO),
        ...morn ? {morn} : {}, ...similar ? {similar} : {}};
}

/** The working-day evening the plan uses, and the per-weekday challenger's (plan step 5.1). */
export function eveningForecast(model: HotwaterModel, weekday: number): EveningForecast | undefined {
    const p = model.profiles.working ?? model.profiles.any, w = model.evenings?.[weekday];
    if (!p || !w) return undefined;
    const sum = (a: number[]) => round(a.slice(EVENING_FROM, EVENING_TO).reduce((x, y) => x + y, 0));
    return {base: sum(p.hours), baseP80: sum(p.p80), mean: w.mean, p80: w.p80};
}

/** The plan widget's view of the day (`HotwaterAutopilot.outlook`). */
export type HotwaterOutlook = NonNullable<ReturnType<HotwaterAutopilot['outlook']>>;

/** The hot water widgets' day: the outlook, plus litres of 40 °C water per slot (read behind
 *  now, planned from now) and per hour (drawn, and what the plan expected). */
export interface TankView extends HotwaterOutlook {
    read: (number | undefined)[];
    plan: (number | undefined)[];
    drawn: (number | undefined)[];
    forecast: number[];
    /** Litres a busy day would add to each hour of `forecast` still to come (`busyExtra`). */
    busy?: number[];
    /** The readings cover the time from the first slot to now. */
    complete: boolean;
}

/** Runs hot water Autopilot for one Hot water device, as a test run or live. */
export class HotwaterAutopilot {
    private prices = new Map<number, PriceSlot>();
    private model?: HotwaterModel;
    /** The saved model's read at start: its evening days carry into the first learn. */
    private savedRead?: Promise<HotwaterModel | undefined>;
    /** The timers still pending. Each removes itself when it fires, so this holds only the live ones
     *  (it used to keep every timer ever started: thousands a day). */
    private timers = new Set<any>();
    private later(fn: () => void, ms: number) {
        const timer = this.homey.setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
        this.timers.add(timer);
    }
    private stopped = false;
    /** Today so far, for the daily syslog summary. */
    private dayAcc?: DayAcc;
    private skipped = new Map<string, number>();
    private last?: ShadowEntry;
    /** Whether the tank is charging, from the latest poll. The plan step's own reading is up to a
     *  slot old: a charge started just after it would read as not started. */
    private chargingNow?: boolean;
    /** When the polls saw the run under way start; undefined for one already going at the app's start. */
    private runFrom?: number;
    /** More hot water was asked for on a card, until the polls see it heat. */
    private pressedAt?: number;
    /** What the cards were last told (`runState`). */
    private told?: {state: RunState};
    /** The plan as shown while the tank heats, or stopped, against the plan in force (`shownPlan`). */
    private shown?: {slot: number; charging: boolean; plan: NonNullable<HotwaterAutopilot['planned']>};
    /** The slots the polls saw the tank charging (SavedPlan.charged), and those read from Insights
     *  for the time before (`chargedSlots`, redone at each learn). */
    private ran = new Set<number>();
    private ranBefore = new Set<number>();
    /** The plan in force: stored heat, kWh, at the start of each slot from `from`. */
    private planned?: {from: number; stored: number[]; charges?: ChargeFacts[]};
    /** The last plan and what it was made on, for the log of what changed (`notePlan`). */
    private lastFacts?: HotwaterPlanFacts;
    /** The tank's history has been read from Insights since the start: until then the day's
     *  readings and use are not known, and the widgets say they are loading. */
    private historyRead = false;
    historyReady(): boolean { return this.historyRead; }
    /** Its own readings from before the start, for the widgets until Insights is read. Plans never use them. */
    private kept: TankPoint[] = [];
    /** What it saved before the start is read back: only then is it known whether the day needs Insights. */
    private savedBack = false;
    savedReady(): boolean { return this.savedBack; }
    /** What the last look at the history had, while it is too little to plan on. */
    private gathered?: {hours: number; heated: number} | null;
    /** How far the learning before the first plan is, hours of readings and of heating. Undefined once it can plan, and
     *  until the history was looked at. */
    learning(): {hours: number; heated: number} | undefined {
        if (this.model?.charge || !this.gathered) return undefined;
        // Enough hours of heating and still no charge learned: none of them ran far enough yet.
        return {hours: Math.min(this.gathered.hours, LEARN_HOURS), heated: Math.min(this.gathered.heated, LEARN_HEATED - 1)};
    }
    /** Full days measured, by day type: what takes over from the household's answers. */
    measuredDays(): {working: number; free: number} {
        const days = this.model?.eveDays ?? [], free = days.filter((d) => d.dayType === 'free').length;
        return {working: days.length - free, free};
    }
    household(): Household | undefined { return this.hooks.household(); }
    /** A plan was made since the start. */
    planReady(): boolean { return !!this.planned; }
    /** The tank over the last day and a half, a reading a slot: its own, with Insights' where it
     *  has none (`withOwnReadings`), then one per plan step. What the Hot water use widget reads today's use from. */
    private history: TankPoint[] = [];
    private deviceId?: string;
    private currency = '';
    private money: Money = (v) => moneyText(v, 2, this.homey.i18n?.getLanguage?.() ?? 'en', this.currency);
    /** Local date of the last morning plan sent, and the plan in force: the morning's, or the
     *  replan after prices changed. Charges are compared with it. */
    private dailySent?: string;
    private morningPlan?: DailyPlan;
    /** The date whose first plan went to Plan vs actual. */
    private costPlanDate?: string;
    /** Charges started since the last morning plan, for its recap. */
    private events: ChargeEvent[] = [];
    private pastStarts: NonNullable<SavedPlan['pastStarts']> = [];
    private wasCharging?: boolean;
    /** End of the run Autopilot last started (or, in a test run, would have), and when it really
     *  started one, so that its own charge is not also reported as the pump's. */
    private wouldRunUntil = 0;
    private autopilotStartedAt = -Infinity;
    /** The More hot water Autopilot turned on for it has not been seen off since. */
    private ownMore = false;
    /** When the legionella run started: the plan's extension leaves it alone while it lasts. */
    private legionellaRunAt?: number;
    /** Its More hot water was given more hours (`watchLegionellaRun`). */
    private legionellaMore = false;
    /** Its More hot water went off again: a later start is not the run's. */
    private legionellaOver = false;
    /** Why the last planned start was not made, so a reason is logged once, not every slot. */
    private leverSkip?: string;
    /** When planned starts resume, as last logged: the day's cap said once, not every slot. */
    private resumeLogged?: number;
    private starting = false;
    /** The run being put off (`SavedStep.wait`), for the message when it starts. */
    private wait?: SavedStep['wait'];
    /** The last real charge start, Autopilot's or the pump's: why the tank is heating now. */
    private lastStart?: ChargeEvent;
    /** The tank since the last morning message, for the day's score. */
    private day?: TankDay;
    /** What last blocked a planned start, and whether a plan could not be made for want of
     *  prices: each told to analytics once per change, not every slot. */
    private leverBlocked = new Edge<BlockedBy | undefined>();
    private pricesBlocked = new Edge<boolean>();
    /** Homey Energy has a fixed price: nothing is planned, and the card says why. */
    fixedPrice = false;
    /** What taught the compressor ceiling, the charge the polls follow, and the cap last logged. */
    private ceilingObs: CeilingObservation[] = [];
    private watch: ChargeWatch = {running: false};
    private loggedCap?: number;

    /** `dataId` is the device's pairing id (`getData().id`): the SDK does not expose the Homey
     *  device id that Insights are keyed by, so it is looked up through the Homey API. */
    constructor(private readonly homey: any, private readonly dataId: string, private readonly fileName: string,
                private readonly caps: TankCapabilities,
                private readonly read: () => {now: TankNow; tank?: TankSpec},
                private readonly log: (...args: any[]) => void,
                private readonly hooks: HotwaterHooks) {}

    async start() {
        this.gathered = this.hooks.store.get(LEARNING_KEY);
        const charge = this.hooks.store.get(CHARGE_KEY) as {at: number; minutes: number; legionella?: boolean; more?: boolean} | undefined;
        if (charge && Date.now() - charge.at < (charge.legionella ? RUN_MS : 2 * HOUR)) {
            this.autopilotStartedAt = charge.at;
            this.ownMore = true;
            this.wouldRunUntil = charge.at + charge.minutes * 60_000;
            if (charge.legionella) this.legionellaRunAt = charge.at;
            this.legionellaMore = charge.more === true;
        }
        const saved = resumePlan(this.hooks.store.get(PLAN_KEY), Date.now());
        if (saved) {
            this.dailySent = saved.dailySent;
            this.morningPlan = saved.plan;
            this.events = saved.events;
            this.pastStarts = saved.pastStarts ?? [];
            this.lastStart = [...saved.events].reverse().find((e) => !e.shadow);
            this.day = saved.day;
            this.ran = new Set(saved.charged ?? []);
            if (saved.plan) this.reserveFor(saved.plan);
        }
        this.ceilingObs = mergeObservations(this.hooks.store.get(CEILING_KEY), [], Date.now());
        this.logCeiling();
        this.loop(() => this.fetchPrices(), 5_000);
        // The last model learned, so a restart plans at once; the relearn runs in the background.
        // Its evening days are kept whatever its age: Insights has only 14 days of hourly readings.
        this.savedRead = loadJson<{at?: string; model?: HotwaterModel}>(modelFileName(this.fileName)).then((saved) => {
            const age = Date.now() - Date.parse(saved?.at ?? '');
            if (!this.model && saved?.model && age >= 0 && age < MODEL_KEEP_MS) {
                this.model = saved.model;
                this.log(`Autopilot hot water: resumed the model learned ${Math.round(age / 60_000)} min ago.`);
            }
            return saved?.model;
        }).catch((error) => { this.log('Autopilot hot water: saved model not read:', error?.message ?? error); return undefined; });
        const first = slotOf(Date.now() - HISTORY_MS);
        const readings = loadReadings<Pick<ShadowSkip, 'slot' | 'at' | 'litres' | 'produced' | 'top'>>(this.fileName, first, Infinity,
            (e) => ({slot: e.slot, at: e.at, litres: e.litres, produced: e.produced, top: e.top}))
            .then((rows) => { this.kept = pointsFromLog(rows); })
            .catch((error) => this.log('Autopilot hot water: own readings not read:', error?.message ?? error));
        const savedBack = Promise.all([this.savedRead, readings]).then(() => { this.savedBack = true; });
        // A learn that found too little (Insights refusing requests, say) tries again soon.
        // Each failure in a row waits longer (15 min, 1 h, then 6 h), so a Homey refusing Insights
        // is not asked 18 logs every 15 minutes.
        let failures = 0;
        this.loop(async () => {
            await savedBack;
            const learned = await this.learn(this.needsHistory() ? PRIORITY.control : PRIORITY.background).catch((error: any) => {
                this.log('Autopilot hot water: learning failed:', error?.message ?? error); return false;
            });
            const kept = this.model?.charge ? null : this.gathered;
            if (kept !== undefined && (kept || this.hooks.store.get(LEARNING_KEY))) await this.hooks.store.set(LEARNING_KEY, kept)
                .catch((error) => this.log('Autopilot hot water: learning not stored:', error?.message ?? error));
            if (this.model?.charge || this.gathered) this.hooks.looked?.(!!this.model?.charge);
            if (learned) { failures = 0; return LEARN_EVERY_MS; }
            failures++;
            return failures === 1 ? LEARN_RETRY_MS : failures === 2 ? 60 * 60_000 : LEARN_EVERY_MS;
        }, 15_000);
        this.loop(async () => { this.report(); return HOUR; }, 10 * 60_000);
        this.scheduleStep();
        this.stepAtStart();
    }

    /** One step as soon as the prices, the model and the pump's readings are in, rather than at the
     *  next slot: after a stop, a low tank is planned for at once (2026-12-10: back at 08:45 with
     *  6 L, the first plan came at 09:00). In a slot already planned it only plans again, so a restart
     *  mid-slot neither logs it twice nor starts again (a new build showed the old one's
     *  plan until the next slot); a run the last start began is held by `wouldRunUntil` as for any
     *  step. */
    private stepAtStart() {
        const started = Date.now(), slot = slotOf(started);
        const check = () => {
            if (this.stopped) return;
            const now = Date.now();
            if (slotOf(now) !== slot) return;
            const {now: tank, tank: spec} = this.read();
            const decision = startStep({slot, stepped: this.hooks.store.get(STEP_KEY), msToNext: (slot + 1) * SLOT_MS - now,
                sinceStart: now - started, settled: this.hooks.settled?.(),
                ready: !!this.model && this.prices.has(slot) && !!spec && Number.isFinite(tank.litres) && tank.powerW !== undefined});
            if (decision === 'wait') return this.later(check, START_CHECK_MS);
            if (decision === 'replan') return this.replan('started');
            if (decision === 'step') {
                this.log('Autopilot hot water: planning at start, not waiting for the next slot.');
                this.step().catch((error) => this.log('Autopilot hot water: step failed:', error?.message ?? error));
            }
        };
        this.later(check, START_CHECK_MS);
    }

    stop() {
        this.stopped = true;
        this.timers.forEach((timer) => this.homey.clearTimeout(timer));
        this.timers.clear();
    }

    async remove() {
        this.stop();
        await deleteHistory(this.fileName);
    }

    /** For the Flow condition: a charge running, or one planned to start within `hours`. Only a
     *  plan from this slot or the last counts: an older one is no plan at all. */
    /** What the Autopilot widget shows for `n` slots from `from`: the price, the expected solar
     *  surplus (kW, only with solar on), and the plan's charges with the share each takes from the
     *  surplus; the tank now and the next charge. Reads only. */
    outlook(from: number, n: number): {slots: {price?: number; surplus?: number; charge?: number; ran?: true; extra?: true; manual?: number}[]; litres?: number;
        next?: {at: number; minutes: number; reason: ChargeReason; solar: number; running: boolean; targetC?: number; extra?: true; manual?: true}} {
        const now = Date.now();
        // A planned charge that was moved earlier has run, or is running: the plan's slot for it is empty.
        const moved = movedFrom(this.lastStart, now);
        // The tank curve and its next start must refer to the same decision. An empty
        // rolling schedule explicitly supersedes a charge in the morning forecast.
        const recent = this.shownPlan()?.charges;
        const charges = recent ?? (this.morningPlan?.charges ?? []).filter((c) => c.at !== moved);
        const covering = (slot: number) => charges.find((c) => slot * SLOT_MS < c.at + c.minutes * 60_000
            && (slot + 1) * SLOT_MS > c.at);
        const surplus = this.hooks.solar() ? this.hooks.expectedSurplus?.(from) ?? this.hooks.surplus(from) : undefined;
        // A planned charge whose start has passed is the next one only while the tank is charging.
        // One that did not start (a safety-net charge filled the tank first) is behind us.
        const starting = this.runState() === 'starting';
        const charging = starting || (this.chargingNow ?? this.last?.charging) === true;
        const nowSlot = Math.floor(now / SLOT_MS);
        // A charge running now that the plan did not have (moved, or started for solar excess): it is
        // the one drawn and named, since the plan alone never shows it.
        const start = this.startNow();
        const off = offPlanCharge(start, charging && (starting || this.heatingSince(start, now)), now);
        // The slots somebody asked for hot water in, with the time they did.
        const manual = new Map([...this.pastStarts, ...this.events, ...start ? [start] : []].filter(manualStart).map((e) => [slotOf(e.at), e.at]));
        // The heat pump gives its own run no length: the plan knows when it should be done.
        const run = off && start!.minutes === undefined ? charges.find((c) => c.reason === 'running') : undefined;
        if (run) off!.minutes = Math.max(off!.minutes, (run.at - off!.at) / 60_000 + run.minutes);
        const inOff = (slot: number) => !!off && slot >= nowSlot && slot * SLOT_MS < off.at + off.minutes * 60_000;
        const next = off ?? nextCharge(charges, now, charging);
        return {
            // Behind now, the charges that ran; from now on, the plan.
            slots: Array.from({length: n}, (_, k) => {
                const slot = from + k;
                const c = slot >= nowSlot ? inOff(slot) ? off : covering(slot) : undefined;
                const kw = surplus?.get(slot);
                return {price: this.prices.get(slot)?.price, surplus: kw === undefined ? undefined : Math.max(0, round(kw, 2)),
                    charge: c ? c.surplusShare : undefined, ...(this.ran.has(slot) || this.ranBefore.has(slot)) && slot <= nowSlot ? {ran: true as const} : {},
                    ...manual.has(slot) ? {manual: manual.get(slot)} : {},
                    ...inOff(slot) && off!.solar ? {extra: true as const} : {}};
            }),
            litres: this.last?.litres,
            next: next && {at: next.at, minutes: next.minutes, reason: next.reason, solar: next.surplusShare, targetC: next.targetC,
                running: charging && (next === off || next.at <= now + SLOT_MS), ...off?.solar ? {extra: true as const} : {},
                ...off && manualStart(start!) ? {manual: true as const} : {}},
        };
    }

    /** Poll-confirmed quarter hours only. Do not count elapsed plans or inferred meter history as runs. */
    observedChargeSlots(from: number, until: number): number[] {
        return Array.from({length: until - from}, (_, i) => from + i).filter(slot => this.ran.has(slot));
    }

    /** The plan's charges for the companion app's Plan page (lib/companion.ts), each with whether it is over.
     *  Reads only. */
    plannedCharges(now: number): (ChargeFacts & {done: boolean; nextBigDrawAt?: number})[] {
        const plan = this.morningPlan;
        if (!plan) return [];
        const clock = this.clock(), dayTypes = this.hooks.dayType();
        const dayTypeOf = (ms: number) => plannedDayTypeAt(dayTypes, ms, now, clock);
        return plan.charges.map((c, i) => {
            const end = c.at + c.minutes * 60_000;
            const done = end <= now;
            // A later charge has its own forecast. Don't assign its draw to this one.
            const until = Math.min(plan.until, plan.charges[i + 1]?.at ?? plan.until);
            const draw = !done && this.model && trackedReason(c.reason) === 'before_use'
                ? nextBigDrawAt(this.model, end, until, clock, dayTypeOf) : undefined;
            return {...c, done, nextBigDrawAt: draw};
        });
    }

    /** Where the known prices end, as the plan in force saw them. */
    pricesUntil(): number | undefined {
        return this.morningPlan?.until;
    }

    /** The polls saw the tank heat in every slot since this start: what runs now is that run, not a later one. */
    private heatingSince(e: ChargeEvent | undefined, now: number): boolean {
        if (!e) return false;
        for (let slot = slotOf(e.at); slot < slotOf(now); slot++) if (!this.ran.has(slot)) return false;
        return true;
    }

    runState(now = Date.now()): RunState {
        if (this.chargingNow ?? this.last?.charging) return 'heating';
        if (this.pressedAt === undefined) return undefined;
        if (now - this.pressedAt < START_WAIT_MS) return 'starting';
        return this.read().now.more ? 'waiting' : undefined;
    }

    /** More hot water was turned on from a card: the plan shown has the run at once, not when a poll sees it. */
    pressed() {
        if (this.chargingNow) return;
        this.pressedAt = Date.now();
        this.ownMore = false;
        this.shown = undefined; // planned from the tank as it is now
        this.tellCards();
    }

    private tellCards() {
        const state = this.runState(), first = !this.told;
        if (!state) this.pressedAt = undefined;
        if (this.told?.state === state && !first) return;
        this.told = {state};
        if (!first || state === 'starting') this.hooks.runChanged?.();
    }

    /** The last start, or the one the polls saw that the next step will note (`watchStarts`). */
    private startNow(): ChargeEvent | undefined {
        const from = this.runFrom;
        if (this.runState() === 'starting') return this.pumpStart(this.pressedAt!, {...this.read().now, more: true}, this.hooks.reserveLitres());
        if (!this.chargingNow || from === undefined || this.wasCharging !== false || this.lastStart && this.lastStart.at >= from
            || from - this.autopilotStartedAt <= 2 * SLOT_MS
            || this.legionellaRunAt !== undefined && !this.legionellaOver && from - this.legionellaRunAt < RUN_MS) return this.lastStart;
        return this.pumpStart(from, this.read().now, this.hooks.reserveLitres());
    }

    /** A start Autopilot did not make. Its own request counts as its own however late the heat pump gets to it. */
    private pumpStart(at: number, now: TankNow, reserveLitres: number): ChargeEvent {
        const e = pumpCharge(at, now, reserveLitres, this.morningPlan, this.events);
        return e.more && this.ownMore && at - this.autopilotStartedAt < RUN_MS ? {...e, asked: true} : e;
    }

    /** The last real start today. Retain the original reason after the run ends. */
    lastChargeSince(from: number, now: number) {
        const e = this.startNow();
        if (!e || e.shadow || e.at < from || e.at > now) return undefined;
        const t: Translate = (key, tokens) => this.homey.__(`autopilot.hotwater_charge.${key}`, tokens);
        // While it heats, the litres the target gives. After it, the most the tank has held since.
        const {now: reading} = this.read();
        const state = this.runState();
        const heating = state === 'starting' || state === 'heating' && now - e.at < CHARGE_RUN_MS && this.heatingSince(e, now);
        const held = [...this.history.filter((p) => p.t >= e.at).map((p) => p.litres), reading.litres].filter((l): l is number => Number.isFinite(l));
        const litres = heating ? e.targetC !== undefined ? this.litresAt(e.targetC) : undefined
            : held.length ? Math.max(...held) : undefined;
        return {title: this.time(e.at) + ' · ' + t(startReason(e)), text: litres ? chargeShort(e, litres, t, this.money) : undefined};
    }

    /** Litres at 40 °C in the tank when all of it is at `celsius`; undefined without a tank. */
    litresAt(celsius: number): number | undefined {
        const {tank} = this.read();
        return tank && heatAt(tank, celsius) / KWH_PER_LITRE;
    }

    /** The plan the widgets show: the one in force, or none when it is old. A run that started or ended
     *  inside the slot, by More hot water or the heat pump itself, is not in it until the next step. Until
     *  then they show a plan made from the tank as it is. Reading only: the plan in force, heating's view
     *  of it and the pump are left alone. */
    private shownPlan(): HotwaterAutopilot['planned'] {
        const now = Date.now(), slot = slotOf(now), starting = this.runState() === 'starting', charging = starting || this.chargingNow;
        const made = this.planned && this.planned.from >= slot - 1 ? this.planned : undefined;
        if (!made || !this.last || charging === undefined || charging === this.last.charging) return made;
        // A run the plan has due now: its own start.
        if (charging && made.charges?.some((c) => c.at <= now && now < c.at + c.minutes * 60_000)) return made;
        if (this.shown?.slot === slot && this.shown.charging === charging) return this.shown.plan;
        const {now: reading, tank} = this.read();
        if (!tank) return made;
        const powerW = charging ? reading.powerW || 1 : 0;
        const out = hotwaterShadowStep({...this.input(now, {...reading, powerW, ...starting ? {more: true} : {}}, tank), dueAt: undefined});
        if ('skip' in out) return made;
        const plan = {from: slot, stored: out.stored, charges: out.charges};
        this.shown = {slot, charging, plan};
        return plan;
    }

    /** The slots [from, from + n) for the hot water widgets: the charges (`outlook`), the litres
     *  read behind now and planned from now, and per hour the litres drawn and expected. */
    tank(from: number, n: number): TankView | undefined {
        const model = this.model, o = this.outlook(from, n);
        if (!model || !o) return undefined;
        const history = this.historyRead ? this.history : [...this.kept, ...this.history];
        const clock = this.clock(), dayTypes = this.hooks.dayType();
        const read: (number | undefined)[] = new Array(n).fill(undefined);
        for (const p of history) {
            const k = Math.floor(p.t / SLOT_MS) - from;
            if (k >= 0 && k < n && tankRead(p)) read[k] = round(p.litres!, 0);
        }
        // Right after a start the first plan step is up to a slot away: plan now, reading only.
        const {now: reading, tank} = this.read();
        const slotNow = slotOf(Date.now());
        let planned = this.shownPlan();
        if (!planned && tank) {
            const out = decisionPlan(this.input(slotNow * SLOT_MS, reading, tank));
            if (!('skip' in out)) planned = {from: slotNow, stored: out.plan.stored};
        }
        // The tank now, so the read line reaches now and meets the plan there.
        const k0 = slotNow - from;
        if (k0 >= 0 && k0 < n && read[k0] === undefined && tankRead(reading)) read[k0] = round(reading.litres!, 0);
        const plan: (number | undefined)[] = new Array(n).fill(undefined);
        if (planned) planned.stored.forEach((kwh, j) => {
            const k = planned!.from + j - from;
            if (k >= 0 && k < n) plan[k] = round(kwh / KWH_PER_LITRE, 0);
        });
        const hours = Math.ceil(n / 4);
        const drawn: (number | undefined)[] = new Array(hours).fill(undefined);
        // Each step's draw goes to the hour that holds its middle: Insights keeps today hourly, from
        // half past to half past, the live readings a slot apart.
        for (const i of intervals(history, model.loss, model.charge)) {
            const k = Math.floor((Math.floor((i.start + i.hours * HOUR / 2) / SLOT_MS) - from) / 4);
            // A draw that emptied the tank has no figure of its own: count what was in it.
            const draw = Number.isFinite(i.draw) ? i.draw : i.drawAtLeast;
            if (k >= 0 && k < hours && i.hours <= 1.01 && draw !== undefined) drawn[k] = (drawn[k] ?? 0) + draw / KWH_PER_LITRE;
        }
        const forecast = Array.from({length: hours}, (_, k) => {
            const ms = (from + 4 * k) * SLOT_MS;
            const p = profileFor(model, plannedDayTypeAt(dayTypes, ms, Date.now(), clock));
            // The usual day, as Hot water use states it (`usage().expected`): the mean, without the
            // margin the plan adds for a busy day.
            return p ? round(plannedHours(p, 0)[clock(ms).hour] / KWH_PER_LITRE, 0) : 0;
        });
        const at = clock(slotNow * SLOT_MS), current = Math.floor(k0 / 4);
        const hourOf = (k: number) => clock((from + 4 * k) * SLOT_MS).hour;
        // The use the plan counts on: none tonight once the evening is over (`tonightDraws`).
        if (tank && dryTonight(this.input(slotNow * SLOT_MS, reading, tank)))
            for (let k = Math.max(0, current); k < hours && (at.hour >= MORNING_FROM || hourOf(k) < MORNING_FROM); k++) forecast[k] = 0;
        const usual = new Array(24).fill(0);
        // Backwards, so today's hour wins over the same hour after midnight.
        for (let k = hours - 1; k >= Math.max(0, current); k--) usual[hourOf(k)] = forecast[k] * KWH_PER_LITRE;
        const extra = busyExtra(model, plannedDayTypeAt(dayTypes, Date.now(), Date.now(), clock), at.hour, k0 % 4 / 4, usual);
        const busy = extra && forecast.map((_, k) => k < current ? 0 : extra[hourOf(k)] / KWH_PER_LITRE);
        return {...o, complete: this.dayKnown(from, history), litres: o.litres ?? reading.litres, read, plan, drawn: drawn.map((v) => v === undefined ? undefined : round(v, 0)), forecast,
            ...busy ? {busy} : {}};
    }

    /** The compressor ceiling and the highest target under it, from what the pump did recently. */
    ceiling(): Ceiling {
        return learnCeiling(this.ceilingObs, Date.now());
    }

    /** Every poll: follows the running charge for the immersion heater's onset and how hot a
     *  charge got on the compressor alone. An onset in a real charge is recorded on that charge,
     *  said in its detailed reason (log, recap, and the timeline for Autopilot's own) and lowers
     *  the ceiling. */
    poll(r: PollReading) {
        if (this.stopped) return;
        if (r.charging !== undefined) {
            const changed = this.chargingNow !== undefined && this.chargingNow !== r.charging;
            this.chargingNow = r.charging;
            if (changed) this.runFrom = r.charging ? r.at : undefined;
            if (r.charging) this.pressedAt = undefined;
            this.tellCards();
        }
        // Kept once per slot, so a restart still shows the charges done today.
        if (r.charging && !this.ran.has(Math.floor(r.at / SLOT_MS))) {
            this.ran.add(Math.floor(r.at / SLOT_MS));
            this.savePlan();
        }
        const {watch, observation} = watchCharge(this.watch, r);
        this.watch = watch;
        if (!observation) return;
        const charge = this.lastStart;
        if (observation.kind === 'onset' && observation.c >= ONSET_MIN_C && charge && !charge.immersion
            && r.at - charge.at < CHARGE_RUN_MS) {
            const out = immersionInCharge(charge, observation, this.ceilingObs, r.at);
            this.ceilingObs = out.observations;
            this.events = this.events.map((e) => e === charge ? out.event : e);
            this.lastStart = out.event;
            this.savePlan();
            const t: Translate = (key, tokens) => this.homey.__(`autopilot.hotwater_charge.${key}`, tokens);
            const text = chargeText(out.event, t, this.time, this.money);
            this.log(`Autopilot hot water: the immersion heater came on at ${observation.c} °C in the ${charge.by}'s charge. `
                + `${text.detailedReason} ${JSON.stringify(out.event.immersion)}`);
            if (charge.by === 'autopilot' && !charge.shadow)
                this.homey.notifications.createNotification({excerpt: chargeLine(out.event, t, this.time, this.money, this.shadow)})
                    .catch((error: any) => this.log('Autopilot hot water: timeline failed:', error?.message ?? error));
        } else this.ceilingObs = mergeObservations(this.ceilingObs, [observation], r.at);
        this.saveCeiling();
    }

    private saveCeiling() {
        this.hooks.store.set(CEILING_KEY, this.ceilingObs)
            .catch((error) => this.log('Autopilot hot water: ceiling not saved:', error?.message ?? error));
        this.logCeiling();
    }

    /** Logs the ceiling when the target cap it gives changes. */
    private logCeiling() {
        const c = this.ceiling();
        if (c.maxC === this.loggedCap) return;
        this.loggedCap = c.maxC;
        this.log(`Autopilot hot water: compressor ceiling ${round(c.c, 1)} °C (${c.from}), charges to at most ${c.maxC} °C.`);
    }

    /** Learns again now, after the household answers changed. */
    relearn() {
        this.learn().catch((error) => this.log('Autopilot hot water:', error?.message ?? error));
    }

    /** Plans again now, not at the next slot: Away or the day type changed (driver `storeDayType`),
     *  or the app started in a slot already planned (`stepAtStart`).
     *  The plan, the widget and heating's view of the runs follow at once. A run still starts at a
     *  slot's own step, so nothing is written to the pump here and no slot is logged or counted
     *  twice. Only over a plan in force: without one the next step makes the first. */
    replan(why: 'day type changed' | 'started' = 'day type changed') {
        const slot = slotOf(Date.now()), starting = why === 'started';
        if (this.stopped || (!starting && (!this.last || this.last.slot < slot - 1))) return;
        // The pump still owns hot water: no plan until the step has taken over.
        if (starting && !this.shadow && this.hooks.takeover?.needed()) return;
        const {now, tank} = this.read();
        if (!tank) return;
        // As of now, not the slot's start: the change came inside the slot. The run the old plan had
        // due is not carried over: the new plan decides.
        const input = {...this.input(Date.now(), now, tank), dueAt: undefined};
        const out = hotwaterShadowStep(input), day = dailyPlan(input);
        if ('skip' in out) return this.log(`Autopilot hot water: ${why}, no replan (${out.skip}).`);
        if (!('skip' in day)) {
            this.morningPlan = day;
            this.reserveFor(day);
            this.savePlan();
        }
        this.last = {...(this.last ?? out.entry), next: out.entry.next};
        // A startup refresh must not replace the original observation or move a charge due next slot.
        const saved = this.previousStep();
        if (!starting && saved?.slot === slot) this.saveStep({...saved, dueAt: this.last.next && Date.parse(this.last.next.at)});
        this.planned = {from: slot, stored: out.stored, charges: out.charges};
        this.notePlan(input, out);
        this.hooks.replanned?.(out.charges);
        const next = out.entry.next;
        this.log(`Autopilot hot water: ${why}, replanned: ${next ? `next charge ${next.at} to ${next.targetC} °C` : 'no charge planned'}.`);
    }

    /** Full days of use learned from. */
    learnedDays(): number {
        return this.model?.days ?? 0;
    }

    /** What the widget's week chart needs: the learned full days, today's local date and day
     *  type, and the heat Autopilot expects drawn today (kWh). Undefined until it has learned. */
    usage(): {recent: DayDraw[]; today: string; dayType?: DayType; expected?: number} | undefined {
        if (!this.model?.recent) return undefined;
        const dayType = dayTypeAt(this.hooks.dayType(), Date.now(), this.clock());
        const expected = profileFor(this.model, dayType)?.daily;
        return {recent: this.model.recent, today: this.clock()(Date.now()).date, dayType,
            expected: Number.isFinite(expected) ? expected : undefined};
    }

    /** Heat drawn per local hour of a past day, kWh, while the model keeps it (EVE_KEEP_DAYS). Never an Away day. */
    drawnHours(date: string): number[] | undefined {
        return [...this.model?.eveDays ?? [], ...this.model?.patchyDays ?? []].find((d) => d.date === date)?.hours;
    }

    /** Without Autopilot, for the savings: the heat each of a day's `hours` would have taken, and the kWh of
     *  electricity a warmer tank would have lost on top. Without those temperatures (`own`) or the
     *  tank's size, hot water is heated again as it is used. Undefined until the day's use is known. */
    async withoutAutopilot(date: string, hours: number[], own?: FactoryRun): Promise<{need: Map<number, number>; warmer?: number} | undefined> {
        const byHour = this.drawnHours(date), model = this.model, {tank} = this.read();
        if (!byHour || !model) return undefined;
        const clock = this.clock(), drawn = hours.map((at) => byHour[clock(at).hour] ?? 0);
        if (!own || !tank) return {need: new Map(hours.map((at, i) => [at, drawn[i]]))};
        const heat = reheated(drawn, tank, own, model.loss), need = new Map(hours.map((at, i) => [at, heat[i]]));
        const first = slotOf(hours[0]), count = 4 * hours.length;
        const litres = (await loadReadings<{slot: number; litres?: number}, number | undefined>(this.fileName, first, first + count, (e) => e.litres))
            .filter((l): l is number => typeof l === 'number' && Number.isFinite(l));
        if (!model.charge || litres.length < 0.8 * count) return {need};
        return {need, warmer: round(extraLoss(litres, hours.length, tank, own, model.loss) / copAt(model.charge, own.stopC), 2)};
    }

    /** The model in force, for Hot water setup's learned answers. */
    learnedModel(): HotwaterModel | undefined {
        return this.model;
    }

    chargePlannedWithin(hours: number): boolean {
        const last = this.last;
        if (!last || last.slot < slotOf(Date.now()) - 1) return false;
        return last.charging || (!!last.next && Date.parse(last.next.at) < Date.now() + hours * HOUR);
    }

    private loop(job: () => Promise<number>, firstMs: number) {
        const run = async () => {
            if (this.stopped) return;
            let next = 15 * 60_000;
            try { next = await job(); } catch (error: any) { this.log('Autopilot hot water:', error?.message ?? error); }
            if (!this.stopped) this.later(run, next);
        };
        this.later(run, firstMs);
    }

    /** Half a minute into each slot, so the poll has read the tank since the boundary. */
    private scheduleStep() {
        if (this.stopped) return;
        const now = Date.now();
        const wait = (slotOf(now) + 1) * SLOT_MS + 30_000 - now;
        this.later(() => {
            this.step().catch((error) => this.log('Autopilot hot water: step failed:', error?.message ?? error));
            this.scheduleStep();
        }, wait);
    }

    private clock(): LocalClock {
        return localClock(this.homey.clock.getTimezone());
    }

    private get shadow() {
        return this.hooks.mode() !== 'live';
    }

    /** Whether every hour of the day so far has a reading, from Insights or its own. */
    private dayKnown(from: number, history: TankPoint[]): boolean {
        const times = [from * SLOT_MS, ...history.map((p) => p.t).filter((ms) => ms > from * SLOT_MS), Date.now()];
        return this.historyRead || times.every((ms, k) => !k || ms - times[k - 1] <= HOUR);
    }

    /** The plan or the card waits for Insights: nothing learned yet, or the day has a gap. */
    private needsHistory(): boolean {
        const zone = this.homey.clock.getTimezone();
        return !this.model || !this.dayKnown(todaySlots(slotOf(Date.now()), (ms) => localDate(ms, zone)).from, [...this.kept, ...this.history]);
    }

    /** True when a model was learned. In the background it waits out the start: the saved model plans meanwhile. */
    private async learn(priority: Priority = PRIORITY.background): Promise<boolean> {
        const started = Date.now();
        const logs = await withApi(this.homey, async (api) => {
            this.deviceId ??= this.hooks.homeyId ? await this.hooks.homeyId(api)
                : ownDeviceId(await api.devices.getDevices({$cache: false, $timeout: 10_000}), this.homey.manifest?.id ?? 'com.nibe.local', this.dataId);
            if (!this.deviceId) throw new Error('could not find this device through the Homey API');
            return fetchTankInsights(api, this.deviceId, this.caps,
                (ms) => new Promise((resolve) => this.homey.setTimeout(resolve, ms)));
        }, priority);
        const points = pointsFromInsights(logs);
        this.gathered = {hours: points.length, heated: heatedHours(points, this.clock())};
        if (points.length < LEARN_HOURS) {
            this.log(`Autopilot hot water: ${points.length} readings in Insights, too few to learn from yet.`);
            return false;
        }
        // Each reading is learned under the day type in force when it was taken; where none was
        // set, the default days off's.
        const dayTypes = this.hooks.dayType();
        const clock = this.clock();
        const logged = pointsFromLog(await loadReadings<Pick<ShadowSkip, 'slot' | 'at' | 'litres' | 'produced' | 'top'>>(this.fileName, slotOf(started) - READING_SLOTS, Infinity,
            (e) => ({slot: e.slot, at: e.at, litres: e.litres, produced: e.produced, top: e.top})));
        const drawPoints = withOwnReadings(points, logged);
        for (const point of drawPoints) point.dayType = dayTypeAt(dayTypes, point.t, clock);
        const kept = this.model?.eveDays ?? (await this.savedRead)?.eveDays;
        const model = learn(points, this.clock(), started, undefined, this.hooks.household(), kept, drawPoints);
        this.model = model;
        // Before the polls' own record, read from the counter. Where the polls saw the tank, they win.
        const firstSeen = Math.min(...this.ran);
        this.ranBefore = new Set(chargedSlots(points, started - 2 * DAY_MS, model.charge?.producedPerHour ?? model.charge?.heatPerHour ?? 6, model.charge?.kw)
            .filter((slot) => slot < firstSeen));
        // With the readings kept every slot, so a restart loses none of the day's dips.
        this.history = mergeHistory(drawPoints, this.history, started - HISTORY_MS);
        this.historyRead = true;
        // Only a read that was waited for says how long the wait is.
        if (priority !== PRIORITY.background) startUpDone(this.homey, 'history');
        this.ceilingObs = mergeObservations(this.ceilingObs, [], started, ceilingFromHistory(points));
        this.saveCeiling();
        const c = model.charge, any = model.profiles.any;
        const typed = (['working', 'free'] as const).filter((type) => model.profiles[type]).join(' and ');
        this.log(`Autopilot hot water: learned from ${points.length} readings (draws from ${logged.length} of its own) over ${model.days} days: `
            + `${any ? `${round(any.daily, 1)} kWh heat a day (p80 ${round(any.dailyP80, 1)})` : 'no day profile'}, `
            + `${typed ? `own profiles for ${typed} days, ` : ''}`
            + `${c ? `tank COP ${round(c.cop)}, ${round(chargeRate(c, 2), 1)} kWh/h near empty to ${round(chargeRate(c, 9), 1)} near full, `
                + `${round(c.kw ?? NaN, 1)} kW` : 'no charge model'}, `
            + `loss ${round(model.loss.base, 3)} + ${round(model.loss.perKwh, 3)}/kWh an hour (${Date.now() - started} ms).`);
        await saveJson(modelFileName(this.fileName), {at: new Date(started).toISOString(), model});
        return true;
    }

    /** Today's and tomorrow's prices, from the Gateway's price book (shared with heating and the
     *  savings widgets). */
    private async fetchPrices(): Promise<number> {
        const now = Date.now();
        const timeZone = this.homey.clock.getTimezone();
        const book = pricesFor(this.homey);
        const info = await book.info();
        this.currency = info.currency ?? '';
        this.fixedPrice = !info.dynamic;
        const days: DayPrices[] = info.dynamic
            ? await Promise.all([book.day(localDate(now, timeZone)), book.day(localDate(now, timeZone, 1))]) : [];
        const keepFrom = slotOf(now - 24 * HOUR);
        for (const slot of [...this.prices.keys()]) if (slot < keepFrom) this.prices.delete(slot);
        const old = new Map(this.prices);
        let changed = false;
        for (const day of days) for (const slot of day.slots) {
            if (this.prices.get(slot.slot)?.price !== slot.price) changed = true;
            this.prices.set(slot.slot, slot);
        }
        // The first prices after a start are not a change unless they reach past the plan resumed
        // from the store (tomorrow's came while the app was down): that plan stays the one charges
        // are compared with. Replanning here made a restart's plan swallow the morning's, so a
        // start the morning plan never had read "As planned".
        const until = this.morningPlan?.until;
        const reachesPast = until === undefined || [...this.prices.keys()].some((slot) => slot * SLOT_MS >= until);
        if (changed && (old.size > 0 || reachesPast)) this.pricesChanged(old);
        return nextPriceFetchMs(now, timeZone, (days[1]?.slots.length ?? 0) > 0);
    }

    /** Expected surplus left for hot water per slot, kW, while solar is on. */
    private surplus(slot: number): Map<number, number> | undefined {
        return this.hooks.solar() ? this.hooks.surplus(slot) : undefined;
    }

    /** The plan in force takes the surplus in the slots its solar charges run in. */
    private reserveFor(plan: DailyPlan) {
        const kw = new Map<number, number>();
        const surplus = this.surplus(Math.floor(Date.now() / SLOT_MS));
        for (const c of plan.charges) {
            if (!(c.surplusShare > 0)) continue;
            for (let at = c.at; at < c.at + c.minutes * 60_000; at += SLOT_MS) {
                const slot = Math.floor(at / SLOT_MS);
                kw.set(slot, surplus?.get(slot) ?? 0);
            }
        }
        this.hooks.reserveSurplus(kw);
    }

    private previousStep() {
        const saved = savedStep(this.hooks.store.get(OBSERVATION_KEY));
        return saved?.slot === this.hooks.store.get(STEP_KEY) ? saved : undefined;
    }

    /** The readings the held top is taken from: until the history has been read after a start, what the last step kept and those since. */
    private topPoints(): TankPoint[] {
        const held = this.historyRead ? undefined : savedStep(this.hooks.store.get(OBSERVATION_KEY))?.held;
        return held ? [{litres: null, produced: null, ...held}, ...this.history.filter((p) => p.t > held.t)] : this.history;
    }

    private saveStep(step: SavedStep) {
        this.hooks.store.set(OBSERVATION_KEY, step).catch((error) => this.log('Autopilot hot water: observation not stored:', error?.message ?? error));
    }

    private input(at: number, now: TankNow, tank: TankSpec): ShadowStepInput {
        const slot = slotOf(at);
        const clock = this.clock(), dayTypes = this.hooks.dayType();
        // The slot under way is as it is now, not as it began: replanned as Away ends, a slot that
        // began away read as a return one slot ahead, and hot water was rushed at any price.
        const dayTypeOf = (ms: number) => plannedDayTypeAt(dayTypes, Math.max(ms, at), at, clock);
        const saved = this.previousStep();
        const last = saved?.slot === slot - 1 && saved.litres !== undefined
            ? {slot: saved.slot, litres: saved.litres, heat: saved.heat, dueAt: saved.dueAt}
            : this.last?.slot === slot - 1 ? {...this.last, dueAt: this.last.next && Date.parse(this.last.next.at)} : undefined;
        const comfort = this.hooks.comfort?.() ?? DEFAULT_HOTWATER_COMFORT, layers = layersOf(tank, now.top, now.charge, heldTop(this.topPoints()));
        return {slot, prices: this.prices, surplus: this.surplus(slot), model: this.model, now, tank, clock,
            dayType: dayTypeAt(dayTypes, at, clock), dayTypeOf,
            ...layers ? layerInputs(comfort, this.hooks.reserveLitres(), layers) : comfortInputs(comfort, this.hooks.reserveLitres()), maxC: this.ceiling().maxC,
            dueAt: last?.dueAt,
            ...last && usedWhileLow(last, slot, now.litres, this.hooks.reserveLitres(), tank, tankHeat(tank, now.top, now.charge)) ? {usedWhileLow: true, previousLitres: last.litres} : {},
            noStartBefore: this.shadow ? undefined : startsResumeAt(countFor(this.hooks.store.get(WRITES_KEY), clock(at).date), at, clock),
            preheat: this.hooks.preheat?.(slot), before: this.lastFacts?.runs.filter((r) => r.at >= slot * SLOT_MS)};
    }

    /** Log a next run that moved, and why. A failure here never touches the plan. */
    private notePlan(input: ShadowStepInput, out: Exclude<ShadowStep, {skip: string}>) {
        startUpDone(this.homey, 'water');
        try {
            const prices: number[] = [];
            for (let k = input.slot; input.prices.has(k); k++) prices.push(input.prices.get(k)!.price);
            const now: HotwaterPlanFacts = {slot: input.slot, at: input.slot * SLOT_MS, litres: input.now.litres, dayType: input.dayType,
                running: out.entry.charging, runs: out.charges.filter((c) => c.reason !== 'running').map((c) => ({at: c.at, targetC: c.targetC})),
                expected: out.stored.map((kwh) => kwh / KWH_PER_LITRE), mode: input.comfort, maxC: input.maxC, noStartBefore: input.noStartBefore,
                model: input.model, prices, preheat: [...input.preheat ?? []], before: out.before,
                ...out.waits ? {waits: out.waits} : {}};
            const change = hotwaterChange(this.lastFacts, now, (ms) => this.time(ms));
            this.lastFacts = now;
            if (change) {
                publishHotwater('plan', change);
                this.hooks.note?.(change.text);
            }
        } catch (error: any) {
            this.log('Autopilot hot water: the plan\'s change was not logged:', error?.message ?? error);
        }
    }

    private async step() {
        if (this.stopped) return;
        const {now, tank} = this.read();
        const at = slotOf(Date.now()) * SLOT_MS;
        if (!tank) {
            this.skip('no tank size');
            return this.writeLine({slot: slotOf(at), at: new Date(at).toISOString(), skip: 'no tank size'});
        }
        const input = this.input(at, now, tank);
        // Never start, extend, reserve compressor time or notify a plan while the pump still
        // owns hot water. Existing owners must keep running the maintenance path on a price gap.
        const out = hotwaterShadowStep(input);
        this.hooks.store.set(STEP_KEY, input.slot).catch((error) => this.log('Autopilot hot water: step not stored:', error?.message ?? error));
        logDecision(input, out, () => this.homey.clock.getTimezone());
        const takeover = this.hooks.takeover;
        if (!this.shadow && takeover?.needed()) {
            const current = () => !this.stopped && !this.shadow && slotOf(Date.now()) === input.slot;
            const why = 'skip' in out ? out.skip
                : !Number.isFinite(now.powerW) || !Number.isFinite(now.top) || !Number.isFinite(now.charge) ? 'no reading'
                : now.powerW !== 0 || now.more === true ? 'pump busy'
                : !await takeover.acquire(current) ? 'waiting for pump control' : undefined;
            if (!current()) return;
            if (why) {
                this.skip(why);
                return this.writeLine({slot: input.slot, at: new Date(at).toISOString(), skip: why,
                    litres: now.litres, top: now.top, produced: now.produced} satisfies ShadowSkip);
            }
        }
        if (input.noStartBefore !== this.resumeLogged) {
            if (input.noStartBefore !== undefined)
                this.log(`Autopilot hot water: the day's ${MAX_STARTS_PER_DAY} planned starts are used; the next waits until ${this.time(input.noStartBefore)} (a rescue still starts).`);
            this.resumeLogged = input.noStartBefore;
        }
        if (this.rescueWarnedOn !== undefined && this.rescueWarnedOn !== input.clock(at).date) this.showBlocked(undefined, input.clock(at).date);
        this.watchDay(input);
        this.morning(input);
        this.adoptPlan(input);
        // The legionella run first: a slot it starts in has no other start.
        this.watchLegionellaRun(input.now, at)
            .catch((error) => this.log('Autopilot hot water: legionella run not extended:', error?.message ?? error))
            .then(() => this.watchLegionella(input, at)).catch((error) => this.log('Autopilot hot water: legionella run failed:', error?.message ?? error))
            .then(() => this.watchStarts(input, at))
            .catch((error) => this.log('Autopilot hot water: start failed:', error?.message ?? error));
        this.watchExtend(input, at).catch((error) => this.log('Autopilot hot water: extending the charge failed:', error?.message ?? error));
        const ctx = this.slotContext(input, at);
        this.recordDay(input, at, ctx);
        // No prices blocks the plan until a plan is made again; other skips change nothing.
        const noPrices = 'skip' in out && out.skip === 'no prices';
        if ((noPrices || !('skip' in out)) && this.pricesBlocked.changed(noPrices) && noPrices)
            this.hooks.track('Blocked Autopilot', {role: 'hotwater', blocked_by: 'no_prices', simulation: this.shadow});
        if ('skip' in out) {
            this.skip(out.skip);
            return this.writeLine({slot: slotOf(at), at: new Date(at).toISOString(), skip: out.skip,
                litres: now.litres, top: now.top, produced: now.produced, ctx} satisfies ShadowSkip);
        }
        this.hooks.replanned?.(out.charges);
        // Plan vs actual holds a day to its first plan from local midnight, as heating's: the night's
        // charges count, and the day matches Homey Energy. Up to 2026-11-25 it was the 07:00 morning
        // plan, so a 06:00 run fell outside. Offered once a date: a midnight plan with no charge stays
        // no plan, rather than a later replan (a rescue's) standing in for it.
        const date = input.clock(at).date;
        if (this.costPlanDate !== date) {
            this.costPlanDate = date;
            this.hooks.planned?.(at, out.charges);
        }
        this.last = out.entry;
        this.planned = {from: out.entry.slot, stored: out.stored, charges: out.charges};
        this.notePlan(input, out);
        if (Number.isFinite(now.litres)) this.history = mergeHistory([], [...this.history,
            {t: at, litres: now.litres, produced: now.produced ?? null, top: now.top ?? null}], Date.now() - HISTORY_MS);
        const heldC = heldTop(this.topPoints());
        this.saveStep({...this.noteWait(input, out), slot: input.slot, litres: out.entry.litres, heat: out.entry.heat, dueAt: out.entry.next && Date.parse(out.entry.next.at),
            ...heldC !== undefined ? {held: {t: at, top: heldC, ...Number.isFinite(now.produced) ? {produced: now.produced} : {}}} : {}});
        this.writeLine({...out.entry, produced: now.produced, ctx, ...input.layers ? {layers: {hot: round(input.layers.hot, 0), hotC: round(input.layers.hotC, 1), coldC: round(input.layers.coldC, 1),
                litres: round(layerLitres(tank, input.layers), 0)}} : {}});
    }

    private slotContext(input: ShadowStepInput, at: number): SlotContext {
        const count = countFor(this.hooks.store.get(WRITES_KEY), input.clock(at).date);
        const p = this.prices.get(input.slot)?.price;
        const n = input.now;
        return {dt: input.dayType, ...Number.isFinite(p) ? {price: round(p!, 4)} : {}, reserve: input.reserveLitres, maxC: input.maxC,
            powerW: n.powerW, more: n.more, stopC: n.stopC, largeStopC: n.largeStopC, starts: count.starts, stops: count.stops, tank: input.tank,
            ...input.comfort && input.comfort !== DEFAULT_HOTWATER_COMFORT ? {comfort: input.comfort} : {}};
    }

    /** The day's compact record (hotwater-days.ts), written when a new local day starts. */
    private recordDay(input: ShadowStepInput, at: number, ctx: SlotContext) {
        const {date, hour} = input.clock(at);
        const {acc, done} = daySample(this.dayAcc, {at, date, hour, dayType: input.dayType, litres: input.now.litres,
            produced: input.now.produced, top: input.now.top, price: ctx.price, reserveLitres: minimumNow(input)});
        this.dayAcc = acc;
        if (!acc.eve && hour >= DAILY_HOUR && input.dayType === 'working' && this.model) {
            const eve = eveningForecast(this.model, weekdayOf(date));
            if (eve) acc.eve = eve;
        }
        if (!acc.late && hour >= EVENING_FROM && input.dayType !== 'away' && this.model) {
            const late = lateEvening(this.model, input.dayType, drawsByHour(this.history, this.model, date, input.clock));
            if (late) acc.late = late;
        }
        if (!done) return;
        publishHotwater('day', done);
        if (done.slots < WATCHED_SLOTS) return;
        const kept = this.hooks.store.get(WATER_DAYS_STORE), day: WaterDay = {date: done.date, low: done.underMin > 0,
            cold: done.hours.some((h) => h?.[4] != null && h[4] < COLD_TOP_C), autopilot: done.starts.autopilot, device: done.starts.pump};
        this.hooks.store.set(WATER_DAYS_STORE, [...Array.isArray(kept) ? kept : [], day].slice(-WATER_DAYS_KEPT))
            .catch((error) => this.log('Autopilot hot water: day not saved:', error?.message ?? error));
    }

    private writeLine(line: ShadowEntry | ShadowSkip) {
        publishHotwater('slot', line);
        const {slot, at, litres, produced, top} = line;
        const charging = 'charging' in line && line.charging;
        if (this.stopped || (litres === undefined && top === undefined && !charging)) return;
        saveReading(this.fileName, {slot, at, litres, produced, top, charging})
            .catch(error => this.log('Hot water history unavailable:', error?.message ?? error));
    }

    /** A charge Autopilot starts now (in a test run, would start), and one the pump started on
     *  its own since the last slot. A would-be start is told once per planned run, not every slot
     *  until the planner's moment passes. */
    private async watchStarts(input: ShadowStepInput, at: number) {
        const charging = (input.now.powerW ?? 0) > 0;
        const legionella = this.legionellaHolds(input.now, at);
        if (legionella) this.noteLegionella();
        if (charging && at - this.autopilotStartedAt > 2 * SLOT_MS) {
            if (legionella) this.legionellaHeats(at);
            else if (this.wasCharging === false) this.chargeStarted(this.pumpStart(this.runFrom ?? at, input.now, input.reserveLitres ?? DEFAULT_RESERVE_LITRES));
        }
        if (input.now.powerW !== undefined) this.wasCharging = charging;
        if (input.now.more === false) this.ownMore = false;
        if (at < this.wouldRunUntil || this.starting) return;
        const decision = chargeDecision(input, this.morningPlan, this.events);
        if ('skip' in decision) {
            this.leverSkip = undefined;
            return;
        }
        const e = this.raiseForLegionella(input, decision, at);
        if (this.shadow) {
            this.wouldRunUntil = at + (e.minutes ?? 0) * 60_000;
            return this.chargeStarted({...e, shadow: true});
        }
        this.starting = true;
        try { await this.startCharge(e, input.clock(at).date, decision.rescue); } finally { this.starting = false; }
    }

    /** The planned run starting now, taken on to the legionella temperature when that costs little or
     *  it is the last one before it is due (`raises`); else as planned. */
    private raiseForLegionella(input: ShadowStepInput, d: {event: ChargeEvent; next?: ChargeFacts}, at: number): ChargeEvent {
        const e = d.event, setup = this.shadow ? undefined : this.hooks.legionella?.();
        const state = readState(this.hooks.store.get(LEGIONELLA_STATE_KEY));
        const cop = input.model?.charge?.cop;
        if (!setup || !state || !cop || e.targetC === undefined || e.price === undefined || e.targetC >= setup.targetC
            || countFor(this.hooks.store.get(WRITES_KEY), input.clock(at).date).stops >= MAX_STOP_WRITES_PER_DAY) return e;
        // Solar excess is sold for less than electricity is bought for.
        const paid = (price: number, share: number, slot: number) => price * (1 - share) + Math.max(0, this.prices.get(slot)?.spot ?? 0) * share;
        const extra = extraCost({fromC: e.targetC, targetC: setup.targetC, ceilingC: input.maxC ?? MAX_C, cop,
            kwhPerK: heatAt(input.tank, input.tank.inletC + 1), price: paid(e.price, e.surplusShare ?? 0, slotOf(at)),
            nextPrice: d.next && paid(d.next.price, d.next.surplusShare, slotOf(d.next.at))});
        const why = raises({state, now: at, days: setup.intervalDays, extra, meanPrice: e.meanPrice ?? e.price, nextAt: d.next?.at});
        if (!why) return e;
        this.log(`Autopilot hot water: this run goes on to ${setup.targetC} °C against legionella (${why === 'due' ? 'the last before it is due' : 'little extra cost'}): `
            + `${round(extra)} ${this.currency} more than ${e.targetC} °C; due ${new Date(dueAt(state, setup.intervalDays)).toISOString()}.`);
        const from = input.now.litres === undefined ? 0 : Math.max(0, input.now.litres * KWH_PER_LITRE);
        return {...e, reason: 'legionella', targetC: setup.targetC, balance: undefined,
            minutes: Math.max(e.minutes ?? 0, Math.ceil(chargeMinutes(input.model!.charge!, from, heatAt(input.tank, setup.targetC)) / 15) * 15)};
    }

    /** The legionella run in progress: More hot water for longer when its 2 h would end first, and off
     *  again once the top got there, so the pump does not keep the tank at that temperature. */
    private async watchLegionellaRun(now: TankNow, at: number) {
        const setup = this.hooks.legionella?.();
        if (this.shadow || !setup || now.top === undefined || !this.legionellaHolds(now, at) || now.more !== true) return;
        const heating = (now.powerW ?? 0) > 0, there = now.top >= setup.targetC - REACHED_K;
        if (this.legionellaMore) {
            if (!there || heating) return;
            await this.hooks.write('more', false);
            this.log(`Autopilot hot water: the legionella run reached ${now.top} °C; More hot water is off.`);
        } else if (!there && heating && at - this.legionellaRunAt! >= EXTEND_AFTER_MS) {
            // Kept before the write: one extension a run, whether it lands or not.
            this.legionellaMore = true;
            const charge = this.hooks.store.get(CHARGE_KEY);
            if (charge && typeof charge === 'object') await this.hooks.store.set(CHARGE_KEY, {...charge, more: true});
            await this.hooks.write('boost', EXTEND_HOURS);
            this.log(`Autopilot hot water: the legionella run is at ${now.top} °C; More hot water for ${EXTEND_HOURS} h more.`);
        }
    }

    /** The legionella run's More hot water still on, in a slot after the one that asked for it: a
     *  start now is the run's. The heat pump can go on heating the house first (2026-12-16: asked for
     *  at 03:00, began 05:49). */
    private legionellaHolds(now: TankNow, at: number): boolean {
        if (this.legionellaRunAt === undefined || at <= this.legionellaRunAt) return false;
        if (now.more === false) this.legionellaOver = true;
        return !this.legionellaOver && at - this.legionellaRunAt < RUN_MS;
    }

    /** The run's reason kept ready for the operating state, whenever the heat pump switches over:
     *  renewed every slot, so it also covers a restart and a pause for heating. */
    private noteLegionella() {
        const e = this.lastStart;
        if (e?.reason !== 'legionella') return;
        const t: Translate = (key, tokens) => this.homey.__(`autopilot.hotwater_charge.${key}`, tokens);
        this.hooks.starting?.(t('started_reason', {why: chargeText({...e, late: true}, t, this.time, this.money).detailedReason}), SLOT_MS + 60_000);
    }

    /** The legionella run is heating. It is already recorded and told: if it began two slots or more
     *  after it was asked for, its record gets the time it began, once. A run that began on time and
     *  paused keeps its own. Checked every slot, so a start during a restart is not missed. */
    private legionellaHeats(at: number) {
        const asked = slotOf(this.legionellaRunAt!);
        const began = Math.min(slotOf(at), ...[...this.ran].filter((slot) => slot >= asked)) * SLOT_MS;
        const e = this.lastStart;
        if (e?.reason !== 'legionella' || e.late || began - e.at < 2 * SLOT_MS) return;
        this.log(`Autopilot hot water: the legionella run asked for at ${this.time(e.at)} began at ${this.time(began)}.`);
        const late: ChargeEvent = {...e, at: began, late: true, price: undefined};
        this.events = this.events.map((x) => x === e ? late : x);
        this.lastStart = late;
        this.extendedFor = began;
        this.savePlan();
    }

    /** The charge an extension was last decided for (its start), so a charge is extended once. */
    private extendedFor?: number;

    /** A running More hot water charge raised mid-charge when cheap hours go on (`extendTarget`):
     *  live, the Large stop is written, within the day's stop writes; in a test run it is logged. */
    private async watchExtend(input: ShadowStepInput, at: number) {
        if (this.starting || !((input.now.powerW ?? 0) > 0) || !input.now.more) return;
        // The legionella run goes to its own temperature: the plan's extension never touches it.
        if (this.legionellaRunAt !== undefined && at - this.legionellaRunAt < RUN_MS) return;
        const charge = this.lastStart?.at ?? at;
        if (this.extendedFor === charge) return;
        const e = extendTarget(input);
        if (!e) return;
        this.extendedFor = charge;
        if (this.shadow) {
            this.log(`Autopilot hot water (test run): would raise the running charge ${e.from} → ${e.targetC} °C, saving about ${e.saves} ${this.currency}.`);
            return;
        }
        const date = input.clock(at).date;
        const count = countFor(this.hooks.store.get(WRITES_KEY), date);
        const facts = await this.hooks.pumpFacts();
        if (this.stopped || this.shadow || controlBlock(facts)) return;
        if (count.stops >= MAX_STOP_WRITES_PER_DAY || facts.demandMode === DEMAND_LARGE) {
            this.log(`Autopilot hot water: running charge not extended (${count.stops >= MAX_STOP_WRITES_PER_DAY ? 'daily limit' : 'the owner uses the Large stop'}).`);
            return;
        }
        await this.hooks.store.set(WRITES_KEY, {...count, stops: count.stops + 1});
        await this.hooks.write('stop', e.targetC);
        const stored = this.hooks.store.get(CHARGE_KEY);
        if (stored && typeof stored === 'object') await this.hooks.store.set(CHARGE_KEY, {...stored, targetC: e.targetC});
        if (this.lastStart) this.lastStart = {...this.lastStart, targetC: e.targetC};
        this.log(`Autopilot hot water: running charge raised ${e.from} → ${e.targetC} °C while prices stay cheap (saves about ${e.saves} ${this.currency}).`);
    }

    /** The day a refused rescue was told on the device: its warning says "before midnight", so
     *  it goes when the day does (`step`). */
    private rescueWarnedOn?: string;

    /** A lever block on the device, or none: the warning of a block, cleared when nothing blocks. */
    private showBlocked(blocked: string | undefined, date: string) {
        if (blocked) this.warn(this.homey.__(`autopilot.hotwater_charge.blocked.${blocked}`, {max: MAX_RESCUE_STARTS_PER_DAY}));
        else this.clearWarning();
        if (blocked === 'rescue_limit') this.rescueWarnedOn = date;
    }

    /** The live lever: 62 to the target if it differs, then 697 = 2. */
    private async startCharge(e: ChargeEvent, date: string, rescue: boolean) {
        const count = countFor(this.hooks.store.get(WRITES_KEY), date);
        const legionella = e.reason === 'legionella';
        const d = leverDecision(e.targetC!, await this.hooks.pumpFacts(), count, {rescue, ...legionella ? {belowK: REACHED_K} : {}});
        // A pump setting that keeps Autopilot out is the owner's to change, so it is on the device,
        // not only in the log; so is a refused rescue (BLOCKED).
        const blocked = 'skip' in d ? BLOCKED[d.skip] : undefined;
        this.showBlocked(blocked, date);
        if ('skip' in d) {
            if (this.leverSkip !== d.skip) {
                this.log(`Autopilot hot water: ${rescue ? 'rescue under the minimum' : 'planned charge'} not started (${d.skip}).`);
                if (d.skip === 'rescue limit') this.noteRefusedRescue();
            }
            this.leverSkip = d.skip;
            // A skip that is not a block (the tank hot enough) leaves the last block standing.
            const block = leverBlock(d.skip);
            if (block && this.leverBlocked.changed(block))
                this.hooks.track('Blocked Autopilot', {role: 'hotwater', blocked_by: block, simulation: false});
            return;
        }
        this.leverSkip = undefined;
        this.leverBlocked.changed(undefined);
        // The run needs 62 at its own temperature: with the day's stop writes used it waits.
        if (legionella && d.targetC !== e.targetC) return this.log('Autopilot hot water: legionella run not started (daily limit).');
        const before = this.hooks.store.get(CHARGE_KEY);
        await this.hooks.store.set(CHARGE_KEY, {at: e.at, targetC: d.targetC, minutes: e.minutes ?? 0, ...legionella ? {legionella} : {}});
        await this.hooks.store.set(WRITES_KEY, {...count, starts: count.starts + 1, stops: count.stops + (d.writeStop ? 1 : 0)});
        try {
            if (d.writeStop) await this.hooks.write('stop', d.targetC);
            const t: Translate = (key, tokens) => this.homey.__(`autopilot.hotwater_charge.${key}`, tokens);
            this.hooks.starting?.(t('started_reason', {why: chargeText({...e, targetC: d.targetC}, t, this.time, this.money).detailedReason}),
                ...legionella ? [SLOT_MS + 60_000] : []);
            await this.hooks.write('more', true);
        } catch (error: any) {
            // It never began: a restart must not take the next run for the legionella run.
            if (legionella) await this.hooks.store.set(CHARGE_KEY, before ?? null).catch(() => undefined);
            this.warn(this.homey.__('autopilot.hotwater_charge.write_failed', {error: error?.message ?? String(error)}));
            throw error;
        }
        if (legionella) await this.legionellaBegan(e.at, date);
        this.autopilotStartedAt = e.at;
        this.ownMore = true;
        this.wouldRunUntil = e.at + (e.minutes ?? 0) * 60_000;
        this.chargeStarted({...e, targetC: d.targetC});
    }

    /** A run of its own to the legionella temperature this slot, when none is planned before it is due
     *  and this is the cheapest two hours until then (legionella.ts); or, past due and not reached,
     *  the pump's own periodic boost back on (`legionellaFallback`). */
    private async watchLegionella(input: ShadowStepInput, at: number) {
        if (this.shadow || this.starting || !this.hooks.periodicBoost) return;
        const setup = this.hooks.legionella?.();
        const kept = readState(this.hooks.store.get(LEGIONELLA_STATE_KEY));
        if (!setup || !kept) return;
        const state = noteDays(kept, setup.intervalDays, at);
        if (state !== kept) await this.hooks.store.set(LEGIONELLA_STATE_KEY, state);
        const busy = (input.now.powerW ?? 0) > 0 || this.chargingNow === true || at < this.wouldRunUntil;
        const prices = new Map([...this.prices].map(([slot, p]) => [slot * SLOT_MS, p.price]));
        const d = legionellaStep({state, now: at, slotStart: at, intervalDays: setup.intervalDays, targetC: setup.targetC,
            topC: input.now.top, busy, planned: this.runBefore(at, dueAt(state, setup.intervalDays)), prices});
        if (d.action === 'fallback') return this.legionellaFallback(state, setup.targetC, at, input.clock(at).date);
        if (d.action !== 'start') return;
        this.starting = true;
        try { await this.startLegionella(input, at, setup.targetC, d.window.price); } finally { this.starting = false; }
    }

    /** The plan has a run after this slot and before `until`. */
    private runBefore(at: number, until: number): boolean {
        return this.planned?.charges?.some((c) => c.at > at && c.at < until) === true;
    }

    /** A legionella run of its own: started like any other, and not capped by the compressor ceiling. */
    private async startLegionella(input: ShadowStepInput, at: number, targetC: number, price: number) {
        const e: ChargeEvent = {at, by: 'autopilot', reason: 'legionella', targetC, minutes: 120, price: round(price),
            litres: input.now.litres === undefined ? undefined : round(input.now.litres, 0), top: input.now.top,
            reserveLitres: input.reserveLitres ?? DEFAULT_RESERVE_LITRES};
        await this.startCharge(e, input.clock(at).date, false);
    }

    /** More hot water is on for a legionella run: it is the run's from here, and counts as a try. */
    private async legionellaBegan(at: number, date: string) {
        this.legionellaRunAt = at;
        this.legionellaOver = false;
        this.legionellaMore = false;
        this.extendedFor = at;
        await this.noteLegionellaDay(date);
        const state = readState(this.hooks.store.get(LEGIONELLA_STATE_KEY));
        if (state) await this.hooks.store.set(LEGIONELLA_STATE_KEY, {...state, runAt: at, tries: (ranThisInterval(state) ? state.tries ?? 1 : 0) + 1});
    }

    private async noteLegionellaDay(day: string) {
        const dates = this.hooks.store.get(LEGIONELLA_DATES_KEY);
        const list = Array.isArray(dates) ? dates.filter((d: unknown) => typeof d === 'string' && d !== day) : [];
        await this.hooks.store.set(LEGIONELLA_DATES_KEY, [...list, day].slice(-LEGIONELLA_DATES_KEPT));
    }

    /** A day past due and not reached: the pump's own periodic boost back on, said once on the
     *  device and the timeline. Legionella runs stop until a charge gets there. A failed write is
     *  said and tried again next slot. */
    private async legionellaFallback(state: LegionellaState, targetC: number, at: number, day: string) {
        let own = false;
        try {
            own = await this.hooks.periodicBoost!(true) === false;
        } catch (error: any) {
            this.log('Autopilot hot water: could not turn the periodic boost back on:', error?.message ?? error);
            this.warn(this.homey.__('autopilot.hotwater_legionella.fallback_failed', {error: error?.message ?? String(error)}));
            return;
        }
        // The heat pump's own boost starts at once. Its day first: a failed write is tried again next slot.
        await this.noteLegionellaDay(day);
        await this.hooks.store.set(LEGIONELLA_STATE_KEY, {...state, fallbackAt: at});
        const text = this.homey.__('autopilot.hotwater_legionella.' + (own ? 'overdue_own' : 'overdue'), {target: targetC});
        this.log(`Autopilot hot water: legionella run overdue (${targetC} °C not reached); the heat pump's periodic boost ${own ? 'can only be turned on in its menu' : 'is back on'}.`);
        this.warn(text);
        this.homey.notifications.createNotification({excerpt: text})
            .catch((error: any) => this.log('Autopilot hot water: timeline failed:', error?.message ?? error));
    }

    /** A tank top reading: at the legionella temperature, the interval starts again, and a
     *  fallback in force ends (the periodic boost off again). Stored at most once an hour. */
    noteTop(topC: number | undefined, at = Date.now()) {
        if (this.stopped || this.shadow) return;
        const setup = this.hooks.legionella?.();
        const state = readState(this.hooks.store.get(LEGIONELLA_STATE_KEY));
        if (!setup || !state) return;
        const next = noteTop(state, topC, at, setup.targetC, setup.intervalDays, setup.pumpC);
        if (next === state) return;
        const recovered = state.fallbackAt !== undefined;
        if (!recovered && state.lastReachedAt !== undefined && at - state.lastReachedAt < NOTE_EVERY_MS) return;
        this.hooks.store.set(LEGIONELLA_STATE_KEY, next)
            .catch((error) => this.log('Autopilot hot water: legionella state not saved:', error?.message ?? error));
        if (!recovered) return;
        this.log(`Autopilot hot water: the tank reached ${topC} °C; legionella runs resume and the periodic boost goes off again.`);
        this.warn(undefined);
        this.hooks.periodicBoost?.(false).catch((error: any) => {
            this.log('Autopilot hot water: could not turn the periodic boost off again:', error?.message ?? error);
            this.warn(this.homey.__('autopilot.hotwater_legionella.fallback_failed', {error: error?.message ?? String(error)}));
        });
    }

    /** No problem with the lever: the warning cleared, unless the legionella safety net is on,
     *  which stays said until a charge gets there. */
    private clearWarning() {
        const state = readState(this.hooks.store.get(LEGIONELLA_STATE_KEY));
        const setup = state?.fallbackAt !== undefined ? this.hooks.legionella?.() : undefined;
        this.warn(setup ? this.homey.__('autopilot.hotwater_legionella.overdue', {target: setup.targetC}) : undefined);
    }

    /** The device warning, set or cleared only on a change. */
    private warning?: string;
    private warn(text: string | undefined) {
        // Any other warning replaces a refused rescue's, so midnight must not clear that one.
        this.rescueWarnedOn = undefined;
        if (text === this.warning) return;
        this.warning = text;
        this.hooks.warn(text);
    }

    /** The plan in force and the recap so far, kept across a restart. */
    private savePlan() {
        const charged = [...this.ran].filter((slot) => Date.now() - slot * SLOT_MS < 2 * DAY_MS);
        const saved: SavedPlan = {dailySent: this.dailySent, plan: this.morningPlan, events: this.events, day: this.day,
            ...this.pastStarts.length ? {pastStarts: this.pastStarts} : {},
            ...charged.length ? {charged} : {}};
        this.hooks.store.set(PLAN_KEY, saved).catch((error) => this.log('Autopilot hot water: plan not saved:', error?.message ?? error));
    }

    /** The run being put off, kept with the step so a restart carries on. */
    private noteWait(input: ShadowStepInput, out: Exclude<ShadowStep, {skip: string}>): Pick<SavedStep, 'wait'> {
        const at = input.slot * SLOT_MS, kept = savedStep(this.hooks.store.get(OBSERVATION_KEY))?.wait;
        this.wait = out.entry.charging ? undefined : kept && at - kept.at < DAY_MS ? kept
            : out.waits?.now ? {at, price: input.prices.get(input.slot)!.price} : undefined;
        return this.wait ? {wait: this.wait} : {};
    }

    /** More hot water used so far today than usual by now. */
    private moreUsedToday(at: number): boolean {
        const {hour, minute = 0} = this.clock()(at), view = this.tank(slotOf(at) - hour * 4 - Math.floor(minute / 15), (hour + 1) * 4);
        if (!view?.complete) return false;
        const used = view.drawn.reduce((sum: number, l) => sum + (l ?? 0), 0);
        const expected = view.forecast.reduce((sum, l, h) => sum + (h < hour ? l : l * minute / 60), 0);
        return used - expected >= MORE_USED_LITRES;
    }

    private chargeStarted(started: ChargeEvent) {
        const wait = started.by === 'autopilot' ? this.wait : undefined;
        const sooner = started.plan === 'unplanned' || (started.plan === 'moved' && started.plannedAt! > started.at);
        const e: ChargeEvent = {...started, ...started.by === 'autopilot' && sooner && this.moreUsedToday(started.at) ? {moreUsed: true} : {},
            ...wait && started.price !== undefined && started.price < WAIT_PAID * wait.price ? {waited: wait} : {}};
        this.wait = undefined;
        publishHotwater('charge', {...e, phase: e.shadow ? 'simulated' : e.by === 'pump' ? 'observed' : 'requested'});
        this.events.push(e);
        if (this.dayAcc && !e.shadow) {
            this.dayAcc.starts[e.by === 'pump' ? 'pump' : 'autopilot']++;
            if (e.by === 'autopilot' && e.reason === 'reserve') this.dayAcc.rescues++;
        }
        if (!e.shadow) this.lastStart = e;
        this.savePlan();
        const t: Translate = (key, tokens) => this.homey.__(`autopilot.hotwater_charge.${key}`, tokens);
        const text = chargeText(e, t, this.time, this.money);
        this.log(`Autopilot hot water charge (${e.by}${e.shadow ? ', test run' : ''}): ${text.reason}. ${text.detailedReason} ${JSON.stringify(e)}`);
        if (!e.shadow) this.hooks.charged(chargeTokens(e, text, this.prices.get(slotOf(e.at))?.price));
        this.hooks.note?.(`run started by ${e.by === 'pump' ? 'the heat pump' : 'Autopilot'}${e.targetC === undefined ? '' : ` to ${e.targetC} °C`} `
            + `(${e.reason})${e.shadow ? ', simulated' : ''}`);
        this.hooks.track('Started Hot Water Charge', {started_by: e.by === 'pump' ? 'device' : 'autopilot',
            ...e.reason !== 'pump' && e.reason !== 'running' && e.reason !== 'legionella' ? {charge_reason: trackedReason(e.reason)} : {},
            simulation: this.shadow});
        // The timeline hears only what the morning plan did not say: a safety-net start, a moved
        // or unplanned one, or one that waited for a lower price. Charges as planned, and the pump's own, are for Flows and the recap.
        if (e.by !== 'autopilot' || (e.reason !== 'reserve' && e.plan === 'as_planned' && !e.waited)) return;
        this.homey.notifications.createNotification({excerpt: chargeLine(e, t, this.time, this.money, this.shadow)})
            .catch((error: any) => this.log('Autopilot hot water: timeline failed:', error?.message ?? error));
    }

    /** New or revised prices: replan from now, and tell what the prices changed and why. The
     *  plan they are told against is the one the old prices give from the tank as it is now, not
     *  the morning's: by afternoon the tank has drifted from the morning's projection, and that
     *  drift is not news. Only after the morning plan is out: before it there is no plan to have
     *  changed. When the collector split moves the price fetch to the home service, this is its
     *  "prices changed" event. */
    private pricesChanged(old: Map<number, PriceSlot>) {
        if (!this.morningPlan || this.stopped) return;
        const {now, tank} = this.read();
        if (!tank) return;
        const at = slotOf(Date.now()) * SLOT_MS;
        const input = this.input(at, now, tank);
        const after = dailyPlan(input);
        if ('skip' in after) return this.log(`Autopilot hot water: prices changed, no replan (${after.skip}).`);
        this.morningPlan = after;
        this.reserveFor(after);
        this.savePlan();
        const before = dailyPlan({...input, prices: old});
        if ('skip' in before) return this.log(`Autopilot hot water: prices changed, replanned (nothing to compare: ${before.skip}).`);
        this.log(`Autopilot hot water: prices changed, replanned: ${JSON.stringify(planChanges(before, after, at))}`);
        const tDaily: Translate = (key, tokens) => this.homey.__(`autopilot.hotwater_daily.${key}`, tokens);
        const when = (ms: number, at = false) => {
            const today = this.clock()(ms).date === after.date;
            return at ? tDaily(today ? 'today' : 'tomorrow', {time: this.time(ms)})
                : today ? this.time(ms) : tDaily('tomorrow_bare', {time: this.time(ms)});
        };
        const priceNow = (from: number, minutes: number) => {
            const run = Array.from({length: Math.max(1, minutes / 15)}, (_, k) => this.prices.get(slotOf(from) + k)?.price);
            return run.every((v) => v !== undefined) ? run.reduce((x, y) => x! + y!, 0)! / run.length : undefined;
        };
        const text = planUpdateText(before, after, at, (key, tokens) => this.homey.__(`autopilot.hotwater_update.${key}`, tokens),
            when, this.money, this.shadow, priceNow);
        if (!text) return;
        this.homey.notifications.createNotification({excerpt: text})
            .catch((error: any) => this.log('Autopilot hot water: timeline failed:', error?.message ?? error));
    }

    private time = (ms: number) => localeTime(ms, 'sv-SE', {timeZone: this.homey.clock.getTimezone(), hour: '2-digit', minute: '2-digit'});

    /** With no plan in force (a first start, or a restart with none saved that is still current),
     *  the plan from now becomes it, without a message: charges are compared with it, and the
     *  widget shows it, instead of nothing until the next morning. */
    private adoptPlan(input: ShadowStepInput) {
        if (this.morningPlan && this.morningPlan.until > input.slot * SLOT_MS) return;
        const d = dailyPlan(input);
        if ('skip' in d) return;
        this.morningPlan = d;
        this.reserveFor(d);
        this.savePlan();
    }

    /** Once a day at DAILY_HOUR: the charges since the last morning, then what the day's plan is
     *  and what it rests on, to the log and the timeline. */
    private morning(input: ShadowStepInput) {
        const {date, hour} = input.clock(input.slot * SLOT_MS);
        if (hour !== DAILY_HOUR || this.dailySent === date) return;
        const d = dailyPlan(input);
        if ('skip' in d) return this.log(`Autopilot hot water: no morning plan (${d.skip}).`);
        this.dailySent = date;
        this.scoreDay(input);
        const recapEvents = this.events;
        const recap = recapLines(recapEvents, (key, tokens) => this.homey.__(`autopilot.hotwater_charge.${key}`, tokens),
            this.time, this.shadow, (ms) => input.clock(ms).date, date);
        this.pastStarts = [...this.pastStarts, ...recapEvents.filter(e => !e.shadow).map(({at, targetC, reason, more, asked}) => ({at, targetC, reason, ...more ? {more} : {}, ...asked ? {asked} : {}}))]
            .filter(e => input.slot * SLOT_MS - e.at < 28 * DAY_MS);
        this.events = [];
        this.morningPlan = d;
        this.reserveFor(d);
        this.savePlan();
        const text = dailyPlanText(d, (key, tokens) => this.homey.__(`autopilot.hotwater_daily.${key}`, tokens),
            this.time, this.money, this.shadow, recapEvents, (ms) => input.clock(ms).date);
        if (recap.length) this.log(`Autopilot hot water since yesterday's message: ${recap.join(' ')}`);
        this.log(`Autopilot hot water morning plan: ${JSON.stringify(d)}`);
        this.homey.notifications.createNotification({excerpt: text})
            .catch((error: any) => this.log('Autopilot hot water: timeline failed:', error?.message ?? error));
    }

    /** A rescue the day's starts refused: counted in the day, so the daily score shows it. */
    private noteRefusedRescue() {
        const day = this.day ??= {from: Date.now()};
        this.day = {...day, refusedRescues: (day.refusedRescues ?? 0) + 1};
        if (this.dayAcc) this.dayAcc.refused++;
        this.savePlan();
    }

    /** The tank's lowest volume and top since the morning, saved only when they change. */
    private watchDay(input: ShadowStepInput) {
        const now = input.slot * SLOT_MS;
        const before = this.day ??= {from: now};
        this.day = tankDayUpdate(before, input.now, minimumNow(input));
        if (this.day !== before) this.savePlan();
    }

    /** The day since the last morning message, scored against the home's own expectation: once,
     *  with the morning message, then a new day starts. Never litres, °C, prices or times. */
    private scoreDay(input: ShadowStepInput) {
        const now = input.slot * SLOT_MS;
        const day = this.day ?? {from: now};
        this.day = {from: now};
        const yesterday = input.clock(now - DAY_MS).date;
        const drawn = this.model?.recent?.find((d) => d.date === yesterday && !d.away && !d.partial);
        const expected = drawn && this.model ? profileFor(this.model, drawn.dayType ?? dayTypeAt(this.hooks.dayType(), now - DAY_MS, input.clock))
            ?.daily : undefined;
        const window = [...this.prices].filter(([slot]) => slot * SLOT_MS >= day.from && slot * SLOT_MS < now).map(([, p]) => p.price);
        const charges = this.events.filter((e) => e.at >= day.from)
            .map((e) => ({by: e.by, surplusShare: e.surplusShare, price: e.price ?? this.prices.get(slotOf(e.at))?.price}));
        const score = hotwaterDayScore({day, now, charges, drawKwh: drawn?.draw, expectedKwh: expected,
            dayMeanPrice: window.length ? window.reduce((a, b) => a + b, 0) / window.length : undefined, simulation: this.shadow});
        if (score) this.hooks.track('Scored Autopilot Day', score);
    }

    private skip(why: string) {
        this.skipped.set(why, (this.skipped.get(why) ?? 0) + 1);
    }

    private report() {
        const skipped = [...this.skipped].map(([why, n]) => `${n} ${why}`).join(', ');
        this.skipped.clear();
        this.log(this.last ? `${summary(this.last)}${skipped ? ` Skipped ${skipped}.` : ''}`
            : `Autopilot hot water: nothing planned yet${skipped ? ` (${skipped})` : ''}.`);
        const last = this.last, price = last && this.prices.get(last.slot)?.price;
        if (last) this.hooks.note?.(`${last.action}: ${round(last.litres, 0)} L, top ${last.top ?? '-'} °C, price ${price?.toFixed(2) ?? '-'}, `
            + `next run ${last.next ? `${this.time(Date.parse(last.next.at))} to ${last.next.targetC} °C` : 'none'}`, true);
    }
}
