/** Heat curve advice: the heating base offset, read as a heat curve setting. Pure.
 *
 *  The base offset (base-offset.ts `b`) learns how far the owner's heat curve is from holding the setpoint, as K
 *  of fed outdoor temperature. Once it is steady, that is a curve offset to set on the heat pump
 *  (register 30, "set value for heating (curve offset)" in menu 1.1.1 with room-sensor control
 *  off), so the heat pump holds the setpoint on its own whenever Autopilot does not steer: Homey
 *  down, the app restarting, the feed stopped. NIBE's own tip is the same split: a room that is
 *  constantly too warm or cold is the offset (1.1.1); one that changes with the weather is the
 *  slope (1.30.1, register 26). Both from the S-series installer manuals (S1155 IHB EN 2425-2,
 *  SMO S40 2515-3, VVM S320 2235-3, S735 2220-1).
 *
 *  Only the offset is ever written (the owner's Setup choice): it moves the curve by the same
 *  amount in all weather. The slope is neither written nor advised: the plan makes up for a wrong
 *  one itself (curve-slope.ts). */

/** The curve offset's range on the pump (all the manuals above: −10 – 10). */
export const OFFSET_RANGE = [-10, 10] as const;
/** At most this many offset steps in one change. */
export const MAX_STEPS = 3;
/** Days the model has been ready before the first advice: a week of the base offset at the house's pace. */
export const READY_DAYS_BEFORE = 7;
/** The base offset counts as steady when its daily values over this many days stay within
 *  `STEADY_K`, K of fed outdoor. */
export const STEADY_DAYS = 3;
export const STEADY_K = 0.4;
/** Supply K per offset step before the curve fit has measured it (curve.ts `offsetGain`): NIBE's
 *  example, "+2 steps increases the supply temperature by 5 °C". The S1155 measured 1.53, so this
 *  errs towards fewer steps; the base offset covers the rest, and the fit measures the real gain once the
 *  offset has moved. */
export const DEFAULT_STEP_K = 2.5;
/** Days between Autopilot's own changes, and between repeating the same advice. */
export const REPEAT_DAYS = 30;
/** Days on a curve the owner changed before advice reads it: the base offset settles at the house's
 *  pace, so three steady days alone can be a half-settled base offset. */
export const OWNER_SETTLE_DAYS = 7;
/** Days of samples kept. */
export const KEEP_DAYS = 21;

/** One day: the base offset (K of fed outdoor, positive warms), the day's mean outdoor and the thermostat
 *  it held. The base offset is the bias for that thermostat, so only days at the owner's thermostat now
 *  are read (`curveVerdict`). */
export interface CurveSample {
    day: number;
    /** The base offset, stored as `level`: the samples are kept across restarts. */
    level: number;
    te: number;
    target?: number;
    /** The lowest and highest base offset of the day's samples (`noteDay`): a day b moved through
     *  is not steady, whatever its last value (9 Dec: 1.80 -> 3.26, the last value matching the next
     *  days). Absent on samples from before it was kept: the day reads as its `level` alone. */
    low?: number;
    high?: number;
}

/** What the owner chose in Heating setup: Autopilot changes the offset, or tells them to. */
export type CurveChoice = 'auto' | 'self';

export interface CurveStore {
    choice: CurveChoice;
    samples: CurveSample[];
    /** The last offset change Autopilot made, kept for Undo. */
    adjusted?: {day: number; at: number; from: number; to: number};
    /** The day Autopilot last wrote the offset, a change or an Undo: its month's wait counts from
     *  here. Kept through Undo, which clears `adjusted`. */
    wrote?: number;
    /** The offset last seen on the pump, so a change made while Homey was off still counts. */
    offset?: number;
    /** The day the offset last changed, by anyone: samples before it describe the old curve. */
    changed?: number;
    /** That change, for Getting started (settling.ts) to show. */
    moved?: {from: number; to: number};
    /** The last advice told, so the same advice is not repeated for `REPEAT_DAYS`. */
    told?: {day: number; to: number};
    /** The day the offset was last read as already right (`curveVerdict`), for Getting started
     *  (settling.ts): cleared when a later reading wants a change. */
    fits?: number;
    /** The last day Away was on: that day has no sample (the base offset then holds Away's temperature,
     *  not the owner's), and nothing is written while it is on. */
    away?: number;
    /** The recommendation made when Autopilot heating started (`startRecommendation`): written
     *  then with "auto" (`applied`), only told with "self". For Autopilot Setup's learning step. */
    start?: {day: number; from: number; to: number; applied: boolean};
}

export interface Advice {
    from: number;
    to: number;
    /** The supply change the offset is for, K. */
    supplyK: number;
    /** The base offset this advice reads, K of fed outdoor. */
    baseOffset: number;
}

export function readCurveStore(raw: unknown): CurveStore {
    const r = (raw ?? {}) as Partial<CurveStore>;
    const samples = Array.isArray(r.samples) ? r.samples.filter((s) =>
        s && Number.isFinite(s.day) && Number.isFinite(s.level) && Number.isFinite(s.te)).map((s) => ({day: s.day, level: s.level, te: s.te,
        ...Number.isFinite(s.target) ? {target: s.target} : {},
        ...Number.isFinite(s.low) && Number.isFinite(s.high) ? {low: s.low, high: s.high} : {}})) : [];
    return {
        // Setup asks; anyone who has not answered is only told, never written for.
        choice: r.choice === 'auto' ? 'auto' : 'self',
        samples,
        ...r.adjusted && Number.isFinite(r.adjusted.from) && Number.isFinite(r.adjusted.to) ? {adjusted: r.adjusted} : {},
        ...Number.isFinite(r.changed) ? {changed: r.changed} : {},
        ...r.moved && Number.isFinite(r.moved.from) && Number.isFinite(r.moved.to) ? {moved: {from: r.moved.from, to: r.moved.to}} : {},
        // Before `wrote` existed, Autopilot's own change was dated by `adjusted`.
        ...Number.isFinite(r.wrote) ? {wrote: r.wrote} : Number.isFinite(r.adjusted?.day) ? {wrote: r.adjusted!.day} : {},
        ...Number.isFinite(r.offset) ? {offset: r.offset} : {},
        ...r.told && Number.isFinite(r.told.day) && Number.isFinite(r.told.to) ? {told: {day: r.told.day, to: r.told.to}} : {},
        ...Number.isFinite(r.fits) ? {fits: r.fits} : {},
        ...Number.isFinite(r.away) ? {away: r.away} : {},
        ...r.start && Number.isFinite(r.start.day) && Number.isFinite(r.start.from) && Number.isFinite(r.start.to)
            ? {start: {day: r.start.day, from: r.start.from, to: r.start.to, applied: r.start.applied === true}} : {},
    };
}

/** Today's sample in, one per day (the latest of the day wins), the last `KEEP_DAYS` kept. */
export function addSample(samples: CurveSample[], sample: CurveSample): CurveSample[] {
    return [...samples.filter((s) => s.day !== sample.day && s.day > sample.day - KEEP_DAYS), sample]
        .sort((a, b) => a.day - b.day);
}

/** Curve check's hourly sample of the base offset (`baseOffset`, at the day's mean outdoor `te` and the
 *  owner's thermostat `target`). Away is not the house's normal: the base offset then holds Away's
 *  temperature. So a day with Away has no sample, before or after it went on, and while it is on
 *  nothing is read or written (`away`: the caller stops there). An hour without a gap (`gap`
 *  undefined: a setback in the last day, or under half a day of usable slots after an outage) is not
 *  sampled: without usable slots the base offset holds without learning, and a held value read as steady once moved the curve
 *  on one real day (11 Dec: 3.39 frozen for 16 h after a 10 h outage counted as two steady days). */
export function noteDay(store: CurveStore, day: {today: number; away: boolean; baseOffset: number; te?: number; target?: number; gap?: number}): CurveStore {
    if (day.away) return {...store, away: day.today, samples: store.samples.filter((s) => s.day !== day.today)};
    if (day.te === undefined || store.away === day.today || day.target === undefined || !Number.isFinite(day.target)) return store;
    if (day.gap === undefined || !Number.isFinite(day.gap)) return store;
    // The base offset and outdoor are the latest.
    const before = store.samples.find((s) => s.day === day.today);
    const range = {low: Math.min(before?.low ?? before?.level ?? day.baseOffset, day.baseOffset),
        high: Math.max(before?.high ?? before?.level ?? day.baseOffset, day.baseOffset)};
    return {...store, samples: addSample(store.samples, {day: day.today, level: day.baseOffset, te: day.te, target: day.target, ...range})};
}

export interface AdviceInput {
    today: number;
    samples: CurveSample[];
    /** Days since the house model became ready; undefined while it learns. */
    readyDays?: number;
    /** The curve offset (register 30) now. */
    offset?: number;
    /** Supply K per K of outdoor where the house has been lately (curve.ts `gainBetween`). */
    curveGain?: number;
    /** Supply K per offset step, when the curve fit has measured it. */
    stepK?: number;
    /** The day the offset or the curve number last changed, by anyone: only samples after it describe this curve. */
    changed?: number;
    /** The day Autopilot itself last wrote the offset (`CurveStore.wrote`): it changes it at most
     *  once a month. A change by the owner does not wait the month, only `OWNER_SETTLE_DAYS` on the new curve. */
    wrote?: number;
    /** Autopilot's last write was the start recommendation (`startFineTune`): a rough fit made
     *  before the model was ready, so the model may fine-tune it without the month's wait. */
    fineTune?: boolean;
    /** The owner's thermostat now: samples taken at another one are not read. */
    target?: number;
}

/** What the steady base offset says the offset should be, the offset it already has included (`to` equal
 *  to `from`: the curve fits). Undefined while there is no verdict yet. */
export function curveVerdict(input: AdviceInput): Advice | undefined {
    const {today, readyDays, offset, curveGain} = input;
    if (readyDays === undefined || readyDays < READY_DAYS_BEFORE) return undefined;
    if (input.wrote !== undefined && today - input.wrote < REPEAT_DAYS && !input.fineTune) return undefined;
    if (input.changed !== undefined && today - input.changed < OWNER_SETTLE_DAYS) return undefined;
    if (offset === undefined || !Number.isFinite(offset) || curveGain === undefined || !(curveGain > 0)) return undefined;
    // Only what the curve as it now is has seen, at the thermostat as it now is.
    const since = input.samples.filter((s) => (input.changed === undefined || s.day > input.changed)
        && (input.target === undefined || s.target === undefined || s.target === input.target));
    const recent = since.filter((s) => s.day > today - STEADY_DAYS);
    if (recent.length < STEADY_DAYS) return undefined;
    // Steady through each day, not only at its last sample (`low`/`high`).
    const seen = recent.flatMap((s) => [s.level, s.low ?? s.level, s.high ?? s.level]);
    if (Math.max(...seen) - Math.min(...seen) > STEADY_K) return undefined;
    const baseOffset = recent.reduce((a, s) => a + s.level, 0) / recent.length;
    return offsetFor(baseOffset, offset, curveGain, input.stepK);
}

/** The offset that brings the base offset to about 0: positive base offset, the house needs more heat than the
 *  curve gives, a higher offset. `round(baseOffset · curveGain / stepK)` steps, at most `MAX_STEPS`,
 *  within `OFFSET_RANGE`. */
export function offsetFor(baseOffset: number, offset: number, curveGain: number, stepK?: number, maxSteps = MAX_STEPS): Advice {
    const supplyK = baseOffset * curveGain;
    const k = stepK !== undefined && stepK > 0 ? stepK : DEFAULT_STEP_K;
    const steps = Math.max(-maxSteps, Math.min(maxSteps, Math.round(supplyK / k)));
    const to = Math.max(OFFSET_RANGE[0], Math.min(OFFSET_RANGE[1], offset + steps));
    return {from: offset, to, supplyK, baseOffset};
}

/** Valid days of history (house.ts `validDays`) a start recommendation needs while the model is
 *  not ready yet, and the days its outdoor mean is taken over (the owner reads "your last 14 days"). */
export const RECOMMEND_MIN_DAYS = 7;
export const RECOMMEND_WINDOW_DAYS = 14;

export interface RecommendInput {
    /** The base offset that would hold the home target on the curve as the fit has it (collector
     *  `curveEstimate`), at the offset `fitOffset`. */
    baseOffset?: number;
    fitOffset?: number;
    /** The offset in force. */
    offset?: number;
    curveGain?: number;
    stepK?: number;
    /** Valid days of history the estimate stands on, and whether the house model is ready. */
    days?: number;
    ready?: boolean;
}

/** The curve offset Heating setup recommends, and Autopilot sets at its start with "auto": from
 *  the house model when ready, else from a rough fit on the history (Insights backfill) once it
 *  has `RECOMMEND_MIN_DAYS`. Undefined without enough to go on. `to` equal to `from`: the curve
 *  already fits. An estimate on a curve fitted at another offset than the one in force (the owner
 *  set it since) is handed over to it first (`trimShiftFor`), so a change already made is not
 *  recommended again. The steps and that hand-over use the same gain. */
export function startRecommendation(input: RecommendInput): Advice | undefined {
    const {baseOffset, offset, curveGain, fitOffset} = input;
    if (!input.ready && !((input.days ?? 0) >= RECOMMEND_MIN_DAYS)) return undefined;
    if (baseOffset === undefined || !Number.isFinite(baseOffset) || offset === undefined || !Number.isFinite(offset)
        || curveGain === undefined || !(curveGain > 0)) return undefined;
    const moved = fitOffset !== undefined && Number.isFinite(fitOffset) ? trimShiftFor(offset - fitOffset, curveGain, input.stepK) : 0;
    // The whole way at the start: the owner is shown what the home needs, so the recommendation is
    // that, not a capped step towards it (28 Nov: "needs +7, recommend +6?"). Curve check's own
    // later changes keep the 3-step cap.
    return offsetFor(baseOffset + moved, offset, curveGain, input.stepK, Infinity);
}

export interface StartCurveInput extends RecommendInput {
    /** Autopilot heating has fed live on this device before: its base offset is learned, not estimated. */
    ranBefore: boolean;
    choice: CurveChoice;
    away: boolean;
    today: number;
}

/** What Autopilot heating's first start does with the curve (device.ts `applyStartCurve`), or
 *  nothing: on a later start (a re-Verify must not replace a learned base offset), during Away (the
 *  thermostat is not the home target) or without a recommendation. `baseOffset`: b, the estimate at the
 *  offset in force, whatever else happens (a curve the owner already set right gets only the
 *  residual, never the estimate on the curve before it). `change`: the recommendation is a change.
 *  With "auto" it is written (`write`) and the base offset then handed over to it by `handOver` K, with
 *  the gain the steps were counted with. No month's wait: that is for Curve check, which changes
 *  the curve on its own. This runs only on the owner's word (Verify, Heating setup's Save), and
 *  only with no start in force (`choiceAppliesStart`); one setup was refused
 *  because Autopilot had written the curve the same day. */
export function startCurve(input: StartCurveInput):
    {advice: Advice; baseOffset: number; change: boolean; write: boolean; handOver: number} | undefined {
    if (input.ranBefore || input.away) return undefined;
    const advice = startRecommendation(input);
    if (!advice) return undefined;
    const change = advice.to !== advice.from;
    const write = change && input.choice === 'auto';
    return {advice, baseOffset: advice.baseOffset, change, write, handOver: write ? trimShiftFor(advice.to - advice.from, input.curveGain, input.stepK) : 0};
}

/** Whether Heating setup's "Set it for me" applies the start recommendation now
 *  (device.ts `setCurveChoice`): only while Autopilot runs live, and only when no start
 *  recommendation is in force: none applied yet (none made, or one only told), or the offset has
 *  moved off the one applied. `startCurve` then decides whether it is written. */
export function choiceAppliesStart(store: CurveStore, choice: CurveChoice, live: boolean): boolean {
    if (choice !== 'auto' || !live) return false;
    const start = store.start;
    return !start?.applied || store.offset !== start.to;
}

/** Curve check may change the offset again within `REPEAT_DAYS` when Autopilot's last write was
 *  the start recommendation, still in force (not undone: Undo clears `adjusted`). That one was a
 *  rough estimate; the model's own reading is the fine-tune the owner was promised. One exception,
 *  once: the fine-tune itself dates `wrote` and the month's wait holds from then. */
export function startFineTune(store: CurveStore): boolean {
    return !!store.start?.applied && store.adjusted !== undefined && store.adjusted.day === store.start.day
        && store.wrote === store.start.day;
}

/** Whether this advice is news: not told in the last `REPEAT_DAYS`, or different from then. */
export function isNews(advice: Advice, told: CurveStore['told'], today: number): boolean {
    return !told || today - told.day >= REPEAT_DAYS || told.to !== advice.to;
}

/** How much the base offset moves when the offset changes by `steps`: the curve now gives that much
 *  more heat itself, so the base offset gives that much less, K of fed outdoor. Without it the
 *  two would correct the same error for a day and the house would run warm. */
export function trimShiftFor(steps: number, curveGain: number | undefined, stepK: number | undefined): number {
    if (!Number.isFinite(steps) || steps === 0 || curveGain === undefined || !(curveGain > 0)) return 0;
    const k = stepK !== undefined && stepK > 0 ? stepK : DEFAULT_STEP_K;
    return -steps * k / curveGain;
}
