/** What a card shows while its data arrives after the app starts: what it has, a small scene, and what comes
 *  next with how long that took the last time on this Homey. The scenes are drawn by the page (dev/widgets/boot.js, scenes.js). */

/** `water` and `plan`: the first plan. `history`: the day's hot water, read from Insights. */
export type StartPart = 'pump' | 'water' | 'history' | 'plan' | 'costs';
export type TimedPart = Exclude<StartPart, 'pump'>;

/** Seconds from the app's start until a part had its data, until this Homey has timed it once. */
const EXPECT: Record<TimedPart, number> = {water: 45, history: 90, plan: 40, costs: 240};
const SETTING = 'startUpTimes';
/** A part that arrives later than this was not waited for: turned on since, or a read that failed first. */
const LATE_S = 900;
type Saved = Partial<Record<TimedPart, number>>;

const timed = new Set<StartPart>();

const read = (homey: any): Saved => homey.settings?.get(SETTING) ?? {};

/** A part has its first data: remembered for the next start. Called from the planners, so it never throws. */
export function startUpDone(homey: any, part: TimedPart) {
    if (timed.has(part)) return;
    timed.add(part);
    const took = Math.round(process.uptime());
    try {
        if (took <= LATE_S) homey.settings?.set(SETTING, {...read(homey), [part]: took});
    } catch (error) {
        homey.app?.error?.('Start-up time not kept:', error);
    }
}

/** The seconds this part is expected to take from the app's start. */
export function startUpTime(homey: any, part: TimedPart): number {
    const took = read(homey)[part];
    return typeof took === 'number' && took > 0 && took <= LATE_S ? took : EXPECT[part];
}

/** The scene and its line. `part`: what completes the card, and ends the scene. `next`: what comes before that,
 *  named in the line; no time is given for the heat pump to answer. */
export function startUp(homey: any, part: StartPart, next = part) {
    const scene = part === 'water' || part === 'history' ? 'duel' : part;
    return {scene, text: homey.__(`dashboard.boot.${next}`), at: process.uptime(), ...part === 'pump' ? {} : {of: startUpTime(homey, part)},
        ...next === 'pump' ? {} : {next: startUpTime(homey, next)}};
}
