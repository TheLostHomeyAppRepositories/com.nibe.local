/** The household's day type and Away. Both are household state, not a pump's, so they are one
 *  app setting for the home.
 *
 *  The day type is working or a day off. The home's default days off (Saturday and Sunday until
 *  the owner picks others in setup) decide it. The Main device or a Flow can set another for a
 *  day: it lasts until midnight, then the defaults apply again. Away is a separate on/off for a trip: while it is on,
 *  hot water keeps only its safety net (and is hot again by the return time, where one is set),
 *  heating goes to its Away temperature, and the day type
 *  is left as it was. A Flow that sets working or free every night (from a calendar or a holiday
 *  variable) therefore never ends a trip.
 *
 *  Each day type set and each Away change is kept with its time, so the learner can file every
 *  past slot under the kind of day in force then (`dayTypeAt`: away while Away was on, else the
 *  day type). */

import {DayType, LocalClock} from './hotwater-learner';

/** The two day types the owner sets. The learner's `DayType` adds `away`, which only Away gives. */
export type HomeDayType = 'working' | 'free';
export const HOME_DAY_TYPES = ['working', 'free'] as const;

export const DAY_TYPE_SETTING = 'autopilotDayType';
export const DAY_TYPE_CAPABILITY = 'day_type_NIBE';
/** The placeholder stored before a day type was ever set: read the type with `homeDayTypeAt`. */
export const DEFAULT_DAY_TYPE: HomeDayType = 'working';

/** The default days off, as `Date.getUTCDay` numbers them (0 is Sunday). */
export const DEFAULT_DAYS_OFF: readonly number[] = [6, 0];

/** The owner's days off from setup, in week order, or undefined when it is no list of weekdays.
 *  None and all seven are answers too. */
export function readDaysOff(raw: unknown): number[] | undefined {
    if (!Array.isArray(raw) || !raw.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return undefined;
    return [1, 2, 3, 4, 5, 6, 0].filter((d) => raw.includes(d));
}

export const daysOff = (state: DayTypeState | undefined): readonly number[] => state?.daysOff ?? DEFAULT_DAYS_OFF;

/** The default day type of the day at `t`: free on the home's days off, else working. In force
 *  wherever nothing was set for that day (2026-11-14): before, every day was working until the owner set
 *  one, so a home without a day-type Flow learned one profile for all days, and one whose Flow
 *  started on a Tuesday had every earlier weekend filed as working. Homes can use twice as much
 *  hot water on a day off, at other hours. */
export function defaultDayType(state: DayTypeState | undefined, t: number, clock: LocalClock): HomeDayType {
    const day = new Date(`${clock(t).date}T12:00:00Z`).getUTCDay();
    return daysOff(state).includes(day) ? 'free' : 'working';
}
/** Changes kept: years of a type set every day. */
const KEEP = 1000;

/** A day type set. */
export interface DayTypeChange {
    at: number;
    type: HomeDayType;
}

/** Away turned on or off. */
export interface AwayChange {
    at: number;
    on: boolean;
}

export interface DayTypeState {
    /** The type last set, whatever day that was: read the type in force with `dayTypeAt`. */
    type: HomeDayType;
    /** Every day type set, oldest first. */
    log: DayTypeChange[];
    /** The home's default days off, once the owner picked them (`daysOff`). */
    daysOff?: number[];
    /** Every Away change, oldest first. */
    away?: AwayChange[];
    /** When the Away on now ends, ms, where a return time is set. Its own setting (away.ts), never
     *  stored here: added when the plan reads the state (device.ts). */
    awayUntil?: number;
}

export const isDayType = (v: unknown): v is HomeDayType => (HOME_DAY_TYPES as readonly unknown[]).includes(v);

/** The stored state, or undefined when none is stored. */
export function readDayType(stored: unknown): DayTypeState | undefined {
    const s = stored as DayTypeState | undefined;
    if (!s || !isDayType(s.type)) return undefined;
    const log: DayTypeChange[] = Array.isArray(s.log) ? s.log.filter((e) => Number.isFinite(e?.at) && isDayType(e?.type))
        .map((e) => ({at: e.at, type: e.type})) : [];
    const away: AwayChange[] = Array.isArray(s.away) ? s.away.filter((e) => Number.isFinite(e?.at) && typeof e?.on === 'boolean')
        .map((e) => ({at: e.at, on: e.on})) : [];
    const off = readDaysOff(s.daysOff);
    return {type: s.type, log, ...off ? {daysOff: off} : {}, ...away.length ? {away} : {}};
}

/** Whether a type was ever set, on Main or by a Flow. */
export function typeSet(state: DayTypeState | undefined): boolean {
    return !!state?.log.length;
}

/** The state after setting `type` at `at`, for that local day. Setting it again the same day
 *  changes nothing. Kept even where it equals the default, so the day stays as set if the default
 *  days off change. Away is left as it is. */
export function recordDayType(state: DayTypeState | undefined, type: HomeDayType, at: number, clock: LocalClock): DayTypeState {
    const last = state?.log[state.log.length - 1];
    if (state && last?.type === type && clock(last.at).date === clock(at).date) return state;
    return {...state, type, log: [...(state?.log ?? []), {at, type}].slice(-KEEP)};
}

/** The state with the home's default days off. Every day nothing was set for follows them, past
 *  ones too: the owner corrects what Autopilot assumed. */
export function recordDaysOff(state: DayTypeState | undefined, days: number[]): DayTypeState {
    return {...state ?? {type: DEFAULT_DAY_TYPE, log: []}, daysOff: days};
}

/** Whether Away is on now. */
export function awayOn(state: DayTypeState | undefined): boolean {
    return state?.away?.[state.away.length - 1]?.on === true;
}

/** The state after turning Away on or off at `at`. Unchanged when Away already is as asked. */
export function recordAway(state: DayTypeState | undefined, on: boolean, at: number): DayTypeState {
    const base: DayTypeState = state ?? {type: DEFAULT_DAY_TYPE, log: []};
    if (awayOn(base) === on) return base;
    return {...base, away: [...(base.away ?? []), {at, on}].slice(-KEEP)};
}

/** Whether Away was on at `t`. */
export function awayAt(state: DayTypeState | undefined, t: number): boolean {
    let on = false;
    for (const e of state?.away ?? []) {
        if (e.at > t) break;
        on = e.on;
    }
    return on;
}

/** The kind of day at `t`, as the learner files it: away while Away was on, else the day type. */
export function dayTypeAt(state: DayTypeState | undefined, t: number, clock: LocalClock): DayType {
    if (awayAt(state, t)) return 'away';
    return homeDayTypeAt(state, t, clock);
}

/** The times Away was on, ms, oldest first. One still on has no end (Infinity). */
export function awaySpans(state: DayTypeState | undefined): {from: number; to: number}[] {
    const out: {from: number; to: number}[] = [];
    for (const e of state?.away ?? []) {
        const last = out[out.length - 1];
        if (e.on && last?.to !== Infinity) out.push({from: e.at, to: Infinity});
        else if (!e.on && last?.to === Infinity) last.to = e.at;
    }
    return out;
}

/** The kind of day the plan expects at `t`, seen from `now`. Today is the type in force. A later
 *  day follows the default days off, since a type set today lasts until midnight. Away on now
 *  holds ahead, as a trip does, until its return time where one is set: from then on somebody is
 *  home, so the plan has hot water ready for the first evening. */
export function plannedDayTypeAt(state: DayTypeState | undefined, t: number, now: number, clock: LocalClock): DayType {
    const back = state?.awayUntil !== undefined && t >= state.awayUntil;
    if (clock(t).date <= clock(now).date) return back ? homeDayTypeAt(state, t, clock) : dayTypeAt(state, t, clock);
    return awayAt(state, now) && !back ? 'away' : defaultDayType(state, t, clock);
}

/** The day type at `t`, ignoring Away: what the Main device shows. The last one set that local
 *  day by then, else the default days off decide. */
export function homeDayTypeAt(state: DayTypeState | undefined, t: number, clock: LocalClock): HomeDayType {
    let found: DayTypeChange | undefined;
    for (const e of state?.log ?? []) {
        if (e.at > t) break;
        found = e;
    }
    return found && clock(found.at).date === clock(t).date ? found.type : defaultDayType(state, t, clock);
}
