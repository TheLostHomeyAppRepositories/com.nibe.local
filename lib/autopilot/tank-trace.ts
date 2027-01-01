// Read-only tank and meter observations for the trial receiver.
import {devSyslogActive, publishHotwater} from '../dev-syslog';

/** One poll of the tank probes, for the `hw.probes` syslog topic. */
export interface TankProbe {at: number; bt6: number | null; bt7: number | null; charging: boolean | null}

// Review the faster research stream on 2027-01-28. Keep it only if it resolves
// inlet events missed at minute cadence without delaying the Homey gateway.
export const TRACE_METERS_SETTING = 'hotwaterTraceMeters';
export interface MeterBinding {house: string; inlet?: string; revision: number}
export interface MeterReading {
    litres?: number; flow?: number; sensorC?: number;
    countAt?: number; flowAt?: number; temperatureAt?: number;
}
export interface MeterReadings {
    revision?: number; house?: MeterReading; inlet?: MeterReading; status?: 'invalid';
}

/** Trial-only. Never assign roles from device order or silently reuse a device twice. */
export function meterBinding(raw: unknown): MeterBinding | undefined {
    const b = raw as Partial<MeterBinding> | null;
    if (!b || typeof b.house !== 'string' || !b.house.trim() || !Number.isSafeInteger(b.revision) || b.revision! < 1) return;
    if (b.inlet !== undefined && (typeof b.inlet !== 'string' || !b.inlet.trim() || b.inlet.trim() === b.house.trim())) return;
    return {house: b.house.trim(), inlet: b.inlet?.trim(), revision: b.revision!};
}

/** Separate failures and validate the returned identity, even after a gateway reconnect. */
export async function readBoundMeters(binding: MeterBinding, get: (id: string) => Promise<any>): Promise<MeterReadings> {
    const read = async (id: string) => {
        const device = await get(id).catch(() => undefined);
        return device?.id === id ? meterReading(device) : undefined;
    };
    const [house, inlet] = await Promise.all([read(binding.house), binding.inlet ? read(binding.inlet) : undefined]);
    return {revision: binding.revision, house, inlet};
}

/** A capability timestamp may indicate last change. Keep it separate from receipt time. */
export function meterReading(device: any): MeterReading | undefined {
    if (!device?.available) return;
    const read = (key: string, units: string[]) => {
        const c = device.capabilitiesObj?.[key];
        const unit = c?.units?.en ?? c?.units;
        if (!units.includes(unit) || !Number.isFinite(c?.value)) return;
        const time = c.lastUpdated == null ? NaN : new Date(c.lastUpdated).getTime();
        return {value: c.value as number, unit, at: Number.isFinite(time) ? time : undefined};
    };
    const counter = read('meter_water', ['m³', 'm3', 'L', 'l']);
    const flow = read('measure_water_flow', ['L/min', 'l/min']);
    const temp = read('measure_temperature', ['°C', 'C']);
    if (!counter || counter.value < 0) return;
    const litres = counter.value * (counter.unit.startsWith('m') ? 1000 : 1);
    return {litres, countAt: counter.at, flow: flow?.value, flowAt: flow?.at,
        sensorC: temp?.value, temperatureAt: temp?.at};
}

export const TRACE_EVERY_MS = 60_000;
export interface TraceHooks {
    /** The pump's values as last polled, already scaled; undefined where not read. */
    pump(): Record<string, number | undefined>;
    water(): Promise<MeterReadings | undefined>;
    fast?(): boolean;
    log(...args: any[]): void;
    now(): number;
    setInterval(fn: () => void, ms: number): any;
    clearInterval(timer: any): void;
}

/** One line, the numbers rounded to what the sensors resolve. Pure. */
export function traceLine(at: number, pump: Record<string, number | undefined>,
    water: {litres?: number; flow?: number} | undefined): Record<string, number | string> {
    const line: Record<string, number | string> = {t: new Date(at).toISOString()};
    for (const [key, value] of Object.entries(pump))
        if (typeof value === 'number' && Number.isFinite(value)) line[key] = Math.round(value * 100) / 100;
    if (water?.litres !== undefined && Number.isFinite(water.litres)) line.water = Math.round(water.litres * 10) / 10;
    if (water?.flow !== undefined && Number.isFinite(water.flow)) line.flow = Math.round(water.flow * 100) / 100;
    return line;
}

export class TankTrace {
    /** The raw probes and the tank they belong to. Syslog only; nothing reads them back. */
    probes(p: TankProbe, config: () => {litres: number | null; inletC: number}) {
        try {
            const {litres, inletC} = config();
            publishHotwater('probes', {...p, tank: {litres, inletC}});
        } catch {
            publishHotwater('probes', p);
        }
    }

    private timer: any;
    private busy = false;
    private failed = false;
    private nextMinute = 0;

    constructor(private readonly hooks: TraceHooks) {}

    start() {
        if (this.timer) return;
        this.nextMinute = this.hooks.now() + TRACE_EVERY_MS;
        this.timer = this.hooks.setInterval(() => { this.tick().catch(() => undefined); }, 10_000);
    }

    stop() {
        if (this.timer) this.hooks.clearInterval(this.timer);
        this.timer = undefined;
    }

    async tick() {
        if (this.busy || !devSyslogActive()) return;
        const at = this.hooks.now();
        const keep = at >= this.nextMinute;
        if (!keep && !this.hooks.fast?.()) return;
        this.busy = true;
        try {
            const pump = this.hooks.pump();
            const water = await this.hooks.water().catch(() => undefined);
            const line = traceLine(at, pump, water?.house);
            publishHotwater('tank', {...line, receivedAt: this.hooks.now(), meters: water ?? null});
            if (!keep) return;
            this.nextMinute += (1 + Math.floor((at - this.nextMinute) / TRACE_EVERY_MS)) * TRACE_EVERY_MS;
            this.failed = false;
        } catch (error: any) {
            // Told once per run of failures, not every minute.
            if (!this.failed) this.hooks.log('Tank trace: sample failed:', error?.message ?? error);
            this.failed = true;
        } finally {
            this.busy = false;
        }
    }
}
