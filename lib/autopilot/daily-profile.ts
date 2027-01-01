/** The house's daily rhythm of its own heat: people, cooking, appliances, fans. Pure.
 *
 *  The fitted model has one constant internal gain. On an S1155 its 3 h error
 *  followed the time of day on every floor (warmer than modelled at night and in the evening,
 *  colder late morning), whatever the heat did.
 *  So the fit adds a profile of extra heat over the local day: two harmonics, mean zero, kW. The
 *  model is linear, so each harmonic's effect on a 3 h window is simulated once and the
 *  coefficients are a least-squares fit to the fitted model's open-loop errors on measured heat.
 *
 *  It learns on the 14 days before the last 3 and is scored on those 3, which it never saw.
 *  Plans count on it only once it has beaten no profile there by `PROFILE_MARGIN` at each of the
 *  last `PROFILE_DAYS` daily fits (house.ts `profileReady`), as the sun term must earn its place
 *  (`sunReady`). Mean zero over a day, so the base offset (base-offset.ts)
 *  keeps reading the house as before. */
import {Ekf, EkfTuning, HouseParams, ModelSlot, SLOT_H, TUNING, ekfStep, stepHouse} from './model';
import {localMinutes} from './prices';

const SLOT_MS = 15 * 60_000;
const DAY_SLOTS = 96;
/** The open-loop window the profile is fitted to and scored on: 3 h. */
export const PROFILE_WINDOW = 12;
/** Days it learns from, and the days after them it is scored on. */
export const PROFILE_LEARN_DAYS = 14;
export const PROFILE_CHECK_DAYS = 3;
/** The day before the learning days, where the tracked state settles. */
const SETTLE_DAYS = 1;
/** Fewest windows to learn from (a week's, allowing for gaps) and to score on (a day's). On the
 *  S1155 a profile learned on fewer, older days made the days after it worse. */
export const MIN_LEARN_WINDOWS = 140;
export const MIN_CHECK_WINDOWS = 24;

/** kW per unit coefficient at local hour `h`: one and two cycles a day. */
export const BASIS: ((h: number) => number)[] = [
    (h) => Math.cos(2 * Math.PI * h / 24), (h) => Math.sin(2 * Math.PI * h / 24),
    (h) => Math.cos(4 * Math.PI * h / 24), (h) => Math.sin(4 * Math.PI * h / 24),
];

export interface DailyProfile {
    /** kW per basis function. */
    coef: number[];
    /** 3 h windows learned from, and their RMS error without and with the profile, K. */
    learn: {windows: number; rmseOff: number; rmseOn: number};
    /** The same on the last days, which it did not learn from: the gate. */
    check: {windows: number; rmseOff: number; rmseOn: number};
}

/** Extra heat at local hour `h`, kW. */
export function profileAt(profile: DailyProfile, h: number): number {
    return BASIS.reduce((a, b, i) => a + b(h) * profile.coef[i], 0);
}

/** How much better than no profile, and on how many daily fits in a row, it must predict the
 *  days it did not learn from before plans count on it. From the S1155's daily cuts 17 Nov – 4 Dec:
 *  it won by 5–8 % until 24 Nov, lost by 13 % and 8 % the next two
 *  days and tied on the 27th, then won by 16–25 % every day from 29 Nov. A 10 % margin clears the
 *  small wins that came just before the losses, and three daily fits (five distinct days scored)
 *  keep one lucky score from turning it on. */
export const PROFILE_MARGIN = 0.1;
export const PROFILE_DAYS = 3;

/** Whether one fit's score beats no profile by the margin on enough unseen windows. */
export function profileWins(check: {windows: number; rmseOff: number; rmseOn: number} | undefined): boolean {
    return check !== undefined && check.windows >= MIN_CHECK_WINDOWS && check.rmseOn <= (1 - PROFILE_MARGIN) * check.rmseOff;
}

/** Local hour, with minutes, of the middle of slot `slot`: what the profile is read at. */
export function slotHour(timeZone: string): (slot: number) => number {
    return (slot) => localMinutes(slot * SLOT_MS, timeZone) / 60 + SLOT_H / 2;
}

/** The air and mass the fitted house gives each slot, its parameters held: tracked by the same
 *  filter, re-anchored on the first reading. */
function track(ekf: Ekf, slots: ModelSlot[]): Map<number, [number, number]> {
    const tuning: EkfTuning = {...TUNING, paramSd: 0};
    let x: Ekf = {...ekf, slot: undefined, P: ekf.P.map((row, i) => row.map((v, j) => (i < 2 && j < 2 ? v : 0)))};
    const states = new Map<number, [number, number]>();
    for (const s of slots) {
        x = ekfStep(x, s, tuning);
        if (x.slot === s.slot) states.set(s.slot, [x.z[0], x.z[1]]);
    }
    return states;
}

interface Window {
    /** Measured minus modelled at the window's end, K. */
    error: number;
    /** Each basis function's effect on the window's end, K per kW. */
    effects: number[];
}

/** Every whole-hour 3 h window starting in [from, to): the open-loop error on measured inputs. */
function windows(p: HouseParams, states: Map<number, [number, number]>, bySlot: Map<number, ModelSlot>,
                 hourOf: (slot: number) => number, from: number, to: number, until: number): Window[] {
    const out: Window[] = [];
    // The response to heat alone: no outdoor, sun or constant gains.
    const bare: HouseParams = {...p, gains: 0, sun: 0, sunE: 0, sunW: 0};
    for (const [slot, [ti0, tm0]] of states) {
        if (slot < from || slot >= to || slot % 4 !== 0) continue;
        const end = bySlot.get(slot + PROFILE_WINDOW);
        // Past `until` the heat is not known yet (it waits for 1577 to step), and an interpolated
        // reading is a smoothed one: neither is scored, as in model.ts `predictionRmse`.
        if (!end || end.slot > until || end.interpolated || !Number.isFinite(end.ti)) continue;
        const run: ModelSlot[] = [];
        for (let k = 1; k <= PROFILE_WINDOW; k++) { const s = bySlot.get(slot + k); if (s) run.push(s); }
        if (run.length < PROFILE_WINDOW) continue;
        let ti = ti0, tm = tm0;
        for (const s of run) [ti, tm] = stepHouse(p, ti, tm, s.inputs);
        const effects = BASIS.map((b) => {
            let x = 0, m = 0;
            for (const s of run) [x, m] = stepHouse(bare, x, m, {te: 0, q: 0, sun: 0, gains: b(hourOf(s.slot))});
            return x;
        });
        out.push({error: end.ti - ti, effects});
    }
    return out;
}

/** Least squares for the coefficients, with a small ridge. */
export function solveProfile(ws: Window[]): number[] {
    const n = BASIS.length;
    const A = Array.from({length: n}, () => new Array(n).fill(0)), y = new Array(n).fill(0);
    for (const w of ws) for (let i = 0; i < n; i++) {
        y[i] += w.effects[i] * w.error;
        for (let j = 0; j < n; j++) A[i][j] += w.effects[i] * w.effects[j];
    }
    for (let i = 0; i < n; i++) A[i][i] += 1e-6 * ws.length;
    for (let c = 0; c < n; c++) { // Gauss-Jordan with partial pivoting
        let piv = c;
        for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
        [A[c], A[piv]] = [A[piv], A[c]];
        [y[c], y[piv]] = [y[piv], y[c]];
        for (let r = 0; r < n; r++) {
            if (r === c) continue;
            const k = A[r][c] / A[c][c];
            for (let j = c; j < n; j++) A[r][j] -= k * A[c][j];
            y[r] -= k * y[c];
        }
    }
    return y.map((v, i) => v / A[i][i]);
}

function score(ws: Window[], coef: number[]): {windows: number; rmseOff: number; rmseOn: number} {
    const rms = (xs: number[]) => (xs.length ? Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length) : NaN);
    return {windows: ws.length, rmseOff: rms(ws.map((w) => w.error)),
        rmseOn: rms(ws.map((w) => w.error - w.effects.reduce((a, e, i) => a + e * coef[i], 0)))};
}

/** The profile for the fitted house `ekf` over `slots` (time order), read at `hourOf`, or undefined
 *  without enough windows to learn from. */
export function fitDailyProfile(ekf: Ekf, params: HouseParams, slots: ModelSlot[],
                                hourOf: (slot: number) => number): DailyProfile | undefined {
    if (!slots.length) return undefined;
    const hours = new Map<number, number>();
    const hour = (slot: number) => hours.get(slot) ?? hours.set(slot, hourOf(slot)).get(slot)!;
    const last = slots[slots.length - 1].slot;
    const checkFrom = last + 1 - PROFILE_CHECK_DAYS * DAY_SLOTS;
    // A day after the first slot tracked, so the mass has settled. On a short history that is later.
    const learnFrom = Math.max(checkFrom - PROFILE_LEARN_DAYS * DAY_SLOTS, slots[0].slot + SETTLE_DAYS * DAY_SLOTS);
    const states = track(ekf, slots.filter((s) => s.slot >= learnFrom - SETTLE_DAYS * DAY_SLOTS));
    const bySlot = new Map(slots.map((s) => [s.slot, s]));
    // A learning window may not reach into the days it is scored on.
    const until = [...slots].reverse().find((s) => s.usable)?.slot ?? -Infinity;
    const learn = windows(params, states, bySlot, hour, learnFrom, checkFrom - PROFILE_WINDOW, until);
    if (learn.length < MIN_LEARN_WINDOWS) return undefined;
    const coef = solveProfile(learn);
    const check = windows(params, states, bySlot, hour, checkFrom, Infinity, until);
    return {coef, learn: score(learn, coef), check: score(check, coef)};
}

/** For the log: the swing's size (half peak to trough, kW), the local hours of its peak and
 *  trough, whether plans use it (house.ts `profileReady`), and this fit's score. */
export function profileLine(profile: DailyProfile | undefined, inPlans = false): string {
    if (!profile) return 'daily profile learning';
    const at = Array.from({length: 24}, (_, h) => profileAt(profile, h + 0.5));
    const peak = at.indexOf(Math.max(...at)), trough = at.indexOf(Math.min(...at));
    const c = profile.check;
    return `daily profile ±${((at[peak] - at[trough]) / 2).toFixed(2)} kW (peak ${peak}–${peak + 1}, low ${trough}–${trough + 1}), `
        + `${inPlans ? 'in plans' : 'not in plans'} (3 h ${c.rmseOff.toFixed(2)} → ${c.rmseOn.toFixed(2)} K on ${c.windows} unseen windows, `
        + `${profileWins(c) ? 'wins' : 'does not win'} today)`;
}
