/** While hot water Autopilot runs live it takes over the pump's own charging and periodic boost,
 *  and gives them back when it stops. Pure: the reads and writes are the device's.
 *
 *  The owner's values are kept before anything is written. Each setting is confirmed by reading it
 *  back, and the record holds what the pump confirmed, so a takeover cut short (a restart, a failed
 *  write) is finished on the next try, and a value the pump clamped is never taken for the
 *  owner's. Settings go back only where the pump still holds what Autopilot left there: a setting
 *  the owner changed since is theirs. */

/** Demand modes (56). */
export const DEMAND_SMALL = 0;
export const DEMAND_LARGE = 2;
export const DEMAND_SMART = 4;
/** Small's start temperature (60) while Autopilot runs: the tank does not get cold enough for the
 *  pump to start on demand. It can still top up (SMALL_STOP_C). Not a "safety floor" of 30–35 °C
 *  (decided 2026-11-20): the start is judged on BT6, low
 *  in the tank near the inlet, which read 14 °C with 52 L of hot water still above it (S1155,
 *  2026-11-16). A floor above the inlet temperature would start the pump's own charges while
 *  Autopilot still has plenty in the tank. */
export const LOWEST_START_C = 5;
/** Small's stop temperature (64) while Autopilot runs. When heating has caught up, the pump heats hot
 *  water before the compressor stops if BT6 is under halfway between Small's start and stop (NIBE's
 *  Top-up). With the start at 5 and the owner's stop at 48 that was 26.5 °C, and it fitted all ten
 *  times heating caught up; it started at 13.1, 21.6 and 26.4 °C. At 8 it is
 *  6.5 °C, under the incoming water BT6 reads in an empty tank (8 °C). 3 K over the start: the gap
 *  the pump keeps for Large. Autopilot's own runs are More hot water, which goes to the Large stop (62). */
export const SMALL_STOP_C = 8;
/** Write attempts on one setting before Autopilot stops writing it and says so. */
export const MAX_FAILURES = 4;

/** The pump's hot water settings as read: missing where a register did not answer. */
export interface OwnerHotwater {
    /** Demand mode (56). */
    demandMode?: number;
    /** Start temperature for Small (60), °C. */
    startSmallC?: number;
    /** Stop temperature for Small (64), °C. */
    stopSmallC?: number;
    /** Periodic hot water on (65). */
    periodic?: boolean;
    /** The Large stop (62), °C: the lever's while Autopilot runs, the owner's own in Large. */
    largeStopC?: number;
    /** The Large start (58), °C. Never written while Autopilot runs, but the pump keeps it below
     *  the Large stop, so a low stop Autopilot writes lowers it (2026-12-08: stop 44 took the
     *  start 42 → 41). */
    largeStartC?: number;
    /** Days between periodic boosts (66). */
    intervalDays?: number;
    /** Stop temperature of the periodic boost (61), °C. */
    periodicStopC?: number;
}

/** The settings Autopilot writes when it takes over. */
export type TakenKey = 'demandMode' | 'startSmallC' | 'periodic' | 'stopSmallC';
export const TAKEN_KEYS: TakenKey[] = ['demandMode', 'startSmallC', 'periodic', 'stopSmallC'];
/** What a restore can write: the taken settings, the Large stop Autopilot set for each charge, and
 *  the Large start where the pump lowered it to keep it below a stop Autopilot wrote. */
export type RestoreKey = TakenKey | 'largeStopC' | 'largeStartC';

/** What each taken setting is set to while Autopilot runs live. */
export const TAKEN: Record<TakenKey, number | boolean> = {
    // Small: the mode whose start and stop Autopilot sets out of the way.
    demandMode: DEMAND_SMALL,
    // The start that keeps the pump from charging on its own, so Autopilot picks every hour.
    startSmallC: LOWEST_START_C,
    // Periodic boost off: Autopilot heats for legionella itself, in the cheapest hours.
    periodic: false,
    // Keeps the pump's Top-up away too.
    stopSmallC: SMALL_STOP_C,
};

export interface TakeoverWrite<K extends RestoreKey = RestoreKey> {
    key: K;
    value: number | boolean;
}

/** What the device store keeps while Autopilot holds the settings. */
export interface TakeoverRecord {
    /** The owner's values from before. */
    owner: OwnerHotwater;
    /** What the pump confirmed (read back) after Autopilot wrote it, per setting. */
    wrote: Partial<Record<TakenKey, number | boolean>>;
    /** Persisted before a register write. The process may stop before recording its readback. */
    pending?: TakenKey;
    /** Later safety-net toggle awaiting readback (either direction). */
    pendingBoost?: boolean;
    /** Finish a started restore before acquiring again, with its own retry budget. */
    restoring?: 'taken' | 'includingLarge';
    /** Failed write attempts in a row, per setting. */
    failures?: Partial<Record<RestoreKey, number>>;
    at: number;
}

/** A restore that waits for the owner's Large stop: Large runs on it, and the pump keeps the Large start
 *  below it. Small and Medium don't use it, so a Large stop the pump refuses never keeps them back. */
export const needsLargeStop = (w: TakeoverWrite) => w.key === 'largeStartC' || (w.key === 'demandMode' && w.value === DEMAND_LARGE);

/** The pump keeps a start at least this far below its stop, K (S1155, 2026-12-08: stop 44 took the start to 41). */
const START_BELOW_STOP_K = 3;

export const same = (a: number | boolean | undefined, b: number | boolean | undefined) =>
    typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.05 : a === b;

/** A stored record, or undefined when there is none or it is not one. */
export function readTakeover(raw: unknown): TakeoverRecord | undefined {
    const r = raw as TakeoverRecord | undefined;
    if (!r || !Number.isFinite(r.at) || !r.owner || !r.wrote || typeof r.wrote !== 'object' || Array.isArray(r.wrote)
        || !Number.isFinite(r.owner.demandMode) || !Number.isFinite(r.owner.startSmallC) || typeof r.owner.periodic !== 'boolean'
        || (r.pending !== undefined && !TAKEN_KEYS.includes(r.pending))) return;
    if (r.pendingBoost !== undefined && typeof r.pendingBoost !== 'boolean') return;
    if (r.restoring !== undefined && r.restoring !== 'taken' && r.restoring !== 'includingLarge') return;
    if (![0, 1, 2].includes(r.owner.demandMode!)
        || [r.owner.stopSmallC, r.owner.largeStartC, r.owner.largeStopC, r.owner.intervalDays, r.owner.periodicStopC]
            .some((value) => value !== undefined && !Number.isFinite(value))) return;
    for (const [key, value] of Object.entries(r.wrote)) {
        if (!TAKEN_KEYS.includes(key as TakenKey) || (key === 'periodic' ? typeof value !== 'boolean' : !Number.isFinite(value))) return;
    }
    if (r.failures !== undefined && (!r.failures || typeof r.failures !== 'object' || Array.isArray(r.failures)
        || Object.entries(r.failures).some(([key, n]) => ![...TAKEN_KEYS, 'largeStartC', 'largeStopC'].includes(key)
            || !Number.isInteger(n) || n < 0))) return;
    return r;
}

/** Saving the original settings alone never grants control of ordinary charging. */
export function holdsCharging(saved: TakeoverRecord | undefined): boolean {
    return !!saved && !saved.restoring && (saved.wrote.demandMode === DEMAND_SMALL || saved.owner.demandMode === DEMAND_SMALL)
        && (saved.wrote.startSmallC !== undefined || saved.owner.startSmallC === LOWEST_START_C);
}

/** Small's start is under the stop Autopilot writes, as the pump confirmed it. */
export function startIsLow(saved: TakeoverRecord): boolean {
    return Number(saved.wrote.startSmallC ?? saved.owner.startSmallC) < SMALL_STOP_C;
}

/** Autopilot gave up writing this setting after MAX_FAILURES tries. */
export function gaveUp(saved: TakeoverRecord | undefined, key: RestoreKey): boolean {
    return (saved?.failures?.[key] ?? 0) >= MAX_FAILURES;
}

/** The takeover, run while Autopilot is live: the record to save first (the first time), the
 *  writes still to make, and settings already at Autopilot's value that only need recording.
 *  Or why it waits. */
export function takeoverPlan(now: OwnerHotwater, saved: TakeoverRecord | undefined, at: number):
    {save?: TakeoverRecord; writes: TakeoverWrite<TakenKey>[]; confirmed: TakeoverWrite<TakenKey>[]} | {skip: 'unread' | 'smart control'} {
    let save: TakeoverRecord | undefined;
    if (!saved) {
        // Nothing is written until all three are known: the owner's values have to be kept first.
        if (now.demandMode === undefined || now.startSmallC === undefined || now.periodic === undefined) return {skip: 'unread'};
        // Smart control keeps Autopilot out (the lever refuses it), so the pump keeps everything,
        // its periodic boost included.
        if (now.demandMode === DEMAND_SMART) return {skip: 'smart control'};
        saved = save = {owner: {...now}, wrote: {}, at};
    }
    const writes: TakeoverWrite<TakenKey>[] = [], confirmed: TakeoverWrite<TakenKey>[] = [];
    for (const key of TAKEN_KEYS) {
        const owner = saved.owner[key], value = now[key];
        // Done: the pump confirmed it, or Autopilot stopped trying.
        if (saved.wrote[key] !== undefined || value === undefined || owner === undefined) continue;
        // A final attempt may have landed with no readback. Confirm it without another write.
        if (gaveUp(saved, key) && saved.pending !== key) continue;
        // The owner already had it this way: nothing of theirs to change or give back.
        if (same(owner, TAKEN[key])) continue;
        // Never raised, and only under a start already out of the way: the pump keeps a start below
        // its stop, so it would move the owner's.
        if (key === 'stopSmallC' && (saved.owner.stopSmallC! < SMALL_STOP_C
            || !(now.startSmallC! < SMALL_STOP_C || writes.some((w) => w.key === 'startSmallC')))) continue;
        // At Autopilot's value though not recorded (cut short after the write): record it.
        if (same(value, TAKEN[key])) confirmed.push({key, value});
        // Still the owner's value: write it. Anything else the owner set since, and is theirs.
        else if (!gaveUp(saved, key) && same(value, owner)) writes.push({key, value: TAKEN[key]});
    }
    return {...save ? {save} : {}, writes, confirmed};
}

/** The record after writing `key` and reading `readBack`: what the pump holds now is Autopilot's
 *  (even a clamped value), unless it still reads the owner's, which is a failed attempt. */
export function noteTaken(saved: TakeoverRecord, key: TakenKey, readBack: number | boolean | undefined): TakeoverRecord {
    if (readBack !== undefined && saved.pending === key) {
        saved = {...saved};
        delete saved.pending;
    }
    if (readBack === undefined || same(readBack, saved.owner[key])) return noteFailure(saved, key);
    const failures = {...saved.failures};
    delete failures[key];
    return {...saved, wrote: {...saved.wrote, [key]: readBack}, failures};
}

export function noteFailure(saved: TakeoverRecord, key: RestoreKey): TakeoverRecord {
    return {...saved, failures: {...saved.failures, [key]: (saved.failures?.[key] ?? 0) + 1}};
}

/** The writes that put the owner's values back when Autopilot stops being live, and the settings
 *  that could not be read to decide. */
export function restorePlan(now: OwnerHotwater, saved: TakeoverRecord): {writes: TakeoverWrite[]; unread: RestoreKey[]} {
    const writes: TakeoverWrite[] = [], unread: RestoreKey[] = [];
    for (const key of TAKEN_KEYS) {
        // A crash between writing and saving readback can be followed directly by "off".
        // Only restore an unacknowledged write if the register still exactly matches intent.
        // The toggle may not have reached the pump yet. In that case the
        // earlier confirmed value is still ours to restore.
        const owner = saved.owner[key];
        const intent = key === 'periodic' ? saved.pendingBoost : undefined;
        const wrote = intent !== undefined && intent !== owner ? intent
            : saved.wrote[key] ?? (saved.pending === key ? TAKEN[key] : undefined);
        if (wrote === undefined || owner === undefined || gaveUp(saved, key)) continue;
        if (now[key] === undefined) { unread.push(key); continue; }
        // Still what Autopilot left there: the owner's value goes back. Anything else the owner set since.
        if (same(now[key], wrote) && !same(owner, wrote)) {
            writes.push({key, value: owner});
        }
    }
    // Small's stop before its start: the pump keeps the start below the stop, so it would clamp it.
    const stopAt = writes.findIndex((w) => w.key === 'stopSmallC');
    if (stopAt > 0) writes.unshift(...writes.splice(stopAt, 1));
    // Only a completed ordinary handover can have used the Large stop. Keep
    // this fact through a partial restore, even when 56 and 60 are already back.
    if (!holdsCharging(saved) && saved.restoring !== 'includingLarge') return {writes, unread};
    // The Large start only ever moves down, by the pump keeping it below a stop Autopilot wrote:
    // read lower than the owner's, it goes back. Read higher, the owner set it since.
    const start = saved.owner.largeStartC, stop = saved.owner.largeStopC;
    if (start !== undefined && !gaveUp(saved, 'largeStartC')) {
        if (now.largeStartC === undefined) unread.push('largeStartC');
        else if (now.largeStartC < start - 0.05) writes.unshift({key: 'largeStartC', value: start});
    }
    // Every owner gets their own Large stop back, whatever it reads: while Autopilot ran, 62 was the
    // target of every charge it started (and the legionella run's), and an owner in Small or Medium
    // may choose Large, or More hot water, later. Written first, so Large never runs on Autopilot's
    // stop and the Large start is never clamped on its way back. A start the owner raised since stays:
    // the stop goes no lower than that start allows.
    if (stop !== undefined && !gaveUp(saved, 'largeStopC')) {
        if (now.largeStopC === undefined) unread.push('largeStopC');
        else {
            const back = Math.max(stop, (now.largeStartC ?? 0) + START_BELOW_STOP_K);
            if (!same(now.largeStopC, back)) writes.unshift({key: 'largeStopC', value: back});
        }
    }
    return {writes, unread};
}

/** The record after Autopilot wrote `value` to `key` later on (the legionella safety net turning
 *  the periodic boost back on), so the restore treats it as Autopilot's. */
export function noteWrite(saved: TakeoverRecord, key: TakenKey, value: number | boolean): TakeoverRecord {
    const next = {...saved, wrote: {...saved.wrote, [key]: value}};
    if (key === 'periodic') delete next.pendingBoost;
    return next;
}

/** How long to wait before trying again after `attempt` failed tries in a row (0-based): 5 min,
 *  30 min, 2 h, then every 6 h. */
export function retryDelayMs(attempt: number): number {
    return ([5, 30, 120][attempt] ?? 360) * 60_000;
}

/** The record after `key` went back to the owner's value: no longer Autopilot's to give back. */
export function noteRestored(saved: TakeoverRecord, key: RestoreKey): TakeoverRecord {
    const wrote = {...saved.wrote}, failures = {...saved.failures};
    if ((TAKEN_KEYS as RestoreKey[]).includes(key)) delete wrote[key as TakenKey];
    delete failures[key];
    const restored = {...saved, wrote, failures};
    if (key === 'periodic') delete restored.pendingBoost;
    if (restored.pending === key) delete restored.pending;
    return restored;
}
