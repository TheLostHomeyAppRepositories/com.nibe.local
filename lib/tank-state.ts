import {ColdSample, COLD_WINDOW_DAYS, SavedPlateau, TopPlateau, dayNumber, usableLitres} from './hotwater';
import {HotwaterRun, HotwaterRunRecorder} from './hotwater-runs';

type Day = {runs: HotwaterRun[]; shownMinL: number | null; shownMaxL: number | null; sinceAt: number | null};
const emptyDay = (sinceAt: number | null): Day => ({runs: [], shownMinL: null, shownMaxL: null, sinceAt});

export class TankState {
    private top: number | null = null;
    private lower: number | null = null;
    private plateau = new TopPlateau();
    private shown: number | null = null;
    private cold?: ColdSample;
    private recorder = new HotwaterRunRecorder();
    private day: Day;

    constructor(startedAt: number) {
        this.day = emptyDay(startedAt);
    }

    restorePlateau(saved: unknown) {
        this.plateau.restore(saved);
    }

    // Not during a run, which moves it every poll and starts it again after a restart anyway.
    plateauToSave(heating: boolean | undefined): SavedPlateau | undefined {
        return heating === false ? this.plateau.toSave() : undefined;
    }

    disconnect() {
        this.top = this.lower = this.shown = null;
        this.recorder = new HotwaterRunRecorder();
    }

    // Only the finished day's minimum is durable. Rolling over before recording
    // the new volume keeps both the range and the run log on the correct day.
    temperatures(at: number, top: number | null, lower: number | null, heating: boolean | undefined) {
        this.top = top;
        this.lower = lower;
        this.plateau.feed(at, top, heating === true);
        if (lower === null) return;
        const day = dayNumber(at);
        if (this.cold?.day === day) {
            this.cold.minC = Math.min(this.cold.minC, lower);
            return;
        }
        const finished = this.cold;
        this.cold = {day, minC: lower};
        return finished;
    }

    volume(litres: number | null, inletC: number) {
        const available = litres === null || this.top === null || this.lower === null ? null
            : usableLitres(litres, this.top, this.lower, inletC, this.plateau.get());
        const previous = this.shown;
        this.shown = available === null ? null : Math.round(available * 10) / 10;
        if (this.shown !== null) {
            const day = this.day;
            day.shownMinL = Math.min(day.shownMinL ?? this.shown, this.shown);
            day.shownMaxL = Math.max(day.shownMaxL ?? this.shown, this.shown);
        }
        return {previous, current: this.shown};
    }

    record(at: number, running: boolean | undefined, counterKwh: number | null) {
        if (running === undefined) return;
        const run = this.recorder.feed({at, running, topC: this.top, lowerC: this.lower,
            counterKwh, litresShown: this.shown});
        if (run) this.day.runs.push(run);
    }

    closeDay() {
        const day = this.day;
        this.day = emptyDay(null);
        return day;
    }
}

export function keepColdSamples(samples: ColdSample[], finished: ColdSample, today: number) {
    return [...samples.filter(s => s.day !== finished.day), finished]
        .filter(s => today - s.day < COLD_WINDOW_DAYS)
        .sort((a, b) => a.day - b.day);
}
