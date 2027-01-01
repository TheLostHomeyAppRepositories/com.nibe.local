// One run of pairing or Repair, from the first screen to the last, for docs/analytics.md.
//
// Pairing asks for consent on its last screen. What happens before that is held in memory: sent once
// the owner agrees in this run, forgotten if the run ends without that. Only names from the lists
// below leave this file, never what was typed or an error text.
import PairSession from 'homey/lib/PairSession';
import {AnalyticsHost, analyticsEnabled, setAnalyticsConsent, track} from './analytics';
import {Role, allRoles} from './roles';

export const setupScreens = [
    // Views of their own
    'intro', 'firmware', 'backup', 'ip_address', 'detect', 'devices', 'features',
    // Inside the devices and features views
    'setup_tasks', 'review', 'heating_zone', 'heating_indoor', 'heating_sensors', 'heating_check',
    'heating_checked', 'heating_handover', 'hotwater_tank',
    // Autopilot
    'heating_smart', 'heating_home', 'heating_mode', 'heating_curve', 'heating_curve_facts', 'heating_outdoor', 'heating_expect',
    'heating_interrupted', 'heating_summary', 'heating_compare', 'hotwater_smart', 'hotwater_household', 'hotwater_mode',
    'hotwater_legionella', 'hotwater_review', 'hotwater_summary', 'hotwater_compare', 'home_summary', 'days_off',
    'solar', 'smart_mode',
    // Room sensor pairing
    'sensors_intro', 'sensors_list', 'sensors_none', 'sensors_all_added', 'sensors_no_pump', 'sensors_no_answer'
] as const;
export type SetupScreen = typeof setupScreens[number];

// Requests that change something in Repair, so a run with one of them is not one closed without
// saving. In pairing nothing is saved until a device is added.
const SAVING = new Set(['selection_done', 'set_power_limit', 'activate_indoor', 'pause_indoor', 'deactivate_indoor',
    'smart_choose', 'activate_autopilot', 'read_indoor', 'stop_reading_indoor', 'set_outdoor_sensor', 'heating_range', 'heating_home',
    'heating_curve', 'heating_curve_undo', 'hotwater_household', 'hotwater_comfort', 'hotwater_legionella',
    'solar_save', 'days_off_save']);
// Requests the views do without when they fail, so the owner sees no error.
const QUIET = new Set(['power_limit_status', 'indoor_status', 'solar_scan', 'days_off', 'hotwater_learned',
    'expensive_cancel', 'expensive_estimate', 'expensive_example']);
// Requests after which the view closes itself.
const CLOSING = new Set(['selection_done', 'pause_indoor']);
// A first pairing holds about twenty events. This only stops a view that never closes.
const MAX_HELD = 200;
// Pairings closed without adding a device or answering the consent question, counted on this Homey.
export const UNFINISHED_SETTING = 'setup_unfinished';

// The part of a pair session the drivers use.
export type SetupSession = Pick<PairSession, 'setHandler' | 'emit'>;

export function setupDuration(ms: number): string {
    const minutes = ms / 60_000;
    return minutes < 1 ? 'under_1_min' : minutes < 5 ? '1_5_min' : minutes < 15 ? '5_15_min' : 'over_15_min';
}

export class SetupRun {
    private held: {name: string; properties: Record<string, any>; at: number}[] = [];
    private lastScreen?: SetupScreen;
    // The latest step that failed, and whether the owner was still looking at it when the run ended.
    private errorStep?: string;
    private failing?: string;
    private saved = false;
    private ended = false;
    private readonly started: number;

    constructor(private readonly host: AnalyticsHost, private readonly mode: 'pair' | 'repair',
                private readonly driverId: string, private readonly role?: Role,
                private readonly now: () => number = Date.now) {
        this.started = now();
    }

    // Hands the drivers a session that also notes which requests failed and which ones saved.
    watch(session: SetupSession): SetupSession {
        const watched: SetupSession = {
            emit: (event, data) => session.emit(event, data),
            setHandler: (event, handler) => {
                session.setHandler(event, async (data: any) => {
                    // Trying a step again replaces what it said last time.
                    if (this.failing?.startsWith(event)) this.failing = undefined;
                    try {
                        const result = await handler(data);
                        if (this.mode === 'repair' && SAVING.has(event)) this.saved = true;
                        if (CLOSING.has(event)) this.end();
                        return result;
                    } catch (error) {
                        if (!QUIET.has(event)) this.failed(event);
                        throw error;
                    } finally {
                        if (event === 'disconnect') this.end();
                    }
                });
                return watched as PairSession;
            }
        };
        return watched;
    }

    // What the views report. They run inside Homey's app and cannot reach the SDK themselves.
    registerHandlers(session: SetupSession, log: (message: string) => void) {
        session.setHandler('set_analytics_consent', async (consent: any) => {
            setAnalyticsConsent(this.host, consent === true);
            log(`Analytics: consent ${consent === true ? 'granted' : 'declined'} during pairing`);
            if (consent === true) this.release();
            return true;
        });
        session.setHandler('track_ui', async (data: any) => {
            this.track('Clicked Button', {
                view: String(data?.view ?? 'unknown'),
                button: String(data?.button ?? 'unknown')
            });
            return true;
        });
        session.setHandler('setup_screen', async (data: any) => {
            this.screen(data?.screen, data?.role);
            return true;
        });
        session.setHandler('setup_progress', async (data: any) => {
            if (data?.failed) this.failed('create_device');
            if (data?.added) { this.saved = true; this.failing = undefined; }
            if (data?.finished) this.end();
            return true;
        });
    }

    screen(screen: any, role?: any) {
        if (this.ended || !setupScreens.includes(screen)) return;
        // Drawn again, after a retry or a changed choice: still the same view of it.
        if (screen === this.lastScreen) return;
        this.failing = undefined;
        this.lastScreen = screen;
        this.track('Viewed Setup Screen', {screen, ...this.about(allRoles.includes(role) ? role : undefined)});
    }

    failed(step: string) {
        this.errorStep = this.failing = step;
    }

    track(name: string, properties: Record<string, any>) {
        if (analyticsEnabled()) track(name, properties);
        else if (!this.ended && this.held.length < MAX_HELD) this.held.push({name, properties, at: this.now()});
    }

    end() {
        if (this.ended) return;
        const outcome = this.saved ? 'saved' : this.failing ? 'failed' : 'closed';
        const reported = analyticsEnabled();
        // Only pump pairing asks for consent, so only that can later report what went before it.
        const counted = this.mode === 'pair' && !this.driverId.endsWith('_sensor');
        const unfinished = counted ? Number(this.host.settings.get(UNFINISHED_SETTING)) || 0 : 0;
        if (reported) track('Ended Setup', {
            ...this.about(), outcome,
            ...(this.lastScreen && {last_screen: this.lastScreen}),
            ...(this.errorStep && {error_step: this.errorStep}),
            duration: setupDuration(this.now() - this.started),
            ...(this.saved && unfinished > 0 && {unfinished_before: unfinished})
        });
        this.ended = true;
        this.held = [];
        if (counted && this.saved && unfinished) this.host.settings.set(UNFINISHED_SETTING, 0);
        else if (counted && !this.saved && !reported) this.host.settings.set(UNFINISHED_SETTING, unfinished + 1);
    }

    private about(role = this.role) {
        return {mode: this.mode, driver_id: this.driverId, ...(role && {role})};
    }

    private release() {
        const held = this.held;
        this.held = [];
        for (const {name, properties, at} of held) track(name, properties, at);
    }
}
