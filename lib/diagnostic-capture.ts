import {Register, combineRaw, isPollable, toNumericValue} from './registers';
import {ReadDiagnostic, formatReadDiagnostic} from './read-diagnostics';

export type CapturePoint = {at: string; words: number[]; value: number};
export type DiagnosticConfig = {
    registers: Register[]; watch: Register[];
    // Read once each after the sweeps; only readings inside [min, max] (decoded, or raw for a
    // register whose real scale is 1) are logged, and the first maxWatch hits join the watch.
    hunt?: {registers: Register[]; min: number; max: number; maxWatch: number};
    // Read in turn for as long as debug logging is on, past the two-hour limit: a defrost or an
    // external block can come at any time. Only the first reading and each change are logged, raw,
    // since NIBE does not document what the values mean.
    status?: Register[];
};
export type StatusChange = {address: number; from: number; to: number; after: string; at: string};
export type HuntHit = {address: number; raw: number; value: number};
export type CaptureSummary = {
    startedAt: string; stopped: boolean; completed: number; expected: number;
    hunt?: {read: number; expected: number; errors: number; hits: HuntHit[]};
    registers: {address: number; name: string; samples: number; errors: number;
        first?: CapturePoint; last?: CapturePoint; min?: number; max?: number;
        decreases: number; lastError?: string}[];
    status?: {values: {address: number; name: string; raw?: number; changes: number; error?: string}[];
        recent: StatusChange[]};
};

/** How often the summary is kept for the next start, and how often it is logged: about 12 kB each time. */
const KEEP_EVERY_MS = 5 * 60_000;
const LOG_EVERY_MS = 3600_000;
const STATUS_RETRY_MS = 3600_000;
// Per register, so a compressor that cycles all night cannot push out the one defrost or block.
const STATUS_RECENT_PER_REGISTER = 3;

export function logCaptureSummary(summary: CaptureSummary, log: (line: string) => void, withRegisters = true) {
    const {registers, status, ...coverage} = summary;
    log('Diagnostic summary: ' + JSON.stringify(coverage));
    if (withRegisters) for (let i = 0; i < registers.length; i += 8)
        log('Diagnostic summary registers: ' + JSON.stringify(registers.slice(i, i + 8)));
    // Last, and complete each time: a report keeps only the newest log lines, so a change from
    // hours ago survives only here.
    if (!status) return;
    log('Diagnostic status now: ' + status.values.map((v) =>
        `${v.address}=${v.raw ?? 'missing'}${v.raw !== undefined && v.error ? ' (last value, no answer now)' : ''}${v.changes ? ` (${v.changes} changes)` : ''}`).join(' '));
    for (let i = 0; i < status.recent.length; i += 10)
        log('Diagnostic status changes: ' + status.recent.slice(i, i + 10).map((c) =>
            `${c.address} ${c.from}->${c.to} between ${c.after} and ${c.at}`).join('; '));
}

type StatusEntry = {register: Register; dueAt: number; failures: number; changes: number; recent: StatusChange[];
    raw?: number; receivedAt?: string; error?: string};
type Job = {register: Register; kind: 'sweep' | 'watch' | 'hunt' | 'status'; pass?: number; started: number};

// Diagnostic evidence only. No writes, capability updates, or accounting inputs.
export class DiagnosticCapture {
    private readonly registers: Register[];
    private readonly watch: Register[];
    private readonly hunt?: DiagnosticConfig['hunt'];
    private huntCursor = 0;
    private huntRead = 0;
    private huntErrors = 0;
    private huntHits: HuntHit[] = [];
    private huntDone = false;
    private readonly status: StatusEntry[];
    private statusCursor = 0;
    private readonly until: number;
    private lastSummaryAt: number;
    private loggedSummaryAt: number;
    private summary = new Map<string, CaptureSummary['registers'][number]>();
    snapshot(): CaptureSummary {
        return JSON.parse(JSON.stringify({startedAt: new Date(this.until - 2 * 3600_000).toISOString(),
            stopped: this.stopped, completed: this.completed, expected: this.registers.length * 2,
            ...(this.hunt ? {hunt: {read: this.huntRead, expected: this.hunt.registers.length,
                errors: this.huntErrors, hits: this.huntHits}} : {}),
            registers: [...this.summary.values()],
            ...(this.status.length ? {status: {values: this.status.map((e) => ({address: e.register.address,
                name: e.register.name, raw: e.raw, changes: e.changes, error: e.error})),
                recent: this.status.flatMap((e) => e.recent).sort((a, b) => a.at.localeCompare(b.at))}} : {})}));
    }
    report(now: number, force = false) {
        if (!force && now - this.lastSummaryAt < KEEP_EVERY_MS) return;
        this.lastSummaryAt = now;
        const snapshot = this.snapshot();
        if (force || now - this.loggedSummaryAt >= LOG_EVERY_MS) {
            this.loggedSummaryAt = now;
            // The registers no longer change once the sweeps have stopped: told then, and not again.
            logCaptureSummary(snapshot, this.log, force || !snapshot.stopped);
        }
        this.retain?.(snapshot);
    }
    private cursor = 0;
    private watchTurn = true;
    private stopped = false;
    private completed = 0;
    private loggedAt = new Map<string, number>();
    private attemptedAt = new Map<string, number>();
    private previous = new Map<string, {value: number; receivedAt: string}>();
    private said = new Map<string, string>();

    constructor(config: DiagnosticConfig,
        private log: (line: string) => void, now: number,
        private retain?: (summary: CaptureSummary) => void) {
        this.lastSummaryAt = this.loggedSummaryAt = now;
        const unique = (regs: Register[]) => [...new Map(regs.filter(isPollable)
            .map((r) => [`${r.direction}:${r.address}`, r])).values()];
        this.registers = unique(config.registers);
        this.watch = unique(config.watch);
        if (config.hunt) this.hunt = {...config.hunt, registers: unique(config.hunt.registers)};
        this.status = unique(config.status ?? []).map((register) =>
            ({register, dueAt: 0, failures: 0, changes: 0, recent: []}));
        this.until = now + 2 * 3600_000;
        this.log(`Diagnostic capture started: two sweeps of ${this.registers.length} known readable registers; `
            + (this.hunt ? `then a one-read search of ${this.hunt.registers.length} registers for values `
                + `${this.hunt.min}-${this.hunt.max}; ` : '')
            + `${this.watch.length} watched registers for up to two hours. At most two extra reads per poll; `
            + 'normal polling first. Receipt time does not prove pump-side freshness.');
        if (this.status.length)
            this.log(`Diagnostic status log: ${this.status.length} status registers read in turn while debug `
                + 'logging is on, two per poll; first readings and changes only, raw values.');
    }

    stop(reason: string) {
        if (this.stopped) return;
        this.stopped = true;
        this.report(Date.now(), true);
        this.log(`Diagnostic capture stopped (${reason}): ${this.completed}/${this.registers.length * 2} sweep replies recorded.`);
    }

    private active(now: number) {
        if (now >= this.until) this.stop('two-hour limit');
        return !this.stopped;
    }

    next(now: number): Job | undefined {
        this.report(now);
        if (!this.active(now)) return;
        const watchJob = () => {
            const r = this.watch.filter((r) => now - Math.max(this.attemptedAt.get(r.name) ?? -Infinity,
                this.loggedAt.get(r.name) ?? -Infinity) >= 60_000)
                .sort((a, b) => (this.attemptedAt.get(a.name) ?? -Infinity)
                    - (this.attemptedAt.get(b.name) ?? -Infinity))[0];
            if (!r) return;
            this.attemptedAt.set(r.name, now);
            return {register: r, kind: 'watch' as const, started: now};
        };
        const sweepJob = (): Job | undefined => {
            if (this.cursor >= this.registers.length * 2) return huntJob();
            const index = this.cursor++;
            return {register: this.registers[index % this.registers.length], kind: 'sweep' as const,
                pass: Math.floor(index / this.registers.length) + 1, started: now};
        };
        const huntJob = (): Job | undefined => {
            if (!this.hunt || this.huntCursor >= this.hunt.registers.length) return;
            return {register: this.hunt.registers[this.huntCursor++], kind: 'hunt', started: now};
        };
        const job = this.watchTurn ? watchJob() ?? sweepJob() : sweepJob() ?? watchJob();
        this.watchTurn = !this.watchTurn;
        return job;
    }

    // Each register once per round. One that does not answer comes back after an hour: SG Ready
    // answers an exception until it is set up on the pump, so a miss is not final.
    nextStatus(now: number): Job | undefined {
        for (let i = 0; i < this.status.length; i++) {
            const entry = this.status[this.statusCursor++ % this.status.length];
            if (now >= entry.dueAt) return {register: entry.register, kind: 'status', started: now};
        }
        return undefined;
    }

    private completeStatus(r: Register, sample: ReadDiagnostic, now: number) {
        const entry = this.status.find((e) => e.register === r)!;
        const raw = sample.error ? undefined : combineRaw(sample.words, r.size);
        if (raw === undefined) {
            entry.error = (sample.error ?? 'unavailable').slice(0, 80);
            // A timeout or a busy pump is retried next round; "no such register" (exceptions 1-3),
            // or a third miss in a row, waits.
            if (++entry.failures >= 3 || /^Modbus exception [123]\b/.test(entry.error))
                entry.dueAt = now + STATUS_RETRY_MS;
            return;
        }
        if (entry.raw === undefined)
            this.log(`Diagnostic status NIBE=${r.address} ${r.name}: ${raw} (first reading)`);
        else if (raw !== entry.raw) {
            entry.changes++;
            entry.recent.push({address: r.address, from: entry.raw, to: raw,
                after: entry.receivedAt!, at: sample.receivedAt});
            if (entry.recent.length > STATUS_RECENT_PER_REGISTER) entry.recent.shift();
            this.log(`Diagnostic status change NIBE=${r.address} ${r.name}: ${entry.raw} -> ${raw} `
                + `(between ${entry.receivedAt} and ${sample.receivedAt})`);
        }
        entry.failures = 0;
        entry.error = undefined;
        entry.raw = raw;
        entry.receivedAt = sample.receivedAt;
    }

    observe(r: Register, sample: ReadDiagnostic, now: number) {
        if (!this.active(now) || !this.watch.some((e) => e.address === r.address && e.direction === r.direction)
            || now - (this.loggedAt.get(r.name) ?? -Infinity) < 60_000) return;
        this.logSample('Diagnostic watch sample', r, sample, true);
        this.loggedAt.set(r.name, now);
    }

    complete(job: Job, sample: ReadDiagnostic | undefined, now: number) {
        if (job.kind === 'status') {
            // No new reply means the connection changed; the next round reads it again.
            if (sample && Date.parse(sample.receivedAt) >= job.started) this.completeStatus(job.register, sample, now);
            return;
        }
        if (!this.active(now)) return;
        // A reconnect can cancel a request without recording a new reply. Never reuse an old one.
        if (!sample || Date.parse(sample.receivedAt) < job.started) {
            this.log(`Diagnostic ${job.kind} NIBE=${job.register.address}: no new reply (connection changed)`);
            if (job.kind === 'hunt') this.finishHunt();
            return;
        }
        if (job.kind === 'hunt') return this.completeHunt(job.register, sample);
        if (job.kind === 'sweep') {
            this.logSample(`Diagnostic sweep ${job.pass}/2`, job.register, sample);
            this.completed++;
            if (this.completed === this.registers.length * 2)
                this.log('Diagnostic sweeps complete; watched registers continue until the two-hour limit.');
        }
    }

    private completeHunt(r: Register, sample: ReadDiagnostic) {
        const hunt = this.hunt!;
        this.huntRead++;
        const raw = sample.error ? undefined : combineRaw(sample.words, r.size);
        const decoded = raw === undefined ? undefined : toNumericValue(r, raw);
        if (typeof decoded !== 'number' || !Number.isFinite(decoded)) this.huntErrors++;
        else if ((decoded >= hunt.min && decoded <= hunt.max) || (raw! >= hunt.min && raw! <= hunt.max)) {
            this.huntHits.push({address: r.address, raw: raw!, value: decoded});
            const watched = this.huntHits.length <= hunt.maxWatch;
            if (watched) this.watch.push(r);
            this.logSample(`Diagnostic hunt hit${watched ? ', now watched' : ''}`, r, sample);
        }
        this.finishHunt();
    }

    // Keyed on the cursor, not on replies: a reconnect can cancel a hunt read without one.
    private finishHunt() {
        if (this.huntCursor < this.hunt!.registers.length || this.huntDone) return;
        this.huntDone = true;
        this.log(`Diagnostic hunt complete: ${this.huntRead} read, ${this.huntErrors} without a value, `
            + `${this.huntHits.length} hit(s): ${JSON.stringify(this.huntHits)}`);
    }

    /** `changesOnly`: a value, or an error, like the one before is counted but not logged. */
    private logSample(label: string, r: Register, sample: ReadDiagnostic, changesOnly = false) {
        const raw = sample.error ? undefined : combineRaw(sample.words, r.size);
        const decoded = raw === undefined ? undefined : toNumericValue(r, raw);
        const value = typeof decoded === 'number' && Number.isFinite(decoded) ? decoded : undefined;
        const key = r.direction + ':' + r.address;
        const entry = this.summary.get(key) ?? {address: r.address, name: r.name,
            samples: 0, errors: 0, decreases: 0};
        entry.samples++;
        if (value === undefined) {
            entry.errors++;
            entry.lastError = (sample.error ?? 'unavailable').slice(0, 200);
        } else {
            const point = {at: sample.receivedAt, words: sample.words.slice(0, 2), value};
            if (entry.last && value < entry.last.value) entry.decreases++;
            entry.first ??= point;
            entry.last = point;
            entry.min = Math.min(entry.min ?? value, value);
            entry.max = Math.max(entry.max ?? value, value);
        }
        this.summary.set(key, entry);
        const prev = this.previous.get(r.name), said = value === undefined ? sample.error ?? 'unavailable' : String(value);
        const same = this.said.get(r.name) === said;
        this.said.set(r.name, said);
        if (!(changesOnly && same)) this.log(`${label} NIBE=${r.address} ${r.name}: ${formatReadDiagnostic(sample)} `
            + `raw=${raw ?? 'missing'} decoded=${value ?? 'unavailable'}`
            + (prev && value !== undefined ? ` delta=${value - prev.value} since=${prev.receivedAt}` : ''));
        if (value !== undefined) this.previous.set(r.name, {value, receivedAt: sample.receivedAt});
    }
}
