// Hot water runs, recorded for calibrating the litres estimate.
//
// The litres figure rests on one number per tank type: where the hot/cold border sits once the
// lower sensor has gone cold (B in tasks/hotwater-estimate-bench.md). It was measured on one VPB
// 200. Other tanks are calibrated from the same evidence the benchmark used, which needs no water
// meter: a run refills the tank, so the heat the pump's own counter books during the run says how
// much was missing before it. That takes the tank's two sensors just before and just after the
// run, the counter's advance, and the litres the app was showing when the run started.
//
// This module only records those runs. It reads nothing and sends nothing; the device decides
// where a finished run goes (today: one log line a day, see formatHotwaterDay).

export interface RunSample {
    at: number;
    // The pump is producing hot water (its priority maps to the hot water role).
    running: boolean;
    topC: number | null;
    lowerC: number | null;
    // The pump's cumulative hot water heat counter, kWh. Null when it was not read this poll.
    counterKwh: number | null;
    // The litres figure the device was showing.
    litresShown: number | null;
}

export interface HotwaterRun {
    startAt: number;
    minutes: number;
    before: {topC: number; lowerC: number};
    after: {topC: number; lowerC: number};
    // Lowest lower-sensor reading during the run. A dip well below `before.lowerC` means water was
    // drawn while the run was heating, which spoils this run as a calibration point.
    lowerMinC: number;
    kwh: number;
    litresShown: number | null;
}

// The pump can leave hot water for a few minutes mid-run (a heating demand, a defrost) and come
// back. The benchmark merged gaps up to 5 minutes into one run; so does this.
export const RUN_END_GAP_MS = 5 * 60_000;
// The state "before" a run must be recent. After an app restart mid-run there is no idle sample
// from just before it, and a run with an unknown start is worse than no run.
export const PRE_RUN_MAX_AGE_MS = 5 * 60_000;

type Complete = RunSample & {topC: number; lowerC: number; counterKwh: number};
const isComplete = (s: RunSample): s is Complete =>
    s.topC !== null && s.lowerC !== null && s.counterKwh !== null;

export class HotwaterRunRecorder {
    // Last complete sample with no run going.
    private idle: Complete | null = null;
    private run: {start: Complete | null; startAt: number; lowerMinC: number} | null = null;
    // When the pump last left hot water during a run, and the first complete sample after it.
    private pauseAt: number | null = null;
    private end: Complete | null = null;

    // Feed one poll. Returns the run that just finished, if any, at most once per run.
    feed(s: RunSample): HotwaterRun | null {
        if (s.running) {
            this.pauseAt = null;
            this.end = null;
            if (!this.run) {
                const start = this.idle && s.at - this.idle.at <= PRE_RUN_MAX_AGE_MS ? this.idle : null;
                this.run = {start, startAt: s.at, lowerMinC: start?.lowerC ?? Infinity};
            }
            if (s.lowerC !== null)
                this.run.lowerMinC = Math.min(this.run.lowerMinC, s.lowerC);
            return null;
        }
        if (!this.run) {
            if (isComplete(s)) this.idle = s;
            return null;
        }
        if (this.pauseAt === null)
            this.pauseAt = s.at;
        if (!this.end && isComplete(s))
            this.end = s;
        if (s.at - this.pauseAt < RUN_END_GAP_MS)
            return null;
        const {run, end, pauseAt} = this;
        this.run = null;
        this.pauseAt = null;
        this.end = null;
        this.idle = isComplete(s) ? s : null;
        if (!run.start || !end)
            return null;
        const kwh = end.counterKwh - run.start.counterKwh;
        // A counter that went backwards was reset or misread; nothing can be said about this run.
        if (kwh < 0)
            return null;
        return {
            startAt: run.startAt,
            minutes: Math.round((pauseAt - run.startAt) / 60_000),
            before: {topC: run.start.topC, lowerC: run.start.lowerC},
            after: {topC: end.topC, lowerC: end.lowerC},
            lowerMinC: run.lowerMinC,
            kwh: Math.round(kwh * 10) / 10,
            litresShown: run.start.litresShown
        };
    }
}

// One line a day for the app log. It never leaves the Homey unless the owner sends a diagnostic
// report, which is the point: with this line, a report from an owner with another tank is enough
// to calibrate that tank.
export function formatHotwaterDay(day: {
    tankId: string;
    litres: number;
    inletC: number;
    shownMinL: number | null;
    shownMaxL: number | null;
    runs: HotwaterRun[];
    // When the app started, if that was after midnight: the line then covers only the hours since.
    sinceAt?: number | null;
}, timeZone: string, title = 'Hot water day'): string {
    const clock = (at: number) => new Date(at).toLocaleTimeString('sv-SE',
        {timeZone, hour: '2-digit', minute: '2-digit'});
    const t = (c: number) => c.toFixed(1);
    const shown = day.shownMinL === null || day.shownMaxL === null
        ? 'none'
        : `${Math.round(day.shownMinL)}–${Math.round(day.shownMaxL)} L`;
    const runs = day.runs.map((r) =>
        `${clock(r.startAt)} ${r.minutes} min, BT6/BT7 ${t(r.before.lowerC)}/${t(r.before.topC)}`
        + ` → ${t(r.after.lowerC)}/${t(r.after.topC)}, BT6 min ${t(r.lowerMinC)}, ${r.kwh.toFixed(1)} kWh,`
        + ` showed ${r.litresShown === null ? '?' : Math.round(r.litresShown)} L`);
    const since = day.sinceAt == null ? '' : ` (since app start ${clock(day.sinceAt)})`;
    return `${title}${since}: tank ${day.tankId} ${Math.round(day.litres)} L, inlet ${day.inletC} °C, `
        + `shown ${shown}, ${day.runs.length} complete run${day.runs.length === 1 ? '' : 's'}`
        + (runs.length ? `: ${runs.join('; ')}` : '');
}
