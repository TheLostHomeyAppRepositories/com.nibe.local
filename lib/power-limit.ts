// External power limitation: the highest power the heat pump may use, set from Homey.
//
// The setting lives in the pump and is never copied: what the pump holds is what Homey shows, also
// after a restart or a change made by another controller. Starting the app only reads.
//
// This class knows nothing about Homey or Modbus; the Main device hands it both. The registers are
// described where the model declares them (`powerLimit` in lib/profile.ts).

// Why the limit cannot be used now. `not_offered` is a pump without the function, `not_used` one
// where it is not selected yet, `other_function` one whose AUX from Modbus input does something else.
export type PowerLimitReason = 'not_offered' | 'not_used' | 'other_function';
// `watts` is undefined while the pump will not give the limit: it answers only on a connection
// opened after the function was selected.
export type PowerLimitState = {setUp: false; reason: PowerLimitReason; code?: number}
    | {setUp: true; on: boolean; watts?: number};

export class PowerLimitError extends Error {
    constructor(readonly reason: PowerLimitReason) { super(`Power limit: ${reason}`); }
}

export interface PowerLimitAccess {
    // The decoded value, or undefined when the pump gave none.
    read(setting: 'function' | 'active' | 'limit'): Promise<any>;
    // Resolves once the pump has confirmed the value.
    write(setting: 'function' | 'active', value: number | boolean): Promise<void>;
    // Resolves when the new connection has data.
    reconnect(): Promise<void>;
    record(state: {on: boolean; watts?: number}): void;
    log(message: string): void;
}

// A limit in use is read once a minute. Otherwise all there is to notice is that someone selected
// the function on the pump itself.
const IN_USE_MS = 60_000;
const NOT_IN_USE_MS = 10 * 60_000;
// How long a change the app asked for still counts as its own.
const OWN_CHANGE_MS = 2 * 60_000;

export function kilowatts(watts: number | undefined): string {
    return watts === undefined ? 'unknown' : `${Math.round(watts / 100) / 10} kW`;
}

export class PowerLimit {
    private state?: PowerLimitState;
    private due = -Infinity;
    private asked = new Map<'active' | 'limit', {value: unknown; at: number}>();
    // One new connection per time the function is found selected, so a pump that never gives the
    // limit is not reconnected over and over.
    private reconnected = false;
    private tail: Promise<unknown> = Promise.resolve();

    constructor(private readonly access: PowerLimitAccess, private readonly selected: number,
                private readonly now: () => number) {}

    get current(): PowerLimitState | undefined { return this.state; }

    // A new connection may answer differently from the last one.
    connected() { this.due = -Infinity; }

    // Called after every poll.
    async poll(): Promise<void> {
        const now = this.now();
        if (now < this.due) return;
        this.due = now + IN_USE_MS;
        const state = await this.refresh();
        // A new connection opened meanwhile has already asked for a fresh reading.
        if (!state?.setUp && this.due === now + IN_USE_MS) this.due = now + NOT_IN_USE_MS;
    }

    // The app is about to write this value, so finding it in the pump is no outside change.
    requested(setting: 'active' | 'limit', value: unknown) {
        this.asked.set(setting, {value, at: this.now()});
    }

    refresh(): Promise<PowerLimitState | undefined> {
        return this.alone(async () => {
            const next = await this.readState();
            if (!next) return this.state;
            this.publish(next);
            if (!next.setUp) this.reconnected = false;
            else if (next.watts === undefined && !this.reconnected) {
                this.reconnected = true;
                await this.access.reconnect();
            }
            return next;
        });
    }

    // What Repair shows. A pump that gives no answer to the function register lacks it.
    async status(): Promise<PowerLimitState> {
        return await this.refresh() ?? {setUp: false, reason: 'not_offered'};
    }

    // Select or release the function on the pump. Releasing always switches the limit off first,
    // and selecting never starts one: a switch left on from earlier would apply at once.
    setUp(on: boolean): Promise<PowerLimitState> {
        return this.alone(async () => {
            const code = await this.access.read('function');
            if (typeof code !== 'number') throw new PowerLimitError('not_offered');
            if (code !== this.selected && code !== 0) {
                if (on) throw new PowerLimitError('other_function');
                return this.publish({setUp: false, reason: 'other_function', code});
            }
            if (on) {
                if (code !== this.selected) await this.select();
            } else if (code === this.selected) {
                this.requested('active', false);
                if (await this.access.read('active') !== false) await this.access.write('active', false);
                await this.access.write('function', 0);
                this.access.log('Power limit: no longer set from Homey. The limit is off.');
            }
            const next = await this.readState();
            if (!next) throw new Error('No answer from the heat pump');
            return this.publish(next);
        });
    }

    private async select() {
        if (await this.access.read('active') === true) await this.access.write('active', false);
        try {
            await this.access.write('function', this.selected);
        } catch (error) {
            // Software without the function keeps the old value. Without an answer, nothing is known.
            const code = await this.access.read('function');
            if (typeof code !== 'number') throw error;
            if (code !== this.selected) throw new PowerLimitError('not_offered');
        }
        this.reconnected = true;
        await this.access.reconnect();
        if (typeof await this.access.read('limit') !== 'number') {
            await this.access.write('function', 0);
            throw new PowerLimitError('not_offered');
        }
        this.access.log('Power limit: now set from Homey.');
    }

    // Undefined when a reply is missing that an earlier read did give: a lost reply is no change.
    private async readState(): Promise<PowerLimitState | undefined> {
        let code = await this.access.read('function');
        // The first answer decides what the log and Repair say, so one lost reply is asked again.
        if (typeof code !== 'number' && !this.state) code = await this.access.read('function');
        if (typeof code !== 'number')
            return this.state ? undefined : {setUp: false, reason: 'not_offered'};
        if (code !== this.selected)
            return {setUp: false, reason: code === 0 ? 'not_used' : 'other_function', code};
        const on = await this.access.read('active');
        const watts = await this.access.read('limit');
        if (typeof on !== 'boolean') return undefined;
        const before = this.state?.setUp ? this.state.watts : undefined;
        return {setUp: true, on, watts: typeof watts === 'number' ? watts : before};
    }

    private publish(next: PowerLimitState): PowerLimitState {
        const before = this.state;
        this.state = next;
        if (next.setUp) {
            if (!before?.setUp)
                this.access.log(`Power limit: ${next.on ? 'on' : 'off'}, limit ${kilowatts(next.watts)}.`);
            else {
                if (before.watts === undefined && next.watts !== undefined)
                    this.access.log(`Power limit: the limit is ${kilowatts(next.watts)}.`);
                else if (before.watts !== next.watts)
                    this.access.log(`Power limit: changed from ${kilowatts(before.watts)} to `
                        + `${kilowatts(next.watts)}${this.source('limit', next.watts)}.`);
                if (before.on !== next.on)
                    this.access.log(`Power limit: turned ${next.on ? 'on' : 'off'} at `
                        + `${kilowatts(next.watts)}${this.source('active', next.on)}.`);
            }
            this.access.record(next);
        } else if (before?.setUp !== false || before.reason !== next.reason || before.code !== next.code) {
            this.access.log(next.reason === 'not_offered' ? 'Power limit: this heat pump does not offer it.'
                : next.reason === 'not_used' ? 'Power limit: not set up. AUX from Modbus is not used.'
                    : `Power limit: not available. AUX from Modbus is used for function ${next.code}.`);
            if (before?.setUp) this.access.record({on: false}); // no longer in force
        }
        return next;
    }

    private source(setting: 'active' | 'limit', value: unknown): string {
        const asked = this.asked.get(setting);
        return asked && asked.value === value && this.now() - asked.at < OWN_CHANGE_MS
            ? ' from Homey' : ', not from Homey';
    }

    // Reads and changes take turns, so a reading never lands in the middle of a change.
    private alone<T>(work: () => Promise<T>): Promise<T> {
        const job = this.tail.then(work, work);
        this.tail = job.catch(() => undefined);
        return job;
    }
}
