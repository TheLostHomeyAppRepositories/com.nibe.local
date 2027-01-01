/** The electricity an expensive day's lower target (expensive-days.ts) leaves out, for the monthly saving. Pure.
 *
 *  From the indoor temperature as measured, against the owner's own target: a house that never cooled saves
 *  nothing here. The house model says how much more heat the pump would have made to hold it there: what the
 *  walls lose less of, and the heat the house gives off as it cools. That second part is bought back as the
 *  house warms again, so those hours count against the saving. No more than the gap between the two targets
 *  counts, so a house running cold for another reason earns nothing extra.
 *
 *  Once the expensive days are over, the house is followed until it is back at its target, for
 *  `RETURN_SLOTS` at most; what it is still short of then is charged at once. docs/decisions.md, 2026-12-26. */
import {HouseParams, stepHouse} from './model';
import {SetpointRun} from './base-offset';

/** A day: the setpoints kept (base-offset.ts `HOME_WINDOW`) reach a day further back than this. */
export const RETURN_SLOTS = 96;

export interface LowerSlot {
    slot: number;
    /** Indoor °C, where read. */
    ti: number;
    /** The COP of the heat the pump would have made. */
    cop: number;
}

/** Electricity still owed for heat drawn from the fabric at the two day boundaries.
 *  Use the last slot's COP on both sides of each boundary. */
export interface HeatDebt {opening: number; closing: number}

/** kWh of electricity the lower target left out from slot `from` until `to`, negative where the house is
 *  warmed again. `slots`: consecutive, from the first of `runs` with a lower target (`lowerFrom`) on.
 *  Undefined when the lower target has no part in it. */
export function lowerTargetKwh(house: HouseParams, runs: SetpointRun[], slots: LowerSlot[], from: number, to: number,
    debt?: HeatDebt): number | undefined {
    const free = {...house, gains: 0};
    const still = {te: 0, q: 0, sun: 0};
    const perKwh = stepHouse(free, 0, 0, {...still, q: 1})[0];
    // How much colder the air and the mass are than at the owner's target.
    let air = 0, mass = 0, gap = 0, left = 0, kwh = 0, any = false;
    let missing = 0, consecutive = 0, count = 0;
    for (const s of slots) {
        if (s.slot >= to) break;
        const run = runAt(runs, s.slot);
        if (run?.normal !== undefined) {
            left = RETURN_SLOTS;
            gap = Math.max(0, run.normal - run.target!);
        } else if (left > 0) left = run?.target === undefined ? 0 : left - 1;
        else continue;
        // Short gaps may hold the last observation. Never extrapolate a cold room through
        // a long outage, or value a day with less than 80% of its affected slots measured.
        if (s.slot >= from) count++;
        if (Number.isFinite(s.ti)) consecutive = 0;
        else {
            if (++consecutive > 10) return undefined;
            if (s.slot >= from) missing++;
        }
        if (!(s.cop > 0) || !Number.isFinite(s.cop)) return undefined;
        const own = run?.normal ?? run?.target;
        let next = own === undefined || left === 0 ? 0 : Number.isFinite(s.ti) ? Math.min(gap, Math.max(0, own - s.ti)) : air;
        if (run?.normal === undefined && next === 0) left = 0;
        let q: number;
        if (left === 0) {
            next = 0;
            q = -(house.ci * air + house.cm * mass);
            mass = 0;
        } else {
            const alone = stepHouse(free, air, mass, still);
            q = (next - alone[0]) / perKwh;
            mass = stepHouse(free, air, mass, {...still, q})[1];
        }
        air = next;
        if (s.slot >= from) { kwh += q / s.cop; any = true; }
        if (debt) {
            const owed = (house.ci * air + house.cm * mass) / s.cop;
            if (s.slot < from) debt.opening = owed;
            else debt.closing = owed;
        }
    }
    return any && missing <= count * 0.2 ? kwh : undefined;
}

function runAt(runs: SetpointRun[], slot: number): SetpointRun | undefined {
    for (let k = runs.length - 1; k >= 0; k--) if (runs[k].from <= slot) return runs[k];
    return undefined;
}

/** The setpoints kept with Away as a lower target: `low` instead of the owner's `home`, from each time it was
 *  turned on until it was turned off. The setpoints themselves say nothing about it and are dropped two days after. */
export function withAway(runs: SetpointRun[], away: {from: number; to: number}[], home: number, low: number): SetpointRun[] {
    const starts = [...runs.map((r) => r.from), ...away.flatMap((a) => [a.from, a.to])].filter(Number.isFinite);
    return [...new Set(starts)].sort((a, b) => a - b).map((from) => {
        if (away.some((a) => a.from <= from && from < a.to)) return {from, target: low, normal: home};
        const own = runAt(runs, from);
        return own?.target === undefined ? {from, target: home} : {...own, from};
    });
}

/** The first slot a lower target was in force, of the setpoints kept. */
export const lowerFrom = (runs: SetpointRun[]): number | undefined => runs.find((r) => r.normal !== undefined)?.from;
