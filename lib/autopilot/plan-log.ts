/** What Autopilot planned over the last days and why it changed, kept on the device and printed to the
 *  app's log, so one diagnostic report explains a bad day: Homey keeps only the newest lines. Printed
 *  when the app starts, when a day ends and when debug logging is turned on. Stays on the Homey until
 *  the owner sends a report. Pure. */
import type {LocalClock} from './hotwater-learner';

export interface PlanNote {
    /** ms. */
    at: number;
    text: string;
    /** The state once an hour, rather than a change. */
    hourly?: true;
}

const HOUR = 3_600_000;
export const PLAN_LOG_KEPT_MS = 72 * HOUR;
/** A bound for a plan that changes all the time: three normal days are about 250. */
export const PLAN_LOG_MAX = 600;
/** Notes are printed several to a line, this many characters at most: fewer lines last longer in the log. */
export const PLAN_LOG_LINE = 3_500;

/** A stored log, keeping only well-formed notes. */
export function readNotes(stored: unknown): PlanNote[] {
    return Array.isArray(stored) ? stored.filter((n) => n && Number.isFinite(n.at) && typeof n.text === 'string') : [];
}

/** The log with `note` added. The same array back for a second hourly note in an hour. */
export function addNote(notes: PlanNote[], note: PlanNote): PlanNote[] {
    const hour = (n: PlanNote) => Math.floor(n.at / HOUR);
    if (note.hourly && notes.some((n) => n.hourly && hour(n) === hour(note))) return notes;
    return [...notes.filter((n) => n.at > note.at - PLAN_LOG_KEPT_MS), note].slice(-PLAN_LOG_MAX);
}

/** The log as printed, in local time, each line starting with its date. */
export function planLogLines(notes: PlanNote[], clock: LocalClock): string[] {
    const two = (v: number) => String(v).padStart(2, '0');
    const lines: string[] = [];
    let date: string | undefined;
    for (const n of notes) {
        const t = clock(n.at), said = `${two(t.hour)}:${two(t.minute ?? 0)} ${n.text}`;
        const last = lines.length - 1;
        if (t.date === date && lines[last].length + said.length + 3 <= PLAN_LOG_LINE) lines[last] += ` | ${said}`;
        else lines.push(`${t.date} ${said}`);
        date = t.date;
    }
    return lines;
}
