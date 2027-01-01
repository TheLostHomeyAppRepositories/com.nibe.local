/** Bias → the value fed to BT1 (5217), with the profile's limit and the ramp limit. Pure.
 *
 *  No clamp on the pump's Auto thresholds (184 auto-stop heating, 183 start cooling, 185 auto-stop
 *  additional heat): the pump judges all three on its moving average (37), not on a value fed.
 *  Price shifting nets out over a day, so the average stays near the real outdoor (on an
 *  S1155 at most 3.4 K above it over a winter week). Per-value clamps at the owner's
 *  settings cut Prioritize savings' ease-off on every November day and, with 185 at 5 °C, every
 *  pre-heat above 5 °C outside, while the pump's own rule would rarely have acted (removed
 *  2026-12-05). The immersion heater also needs a degree-minute deficit (679) to start.
 *
 *  `bias > 0` pre-heats (the pump sees a colder day), `bias < 0` coasts. Fed = real − bias. */

/** At most this much bias change per 15 min: radiators react within the hour, and a jump gives
 *  overshoot and compressor spikes. */
export const RAMP_K_PER_SLOT = 2;
/** The app's guardrail on what 5217 is ever given. */
export const FED_RANGE = [-50, 60] as const;
export interface PumpThresholds {
    /** 184: auto-stop heating, °C. */
    stopHeating?: number;
    /** 183: start cooling, °C. */
    startCooling?: number;
    /** 185: auto-stop additional heat (immersion), °C. */
    stopAddHeat?: number;
}

export interface ActuatorInput {
    /** Real outdoor, from outdoor.ts. */
    real: number;
    /** What the planner wants. */
    bias: number;
    /** What was applied last slot; the ramp starts from here. */
    previousBias: number;
    /** Largest shift on each side of the comfort bias, K: pre-heat (> 0) and coast (< 0). */
    maxBias: number;
    maxCoastBias: number;
    /** The bias that holds comfort (trim.ts); the profile's limits are on the shift from it. */
    comfortBias?: number;
    /** Slots since the previous decision, for the ramp. */
    slots?: number;
}

export type ClampReason = 'max_bias' | 'ramp' | 'range';

export interface ActuatorOutput {
    fed: number;
    /** The bias actually applied: what the next call's `previousBias` should be. */
    bias: number;
    clamped: ClampReason[];
}

const round1 = (v: number) => Math.round(v * 10) / 10;

export function fedValue(input: ActuatorInput): ActuatorOutput {
    const clamped: ClampReason[] = [];
    let bias = input.bias;
    const held = input.comfortBias ?? 0;
    if (bias - held > input.maxBias || bias - held < -input.maxCoastBias) {
        bias = held + Math.max(-input.maxCoastBias, Math.min(input.maxBias, bias - held));
        clamped.push('max_bias');
    }
    const step = RAMP_K_PER_SLOT * Math.max(1, input.slots ?? 1);
    if (Math.abs(bias - input.previousBias) > step) {
        bias = input.previousBias + Math.sign(bias - input.previousBias) * step;
        clamped.push('ramp');
    }
    let fed = input.real - bias;
    if (fed < FED_RANGE[0] || fed > FED_RANGE[1]) {
        fed = Math.min(FED_RANGE[1], Math.max(FED_RANGE[0], fed));
        clamped.push('range');
    }
    fed = round1(fed);
    return {fed, bias: round1(input.real - fed), clamped};
}

/** The curve's view of BT1: a first-order filter of what was fed (τ ≈ 49 min). */
export const CURVE_TAU_H = 49 / 60;

export function curveInput(previous: number, fed: number, dtH = 0.25, tauH = CURVE_TAU_H): number {
    return fed + (previous - fed) * Math.exp(-dtH / tauH);
}
