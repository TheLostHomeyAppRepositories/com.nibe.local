/** Profile: a preset → the limits the planner works inside. Pure. */

export type PresetId = 'comfort' | 'balanced' | 'save';

export const RANGES = {coldest: [0, 5], warmest: [0, 3]} as const;

export interface Limits {
    /** Band around comfort, K: [comfort − lower, comfort + upper]. */
    lower: number;
    upper: number;
    /** A price shift needs p_high / p_low > 1 + margin; Infinity = no price shifting. */
    margin: number;
    /** How far forecast sun and cold fronts are trusted in feed-forward; 0 = measured indoor only. */
    forecastTrust: number;
    /** Longest coast, h. */
    maxCoastH: number;
    /** Pre-heat lead as a share of the model's τ. */
    preheatLeadTau: number;
    /** Largest outdoor bias, K: pre-heat (bias > 0) and coast (bias < 0). */
    maxBias: number;
    maxCoastBias: number;
    /** Per K: what each squared degree-hour away from the setpoint costs, in heat (planner.ts
     *  `comfortPenalty`). High holds the house steady; low lets it move for the price. */
    weight: number;
}

/** Per K: each profile's comfort weight (planner.ts `comfortPenalty`), one number for the live feed
 *  (live.ts `PROFILE_LIMITS`), the shadow and the DP, so all three weigh comfort alike. Comfortable
 *  is the steadiest the house can be inside its range, so it keeps its high weight. Balanced and
 *  Prioritize savings aim at the most saved at the same average: 3. Prioritize savings is Balanced on
 *  every day but an expensive one, which it holds a lower target on (expensive-days.ts, 2026-12-26;
 *  until then it was a ±3 °C range at weight 1). */
export const PROFILE_WEIGHT: Record<PresetId, number> = {comfort: 6, balanced: 3, save: 3};
