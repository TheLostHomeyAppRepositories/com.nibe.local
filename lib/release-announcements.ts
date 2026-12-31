import type Homey from 'homey';
import type {Role} from './roles';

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
    id: '1.6.4-power-limit',
    snippets: [{
        driverIds: ['nibe_s'],
        roles: ['main'],
        text: {
            en: 'You can now limit how much power your heat pump uses, for example when electricity is expensive. Run Repair on your Nibe Main device and select Power limit, then set it from Flows.',
            sv: 'Nu kan du begränsa hur mycket effekt värmepumpen använder, till exempel när elen är dyr. Kör Reparera på din Nibe Main-enhet och välj Effektbegränsning. Ställ sedan in den från Flöden.',
            de: 'Du kannst jetzt begrenzen, wie viel Leistung deine Wärmepumpe aufnimmt, zum Beispiel wenn Strom teuer ist. Führe Reparieren auf deinem Nibe-Main-Gerät aus und wähle Leistungsbegrenzung. Danach stellst du sie über Flows ein.',
            nl: 'Je kunt nu begrenzen hoeveel vermogen je warmtepomp gebruikt, bijvoorbeeld als stroom duur is. Voer Repareren uit op je Nibe Main-apparaat en kies Vermogensbegrenzing. Daarna stel je die in via Flows.',
            no: 'Nå kan du begrense hvor mye effekt varmepumpen bruker, for eksempel når strømmen er dyr. Kjør Reparer på Nibe Main-enheten din og velg Effektbegrensning. Deretter stiller du den inn fra Flows.',
            da: 'Nu kan du begrænse, hvor meget effekt varmepumpen bruger, for eksempel når strømmen er dyr. Kør Reparer på din Nibe Main-enhed, og vælg Effektbegrænsning. Derefter indstiller du den fra Flows.'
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

export function announcementDevices(devices: Record<string, any>, appId: string): Device[] {
    const owner = `homey:app:${appId}`;
    // driverId is the full `homey:app:<app>:<driver>` on current Homey. Never touch driverUri:
    // homey-api keeps it only as a getter that returns undefined and logs a deprecation warning
    // per call — one per device on the whole Homey, which buried every startup log.
    return Object.values(devices).flatMap(device => {
        const fullId = String(device.driverId ?? '');
        const driverId = fullId.startsWith(`${owner}:`) ? fullId.slice(owner.length + 1) : null;
        return driverId ? [{driverId, role: device.data?.role ?? 'main'}] : [];
    });
}

async function pairedDevices(homey: Homey.App['homey']): Promise<Record<string, any>> {
    const {HomeyAPI} = require('homey-api');
    const api = await HomeyAPI.createAppAPI({homey});
    return api.devices.getDevices({$cache: false, $timeout: 10000});
}

export async function announceRelease(
    homey: Homey.App['homey'], announcement: Announcement | null = CURRENT_ANNOUNCEMENT,
    inventory = pairedDevices
): Promise<void> {
    if (!announcement) return;
    // App onInit precedes driver/device creation. Read Homey's persisted inventory instead
    // of the SDK's still-empty in-process driver list. No pump connection is required.
    const devices = announcementDevices(await inventory(homey), homey.manifest.id);
    await deliverAnnouncement(homey, announcement, devices, homey.i18n.getLanguage());
}
