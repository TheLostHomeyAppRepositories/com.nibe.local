import type Homey from 'homey';
import type {Role} from './roles';
import {withApi} from './indoor-sensors';
import {PRIORITY} from './gateway';

export interface Announcement {
    // Stable across copy edits and patch releases; replace when announcing a new feature release.
    id: string;
    snippets: {
        // Only on a snippet added after its announcement shipped (a patch release). It is handled
        // on its own, so an owner who already got the announcement still gets this snippet, once.
        id?: string;
        driverIds?: string[];
        roles?: Role[];
        text: {en: string; [language: string]: string};
    }[];
}

// Opt in deliberately at release time. Keep only the latest announcement, never a backlog.
export const CURRENT_ANNOUNCEMENT: Announcement | null = {
    id: '1.9.0-autopilot',
    snippets: [{
        driverIds: ['nibe_s'],
        roles: ['heating', 'hotwater'],
        text: {
            en: 'Autopilot (beta) can now plan your heating and hot water around electricity prices. To turn it on, run Repair on your Nibe Heating or Nibe Hot Water device and choose Autopilot under Smart mode.',
            sv: 'Autopilot (beta) kan nu planera värmen och varmvattnet efter elpriset. Slå på det genom att köra Reparera på din enhet Nibe Värme eller Nibe Varmvatten och välja Autopilot under Smart läge.',
            de: 'Autopilot (Beta) kann jetzt Heizung und Warmwasser nach dem Strompreis planen. Führe dazu Reparieren an deinem Gerät Nibe Heizung oder Nibe Warmwasser aus und wähle unter Smart-Modus Autopilot.',
            nl: 'Autopilot (beta) kan nu je verwarming en warm water rond de stroomprijs plannen. Voer Repareren uit op je apparaat Nibe Verwarming of Nibe Warm water en kies Autopilot onder Slimme modus.',
            no: 'Autopilot (beta) kan nå planlegge oppvarming og varmtvann etter strømprisen. Kjør Reparer på enheten Nibe Oppvarming eller Nibe Varmtvann, og velg Autopilot under Smartmodus.',
            da: 'Autopilot (beta) kan nu planlægge varme og varmt vand efter elprisen. Kør Reparer på din enhed Nibe Varme eller Nibe Varmt vand, og vælg Autopilot under Smart tilstand.'
        }
    }]
};
export const ANNOUNCEMENT_SETTING = 'releaseAnnouncementsHandled';

type Device = {driverId: string; role: string};
type Services = {
    settings: {get(key: string): unknown; set(key: string, value: string[]): void};
    notifications: {createNotification(options: {excerpt: string}): Promise<void>};
};

export async function deliverAnnouncement(
    services: Services, announcement: Announcement | null, devices: Device[], language: string
): Promise<void> {
    if (!announcement) return;
    const stored = services.settings.get(ANNOUNCEMENT_SETTING);
    const handled = Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
    const pending = announcement.snippets.filter(snippet => !handled.includes(snippet.id ?? announcement.id));
    if (!pending.length) return;
    const excerpts = pending.filter(snippet => devices.some(device =>
        (!snippet.driverIds || snippet.driverIds.includes(device.driverId))
        && (!snippet.roles || snippet.roles.includes(device.role as Role))
    )).map(snippet => snippet.text[language] || snippet.text.en);
    if (excerpts.length) {
        // Record only after delivery succeeds, so a failure can retry on the next app start.
        await services.notifications.createNotification({excerpt: excerpts.join('\n\n')});
    }
    // No paired/relevant devices: consume silently, including fresh installs. Pairing later
    // should not turn old release news into a delayed notification.
    const ids = [announcement.id, ...pending.flatMap(snippet => (snippet.id ? [snippet.id] : []))];
    services.settings.set(ANNOUNCEMENT_SETTING, [...new Set([...handled, ...ids])]);
}

const DRIVER_WAIT_MS = 1000;
const DRIVER_TRIES = 60;

/** The app's own paired devices, from the SDK: Homey's device list leaves them out where the owner has
 *  limited the app's devices. Waits for every driver, since a list that is short would count as a fresh
 *  install and use the announcement up; if one never starts, the next app start tries again. */
export async function pairedDevices(homey: any): Promise<Device[]> {
    await homey.ready();
    const ids: string[] = (homey.manifest.drivers ?? []).map((driver: any) => driver.id);
    const devices: Device[] = [];
    for (const driverId of ids) {
        for (let tries = 0; !homey.drivers.getDrivers()[driverId]; tries++) {
            if (tries >= DRIVER_TRIES) throw new Error(`Driver ${driverId} did not start`);
            await new Promise<void>((resolve) => homey.setTimeout(resolve, DRIVER_WAIT_MS));
        }
        const driver = homey.drivers.getDrivers()[driverId];
        await driver.ready();
        for (const device of driver.getDevices()) devices.push({driverId, role: device.getData()?.role ?? 'main'});
    }
    return devices;
}

export async function announceRelease(
    homey: Homey.App['homey'], announcement: Announcement | null = CURRENT_ANNOUNCEMENT,
    inventory = pairedDevices
): Promise<void> {
    if (!announcement) return;
    await deliverAnnouncement(homey, announcement, await inventory(homey), homey.i18n.getLanguage());
}
