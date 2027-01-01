/** Companion API v1 (API.md in the web app's repo): the payloads the companion web app reads, and
 *  the checks on what it writes. Pure, so every shape is a test; the device and the app gather the
 *  inputs (lib/device.ts, app.ts `companion`). Raw numbers and codes only: the companion app formats
 *  and translates in the browser's language, and `text` is the app's own line for a code it does
 *  not know yet. */
import {createHash} from 'crypto';
import {FeedSnapshot} from './autopilot/live';
import {HeatingStatus, Learning, SHIFT_K, heatingStatus, priceShift} from './autopilot/heating-status';
import {SLOT_MS} from './autopilot/prices';
import {monthReport} from './autopilot/report';
import {Baseline, SavingsDay} from './autopilot/savings';
import {Field} from './autopilot/history';
import {ChargeReason} from './autopilot/hotwater-plan';

export const API_VERSIONS = [1];
export {SAVING_MIN_DAYS} from './autopilot/report';

export type ErrorCode = 'not_found' | 'invalid' | 'starting' | 'unavailable';

/** What a handler throws; Homey answers 500 with the message, which starts with the code. */
export class CompanionError extends Error {
    constructor(readonly code: ErrorCode, message: string, readonly field?: string) {
        super(`${code}${field ? ` (${field})` : ''}: ${message}`);
    }
}

export interface Reason {
    code: string;
    params: Record<string, number | string>;
    text: string;
}

export type Phase = 'preheating' | 'easing_off' | 'holding';

/** A payload with when it was read and a revision that changes whenever the rest would. */
export function fresh<T extends object>(payload: T, now: number): T & {asOf: number; rev: string} {
    const rev = createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
    return {asOf: now, rev, ...payload};
}

const round = (v: number, digits = 1) => Math.round(v * 10 ** digits) / 10 ** digits + 0;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const MARK = (key: string) => `\u0001${key}\u0002`;
/** Tokens that carry another line, not a value. */
const NESTED = new Set(['why', 'text']);

export interface Words {
    t: (key: string, tokens?: Record<string, string | number>) => string;
    time: (ms: number) => string;
    on: (ms: number) => string;
    temp: (c: number) => string;
}

/** Heating's status and reason as a code: the same `heatingStatus` the Heating device shows, run
 *  once with the owner's words for `text` and once recording which line it picked and its tokens,
 *  times as epoch ms and temperatures as °C. The code is the line the reason starts with; `why`
 *  names the clause after it (`peak`, `back` or `sun`), whose tokens are in `params` too. */
export function heatingReason(s: FeedSnapshot, now: number, learning: Learning | undefined, words: Words):
    {status: HeatingStatus; reason: Reason} {
    const shown = heatingStatus(s, now, words.t, words.time, learning, words.on, words.temp);
    const calls: {key: string; tokens?: Record<string, string | number>}[] = [];
    const t = (key: string, tokens?: Record<string, string | number>) => {
        calls.push({key, tokens});
        return MARK(key);
    };
    const raw = heatingStatus(s, now, t, (ms) => String(ms), learning, (ms) => String(ms), (c) => String(c));
    const test = calls.find((c) => c.key === 'test');
    const line = test ? String(test.tokens?.text ?? '') : raw.reason;
    const head = calls.find((c) => c.key !== 'test' && line.startsWith(MARK(c.key)));
    const params: Record<string, number | string> = {};
    for (const c of calls) {
        if (c.key === 'test') continue;
        for (const [k, v] of Object.entries(c.tokens ?? {})) {
            if (NESTED.has(k)) continue;
            const n = typeof v === 'number' ? v : v.trim() !== '' ? Number(v) : NaN;
            params[k] = Number.isFinite(n) ? n : v;
        }
    }
    const why = calls.find((c) => c.key === 'peak' || c.key === 'back' || c.key === 'sun');
    if (why) params.why = why.key;
    if (test) params.test = 1;
    return {status: shown.status, reason: {code: head?.key ?? raw.status, params, text: shown.reason}};
}

/** Each slot's phase, from the plan's price part as the status reads it (`priceShift`). */
export function phasesOf(s: FeedSnapshot): Phase[] {
    return (priceShift(s) ?? []).map((b) => (Math.abs(b) < SHIFT_K ? 'holding' : b > 0 ? 'preheating' : 'easing_off'));
}

export interface PlanCharge {
    from: number;
    to: number;
    targetC: number | null;
    reason: ChargeReason;
    nextBigDrawAt?: number;
    solar: number;
    done: boolean;
}

export interface PlanInputs {
    state: FeedSnapshot;
    now: number;
    setpoint: number;
    limits: {lower: number; upper: number};
    /** Where the real prices end, when the app knows it; else the plan's own end. */
    pricesUntil?: number;
    hotwater: PlanCharge[];
    reason: (at: number) => Reason;
}

/** GET `plan`: the heating plan in force, slot by slot, its phases merged into steps, and hot
 *  water's planned heatings. Undefined while heating has no plan. */
export function planPayload(p: PlanInputs) {
    const s = p.state;
    if (s.slot === undefined || !s.biases?.length) return undefined;
    const start = s.slot * SLOT_MS;
    const n = s.biases.length;
    const phase = phasesOf(s);
    const offset = s.biases.map((b) => (finite(b) ? round(-b) : null));
    const steps: {from: number; to: number; phase: Phase; offset: number; reason: Reason}[] = [];
    for (let k = 0; k < n; k++) {
        const last = steps[steps.length - 1];
        const to = start + (k + 1) * SLOT_MS;
        if (last && last.phase === phase[k]) {
            last.to = to;
            continue;
        }
        const from = start + k * SLOT_MS;
        steps.push({from, to, phase: phase[k], offset: offset[k] ?? 0, reason: p.reason(Math.max(from, p.now))});
    }
    const end = start + n * SLOT_MS;
    return {
        plannedAt: start,
        nextPlanAt: (Math.floor(p.now / SLOT_MS) + 1) * SLOT_MS,
        start,
        slotMinutes: SLOT_MS / 60_000,
        price: Array.from({length: n}, (_, k) => (finite(s.forecast?.[k]?.price) ? round(s.forecast![k].price, 4) : null)),
        offset,
        indoor: Array.from({length: n}, (_, k) => (finite(s.indoor?.[k]) ? round(s.indoor![k], 2) : null)),
        outdoor: Array.from({length: n}, (_, k) => (finite(s.forecast?.[k]?.te) ? round(s.forecast![k].te) : null)),
        phase,
        comfort: {low: round(p.setpoint - p.limits.lower), high: round(p.setpoint + p.limits.upper)},
        steps,
        hotwater: p.hotwater,
        pricesUntil: Math.min(end, p.pricesUntil ?? end),
    };
}

/** The next 24 h of known prices: now, and the most expensive and cheapest slot. */
export function priceSummary(prices: {at: number; price: number | undefined}[], now: number) {
    const ahead = prices.filter((p) => finite(p.price) && p.at + SLOT_MS > now && p.at < now + 24 * 3_600_000) as {at: number; price: number}[];
    if (!ahead.length) return null;
    const pick = (better: (a: number, b: number) => boolean) => ahead.reduce((x, y) => (better(y.price, x.price) ? y : x));
    const peak = pick((a, b) => a > b), lowest = pick((a, b) => a < b);
    return {now: round(ahead[0].price, 4), peak: {at: peak.at, value: round(peak.price, 4)}, lowest: {at: lowest.at, value: round(lowest.price, 4)}};
}

// Single heating ledger adapter for older callers.
export function monthPayload(days: SavingsDay[], month: string, baseline: Baseline | undefined, firstLive: number | undefined,
    firstLiveDate: string | undefined) {
    return monthReport([{role: 'heating', days, firstLive, firstLiveDate, baseline}], month);
}

/** GET `history/day`: per hour of a local date, from the 15-minute history: kWh used, mean price
 *  and mean indoor. `slots` are that date's slots in order; a DST day has 23 or 25 hours. */
export function dayPayload(slots: number[], get: (slot: number) => Record<Field, number> | undefined) {
    const hours = Math.ceil(slots.length / 4);
    const kwh: (number | null)[] = [], price: (number | null)[] = [], indoor: (number | null)[] = [];
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    for (let h = 0; h < hours; h++) {
        const values = slots.slice(h * 4, h * 4 + 4).map(get).filter((v): v is Record<Field, number> => !!v);
        const of = (f: Field) => values.map((v) => v[f]).filter(finite);
        const pw = of('pw'), pr = of('price'), ti = of('ti');
        kwh.push(pw.length ? round(pw.reduce((a, w) => a + w * 0.25 / 1000, 0), 3) : null);
        price.push(pr.length ? round(mean(pr), 4) : null);
        indoor.push(ti.length ? round(mean(ti), 2) : null);
    }
    const none = Array.from({length: hours}, () => null);
    return {start: slots.length ? slots[0] * SLOT_MS : null, slotMinutes: 60, kwh, price, baseline: none, indoor, planned: none};
}

/** A local date's 15-minute slots, in order. */
export function slotsOfDate(date: string, localDateOf: (ms: number) => string): number[] {
    const noon = Date.parse(`${date}T12:00:00Z`);
    const out: number[] = [];
    for (let slot = Math.floor((noon - 36 * 3_600_000) / SLOT_MS); slot * SLOT_MS < noon + 36 * 3_600_000; slot++)
        if (localDateOf(slot * SLOT_MS) === date) out.push(slot);
    return out;
}

// ---- What the companion app writes ----

export const RANGES = ['off', 'comfort', 'balanced', 'save'] as const;
export type Range = typeof RANGES[number];
export const AWAY_MIN_C = 10;
export const AWAY_MAX_C = 20;
/** The furthest return time Away accepts: a typo'd year would otherwise hold the house cool for one. */
export const AWAY_MAX_DAYS = 90;

export interface SettingsPatch {
    heating?: {range?: Range; setpoint?: number};
    away?: {defaultTemperature?: number};
}

function object(v: unknown, field: string): Record<string, unknown> {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new CompanionError('invalid', 'expected an object', field);
    return v as Record<string, unknown>;
}

function only(o: Record<string, unknown>, keys: string[], at: string) {
    const extra = Object.keys(o).find((k) => !keys.includes(k));
    if (extra) throw new CompanionError('invalid', 'unknown field', at ? `${at}.${extra}` : extra);
}

function awayTemperature(v: unknown, field: string): number {
    if (!Number.isInteger(v) || (v as number) < AWAY_MIN_C || (v as number) > AWAY_MAX_C)
        throw new CompanionError('invalid', `a whole degree from ${AWAY_MIN_C} to ${AWAY_MAX_C}`, field);
    return v as number;
}

/** POST `settings`: any subset of the writable fields, each checked; unknown fields rejected.
 *  The setpoint's limits come from the pump. Hot water's minimum follows its comfort since
 *  2026-12-10, so `hotwater` has nothing writable: `settings` still reads it. */
export function readSettingsPatch(body: unknown, limits: {setpoint: {min: number; max: number}}): SettingsPatch {
    const o = object(body, 'body');
    only(o, ['heating', 'away'], '');
    const out: SettingsPatch = {};
    if (o.heating !== undefined) {
        const h = object(o.heating, 'heating');
        only(h, ['range', 'setpoint'], 'heating');
        out.heating = {};
        if (h.range !== undefined) {
            if (!(RANGES as readonly unknown[]).includes(h.range)) throw new CompanionError('invalid', `one of ${RANGES.join(', ')}`, 'heating.range');
            out.heating.range = h.range as Range;
        }
        if (h.setpoint !== undefined) {
            const {min, max} = limits.setpoint;
            if (!finite(h.setpoint) || h.setpoint < min || h.setpoint > max) throw new CompanionError('invalid', `°C from ${min} to ${max}`, 'heating.setpoint');
            out.heating.setpoint = h.setpoint;
        }
    }
    if (o.away !== undefined) {
        const a = object(o.away, 'away');
        only(a, ['defaultTemperature'], 'away');
        out.away = {};
        if (a.defaultTemperature !== undefined) out.away.defaultTemperature = awayTemperature(a.defaultTemperature, 'away.defaultTemperature');
    }
    return out;
}

export type AwayRequest = {on: true; temperature?: number; until?: number | null} | {on: false};

/** POST `away`: on with an optional temperature and return time (in the future, or null for
 *  none), or off. */
export function readAwayRequest(body: unknown, now: number): AwayRequest {
    const o = object(body, 'body');
    if (typeof o.on !== 'boolean') throw new CompanionError('invalid', 'true or false', 'on');
    if (!o.on) {
        only(o, ['on'], '');
        return {on: false};
    }
    only(o, ['on', 'temperature', 'until'], '');
    const out: AwayRequest = {on: true};
    if (o.temperature !== undefined) out.temperature = awayTemperature(o.temperature, 'temperature');
    if (o.until !== undefined) {
        if (o.until !== null && (!Number.isInteger(o.until) || (o.until as number) <= now || (o.until as number) > now + AWAY_MAX_DAYS * 86_400_000))
            throw new CompanionError('invalid', `a future time within ${AWAY_MAX_DAYS} days in epoch ms, or null`, 'until');
        out.until = o.until as number | null;
    }
    return out;
}

/** POST `hotwater/boost`: `{on}`. */
export function readBoostRequest(body: unknown): {on: boolean} {
    const o = object(body, 'body');
    only(o, ['on'], '');
    if (typeof o.on !== 'boolean') throw new CompanionError('invalid', 'true or false', 'on');
    return {on: o.on};
}

/** A `YYYY-MM` or `YYYY-MM-DD` query value. */
export function readDateQuery(v: unknown, kind: 'month' | 'date'): string {
    const ok = kind === 'month' ? /^\d{4}-(0[1-9]|1[0-2])$/ : /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
    if (typeof v !== 'string' || !ok.test(v)) throw new CompanionError('invalid', kind === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD', kind);
    return v;
}
