import type {LocalizedText, ModelProfile} from './profile';
import {Dir, Register, encodeRegisterValue} from './registers';
import {Role, roleGroups} from './roles';

// Always use the model's definition for validation. A saved Flow or an old
// selection can carry an obsolete address, group, scale or access mode.
export function requestedRegister(profile: ModelProfile, role: Role, request: Register): Register {
    const register = profile.registerByName[request?.name];
    if (!register || register.direction !== Dir.Out || request.direction !== Dir.Out
        || ((register.noAction || register.internal) && !register.writeOnly && !register.flowOnly))
        throw new Error('This register is read-only');
    if (!roleGroups[role].includes(register.group) || (register.role && register.role !== role))
        throw new Error('This action is not available for this device');
    return register;
}

export type ReadSetting = (register: Register) => Promise<unknown>;

export async function checkRequirements(profile: ModelProfile, register: Register, value: unknown,
                                        read: ReadSetting, translate: (text: LocalizedText) => string) {
    if (profile.readOnly) throw new Error('This driver is currently read-only.');
    const room = profile.roomThermostat;
    if (room && (register.name === room.target || (register.name === room.enabled && value === true))) {
        const sensor = await read(profile.registerByName[room.sensor]);
        if (typeof sensor !== 'number' || !Number.isFinite(sensor) || sensor < 5 || sensor > 40)
            throw new Error('A working indoor sensor is required for room temperature control.');
        if (register.name === room.target && await read(profile.registerByName[room.enabled]) !== true)
            throw new Error('Room regulation is disabled. Adjust the heating curve instead.');
    }
    const requirement = profile.writeRequirements?.[register.name];
    if (requirement) {
        const observed = await read(profile.registerByName[requirement.register]);
        if (observed == null || !requirement.values.includes(Number(observed)))
            throw new Error(translate(requirement.message));
    }
}

interface SettingAccess {
    valid(): boolean;
    decode(register: Register, raw: number): unknown;
    write(register: Register, raw: number, valid: () => boolean): Promise<void>;
    read: ReadSetting;
    wait(ms: number): Promise<void>;
}

export type Receipt = {status: 'acknowledged'} | {status: 'confirmed'; value: unknown};
export type Failure = 'rejected' | 'superseded' | 'uncertain';

export class CommandError extends Error {
    // `refused` when the heat pump itself answered no, rather than the app stopping the change. The
    // Modbus response is kept as well: Autopilot distinguishes an answer from a missing acknowledgement.
    constructor(readonly status: Failure, message: string, readonly refused = false, readonly code?: number) {
        super(message);
        this.name = 'CommandError';
    }
}

export function asCommandError(error: unknown, fallback: Failure = 'rejected') {
    return error instanceof CommandError ? error :
        new CommandError(fallback, error instanceof Error ? error.message : String(error));
}

// Why a change did not go through, as a fixed word for analytics. Never the message or the value.
export function failureKind(error: unknown): 'refused' | 'not_sent' | 'not_confirmed' | 'superseded' {
    const {status, refused} = asCommandError(error);
    if (status === 'rejected') return refused ? 'refused' : 'not_sent';
    return status === 'uncertain' ? 'not_confirmed' : 'superseded';
}

export interface CommandContext {
    source: 'tile' | 'flow' | 'autopilot' | 'indoor-feed' | 'priority-reset' | 'setup';
    setting: string;
    address: number;
}

// Explicit requests keep FIFO order through confirmation. A conditional reset
// yields to a pending or newer request for the same physical setting. The
// switch and duration picker for 697 are different names for that one setting.
export class CommandQueue {
    private tail?: Promise<void>;
    private latest = new Map<number, object>();

    get busy() { return !!this.tail; }

    submit(work: (current: () => boolean) => Promise<void>, context?: CommandContext): Promise<void> {
        const address = context?.address;
        const reset = context?.source === 'priority-reset';
        if (reset && address !== undefined && this.latest.has(address))
            return Promise.reject(new CommandError('superseded', 'Another command owns this setting'));
        const ticket = {};
        if (address !== undefined) this.latest.set(address, ticket);
        const current = () => !reset || address === undefined || this.latest.get(address) === ticket;
        const run = async () => {
            if (!current()) throw new CommandError('superseded', 'Reset superseded by a newer request');
            await work(current);
        };
        const job = this.tail ? this.tail.then(run, run) : run();
        this.tail = job;
        const done = () => {
            if (this.tail === job) this.tail = undefined;
            if (address !== undefined && this.latest.get(address) === ticket) this.latest.delete(address);
        };
        job.then(done, done);
        return job;
    }
}

// A lost acknowledgement can mean the pump applied the change. Retry only
// the read, never the command. A write-only mailbox has no readback.
export async function writeAndConfirm(register: Register, value: unknown, access: SettingAccess,
                                      readbackIntervalMs = 100): Promise<Receipt> {
    let dispatched = false;
    try {
        const raw = encodeRegisterValue(register, value);
        const canonical = access.decode(register, raw);
        if (!access.valid()) throw new CommandError('superseded', 'Device configuration changed before write');
        dispatched = true;
        await access.write(register, raw, access.valid);
        if (!access.valid()) throw new CommandError('uncertain', 'Device configuration changed during write');
        if (register.writeOnly) return {status: 'acknowledged'};
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await access.wait(readbackIntervalMs);
            if (!access.valid()) throw new CommandError('uncertain', 'Device configuration changed during write');
            const actual = await access.read(register);
            if (!access.valid()) throw new CommandError('uncertain', 'Device configuration changed during write');
            if (actual === canonical) return {status: 'confirmed', value: canonical};
        }
        throw new CommandError('uncertain', 'The pump did not confirm the requested value');
    } catch (error) {
        throw asCommandError(error, dispatched ? 'uncertain' : 'rejected');
    }
}
