import {Limits} from '../lib/autopilot/presets';

/** Three sets of planner limits from steady to wide, and one that allows no shift. The planner tests
 *  use these fixed numbers, so tuning a heating mode does not move them. */
export const TEST_LIMITS: Record<'comfort' | 'balanced' | 'save', Limits> = {
    comfort: {lower: 0.5, upper: 0.5, margin: 0.6, forecastTrust: 0.58, maxCoastH: 2.4, preheatLeadTau: 0.3,
        maxBias: 6, maxCoastBias: 4.5, weight: 6},
    balanced: {lower: 1.5, upper: 1, margin: 0.3857142857142857, forecastTrust: 0.7400000000000001, maxCoastH: 4.8, preheatLeadTau: 0.6,
        maxBias: 12, maxCoastBias: 9, weight: 1.8798021386392856},
    save: {lower: 4, upper: 2, margin: 0.1, forecastTrust: 0.9, maxCoastH: 8, preheatLeadTau: 1,
        maxBias: 20, maxCoastBias: 15, weight: 0.4},
};
export const NO_SHIFT: Limits = {lower: 0, upper: 0, margin: Infinity, forecastTrust: 0, maxCoastH: 0, preheatLeadTau: 0,
    maxBias: 0, maxCoastBias: 0, weight: 19.150951719875675};
