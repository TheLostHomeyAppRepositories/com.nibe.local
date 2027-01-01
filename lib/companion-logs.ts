import {Point, SensorSeries} from './companion-insights';
import {SensorRef} from './indoor-sensors';

const DAY_MS = 86_400_000;

/** Use a consistent resolution throughout the current month. Analysis can zoom in further. */
export function insightsResolution(age: number, view: 'month' | 'analysis'): string {
    if (view === 'analysis' && age <= 7 * DAY_MS) return age <= DAY_MS ? 'last24Hours' : 'last7Days';
    return age <= 31 * DAY_MS ? 'last31Days' : age <= 90 * DAY_MS ? 'last3Months' : age <= 182 * DAY_MS ? 'last6Months' : 'last2Years';
}

/** Homey can return gaps as null. They must never win the month as a reading of 0 °C. */
export async function insightsPoints(api: any, resolution: string, deviceId?: string, capabilityId?: string): Promise<Point[]> {
    if (!deviceId || !capabilityId) return [];
    const uri = `homey:device:${deviceId}`;
    const log = await api.insights.getLogEntries({uri, id: `${uri}:${capabilityId}`, resolution, $timeout: 20_000}).catch(() => undefined);
    return ((log?.values ?? []) as Array<{t: string; v: unknown}>)
        .filter(({v}) => v != null)
        .map(({t, v}) => ({t: Date.parse(t), v: Number(v)}))
        .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v));
}

/** Monthly findings and Analysis use the same room names and temperature logs. The Gateway
 *  shares in-flight reads and stores the logs until Homey has another point. */
export async function readRoomSeries(api: any, resolution: string, refs: SensorRef[], devices: Record<string, any>): Promise<SensorSeries[]> {
    if (!refs.length) return [];
    const zones = await api.zones.getZones({$cache: false, $timeout: 10_000}).catch(() => ({}));
    const roomOf = (id: string) => String(zones?.[devices?.[id]?.zone]?.name ?? '');
    const sensors: SensorSeries[] = [];
    for (const ref of refs) {
        const device = String(devices?.[ref.deviceId]?.name ?? 'Sensor'), room = roomOf(ref.deviceId);
        const shared = refs.filter((r) => roomOf(r.deviceId) === room).length > 1;
        const name = room ? (shared ? `${room}, ${device}` : room) : device;
        sensors.push({name, points: await insightsPoints(api, resolution, ref.deviceId, ref.capabilityId)});
    }
    return sensors;
}
