/** Homey sensor selection and read-only discovery. No pump writes happen here. */
import {collator} from './intl';
import {Priority, gatewayFor} from './gateway';

export interface SensorRef { deviceId: string; capabilityId: string }
export interface IndoorConfig {
    sensors: SensorRef[];
    /** Active supplies room control. In read mode Autopilot uses Homey directly,
     *  but the pump can still require a BT50 display update to avoid alarm 153. */
    state: 'pending' | 'active' | 'read';
}
export interface SensorReading extends SensorRef {
    name: string; room: string; zoneId: string; type: string; app: string;
    value: number | null; updatedAt: number | null; available: boolean;
}
export function cleanIndoorConfig(raw: any): IndoorConfig {
    if (!Array.isArray(raw?.sensors) || !raw.sensors.length || raw.sensors.length > 30)
        throw new Error('Choose between 1 and 30 temperature sensors.');
    const sensors: SensorRef[] = [];
    for (const item of raw.sensors) {
        if (typeof item?.deviceId !== 'string' || !item.deviceId
            || typeof item.capabilityId !== 'string'
            || !/^measure_temperature(?:\.[\w-]+)?$/.test(item.capabilityId))
            throw new Error('Invalid temperature sensor.');
        if (sensors.some(s => s.deviceId === item.deviceId && s.capabilityId === item.capabilityId))
            throw new Error('A sensor can only be selected once.');
        sensors.push({deviceId: item.deviceId, capabilityId: item.capabilityId});
    }
    // Only a device-owned activation can promote a pending selection to active.
    return {sensors, state: 'pending'};
}

export function managesIndoor(config?: IndoorConfig | null): boolean {
    return config?.state === 'active' || config?.state === 'read';
}

/** Select the Homey average for Autopilot without activating room control. */
export function readOnlyIndoorConfig(raw: any): IndoorConfig {
    return {...cleanIndoorConfig(raw), state: 'read'};
}
export function averageSensors(config: IndoorConfig, readings: SensorReading[]): number {
    const values = config.sensors.map(ref => {
        const s = readings.find(r => r.deviceId === ref.deviceId && r.capabilityId === ref.capabilityId);
        if (!s || !s.available || typeof s.value !== 'number' || !Number.isFinite(s.value)
            || s.value < 5 || s.value > 40)
            throw new Error('A selected room sensor is missing, unavailable or outside 5–40 °C.');
        // A capability timestamp can mean last value change, not last device contact.
        // The pump refresh cadence must not depend on source timestamp age.
        return s.value;
    });
    if (!values.length) throw new Error('Choose at least one sensor.');
    return Math.round(values.reduce((sum, n) => sum + n, 0) / values.length * 10) / 10;
}

export function sensorInventory(devices: Record<string, any>, zones: Record<string, any>, language = 'en'): SensorReading[] {
    const byName = collator(language);
    const order: string[] = [];
    const paths = new Map<string, string>();
    const walk = (parent: string | null, path: string, seen: Set<string>) => {
        Object.values(zones).filter((z: any) => (z.parent ?? null) === parent)
            .sort((a: any, b: any) => (a.sortIndex ?? Infinity) - (b.sortIndex ?? Infinity)
                || byName.compare(String(a.name), String(b.name)))
            .forEach((z: any) => {
                if (seen.has(z.id)) return;
                seen.add(z.id);
                const full = path ? `${path} / ${z.name}` : z.name;
                order.push(z.id); paths.set(z.id, full); walk(z.id, full, seen);
            });
    };
    walk(null, '', new Set());
    const readings: SensorReading[] = [];
    for (const d of Object.values(devices)) {
        if (String(d.driverId).includes('com.nibe.local')) continue;
        for (const [id, cap] of Object.entries(d.capabilitiesObj ?? {}) as [string, any][]) {
            if (!/^measure_temperature(?:\.[\w-]+)?$/.test(id)) continue;
            const units = typeof cap.units === 'object' ? cap.units.en : cap.units;
            // Standard capability values are Celsius; reject explicitly different units.
            if (units && units !== '°C' && units !== 'C') continue;
            const stamp = cap.lastUpdated ? new Date(cap.lastUpdated).getTime() : NaN;
            readings.push({deviceId: d.id, capabilityId: id, name: String(d.name),
                room: paths.get(d.zone) ?? '', zoneId: d.zone ?? '', type: d.class ?? '',
                app: d.driverId?.split(':')[2] ?? d.driverId ?? '',
                value: typeof cap.value === 'number' && Number.isFinite(cap.value) ? cap.value : null,
                updatedAt: Number.isFinite(stamp) ? stamp : null, available: d.available === true});
        }
    }
    return readings.sort((a, b) => {
        const rank = (id: string) => order.includes(id) ? order.indexOf(id) : order.length;
        return rank(a.zoneId) - rank(b.zoneId) || byName.compare(a.name, b.name)
            || a.capabilityId.localeCompare(b.capabilityId);
    });
}

/** The Homey API, through the app's Gateway (lib/gateway.ts): one client, every call counted and
 *  paced. Kept under this name while the features move to the Gateway's resources. */
export async function withApi<T>(homey: any, use: (api: any) => Promise<T>, priority?: Priority): Promise<T> {
    return gatewayFor(homey).call(use, priority);
}

export async function indoorInventory(homey: any): Promise<SensorReading[]> {
    return withApi(homey, async (api) => {
        const [devices, zones] = await Promise.all([
            api.devices.getDevices({$cache: false, $timeout: 10000}), api.zones.getZones({$cache: false, $timeout: 10000})
        ]);
        return sensorInventory(devices, zones, homey.i18n.getLanguage());
    });
}

/** Whether this Homey has App Permissions, where the owner picks the devices an app can read. Pure. */
export function hasAppPermissions(homeyVersion: unknown): boolean {
    const [major, minor, patch] = String(homeyVersion ?? '').split(/[.-]/).map(Number);
    return major > 13 || (major === 13 && (minor > 7 || (minor === 7 && patch >= 1)));
}

/** The feed's 30 s read: only the selected devices. Every device and zone on the Homey each
 *  cycle timed out after 10 s often enough to interrupt the feed several times a day. */
/** A sensor device read within this long is shared: the indoor read,
 *  the BT50 feed and the outdoor sensor each read on their own timer, and a device that two of
 *  them use was fetched twice. */
export const READING_MAX_AGE_MS = 25_000;

interface Read {at: number; device: any | null; refused?: boolean; ask?: Promise<any | null>}
const reads = new Map<string, Read>();

export async function selectedReadings(homey: any, sensors: SensorRef[], now = Date.now()): Promise<SensorReading[]> {
    const ids = [...new Set(sensors.map(s => s.deviceId))];
    // A deleted device, or one the owner gives the app no access to, is left out, so averageSensors()
    // reports it as missing.
    const devices = await Promise.all(ids.map((id) => readDevice(homey, id, now)));
    // Only devices still picked by someone are kept.
    if (reads.size > 50) for (const [id, r] of reads) if (now - r.at > 10 * READING_MAX_AGE_MS) reads.delete(id);
    return sensorInventory(Object.fromEntries(devices.filter(d => d).map(d => [d.id, d])), {});
}

function readDevice(homey: any, id: string, now: number): Promise<any | null> {
    const kept = reads.get(id);
    if (kept && !kept.ask && now - kept.at < READING_MAX_AGE_MS) return Promise.resolve(kept.device);
    if (kept?.ask) return kept.ask;
    const entry: Read = kept ?? {at: -Infinity, device: null};
    entry.ask = withApi(homey, (api) => api.devices.getDevice({id, $cache: false, $timeout: 10000}))
        .then((device: any) => ({device, refused: false}), (error: any) => (error?.statusCode === 404 || error?.statusCode === 403
            ? {device: null, refused: error.statusCode === 403} : Promise.reject(error)))
        .then(({device, refused}) => { entry.device = device; entry.refused = refused; entry.at = Date.now(); return device; })
        .finally(() => { entry.ask = undefined; });
    reads.set(id, entry);
    return entry.ask;
}

/** Those of these devices the owner keeps from the app (App Permissions). Homey's device list leaves them
 *  out like deleted ones; asked for one by one it refuses them. Another failure says nothing new. */
export async function refusedDevices(homey: any, ids: string[], now = Date.now()): Promise<string[]> {
    const unique = [...new Set(ids)];
    await Promise.all(unique.map((id) => readDevice(homey, id, now).catch(() => undefined)));
    return unique.filter((id) => reads.get(id)?.refused);
}

/** Whether the owner keeps any of these devices from the app. Undefined when Homey did not answer for one
 *  of them and none is known to be refused: then nothing is known either way. */
export async function anyRefused(homey: any, ids: string[]): Promise<boolean | undefined> {
    if ((await refusedDevices(homey, ids)).length) return true;
    return ids.every((id) => Number.isFinite(reads.get(id)?.at)) ? false : undefined;
}

/** Setup's sensors to choose from, and the chosen ones the owner keeps from the app. */
export async function indoorChoices(homey: any, chosen: SensorRef[]): Promise<(SensorReading | {deviceId: string; refused: true})[]> {
    const [list, refused] = await Promise.all([indoorInventory(homey), refusedDevices(homey, chosen.map((ref) => ref.deviceId))]);
    return [...list, ...refused.map((deviceId) => ({deviceId, refused: true as const}))];
}

/** Tests only: forget every kept read. */
export function forgetReadings() { reads.clear(); }
