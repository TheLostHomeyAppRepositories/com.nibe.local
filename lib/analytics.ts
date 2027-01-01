import type {HomeFacts} from './autopilot/home-facts';
import {randomUUID} from 'crypto';
import {createInstance, Identify} from '@amplitude/analytics-node';
import {Http} from '@amplitude/analytics-node/lib/cjs/transports/http';

// Anonymous product analytics, off unless the user ticked the box during pairing.
//
// Everything analytics-related lives in this one file on purpose: it is the whole surface, so it
// is one file to read when asking "what does this app send?" and one file to delete if the answer
// should become "nothing". The call sites elsewhere are a single `track(...)` line each.
//
// State is module-level rather than carried on the app/device objects, mirroring `connections` in
// connection.ts. There is exactly one app instance per process, and it means `track()` needs no
// handle — which is what lets PumpConnection (shared per host, not a Homey device, no `homey`
// reference) report connection health without threading one through.

// Amplitude ingestion key — public by design; move to an env var when you set up environments.
//
// This key is SHARED with com.homevolt.local and any future Homey app: one Amplitude project
// serves all of them, and the `app` property below is what separates them again. That is the whole
// reason `app` exists. Do not mint a per-app key — Amplitude charts cannot span projects, so
// splitting the key would permanently foreclose every cross-app question.
const API_KEY = 'a43b0104bed25c3c0a277eda560bbe7b';

// The Amplitude project is in the EU, and an ingestion key is scoped to its project's region: the
// US endpoint rejects an EU key outright. This is NOT a default worth leaving alone — the SDK's is
// 'US' (api2.amplitude.com), which both breaks ingestion here and would ship EU heat-pump owners'
// data to a third country. Stated explicitly so the region is a decision, not an omission.
const SERVER_ZONE = 'EU';

export const CONSENT_SETTING = 'analytics_consent';
const DEVICE_ID_SETTING = 'analytics_device_id';

// The narrow slice of Homey this module needs. Declared structurally rather than importing the
// app type so the gate can be unit-tested with a plain object.
export interface AnalyticsHost {
    settings: {
        get(key: string): any;
        set(key: string, value: any): void;
    };
    manifest?: any;
}

type Logger = (...args: any[]) => void;

// null until there is both consent and a successful init(). Every track() checks it, so revoking
// consent stops the stream on the next call rather than at the next app start.
let enabled: {deviceId: string; appId: string; appVersion: string; client: ReturnType<typeof createInstance>} | null = null;

// The SDK checks opt-out when it accepts events. Its destination can still flush
// batches and retries later. Bind each transport to exactly one grant of consent.
class ConsentTransport extends Http {
    constructor(private readonly allowed: () => boolean) { super(); }
    send(...args: Parameters<Http['send']>) {
        return this.allowed() ? super.send(...args) : Promise.resolve(null);
    }
}

let log: Logger = () => {};
let logError: Logger = () => {};

export function analyticsConsent(host: AnalyticsHost): boolean {
    return host.settings.get(CONSENT_SETTING) === true;
}

// Called from the pairing checkbox and the settings-page toggle. Revocation takes effect
// immediately: the local gate closes and the SDK is opted out as well, so an event already queued
// inside Amplitude's batcher is dropped rather than flushed after the user said no.
export function setAnalyticsConsent(host: AnalyticsHost, consent: boolean): void {
    host.settings.set(CONSENT_SETTING, consent === true);
    refreshConsent(host);
}

// Re-reads the stored answer and makes reality match it. Wired to Homey's settings 'set' event in
// app.ts, so consent flipped from the settings page — which writes the setting directly, the same
// way the page already reads the alarm history — is honored immediately and by the same code path
// as the pairing checkbox. There is no route that changes the setting without passing through here.
export function refreshConsent(host: AnalyticsHost): void {
    if (analyticsConsent(host)) {
        enableIfConsented(host);
        return;
    }
    if (!enabled)
        return;
    const {client} = enabled;
    enabled = null;
    pendingProfile = null;
    if (profileTimer) {
        clearTimeout(profileTimer);
        profileTimer = null;
    }
    try {
        client.setOptOut(true);
    } catch (error) {
        logError('Analytics: failed to opt out of the SDK', error);
    }
    log('Analytics: consent withdrawn — tracking stopped');
}

// Runs from NibeApp.onInit, and again if consent is granted later. Without consent it returns
// before the SDK is touched at all: no init, no client, no anonymous id minted, nothing on the wire.
export function initAnalytics(host: AnalyticsHost, logger: Logger, errorLogger: Logger): void {
    log = logger;
    logError = errorLogger;
    enableIfConsented(host);
}

/** Minted on first use and reused afterwards. This is the *only* identifier sent, and it is
 *  random: not the pump IP, not a serial, not a model. It exists because Amplitude requires a
 *  device_id or user_id per event, not because we want to know who anyone is. Error reports carry
 *  the same one (lib/error-reports.ts). Call it only with consent. */
export function anonymousId(host: AnalyticsHost): string {
    let id = host.settings.get(DEVICE_ID_SETTING);
    if (typeof id !== 'string' || !id) {
        id = randomUUID();
        host.settings.set(DEVICE_ID_SETTING, id);
    }
    return id;
}

function enableIfConsented(host: AnalyticsHost): void {
    if (enabled)
        return;
    if (!analyticsConsent(host)) {
        log('Analytics: no consent stored — tracking disabled');
        return;
    }

    const deviceId = anonymousId(host);
    try {
        const client = createInstance();
        const transportProvider = new ConsentTransport(() => enabled?.client === client && analyticsConsent(host));
        client.init(API_KEY, {serverZone: SERVER_ZONE, transportProvider}).promise.catch(error => {
            if (enabled?.client === client) enabled = null;
            logError('Analytics: initialization failed', error);
        });
        // appId is read from the manifest rather than hardcoded, so neither this app nor
        // com.homevolt.local names itself and a third app gets the separation for free.
        enabled = {
            client, deviceId,
            appId: String(host.manifest?.id ?? 'unknown'),
            appVersion: String(host.manifest?.version ?? 'unknown')
        };
        log('Analytics: enabled by consent');
    } catch (error) {
        // A failure here must not take app start with it — the pump is the point, analytics are not.
        logError('Analytics: init failed, tracking disabled', error);
        enabled = null;
    }
}

export function analyticsEnabled(): boolean {
    return enabled !== null;
}

export function appVersion(): string {
    return enabled?.appVersion ?? 'unknown';
}

// What the install *is*, as opposed to what it did: pump model, and which functions and features
// are switched on. These go on the anonymous profile as user properties rather than onto each
// event, because the questions worth asking are cross-sectional — "of the S1255 installs, how
// many run cooling?" — and that is a segmentation, not an event count.
export interface InstallProfile {
    // Raw value of the heat-pump type register (1497 on S-series). Sent as the code the pump
    // reports, not a model name: the code→name mapping differs per model and firmware and is not
    // something this app knows reliably, so guessing here would poison the data it exists to give.
    pumpModelCode?: string;
    firmware?: string;
    // Which of the six role devices the user actually created — the "which parts of the
    // installation does this home have?" question. Sent as the `roles` user property, which is
    // deliberately the same vocabulary as the per-event `role` property: one concept, two scopes.
    // Neither derives from the other — an install can own a role it never emits an event for.
    roles: string[];
    // Enabled feature groups per role — the "which features within a function" question.
    // e.g. {main: ['diagnostics', 'ventilation'], heating: ['heating', 'energy'], hotwater: ['hotwater']}
    featuresByFunction: Record<string, string[]>;
    // How Autopilot is set up, each only where the install has it. Bounded values only: Smart
    // modes as `off`/`spa`/`simulation`/`autopilot`, solar as two
    // switches, and whether the day type is set (by the owner or a Flow) or the calendar's.
    autopilot?: {
        smartModeHeating?: string;
        smartModeHotwater?: string;
        // How Autopilot weighs comfort and cost, per function, while it runs that function.
        heatingMode?: string;
        hotwaterMode?: string;
        solarLive?: boolean;
        solarForecast?: boolean;
        dayTypeSource?: 'calendar' | 'set';
        // What the owner chose in setup and what kind of home it is, by property name: a choice, a count or a
        // broad group (autopilot/home-facts.ts), never a temperature, a price or a time.
        home?: HomeFacts;
    };
    // Which of the app's own dashboard widgets this Homey has placed anywhere, as a sorted set of
    // widget ids. Undefined while unknown (the dashboards could not be read), so a failed read
    // never overwrites what was last seen.
    widgets?: string[];
    // The individual features on each device, as capability ids: a group can be on with half of it
    // switched off.
    capabilitiesByFunction: Record<string, string[]>;
    // Whether the pump's own power limit is set from Homey. Absent until the pump has said so.
    powerLimit?: boolean;

    // The hub this is all running on. Same principle as pumpModelCode: send what the SDK reports,
    // not a marketing name derived from it. `platform` + `platformVersion` together identify the
    // product ('local' + 2 is a Homey Pro Early 2023, 'cloud' is Homey Cloud behind a Bridge), but
    // that mapping is Athom's to change and would rot here.
    homeyVersion?: string;
    homeyPlatform?: string;
    homeyPlatformVersion?: number;
    // Timezone is the country signal — 'Europe/Stockholm' resolves to a country for every zone that
    // matters, without embedding an IANA→ISO table that goes stale. Language and units are locale,
    // not location: plenty of Swedish users run Homey in English.
    timezone?: string;
    language?: string;
    units?: string;
}

// Six devices finishing onInit at once, or a repair touching several, would otherwise send six
// near-identical identifies. Coalesce into one — the profile is a steady-state fact, so the last
// snapshot within the window is the true one.
const PROFILE_DEBOUNCE_MS = 5000;
let profileTimer: NodeJS.Timeout | null = null;
let pendingProfile: InstallProfile | null = null;

export function reportInstallProfile(profile: InstallProfile): void {
    if (!enabled)
        return;
    pendingProfile = profile;
    if (profileTimer)
        return;
    profileTimer = setTimeout(() => {
        profileTimer = null;
        const snapshot = pendingProfile;
        pendingProfile = null;
        if (!enabled || !snapshot)
            return;
        try {
            const identity = new Identify();
            identity.set('app', enabled.appId);
            identity.set('app_version', enabled.appVersion);
            identity.set('roles', snapshot.roles);
            identity.set('role_count', snapshot.roles.length);
            if (snapshot.pumpModelCode)
                identity.set('pump_model_code', snapshot.pumpModelCode);
            if (snapshot.firmware)
                identity.set('firmware', snapshot.firmware);
            for (const [key, value] of Object.entries({
                homey_version: snapshot.homeyVersion,
                homey_platform: snapshot.homeyPlatform,
                homey_platform_version: snapshot.homeyPlatformVersion,
                timezone: snapshot.timezone,
                language: snapshot.language,
                units: snapshot.units,
                smart_mode_heating: snapshot.autopilot?.smartModeHeating,
                smart_mode_hotwater: snapshot.autopilot?.smartModeHotwater,
                heating_mode: snapshot.autopilot?.heatingMode,
                hotwater_mode: snapshot.autopilot?.hotwaterMode,
                solar_live: snapshot.autopilot?.solarLive,
                solar_forecast: snapshot.autopilot?.solarForecast,
                day_type_source: snapshot.autopilot?.dayTypeSource,
                ...snapshot.autopilot?.home,
                power_limit: snapshot.powerLimit
            }))
                if (value !== undefined)
                    identity.set(key, value);
            if (snapshot.widgets) {
                identity.set('widgets', snapshot.widgets);
                identity.set('widget_count', snapshot.widgets.length);
            }
            // One property per function so each is independently segmentable in Amplitude; a
            // single nested object would collapse into something you cannot group by.
            for (const [role, groups] of Object.entries(snapshot.featuresByFunction))
                identity.set(`features_${role}`, groups);
            for (const [role, capabilities] of Object.entries(snapshot.capabilitiesByFunction))
                identity.set(`capabilities_${role}`, capabilities);
            enabled.client.identify(identity, {device_id: enabled.deviceId})
                .promise
                .catch((error) => logError('Analytics: install profile failed to send', error));
        } catch (error) {
            logError('Analytics: install profile threw before sending', error);
        }
    }, PROFILE_DEBOUNCE_MS);
    // A pending profile must never hold the Homey process open at shutdown.
    profileTimer.unref?.();
}

// The one choke point. Fire-and-forget by design: this is called from poll chains, Flow run
// listeners and capability listeners, and none of them should wait on a network round trip to
// Amplitude. Failures are logged rather than swallowed, but can never reject into the caller.
// `at` is when it happened, for an event held back until the owner answered the consent question.
export function track(name: string, properties?: Record<string, any>, at?: number): void {
    if (!enabled)
        return;
    try {
        // `app` is merged in here rather than at every call site — that is what makes a single
        // Amplitude project able to serve every Homey app. It goes AFTER the spread so a caller
        // cannot shadow it: `app` has to be authoritative, because every cross-app chart is
        // filtered on it and one mislabelled event is one attributed to the wrong product.
        enabled.client.track(name, {...properties, app: enabled.appId}, {
            device_id: enabled.deviceId, ...(at !== undefined && {time: at})
        })
            .promise
            .then((result) => {
                if (result.code >= 400)
                    logError(`Analytics: "${name}" rejected with ${result.code} ${result.message}`);
            })
            .catch((error) => logError(`Analytics: "${name}" failed to send`, error));
    } catch (error) {
        logError(`Analytics: "${name}" threw before sending`, error);
    }
}

/** Which of the app's widgets are on a dashboard. Homey gives an app no read of the dashboards
 *  (the token lacks `homey.dashboard.readonly`: "Missing Scopes", 2026-11-20), so each widget's
 *  endpoint says it was shown, and a widget not shown for SHOWN_KEEP_MS counts as removed. Stored
 *  in a setting as widget id → when last shown, so a restart does not shrink the set. */
export const SHOWN_SETTING = 'widgetsShown';
export const SHOWN_KEEP_MS = 14 * 24 * 3_600_000;
/** A widget polls its endpoint every few seconds: its time is saved again only after a day. */
export const SHOWN_SAVE_MS = 24 * 3_600_000;

export type Shown = Record<string, number>;

function liveShown(raw: unknown, now: number): Shown {
    const out: Shown = {};
    if (raw && typeof raw === 'object')
        for (const [id, at] of Object.entries(raw as Shown))
            if (Number.isFinite(at) && now - at < SHOWN_KEEP_MS) out[id] = at;
    return out;
}

/** The widgets shown within SHOWN_KEEP_MS, as a sorted set of widget ids. Pure. */
export function shownWidgets(raw: unknown, now: number): string[] {
    return Object.keys(liveShown(raw, now)).sort();
}

/** `id` was shown now. `save`: the stored value to write, when it needs writing. `changed`: the
 *  set of widgets differs from before. Pure. */
export function noteShown(raw: unknown, id: string, now: number): {save?: Shown; changed: boolean} {
    const before = shownWidgets(raw, now), live = liveShown(raw, now);
    const pruned = Object.keys(live).length !== Object.keys((raw ?? {}) as object).length;
    const fresh = live[id] !== undefined && now - live[id] < SHOWN_SAVE_MS;
    if (fresh && !pruned) return {changed: false};
    const save = {...live, [id]: now};
    return {save, changed: Object.keys(save).sort().join() !== before.join() || pruned};
}
