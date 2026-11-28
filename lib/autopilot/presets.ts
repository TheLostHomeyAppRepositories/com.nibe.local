/** Profile: a preset → the limits the planner works inside. Pure.
 *  Design: docs/autopilot-plan.md §7.4. The preset values are starting points to tune in
 *  M2 shadow, where all presets are planned every slot. */

export type PresetId = 'comfortable' | 'save_some' | 'save_most';
export const DEFAULT_PRESET: PresetId = 'save_some';

/** The five numbers every preset sets. Shares are 0..1. */
export interface ProfileSettings {
    /** K below comfort the house may go. 0..5. */
    coldest: number;
    /** K above comfort pre-heating may go. 0..3. */
    warmest: number;
    price: number;
    weather: number;
    stored: number;
}

export const PRESETS: Record<PresetId, ProfileSettings> = {
    comfortable: {coldest: 0.5, warmest: 0.5, price: 0.3, weather: 0.6, stored: 0.3},
    save_some: {coldest: 1.5, warmest: 1.0, price: 0.6, weather: 0.8, stored: 0.6},
    save_most: {coldest: 4.0, warmest: 2.0, price: 1.0, weather: 1.0, stored: 1.0},
};

export const RANGES = {coldest: [0, 5], warmest: [0, 3]} as const;
export const MAX_COAST_H = 8;
export const MAX_BIAS_K = 20;
/** The coast side stops sooner: on the S1155 the gain left its pass band past +15 K (§3.3). */
export const MAX_COAST_BIAS_K = 15;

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

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function limitsFor(s: ProfileSettings): Limits {
    const price = clamp(s.price, 0, 1);
    const weather = clamp(s.weather, 0, 1);
    const stored = clamp(s.stored, 0, 1);
    return {
        lower: clamp(s.coldest, ...RANGES.coldest),
        upper: clamp(s.warmest, ...RANGES.warmest),
        // 30 % → 0.60, 100 % → 0.10, linear between and beyond; 0 % turns shifting off.
        margin: price === 0 ? Infinity : Math.max(0.1, 0.6 - (price - 0.3) * (0.5 / 0.7)),
        // 50 % → ×0.5, 100 % → ×0.9.
        forecastTrust: weather === 0 ? 0 : 0.1 + 0.8 * weather,
        maxCoastH: MAX_COAST_H * stored,
        preheatLeadTau: stored,
        maxBias: MAX_BIAS_K * stored,
        maxCoastBias: MAX_COAST_BIAS_K * stored,
        // Log-linear in price: 30 % → 6 and 100 % → 0.4, the live Comfort and Save most weights.
        // A preset's own is `PROFILE_WEIGHT` (`presetLimits`).
        weight: 6 * (0.4 / 6) ** ((price - 0.3) / 0.7),
    };
}

/** Per K: each profile's comfort weight (planner.ts `comfortPenalty`), one number for the live feed
 *  (live.ts `PROFILE_LIMITS`), the shadow and the DP, so all three weigh comfort alike. Starting
 *  values, to tune. */
export const PROFILE_WEIGHT: Record<PresetId, number> = {comfortable: 6, save_some: 1.5, save_most: 0.4};

/** A preset's limits, with the live profile's weight. */
export function presetLimits(id: PresetId): Limits {
    return {...limitsFor(PRESETS[id]), weight: PROFILE_WEIGHT[id]};
}
