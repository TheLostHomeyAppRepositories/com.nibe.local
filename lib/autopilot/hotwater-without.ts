/** When hot water would have been heated without Autopilot: by the heat pump itself, at NIBE's
 *  factory temperatures for the owner's demand mode, in a tank of the owner's size. Only the timing and the heat a warmer tank loses
 *  come from here. The electricity is what was measured, so an error in the estimated use can't show up as savings. */
import {KWH_PER_LITRE, StandingLoss, lossAt} from './hotwater-learner';
import {TankSpec, heatAt} from './hotwater-planner';

/** Start and stop temperature of a demand mode, °C. */
export interface FactoryRun {startC: number; stopC: number}

/** NIBE's defaults for Small, Medium and Large (registers 60/64, 59/63 and 58/62 of the S1155). Other models differ by up
 *  to 10 °C, but one table for all keeps the comparison the same for every owner. */
const FACTORY: FactoryRun[] = [{startC: 45, stopC: 48}, {startC: 48, stopC: 51}, {startC: 53, stopC: 55}];

/** Medium, NIBE's own default, for Smart control and a mode that could not be read. */
export const factoryRun = (mode: unknown): FactoryRun => FACTORY[mode as number] ?? FACTORY[1];

/** The start is read by the charge sensor (BT6), which sits low in the tank and falls faster than the tank empties.
 *  Heat used before it has fallen `k` degrees, as a share of the tank's heat at the stop: SHARE × (1 − e^(−k / FALL_K)).
 *  Fitted to 37–72 heatings per fall of 1.5 to 20 K, within 0.1 kWh (S1155 with a 175 L tank). */
const SHARE = 1 / 3;
const FALL_K = 5.5;
/** Where in a cycle a day begins is unknown: the average over this many. */
const PHASES = 8;

const full = (tank: TankSpec, run: FactoryRun) => heatAt(tank, run.stopC);

/** Heat used or lost between two runs, kWh. */
export function heatPerRun(tank: TankSpec, run: FactoryRun): number {
    return full(tank, run) * SHARE * (1 - Math.exp(-(run.stopC - run.startC) / FALL_K));
}

/** The tank's average heat with those runs, kWh. */
const averageHeat = (tank: TankSpec, run: FactoryRun) => full(tank, run) - heatPerRun(tank, run) / 2;

/** Heat put back in each hour of a day, kWh, from the heat drawn in each. */
export function reheated(drawn: number[], tank: TankSpec, run: FactoryRun, loss: StandingLoss): number[] {
    const due = heatPerRun(tank, run), lost = Math.max(0, lossAt(loss, averageHeat(tank, run)));
    const out = drawn.map(() => 0);
    if (!(due > 0)) return drawn.map((d) => Math.max(0, d));
    for (let p = 0; p < PHASES; p++) {
        let missing = due * (p + 0.5) / PHASES;
        for (let q = 0; q < 4 * drawn.length; q++) {
            missing += (Math.max(0, drawn[Math.floor(q / 4)]) + lost) / 4;
            if (missing < due) continue;
            out[Math.floor(q / 4)] += missing / PHASES;
            missing = 0;
        }
    }
    return out;
}

/** Heat a day would have lost on top with those runs, kWh: below zero when Autopilot kept the tank warmer.
 *  `litres`: hot water in the tank through the day, as read. */
export function extraLoss(litres: number[], hours: number, tank: TankSpec, run: FactoryRun, loss: StandingLoss): number {
    const own = lossAt(loss, averageHeat(tank, run));
    return hours * (own - litres.reduce((s, l) => s + lossAt(loss, l * KWH_PER_LITRE), 0) / litres.length);
}
