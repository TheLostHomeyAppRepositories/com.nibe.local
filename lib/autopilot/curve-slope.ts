/** The heat curve's slope: whether the owner's heat curve number (register 26, menu 1.30.1) gives the
 *  supply the house needs as it gets colder. Pure, and only a reading kept with each daily fit.
 *
 *  Not advice: the plan makes up for a curve that is too flat or too steep itself, hour by hour, so
 *  while Autopilot runs the owner has nothing to gain from another number, and changing it makes the
 *  learned curve start over (curve.ts `curvePoints`). See docs/decisions.md.
 *
 *  For each K colder the house loses `heatLoss` kW more, and the pump gives `heatPerSupplyK` kW per
 *  K of supply: the supply has to rise by the one over the other. The learned curve says how much it
 *  does rise. */
import type {HouseFit, DailyFit} from './house';
import {gainBetween, supplyAt} from './curve';

/** One day's reading, supply K per K of outdoor temperature. */
export interface SlopeReading {
    /** The curve number (register 26) it was read on. */
    curve: number;
    needed: number;
    given: number;
}

/** Outdoor K either side of the mean the given slope is read over. */
const SPAN_K = 5;
/** Within this of the minimum or maximum supply the limit decides, not the curve, K. */
const LIMIT_K = 1;

/** Today's reading, or undefined without a fitted house and curve, or where the weather has the
 *  curve on its minimum or maximum supply: there it is flat whatever its number is. `te`: the
 *  mean outdoor temperature lately. */
export function slopeReading(fit: Pick<HouseFit, 'params' | 'curve' | 'pump'>, te: number | undefined,
                             pump: {curve?: number; min?: number; max?: number}): SlopeReading | undefined {
    const perK = fit.pump?.heatPerSupplyK;
    if (!fit.params || !fit.curve || !(perK! > 0) || te === undefined || !Number.isInteger(pump.curve)) return undefined;
    const [cold, warm] = [supplyAt(fit.curve, te - SPAN_K), supplyAt(fit.curve, te + SPAN_K)];
    if (warm < (pump.min ?? NaN) + LIMIT_K || cold > (pump.max ?? NaN) - LIMIT_K) return undefined;
    const needed = fit.params.heatLoss / perK!;
    const given = gainBetween(fit.curve, te - SPAN_K, te + SPAN_K);
    return needed > 0 && given > 0 ? {curve: pump.curve!, needed, given} : undefined;
}

/** The first day on the curve number now, when the log saw it change: what was read before it, the
 *  base offset too, describes another curve. */
export function curveSince(log: DailyFit[]): number | undefined {
    const days = log.filter((d) => d.slope);
    let first = days.length - 1;
    while (first > 0 && days[first - 1].slope!.curve === days[first].slope!.curve) first--;
    return first > 0 ? days[first].day : undefined;
}
