import {pairingAnswers} from './autopilot/pairing-answers';
import {readOnlyIndoorConfig} from './indoor-sensors';
import {readExpensive} from './autopilot/expensive-days';
import {ExpensiveSetup} from './expensive-setup';
import {fixedPrice, pricesFor} from './gateway-prices';
import {DEMAND_SMALL} from './autopilot/hotwater-takeover';
import {MIN_SUPPLY_STORE} from './autopilot/min-supply';
import {RANGE_IDS, rangeFacts} from './autopilot/live';
import {OUTDOOR_SENSOR_SETTING} from './autopilot/collector';
import {SOLAR_SETTING, SolarSurplus, readSolarAnswer, scanSolar} from './autopilot/solar-surplus';
import {ADVANCED_EXTRAS, HOTWATER_TANK_CAPABILITIES} from './roles';
import {DAY_TYPE_CAPABILITY, DAY_TYPE_SETTING, DayTypeState, awayOn, dayTypeAt, daysOff, homeDayTypeAt, isDayType, readDayType, readDaysOff, recordAway,
    recordDayType, recordDaysOff, typeSet} from './autopilot/day-type';
import {DayTypeSource, analyticsSmartMode} from './autopilot/analytics';
import {AWAY_UNTIL_SETTING, awayEnded, awayUntilLabel, localDateTime, readAwayUntil} from './autopilot/away';
import {PeriodTrigger, periodDue, statusIs} from './autopilot/heating-flows';
import {localClock} from './autopilot/hotwater-learner';
import {VerifyError, readRoomControl, undoOnPump, verifyOnPump, withPump} from './pairing-pump';
import {SHOWN_SETTING, shownWidgets} from './analytics';
import {cleanTankChoice} from './hotwater';
import {AUTOPILOT_FUNCTIONS, autopilotRuns} from './autopilot/smart-mode';
import type {SmartFunction, SmartMode} from './autopilot/smart-mode';
import {TAKEOVER_STORE} from './autopilot/device-keys';
import {averageSensors, cleanIndoorConfig, hasAppPermissions, indoorChoices, indoorInventory, managesIndoor} from './indoor-sensors';
import {Driver} from 'homey';
import {PumpFlows} from './pump-flows';
import {resolveSetup, unsupportedExtras} from './pump-setup';
import PairSession from "homey/lib/PairSession";
import {SetupRun, SetupSession} from './setup-run';
import net from "net";
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {applyPumpEdit, editingPump, sharedPumpId} from './pump-settings';
import {
    Dir, GroupId, Register, RegisterInfo, Selection,
    addedAfter, enumLabel, groupIds, hiddenOnDevice, isAdjustable, isSelectableRegister, signedValue
} from './registers';
import {
    ACTIVE_POWER_CAPABILITY, ENERGY_CAPABILITIES, FUNCTION_COP_CAPABILITY,
    HEAT_RECOVERY_CAPABILITY, HOTWATER_VOLUME_CAPABILITY, METER_CAPABILITY, possibleExtraCapabilities,
    Role, TOTAL_COP_CAPABILITY, allRoles, energyTitle, capabilitySyncPlan, extraCapabilityOptions,
    extraCapabilitySupport, hiddenBySmartMode, powerTitle, roleGroups, deviceClass,
    roleNames, roleOf, roleRegisters
} from './roles';
import type {ModelProfile} from './profile';
import {
    AllOnesResponseError, NoAnswersError, DetectionResult, PROBE_PASSES, Recommendations, RegisterSample, SourceChoices,
    probeHost
} from './detection';
import {Transport, clampPollSeconds, existingConnection} from './connection';
import {DiscoveryOptions, choosePumpCandidate, diagnoseNoData, discoverPumps} from './discovery';
import {CONSENT_SETTING, InstallProfile, analyticsConsent, reportInstallProfile, track} from './analytics';
import {DEFAULT_INLET_C, MAX_TANK_LITRES, MIN_TANK_LITRES} from './hotwater';

// Units of the Homey capability types our registers use, which the app's manifest does not define.
const officialUnits: Record<string, string> = {
    measure_temperature: '°C', target_temperature: '°C', measure_frequency: 'Hz', measure_current: 'A',
    measure_power: 'W', meter_power: 'kWh', measure_water: 'L/min'
};

// Optional per-device transport entered during F pairing (the gateway port / unit id).
interface PairTransport {port?: number; unitId?: number; addressMode?: string}

/** Heating setup's Expensive days, in pairing and Repair (assets/pair/setup.js `expensiveDays`). */
function registerExpensive(session: SetupSession, setup: ExpensiveSetup) {
    session.setHandler('expensive_cancel', async () => { setup.cancel(); return true; });
    session.setHandler('expensive_prices', async () => setup.prices());
    session.setHandler('expensive_estimate', async (data: any) => {
        const settings = readExpensive(data);
        return settings ? await setup.estimate(settings) ?? null : null;
    });
    session.setHandler('expensive_example', async (data: any) => {
        const settings = readExpensive(data);
        return settings ? await setup.example(settings) ?? null : null;
    });
}

// Generic pump driver. All model-specific data (register table, role config, transport,
// compose files, detection heuristics) comes from the concrete subclass's `profile`.
export abstract class NibePumpDriver extends Driver {
    abstract profile: ModelProfile;

    // Verbose logging, off unless one of this driver's devices has "Debug logging" enabled
    // (Advanced settings). Pairing/repair, Flow actions and manual changes always log.
    protected debugEnabled(): boolean {
        return (this.getDevices() as any[]).some((device) => device.getSettings?.().debugLogging);
    }

    protected debug(...args: any[]) {
        if (this.debugEnabled())
            this.log(...args);
    }

    async onInit() {
        this.debug(`Driver initialised — app v${(this.homey.manifest as any).version}, `
            + `${this.profile.registers.length} registers, ${this.getDevices().length} paired device(s)`);
        this.checkConfig();
        this.registerFlows();
        // Away with an end time ends by itself (autopilot/away.ts): checked each minute, the first
        // time once the devices are up, so a trip that ended while Homey was off ends at the start.
        if (this.profile.autopilotHotwater || this.profile.autopilotFeed) {
            this.homey.setInterval(() => this.endAwayIfDue(), 60_000);
            this.homey.flow.createToken('away_until',
                {type: 'string', title: this.homey.__('autopilot.away_until_token'), value: this.awayUntilText()})
                .then((token: any) => { this.awayUntilToken = token; },
                    (error: unknown) => this.error('Creating the Away token failed:', error));
        }
        this.homey.settings.on('set', this.consentChanged);
    }

    private readonly consentChanged = (key: string) => {
        if (key !== CONSENT_SETTING) return;
        const consent = analyticsConsent(this.homey);
        for (const device of this.getDevices()) {
            const settings = device.getSettings();
            if ('analyticsConsent' in settings && settings.analyticsConsent !== consent)
                device.setSettings({analyticsConsent: consent}).catch(error => this.error(error));
        }
    };

    async onUninit() {
        this.homey.settings.removeListener('set', this.consentChanged);
    }

    private recommendationSummary(recs: Recommendations): string {
        return groupIds
            .map((id) => recs[id] ? `${id}:${recs[id]!.evidence}${recs[id]!.recommended ? '(rec)' : ''}` : null)
            .filter(Boolean)
            .join(' ') || '(none)';
    }

    private options(name: string): any {
        return (this.profile.compose.capabilitiesOptions as any)[name];
    }

    // The compose capabilities list is the superset of everything any device can have.
    private checkConfig() {
        const {capabilities, actions} = this.profile.compose;
        const actionIds = new Set(actions.map((a: any) => a.id));
        for (const register of this.profile.registers) {
            // Internal registers are engine infrastructure with no capability — nothing to
            // declare in the compose file, so they are not a config mismatch.
            if (register.internal)
                continue;
            if (!capabilities.includes(register.name))
                this.debug(`Config mismatch: register ${register.name} missing from driver.compose.json capabilities`);
            if (!this.options(register.name))
                this.debug(`No options for ${register.name}`);
        }
        for (const card of [...this.profile.compose.triggers, ...this.profile.compose.actions,
                            ...this.profile.compose.conditions] as any[]) {
            const hint = card.hint;
            if (!hint?.en || !hint?.sv)
                this.debug(`Flow card ${card.id} is missing a${hint?.en ? ' Swedish' : ''} hint`);
        }
        for (const register of this.profile.registers) {
            if (!isAdjustable(register) || register.enum || register.bool || register.picker)
                continue;
            if (!actionIds.has(`${register.name}.set`))
                this.debug(`No dedicated "set" flow card for writable register ${register.name}`);
        }
        // Writable on/off registers should each have a dedicated ".onoff" card.
        for (const register of this.profile.registers) {
            if (register.direction !== Dir.Out || register.noAction || !register.bool || (register.writeOnly && !register.flowOnly))
                continue;
            if (!actionIds.has(`${register.name}.onoff`))
                this.debug(`No dedicated "onoff" flow card for writable on/off register ${register.name}`);
        }
    }

    private regToAutofill = (register: Register) => {
        const option: any = this.options(register.name);
        const language = this.homey.i18n.getLanguage();
        return {
            id: register.name,
            name: option?.title?.[language] || option?.title?.en || register.name
        };
    };

    private registerFlows() {
        const flows = new PumpFlows(this.profile, this.homey, message => this.log(message), this.regToAutofill);
        flows.register();
        // Autopilot's own cards. A trigger is tracked where a Flow starts, once per Flow: what the
        // device fires is told by its own events (docs/analytics.md).
        const action = (id: string, run: (args: any) => any) => this.homey.flow.getActionCard(this.flowId(id))
            .registerRunListener(flows.tracked('action', id, null, run));
        const condition = (id: string, run: (args: any) => any) => this.homey.flow.getConditionCard(this.flowId(id))
            .registerRunListener(flows.tracked('condition', id, null, run));
        const trigger = (id: string, due: (args: any, state: any) => boolean = () => true) =>
            this.homey.flow.getDeviceTriggerCard(this.flowId(id)).registerRunListener(async (args: any, state: any) => {
                const starts = due(args, state);
                const data = args?.device?.getData?.();
                if (starts) track('Fired WHEN Card', {card: id, role: data ? roleOf(data) : 'unknown'});
                return starts;
            });
        // Autopilot hot water (lib/autopilot/hotwater-controller.ts): the charge trigger is fired by the
        // device; these are the condition and the household's day type.
        if (this.profile.autopilotHotwater) {
            condition('hotwater_charge_planned', async (args: any) => args.device.hotwaterChargePlannedWithin(Number(args.hours)));
            trigger('hotwater_charge_started');
            action('set_day_type', async (args: any) => this.setDayType(args.type, 'flow'));
            // Hot water comfort (hotwater-comfort.ts): both throw when Autopilot does not run hot water.
            action('autopilot_hotwater_set_comfort', async (args: any) => args.device.setHotwaterComfort(args.comfort, true));
            condition('autopilot_hotwater_comfort_is', async (args: any) => args.device.hotwaterComfortIs(args.comfort));
        }

        // The home's Away (Main), for hot water and heating alike. Its end time is a token (onInit).
        if (this.profile.autopilotHotwater || this.profile.autopilotFeed) {
            action('set_away_until', async (args: any) => {
                const until = localDateTime(args.date, args.time, this.homey.clock.getTimezone());
                if (until === undefined) throw new Error(this.homey.__('autopilot.heating.away_time_invalid'));
                await this.setAway(true, until, 'flow');
            });
            action('back_home', async () => this.setAway(false, undefined, 'flow'));
        }

        // Autopilot heating (lib/autopilot/live.ts): the status trigger is fired by the device.
        if (this.profile.autopilotFeed) {
            condition('autopilot_heating_status_is', async (args: any) => statusIs(args.device.heatingStatusNow(), args.status));
            action('autopilot_heating_set_profile', async (args: any) => args.device.setAutopilotProfile(args.profile));
            condition('autopilot_heating_range_is', async (args: any) => args.device.heatingRange() === args.range);
            // Fired by the device each feed cycle with the window it covers; each Flow's lead decides.
            for (const id of ['autopilot_heating_expensive_soon', 'autopilot_heating_cheap_soon'])
                trigger(id, (args, state: PeriodTrigger) => periodDue(state, Number(args.minutes)));
            for (const id of ['autopilot_heating_status_changed', 'autopilot_heating_preheating_started', 'autopilot_heating_easing_off_started'])
                trigger(id);
        }
    }

    // The install as a shape rather than a stream of events: pump model, which of the six function
    // devices exist, and which feature groups each carries. Sent as user properties so the
    // cross-sectional questions ("of the S1255 installs, how many run cooling?") are answerable.
    // Gathered from the devices themselves, so it is correct after pairing, repair or deletion.
    collectInstallProfile(): InstallProfile {
        const devices = this.getDevices() as any[];
        const featuresByFunction: Record<string, string[]> = {};
        const capabilitiesByFunction: Record<string, string[]> = {};
        let powerLimit: boolean | undefined;
        let pumpModelCode: string | undefined;
        let firmware: string | undefined;

        for (const device of devices) {
            const role = roleOf(device.getData());
            const settings = device.getSettings?.() ?? {};
            pumpModelCode = pumpModelCode ?? settings.heatpump_type;
            firmware = firmware ?? settings.firmware;
            // A missing selection means everything enabled (the upgrade path and the
            // skip-detection default), so report the role's full group list rather than nothing.
            const selection = device.getStoreValue?.('selection') as Selection | null;
            featuresByFunction[role] = selection?.groups
                ? Object.entries(selection.groups).filter(([, on]) => on).map(([id]) => id)
                : [...roleGroups[role]];
            capabilitiesByFunction[role] = [...device.getCapabilities?.() ?? []].sort();
            powerLimit = powerLimit ?? device.powerLimitSetUp?.();
        }

        return {
            pumpModelCode: pumpModelCode ? String(pumpModelCode) : undefined,
            firmware: firmware ? String(firmware) : undefined,
            // Deduplicated so `role_count` counts parts of the installation, not devices. The
            // shared taxonomy defines `roles` as a set, and homevolt — where one role really can
            // have two devices — builds it that way. One device per role is the norm here, so this
            // is a no-op in practice and an honest shape regardless.
            roles: [...new Set(devices.map((device) => roleOf(device.getData())))].sort(),
            featuresByFunction,
            capabilitiesByFunction,
            powerLimit,
            autopilot: this.autopilotFacts(devices),
            // Which widgets are on a dashboard, as the widgets themselves told (app.ts widgetShown).
            // Absent until one has been shown.
            ...this.homey.settings.get(SHOWN_SETTING) ? {widgets: shownWidgets(this.homey.settings.get(SHOWN_SETTING), Date.now())} : {},
            ...this.hostFacts()
        };
    }

    // What the app is running on. Every one of these is synchronous and cannot throw, but they are
    // wrapped anyway: analytics must never be the reason a device fails to initialise.
    //
    // `platform` and `platformVersion` are documented as undefined on older Homey software, where
    // the SDK says to assume 'local' and 1 — so the defaults here are the documented ones, not a
    // guess. Reported raw rather than mapped to a product name ("Homey Pro Early 2023"): that
    // mapping belongs to Athom and would rot in this file.
    private hostFacts(): Partial<InstallProfile> {
        try {
            return {
                homeyVersion: this.homey.version,
                homeyPlatform: this.homey.platform ?? 'local',
                homeyPlatformVersion: this.homey.platformVersion ?? 1,
                timezone: this.homey.clock.getTimezone(),
                language: this.homey.i18n.getLanguage(),
                units: this.homey.i18n.getUnits()
            };
        } catch (error) {
            this.error('Could not read host facts for the install profile', error);
            return {};
        }
    }

    // Called whenever the shape may have changed: a device initialised, was deleted, was repaired,
    // or the pump finally answered with its model. Debounced inside reportInstallProfile().
    syncInstallProfile(): void {
        reportInstallProfile(this.collectInstallProfile());
    }

    // Shared by the pairing and repair detection handlers: same measurement, different entry point.
    private trackDetection(run: SetupRun, mode: 'pair' | 'repair', result: DetectionResult) {
        const recommended = Object.entries(result.recommendations)
            .filter(([, rec]) => rec?.recommended)
            .map(([group]) => group);
        run.track('Completed Detection', {
            mode,
            registers_responded: Object.values(result.samples).filter((s) => s.read).length,
            registers_total: this.profile.registers.length,
            groups_recommended: recommended,
            // The point of detection is whether it works on models the maintainer cannot test.
            // A pass where nothing answered is the failure worth seeing, so name it explicitly
            // rather than leaving it to be inferred from a zero.
            found_nothing: recommended.length === 0
        });
    }

    // The failure counterpart, for a detection pass that rejected instead of returning. Without
    // this, the hardest failure there is — the probe never completing on a model the maintainer
    // cannot test — was the one thing that sent nothing at all, and in Amplitude it looked
    // identical to a detection the user never started. It is a `found_nothing` pass by definition.
    //
    // `registers_responded` and `groups_recommended` are absent rather than zero, on purpose: the
    // rejected promise carries no samples, so there is no count to report, and a zero here would
    // collide with a genuinely different measurement the success path above already makes — a pass
    // that *completed* and got no answers. `registers_total` is a static profile fact, known
    // whether or not the pass got anywhere. The error message itself is never sent: it is
    // unbounded free text, which is exactly what this taxonomy keeps out.
    // What the detect view shows when detection fails. An all-0xFFFF responder is the one failure
    // the user can act on, and it would otherwise read as a pump that works.
    private detectionFailure(error: any): string {
        if (error instanceof NoAnswersError) return this.homey.__('pair.not_connected');
        if (error instanceof AllOnesResponseError)
            return this.homey.__(this.profile.addressModes ? 'pair.setup.gateway_check' : 'pair.detect.no_data');
        return error?.message ?? String(error);
    }

    private trackFailedDetection(run: SetupRun, mode: 'pair' | 'repair') {
        run.track('Completed Detection', {
            mode,
            registers_total: this.profile.registers.length,
            found_nothing: true
        });
    }

    // Capabilities this pump cannot populate, according to a fresh detection pass: registers
    // that did not answer, plus the derived energy/COP extras whose sources didn't.
    //
    // Pairing reaches the same conclusion server-side in deviceTemplate(). Repair cannot: its
    // checkboxes start from the device's *stored* selection, which was decided by an earlier
    // detection pass — so without this, a correction to detection could never reach a device
    // that already exists, and a capability wrongly added once stayed forever.
    private unsupportedCapabilities(role: Role, detection: DetectionResult): string[] {
        const names = roleRegisters(this.profile, role)
            .filter((register) => register.group !== 'core'
                && isSelectableRegister(register, this.profile.pickerPrimary)
                // Detection has no opinion on a manual-only register, so no "not found" badge.
                && !register.manualOnly
                && detection.samples[register.name]
                && !detection.samples[register.name].read)
            .map((register) => register.name);
        return [...names, ...unsupportedExtras(this.profile, role, detection.samples)];
    }

    // What the scan read for each capability of a role, as text, so an owner can compare it with the
    // heat pump's display. Left out where the raw reading is not what the device shows: counters
    // that start at zero on the device, and the alarm code, which has words of its own.
    private foundValues(role: Role, detection: DetectionResult): Record<string, string> {
        const language = this.homey.i18n.getLanguage();
        const values: Record<string, string> = {};
        for (const register of roleRegisters(this.profile, role)) {
            const {name} = register;
            const sample = detection.samples[name];
            if (!sample?.read || sample.value === undefined || register.relative || register.writeOnly
                || name === this.profile.alarm?.registerName)
                continue;
            values[name] = this.readingText(register, sample.value, language);
        }
        return values;
    }

    private readingText(register: Register, value: number, language: string): string {
        const text = (translated: any): string | undefined => translated?.[language] ?? translated?.en;
        const type = register.name.split('.')[0];
        const definition = (this.homey.manifest as any)?.capabilities?.[type];
        const option = definition?.values?.find((entry: any) => entry.id === String(value));
        if (option) return text(option.title) ?? String(value);
        if (register.enum) return enumLabel(register, value, (key) => this.homey.__(key));
        if (register.bool) {
            const on = value !== (register.offValue ?? 0);
            return this.homey.__(`pair.features.${type === 'status_NIBE' ? (on ? 'yes' : 'no') : (on ? 'on' : 'off')}`);
        }
        const options: any = this.options(register.name);
        // Homey's fan speed is a share of full speed, which it shows as a percentage.
        const percent = type === 'fan_speed';
        const scale = register.scale ?? 1;
        const decimals = percent ? 0
            : options?.decimals ?? definition?.decimals ?? (scale > 1 ? Math.min(1, Math.round(Math.log10(scale))) : 0);
        const units = percent ? '%' : text(options?.units) ?? text(definition?.units) ?? officialUnits[type] ?? '';
        const number = (percent ? value * 100 : value).toFixed(decimals);
        return `${language === 'en' ? number : number.replace('.', ',')} ${units}`.trim();
    }

    // Stored on a device when its features are chosen, so a later Repair can mark what is new since.
    private appVersion(): string | undefined {
        return (this.homey.manifest as any)?.version;
    }

    private groupInfo(role?: Role) {
        const language = this.homey.i18n.getLanguage();
        const title = (name: string) => {
            const option: any = this.options(name);
            return option?.title?.[language] || option?.title?.en || name;
        };
        const ids = role
            ? groupIds.filter((id) => (roleGroups[role] as GroupId[]).includes(id))
            : groupIds;
        const lang = language === 'sv' ? 'sv' : 'en';
        // Autopilot takes these off the device when it runs, whatever is ticked here.
        const spaControls = role && AUTOPILOT_FUNCTIONS.includes(role as SmartFunction)
            ? hiddenBySmartMode(this.profile, role, 'autopilot') : [];
        const entriesFor = (id: GroupId) => {
            if (id === 'energy')
                return this.energyGroupEntries(role, language);
            const entries = this.profile.registers
                .filter((register) => register.group === id
                    && (!register.role || register.role === role)
                    && isSelectableRegister(register, this.profile.pickerPrimary))
                .map((register) => ({
                    name: register.name,
                    title: title(register.name),
                    adjustable: isAdjustable(register),
                    writeOnly: !!register.writeOnly,
                    autopilotDisables: spaControls.includes(register.name),
                    optIn: !!register.optIn,
                    retired: !!register.retired,
                    advanced: !!register.advanced,
                    hiddenOnDevice: hiddenOnDevice(register, this.options(register.name)),
                    manualOnly: !!register.manualOnly,
                    calculated: false,
                    // The scan cannot tell whether the heat pump has a manual-only one, so it is never
                    // marked. "Show advanced" announces the advanced ones.
                    since: register.manualOnly || register.advanced ? undefined : register.since,
                    description: (register.info as any)[language] || register.info.en
                }));
            // Derived, so it is in no register group — listed here so Repair can switch it off
            // like any other capability. Without a checkbox the override the setup resolver preserves
            // could never be set in the first place.
            if (id === 'hotwater' && role === 'hotwater' && this.profile.hotwaterTank)
                for (const name of HOTWATER_TANK_CAPABILITIES)
                    entries.push({
                        name,
                        title: this.extraDisplayTitle(role, name, lang),
                        adjustable: false,
                        writeOnly: false,
                        autopilotDisables: false,
                        optIn: false,
                        retired: false,
                        advanced: ADVANCED_EXTRAS.includes(name),
                        hiddenOnDevice: ADVANCED_EXTRAS.includes(name),
                        manualOnly: false,
                        calculated: true,
                        since: ADVANCED_EXTRAS.includes(name) ? undefined : '1.2.0',
                        description: name === HOTWATER_VOLUME_CAPABILITY
                            ? (lang === 'sv' ? 'Liter 40-gradigt varmvatten kvar. Kräver vald beredare.'
                                : 'Litres of 40 °C water left. Requires a selected tank.')
                            : this.homey.__('pair.setup.inlet_detail')
                    });
            return entries;
        };
        return ids.map((id) => ({
            id,
            name: this.homey.__(`groups.${id}`) || id,
            registers: entriesFor(id)
        }));
    }

    // The localized title of any derived capability, from the single source both pairing and the
    // device runtime already use.
    private extraDisplayTitle(role: Role, name: string, lang: 'en' | 'sv'): string {
        const title = extraCapabilityOptions(role, name, this.profile)?.title;
        return title?.[lang] || title?.en || name;
    }

    private energyCapabilityTitle(role: Role, name: string, lang: 'en' | 'sv'): string {
        const title = name === METER_CAPABILITY ? energyTitle(role) : powerTitle(role);
        return title[lang] || title.en;
    }

    private capabilityTitle(name: string, language: string): string {
        const option: any = this.options(name);
        return option?.title?.[language] || option?.title?.en || name;
    }

    private copDisplayTitle(role: Role | undefined, lang: 'en' | 'sv'): string {
        const titles: Record<string, {en: string; sv: string}> = {
            main: {en: "Total COP (30-day)", sv: "Total COP (30 dagar)"},
            heating: {en: "Heating COP (30-day)", sv: "Värme COP (30 dagar)"},
            hotwater: {en: "Hot water COP (30-day)", sv: "Varmvatten COP (30 dagar)"},
            pool: {en: "Pool COP (30-day)", sv: "Pool COP (30 dagar)"},
            cooling: {en: "Cooling COP (30-day)", sv: "Kyla COP (30 dagar)"}
        };
        const t = titles[role ?? 'heating'] ?? {en: "COP (30-day)", sv: "COP (30 dagar)"};
        return t[lang] || t.en;
    }

    private energyGroupEntries(role: Role | undefined, language: string,
                               samples?: Record<string, RegisterSample>) {
        const lang = language as 'en' | 'sv';
        const entries: {name: string; title: string; adjustable: boolean;
                        description: string; detected: boolean; advanced?: boolean; hiddenOnDevice?: boolean}[] = [];
        for (const register of this.profile.registers) {
            if (register.group !== 'energy' || !isSelectableRegister(register, this.profile.pickerPrimary))
                continue;
            if (register.role && register.role !== role)
                continue;
            entries.push({
                name: register.name,
                title: this.capabilityTitle(register.name, language),
                adjustable: isAdjustable(register),
                advanced: !!register.advanced,
                hiddenOnDevice: hiddenOnDevice(register, this.options(register.name)),
                description: (register.info as any)[language] || register.info.en,
                detected: samples ? (samples[register.name]?.read ?? false) : true
            });
        }
        // Each derived capability is gated on the registers *it* needs, not on the energy group
        // as a whole — see extraCapabilitySupport(). Without samples everything is assumed
        // supported, matching the rest of the no-detection path.
        const support = role
            ? extraCapabilitySupport(this.profile, role,
                (name) => (samples ? samples[name] : {read: true, moved: true}))
            : {};
        const supported = (name: string) => (samples ? (support[name] ?? false) : true);
        if (role && role !== 'solar') {
            const isMain = role === 'main';
            const descriptions: Record<string, RegisterInfo> = {
                [METER_CAPABILITY]: isMain ? {
                    en: "Electricity your heat pump used while idle, since this device was added",
                    sv: "El som används när pumpen går på tomgång, sedan enheten lades till"
                } : {
                    en: "Electricity this function has used since the device was added (Homey Energy tab)",
                    sv: "El denna funktion använt sedan enheten lades till (Homeys energiflik)"
                },
                [ACTIVE_POWER_CAPABILITY]: isMain ? {
                    en: "Power your heat pump draws right now while idle",
                    sv: "Effekt pumpen drar just nu på tomgång"
                } : {
                    en: "Power your heat pump draws right now while running this function",
                    sv: "Effekt pumpen drar just nu, när denna funktion är den aktiva"
                }
            };
            for (const name of ENERGY_CAPABILITIES)
                entries.push({
                    name,
                    title: this.energyCapabilityTitle(role, name, lang),
                    adjustable: false,
                    description: descriptions[name][lang] || descriptions[name].en,
                    detected: supported(name)
                });
        }
        const copName = role === 'main' ? TOTAL_COP_CAPABILITY : FUNCTION_COP_CAPABILITY;
        entries.push({
            name: copName,
            title: this.copDisplayTitle(role, lang),
            adjustable: false,
            description: lang === 'sv'
                ? "Verkningsgrad (COP) senaste 30 dagarna: levererad energi delat med använd"
                : "Efficiency (COP) over the last 30 days: delivered energy divided by energy used",
            detected: supported(copName)
        });
        return entries;
    }

    // The tank dropdown's contents for a role, or null when this role/model has no tank. The
    // catalogue is model data (ModelProfile.hotwaterTank) so the views render whatever a profile
    // offers and know nothing about NIBE's product line.
    private tankChoices(role: Role) {
        const catalogue = this.profile.hotwaterTank;
        if (role !== 'hotwater' || !catalogue)
            return null;
        const lang = this.homey.i18n.getLanguage() === 'sv' ? 'sv' : 'en';
        return {
            defaultInletC: DEFAULT_INLET_C,
            minLitres: MIN_TANK_LITRES,
            maxLitres: MAX_TANK_LITRES,
            tanks: catalogue.tanks.map((tank) => ({
                id: tank.id, litres: tank.litres, name: tank.name[lang] || tank.name.en
            }))
        };
    }

    private nextDeviceId(ip: string, role: Role) {
        const used = new Set(this.getDevices().map(d => d.getData().id));
        const base = `${ip}#${role}`;
        let id = base;
        for (let n = 2; used.has(id); n++) id = `${base}#${n}`;
        return id;
    }

    private deviceTemplate(ip: string, role: Role, recommendations: Recommendations,
                           samples: Record<string, RegisterSample>, transport?: PairTransport,
                           addresses: Record<string, number> = {}, choices?: any) {
        const language = this.homey.i18n.getLanguage();
        const selection = resolveSetup(this.profile, role, {mode: 'pair', recommendations, samples, addresses, choices});
        const options: {[name: string]: any} = {};
        for (const register of roleRegisters(this.profile, role))
            if (this.options(register.name))
                options[register.name] = this.options(register.name);
        // Options for every extra capability the role could carry (energy pair, COP, main's
        // on/off) so each is created with its role-specific title — otherwise
        // getCapabilityOptions() throws "Invalid Capability" for the COP sensors on first init.
        for (const extra of possibleExtraCapabilities(this.profile, role)) {
            const opt = extraCapabilityOptions(role, extra, this.profile);
            if (opt)
                options[extra] = opt;
        }
        // Only carry port/unit-id into the device settings when the model actually uses them
        // (F pairing entered them) — keeps S device settings unchanged (just {address}).
        const settings: {address: string; port?: number; unitId?: number; addressMode?: string} = {address: ip};
        if (transport?.addressMode)
            settings.addressMode = transport.addressMode;
        if (transport?.port)
            settings.port = transport.port;
        if (transport?.unitId)
            settings.unitId = transport.unitId;
        // Homey uses the first onoff-family capability as the tile's on/off, so put this role's
        // designated primary on/off (its enable register, or Main's bare `onoff`) first.
        const caps = capabilitySyncPlan(this.profile, role, selection, []).wanted;
        // Preserve the view's display order, including derived capabilities.
        const order = this.candidateGroups(role, recommendations, Object.keys(samples).length ? samples : undefined)
            .flatMap(group => group.caps.map(c => c.name));
        const ranks = new Map(order.map((name, i) => [name, i]));
        const position = (name: string) => ranks.get(name) ?? order.length;
        caps.sort((a, b) => position(a) - position(b));
        const primary = this.profile.role.primaryOnoff?.[role];
        const orderedCaps = primary && caps.includes(primary)
            ? [primary, ...caps.filter((name) => name !== primary)]
            : caps;
        this.logCapabilityMapping(role, orderedCaps, selection, samples);
        return {
            name: roleNames[role][language] || roleNames[role].en,
            class: deviceClass(this.profile, role, selection),
            data: {id: this.nextDeviceId(ip, role), role},
            settings,
            store: {selection, ...(this.appVersion() ? {featuresSeen: this.appVersion()} : {}),
                ...(choices?.indoorSensors && role === 'heating' && this.profile.indoorSensorFeed
                ? {indoorSensors: choices.smart?.mode === 'autopilot' && choices.indoorSensors.state === 'read'
                    ? readOnlyIndoorConfig(choices.indoorSensors) : cleanIndoorConfig(choices.indoorSensors)} : {})},
            icon: `/${role}.svg`,
            capabilities: orderedCaps,
            capabilitiesOptions: options
        };
    }

    // What each capability on the device about to be created is actually reading, and what was
    // left off and why. Most capabilities are one register and the name says so, but the
    // derived ones — the energy pair and the COP sensors — have no register at all, and that
    // is precisely where a pump that can't populate them looks identical to one that can.
    private logCapabilityMapping(role: Role, caps: string[], selection: Selection,
                                 samples: Record<string, RegisterSample>) {
        if (!this.debugEnabled())
            return;
        const detail = (name: string): string => {
            const register = this.profile.registerByName[name];
            if (register) {
                const probe = samples[name];
                const state = !probe ? 'not sampled'
                    : probe.read ? `read${probe.moved ? ', moved' : `, steady at ${probe.value ?? '?'}`}`
                        : 'NO READ';
                const kind = register.direction === Dir.In ? 'input' : 'holding';
                return `${kind} ${register.address} (${state})`;
            }
            // The derived ones: name the registers they are computed from, since that is what
            // determines whether they can ever hold a value.
            const {powerSources, totalProductionRegister, totalConsumptionRegister} = this.profile.role;
            const power = powerSources.flat().join(' | ') || 'none declared';
            if (name === METER_CAPABILITY || name === ACTIVE_POWER_CAPABILITY)
                return `derived by the energy allocator from power source ${power}`;
            if (name === TOTAL_COP_CAPABILITY)
                return `derived from ${totalProductionRegister} / ${totalConsumptionRegister}`;
            if (name === FUNCTION_COP_CAPABILITY)
                return `derived from ${this.profile.role.producedRegisterForRole[role]} `
                    + `and the allocator's used energy (power source ${power})`;
            return 'derived (no register)';
        };

        this.debug(`Pairing ${role}: ${caps.length} capabilities`);
        for (const name of caps)
            this.debug(`    ${name}  <-  ${detail(name)}`);
        const off = Object.entries(selection.overrides ?? {})
            .filter(([, enabled]) => !enabled)
            .map(([name]) => name);
        if (off.length)
            this.debug(`  left off (nothing read during detection): ${off.join(', ')}`);
        const groupsOff = Object.entries(selection.groups)
            .filter(([, on]) => !on).map(([id]) => id);
        if (groupsOff.length)
            this.debug(`  feature groups not selected: ${groupsOff.join(', ')}`);
    }

    private roleDescription(role: Role): string {
        if (role === 'main')
            return this.homey.__('pair.devices.main_desc');
        return (roleGroups[role] as GroupId[])
            .filter((group) => group !== 'core')
            .map((group) => this.homey.__(`groups.${group}`) || group)
            .join(', ');
    }

    // `samples` is undefined when detection was skipped. Nothing is known about the pump then, so
    // every capability counts as detected, except an opt-in register, which stays off until
    // something has read it. The view stores a capability that is not detected as switched off,
    // so an empty sample map here created devices with almost nothing on them.
    private candidateGroups(role: Role, recommendations: Recommendations,
                            samples: Record<string, RegisterSample> | undefined) {
        const lang = this.homey.i18n.getLanguage() as 'en' | 'sv';
        // This order also drives the server-side capability list.
        const declared = this.profile.role.displayOrder?.[role] ?? [];
        const rank = (name: string) => {
            const at = declared.indexOf(name);
            return at === -1 ? Number.MAX_SAFE_INTEGER : at;
        };
        const capsFor = (id: GroupId) => {
            if (id === 'energy')
                return this.energyGroupEntries(role, lang, samples)
                    .filter((entry) => !entry.advanced)
                    .map((entry) => ({name: entry.name, title: entry.title, detected: entry.detected}));
            const caps = this.profile.registers
                .filter((register) => register.group === id
                    && (!register.role || register.role === role)
                    && !register.retired && !register.advanced
                    && isSelectableRegister(register, this.profile.pickerPrimary))
                .sort((a, b) => rank(a.name) - rank(b.name))
                .map((register) => ({
                    name: register.name,
                    title: this.regToAutofill(register).name,
                    detected: samples ? (samples[register.name]?.read ?? false) : !register.optIn
                }));
            // Include the derived estimate next to its source sensors.
            if (id === 'hotwater' && role === 'hotwater' && this.profile.hotwaterTank)
                for (const cap of HOTWATER_TANK_CAPABILITIES.filter((name) => !ADVANCED_EXTRAS.includes(name)))
                    caps.push({
                        name: cap,
                        title: this.extraDisplayTitle(role, cap, lang),
                        detected: samples
                            ? extraCapabilitySupport(
                                this.profile, role, (name) => samples[name])[cap]
                            : true
                    });
            // The ERS efficiency figure has no row of its own (it rides BT20, BT22 and BT23), but
            // for the same reason as above it is listed where detection read all three, so a
            // freshly paired Main shows it beside its sensors and not at the end of the tile.
            if (id === 'ventilation' && role === 'main' && samples
                && extraCapabilitySupport(this.profile, role, (name) => samples[name])[HEAT_RECOVERY_CAPABILITY])
                caps.push({
                    name: HEAT_RECOVERY_CAPABILITY,
                    title: this.extraDisplayTitle(role, HEAT_RECOVERY_CAPABILITY, lang),
                    detected: true
                });
            return caps;
        };
        return (roleGroups[role] as GroupId[])
            .map((id) => ({
                id,
                name: id === 'core'
                    ? (this.homey.__('groups.core') || 'Core')
                    : (this.homey.__(`groups.${id}`) || id),
                fixed: id === 'core',
                selected: id === 'core' ? true : !!(recommendations[id] ? recommendations[id]!.recommended : true),
                caps: capsFor(id)
            }))
            .filter((group) => group.caps.length > 0);
    }

    // The source choices belonging to one role, localised for the view. Each entry becomes a
    // radio group under that capability's row; a register whose candidates all read the same
    // thing never gets here, because detection only reports two or more live candidates.
    private choicesForRole(role: Role, choices: SourceChoices) {
        const language = this.homey.i18n.getLanguage() as 'en' | 'sv';
        const mine = new Set(roleRegisters(this.profile, role).map((register) => register.name));
        const entries: Record<string, {address: number; label: string; value?: number}[]> = {};
        for (const [name, sources] of Object.entries(choices)) {
            if (!mine.has(name))
                continue;
            entries[name] = sources.map((source) => ({
                address: source.address,
                label: source.label[language] || source.label.en,
                value: source.value
            }));
        }
        return entries;
    }

    private pairingCandidates(ip: string, detection: DetectionResult | null, transport?: PairTransport) {
        const recommendations = detection?.recommendations ?? {};
        const samples = detection?.samples;
        const paired = new Set(this.getDevices().filter(d => d.getSettings().address === ip)
            .map(d => roleOf(d.getData())));
        return allRoles
            .filter(role => !paired.has(role))
            .map((role) => ({
                role,
                name: roleNames[role][this.homey.i18n.getLanguage()] || roleNames[role].en,
                description: this.roleDescription(role),
                checkedByScan: !!detection,
                detected: role === 'main'
                    ? true
                    : (roleGroups[role] as GroupId[])
                        .some((group) => group !== 'core' && group !== 'energy'
                            && recommendations[group]?.recommended),
                device: this.deviceTemplate(ip, role, recommendations, samples ?? {}, transport,
                                            detection?.addresses ?? {}),
                groups: this.candidateGroups(role, recommendations, samples),
                // Only the choices for registers this role owns — the heating device asks which
                // sensor its indoor temperature comes from, and no other role should.
                choices: this.choicesForRole(role, detection?.choices ?? {}),
                // null for every role but hot water, which is how the view knows not to render
                // a tank picker on the pool device.
                tanks: this.tankChoices(role),
                // Smart mode is set up in pairing for the functions that have one here.
                smart: (role === 'heating' && !!this.profile.autopilotFeed)
                    || (role === 'hotwater' && (!!this.profile.autopilotHotwater || !!this.profile.spaSwitches)),
                indoorSupported: !!this.profile.indoorSensorFeed
            }));
    }

    // Discovery transport/probe for this model: sweep the profile's default port, verify with
    // the profile's probe register (offset applied).
    private discoveryOptions(transport?: PairTransport): DiscoveryOptions {
        return this.probeOptions(this.pairingTransport(transport));
    }

    private probeOptions(transport: Transport): DiscoveryOptions {
        const probe = this.profile.detection.discoveryProbe;
        const typeAddress = this.profile.pumpInfo?.typeAddress;
        return {
            ...transport,
            probeAddress: probe.address - (transport.addressBase ?? 0),
            confirmAddress: typeAddress === undefined ? undefined : typeAddress - (transport.addressBase ?? 0),
            direction: probe.direction,
            scale: probe.scale,
            min: probe.min,
            max: probe.max
        };
    }

    // The devices of one pump: everything paired at that address, by any of this app's drivers,
    // so a pump's Room sensors move with it.
    private pumpDevices(host: string): any[] {
        const drivers = Object.values(this.homey.drivers.getDrivers()) as Driver[];
        return drivers.flatMap((driver) => driver.getDevices() as any[])
            .filter((device) => device.getSettings?.().address === host);
    }

    private pairingIdentity(host: string) {
        const members = this.pumpDevices(host);
        if (members.some(device => device.profile !== this.profile))
            throw new Error('This address is already paired with a different pump driver.');
        return sharedPumpId(members);
    }

    // Every address any of this app's drivers has a device at — a pump the user paired under the
    // other series still owns its address.
    private pairedAddresses(): Set<string> {
        const drivers = Object.values(this.homey.drivers.getDrivers()) as Driver[];
        return new Set(drivers.flatMap((driver) =>
            (driver.getDevices() as any[]).map((device) => String(device.getSettings?.().address))));
    }

    async configurePump(initiator: any, old: any, next: any, changed: string[]) {
        const from = String(old.address);
        const to = String(next.address ?? '');
        if (!to || /\s/.test(to)) throw new Error(this.homey.__('pair.valid_ip_address'));
        const devices = this.pumpDevices(from);
        if (!devices.includes(initiator)) devices.push(initiator);
        if (from !== to && (this.pairedAddresses().has(to) || existingConnection(to)))
            throw new Error(this.homey.__('connection.address_in_use', {host: to}));
        const transport = this.validatePairTransport(next);
        const patch: Record<string, any> = {};
        if (from !== to) patch.address = to;
        if (changed.some(key => ['port', 'unitId', 'addressMode', 'address'].includes(key))) {
            if (devices.some(d => d.smartMode?.() === 'autopilot' || d.getStoreValue?.(TAKEOVER_STORE) || d.getStoreValue?.(MIN_SUPPLY_STORE)
                || d.getStoreValue?.('pairedSmartMode')?.mode === 'autopilot'))
                throw new Error('Turn off Autopilot and let the pump settings be restored before changing the pump address.');
            if (devices.some(d => d.indoorBusy?.() || managesIndoor(d.getStoreValue('indoorSensors'))))
                throw new Error('Return to your NIBE sensor in Repair before changing the pump address.');
            Object.assign(patch, transport);
        }
        if (changed.includes('pollInterval')) {
            if (clampPollSeconds(next.pollInterval) !== next.pollInterval)
                throw new Error('Invalid poll interval');
            patch.pollInterval = next.pollInterval;
        }
        await applyPumpEdit(devices, initiator, from, next, patch);
        this.suggested.delete(from);
    }

    // The subnet sweep behind relocatePump(), as a method so tests can stand in for the network.
    private sweep(localAddress: string, exclude: Set<string>, options: DiscoveryOptions) {
        return discoverPumps(localAddress, exclude, options);
    }

    // A model code is shared by many pumps. Discovery can suggest an address, never
    // transfer authority to send commands. Only an explicit settings edit moves devices.
    private suggested = new Map<string, string>();
    private relocating = new Set<string>();

    async relocatePump(from: string, transport: Transport, stillMissing = () => true): Promise<string | undefined> {
        if (this.relocating.has(from))
            return undefined;
        this.relocating.add(from);
        try {
            const devices = this.pumpDevices(from);
            const stored = Number(devices.map((d) => d.getSettings().heatpump_type).find((v) => v));
            const modelCode = Number.isFinite(stored) && stored > 0 ? stored : undefined;
            const typeAddress = this.profile.pumpInfo?.typeAddress;
            const localAddress = await this.homey.cloud.getLocalAddress();
            this.log(`Pump at ${from} unreachable — searching the network for it `
                + `(model code ${modelCode ?? 'unknown'})`);
            const found = await this.sweep(localAddress, this.pairedAddresses(), {
                ...this.probeOptions(transport),
                identityAddress: typeAddress === undefined ? undefined
                    : typeAddress - (transport.addressBase ?? 0)
            });
            const {pick, matches} = choosePumpCandidate(found, modelCode);
            const seen = found.map((p) => `${p.address}${p.identity === undefined ? '' : ` (model ${p.identity})`}`);
            if (!pick) {
                this.log(`Search for the pump at ${from}: ${matches.length === 0
                    ? `no unpaired pump${modelCode === undefined ? '' : ' of the same model'} found`
                    : `${matches.length} candidates, not moving`}`
                    + (seen.length ? ` — responders: ${seen.join(', ')}` : ''));
                return undefined;
            }
            // Re-check: a pairing or a manual edit may have claimed the address mid-sweep.
            if (!stillMissing() || !this.pumpDevices(from).length || this.pairedAddresses().has(pick.address))
                return undefined;
            if (this.suggested.get(from) !== pick.address) {
                this.log(`Possible new address for ${from}: ${pick.address}. Waiting for the owner to confirm in settings.`);
                await this.homey.notifications.createNotification({
                    excerpt: this.homey.__('connection.candidate', {from, to: pick.address})
                });
                this.suggested.set(from, pick.address);
            }
            return pick.address;
        } finally {
            this.relocating.delete(from);
        }
    }

    // A pump whose every register answers 0xFFFF: log the reads under other unit IDs, the host's
    // other ports, and every Modbus responder on the subnet. See diagnoseNoData() in discovery.ts.
    async diagnoseNoData(host: string, transport: Transport): Promise<void> {
        const base = transport.addressBase ?? 0;
        const addresses = [this.profile.detection.discoveryProbe.address, this.profile.pumpInfo?.typeAddress]
            .filter((address): address is number => address !== undefined)
            .map((address) => address - base);
        const localAddress = net.isIP(host)
            ? await this.homey.cloud.getLocalAddress().catch(() => undefined) : undefined;
        this.log(`No-data diagnostic for ${host}: reading input ${addresses.join(', ')} (wire addresses)`);
        const lines = await this.diagnose(host, localAddress, {port: transport.port, unitId: transport.unitId, addresses});
        for (const line of lines)
            this.log(`  ${line}`);
    }

    // The network side of diagnoseNoData(), as a method so tests can stand in for the network.
    private diagnose(...args: Parameters<typeof diagnoseNoData>) {
        return diagnoseNoData(...args);
    }

    private validatePairTransport(data: any): PairTransport {
        if (!this.profile.addressModes) return {};
        const port = Number(data?.port ?? 502);
        const unitId = Number(data?.unitId ?? 1);
        const addressMode = data?.addressMode ?? Object.keys(this.profile.addressModes)[0];
        if (!Number.isInteger(port) || port < 1 || port > 65535
            || !Number.isInteger(unitId) || unitId < 1 || unitId > 247
            || !this.profile.addressModes[addressMode])
            throw new Error(this.homey.__('pair.gateway.invalid'));
        return {port, unitId, addressMode};
    }

    private pairingTransport(transport?: PairTransport): Transport {
        return {
            port: transport?.port || this.profile.transport.port,
            unitId: transport?.unitId || this.profile.transport.unitId,
            addressBase: this.profile.addressModes?.[transport?.addressMode ?? ""]?.addressBase ?? this.profile.addressBase
        };
    }

    // Reject malformed drafts at the session boundary. The migration resolver
    // remains tolerant of legacy settings, including an explicit "none".
    private validateTank(role: Role, value: any) {
        const catalogue = this.profile.hotwaterTank;
        if (!catalogue || role !== 'hotwater' || value == null) return;
        const valid = value.tankId === 'custom'
            ? Number.isInteger(value.litres) && value.litres >= MIN_TANK_LITRES && value.litres <= MAX_TANK_LITRES
            : value.tankId === 'none' || catalogue.tanks.some(tank => tank.id === value.tankId);
        if (!valid) throw new Error(this.homey.__('pair.setup.volume_range'));
    }

    private registerIndoorHandlers(session: SetupSession, device?: any, check = () => {}) {
        session.setHandler('get_indoor_sensors', async () => indoorChoices(this.homey, device?.getStoreValue('indoorSensors')?.sensors ?? []));
        session.setHandler('validate_indoor_sensors', async (raw: any) => {
            const config = cleanIndoorConfig(raw);
            return {config, value: averageSensors(config, await indoorInventory(this.homey))};
        });
        if (device && roleOf(device.getData()) === 'heating') {
            session.setHandler('indoor_status', async () => device.indoorSetupStatus());
            session.setHandler('activate_indoor', async (raw: any) => { check(); return device.activateIndoor(raw); });
            session.setHandler('read_indoor', async (raw: any) => { check(); return device.readIndoorForAutopilot(raw); });
            session.setHandler('stop_reading_indoor', async () => { check(); return device.stopReadingIndoor(); });
            session.setHandler('pause_indoor', async () => { check(); return device.pauseIndoor(); });
            session.setHandler('deactivate_indoor', async () => { check(); return device.deactivateIndoor(); });
        }
    }

    // Cache one completed probe per accepted endpoint. A cancelled probe can
    // finish late, even after its replacement has started in the same view.
    private detectionSession(session: SetupSession, run: SetupRun, mode: 'pair' | 'repair',
                             probe: (progress: (pass: number, passes: number) => void,
                                     signal: AbortSignal) => Promise<DetectionResult>,
                             checkEndpoint: () => void = () => {}) {
        let result: DetectionResult | null = null;
        let active: AbortController | undefined;
        const cancel = () => {
            active?.abort();
            active = undefined;
        };
        let onClose: (() => void) | undefined;
        session.setHandler('disconnect', async () => { cancel(); onClose?.(); });
        session.setHandler('showView', async (viewId: string) => {
            if (viewId !== 'detect') cancel();
        });
        session.setHandler('start_detection', async () => {
            checkEndpoint();
            if (result) {
                session.emit('detection_done', {}).catch(() => {});
                return true;
            }
            if (active) return true;
            const controller = new AbortController();
            active = controller;
            const progress = (pass: number, passes: number) => {
                if (active === controller)
                    session.emit('detection_progress', {pass, passes}).catch(() => {});
            };
            const detect = async () => {
                try {
                    const detected = await probe(progress, controller.signal);
                    if (active !== controller) return;
                    checkEndpoint();
                    result = detected;
                    const read = Object.values(result.samples).filter(s => s.read).length;
                    this.log(`${mode} detection done: ${read}/${this.profile.registers.length} registers responded — `
                        + this.recommendationSummary(result.recommendations));
                    this.trackDetection(run, mode, result);
                    session.emit('detection_done', {}).catch(() => {});
                } catch (error) {
                    if (active !== controller) return;
                    this.error(`${mode} detection failed`, error);
                    run.failed('detection');
                    this.trackFailedDetection(run, mode);
                    session.emit('detection_failed', {message: this.detectionFailure(error)}).catch(() => {});
                } finally {
                    if (active === controller) active = undefined;
                }
            };
            void detect();
            return true;
        });
        return {
            onClose: (handler: () => void) => { onClose = handler; },
            current: () => { checkEndpoint(); return result; },
            reset: () => { cancel(); result = null; }
        };
    }

    async onPair(pairSession: PairSession): Promise<void> {
        this.log('onPair: pairing session started');
        const run = new SetupRun(this.homey, 'pair', this.id);
        const session = run.watch(pairSession);
        let ipAddress: string | null = null;
        let pumpId: string = randomUUID();
        let pairTransport: PairTransport = {};
        const detection = this.detectionSession(session, run, 'pair', (onProgress, signal) => {
            if (!ipAddress) throw new Error('Select a pump before starting detection.');
            const live = existingConnection(ipAddress);
            if (live && !live.matchesProfile(this.profile))
                throw new Error('This address is already paired with a different pump driver. Remove that device before changing series.');
            const viaLive = !!(live && live.isConnected());
            this.log(`onPair detection: starting for ${ipAddress} via `
                + `${viaLive ? 'existing live connection' : 'new probe socket'} `
                + `(${this.profile.registers.length} registers × ${PROBE_PASSES} passes)`);
            return viaLive
                ? live!.probe(onProgress, signal)
                : probeHost(this.profile, ipAddress, this.pairingTransport(pairTransport), onProgress, signal);
        });

        session.setHandler('get_connection_options', async () => ({addressModes: this.profile.addressModes ?? {}}));
        session.setHandler('discover', async (options: any) => {
            // Scans are speculative. Only accepting an endpoint may replace the
            // transport against which the session cached its detection.
            const scanTransport = this.validatePairTransport(options);
            const localAddress = await this.homey.cloud.getLocalAddress();
            const pairedAddresses = this.getDevices().map((device) => String(device.getSettings().address));
            this.log(`onPair discover: scanning subnet from ${localAddress}, skipping ${pairedAddresses.length} paired IP(s)`);
            const probe = this.profile.detection.discoveryProbe;
            const found = await discoverPumps(localAddress, new Set(pairedAddresses),
                this.discoveryOptions(scanTransport), (done, total) =>
                    session.emit('discovery_progress', {done, total, request: options?.request}).catch(() => {}));
            const byAddress = new Map(found.map((pump) => [pump.address, pump]));
            for (const address of new Set(pairedAddresses)) {
                if (byAddress.has(address))
                    continue;
                const connection = existingConnection(address);
                if (!connection?.isConnected())
                    continue;
                const raw = await connection.readRegisterRaw({address: probe.address, direction: Dir.In} as Register);
                byAddress.set(address, {
                    address,
                    outdoorTemperature: raw === undefined ? undefined : signedValue(raw) / probe.scale
                });
            }
            const pumps = [...byAddress.values()];
            if (!pumps.length) run.failed('discover_none');
            this.log(`onPair discover: found ${pumps.length} pump(s):`, JSON.stringify(pumps));
            return pumps;
        });

        session.setHandler('ip_address_entered', async (data) => {
            this.log('onPair: ip_address_entered:', data);
            if (!net.isIP(data.ipaddress))
                throw new Error(this.homey.__('pair.valid_ip_address'));
            const transport = this.validatePairTransport(data);
            const live = existingConnection(data.ipaddress);
            if (live && (!live.matchesProfile(this.profile) || !live.matchesTransport(this.pairingTransport(transport))))
                throw new Error('This address is already in use with different pump settings.');
            const known = this.pairingIdentity(data.ipaddress);
            if (ipAddress !== data.ipaddress || JSON.stringify(pairTransport) !== JSON.stringify(transport)) {
                if (verified || verifying || closed) throw new Error(this.homey.__('pair.setup.restart'));
                detection.reset();
                pumpId = known ?? randomUUID();
            }
            ipAddress = data.ipaddress;
            pairTransport = transport;
            return true;
        });

        run.registerHandlers(session, message => this.log(message));
        this.registerIndoorHandlers(session);
        this.registerHomeSetupHandlers(session, !!this.profile.autopilotFeed);
        // What Verify changed on the pump, to put back if pairing ends without a Heating device.
        let verified: {undo: [string, boolean][]} | null = null;
        let verifying = false, closed = false;
        const preview = new ExpensiveSetup(this.homey);
        registerExpensive(session, preview);
        session.setHandler('smart_status', async (data: any) =>
            this.pairSmartStatus(data?.role, ipAddress!, pairTransport, detection.current()));
        session.setHandler('activate_autopilot', async () => {
            if (!ipAddress || editingPump(ipAddress) || verified || verifying || closed || this.getDevices().some(d =>
                d.getSettings().address === ipAddress && roleOf(d.getData()) === 'heating'))
                throw new Error('Restart Heating setup before verifying this pump.');
            if (!this.profile.autopilotFeed) throw new Error(this.homey.__('autopilot.heating.verify.not_heating'));
            verifying = true;
            const host = ipAddress;
            try {
                const real = (await this.outdoorFacts()).outdoor ?? undefined;
                if (closed || editingPump(host)) throw new Error(this.homey.__('pair.setup.restart'));
                const result = await withPump(this.profile, host, this.pairingTransport(pairTransport),
                    (pump) => verifyOnPump(pump, this.profile, real, (ms) => new Promise((r) => this.homey.setTimeout(r, ms))));
                verified = {undo: result.undo};
                this.log(`onPair: Autopilot heating verified on the pump (fed ${result.fed} °C).`);
                return {fed: result.fed};
            } catch (error: any) {
                if (error instanceof VerifyError) throw new Error(this.homey.__(`autopilot.heating.verify.${error.reason}`));
                throw error;
            } finally {
                verifying = false;
                if (closed) restoreUnpaired();
            }
        });
        const restoreUnpaired = () => {
            if (!verified?.undo.length || !ipAddress) return;
            const undo = verified.undo, host = ipAddress;
            // Done pairing creates the devices before the session closes; give Homey a moment.
            this.homey.setTimeout(() => {
                if (this.getDevices().some((d: any) => d.getSettings().address === host && roleOf(d.getData()) === 'heating')) return;
                withPump(this.profile, host, this.pairingTransport(pairTransport), (pump) => undoOnPump(pump, undo))
                    .then(() => this.log('onPair: pairing ended without Heating; Smart price adaption put back.'))
                    .catch((error) => this.error('onPair: could not put Smart price adaption back', error));
            }, 10_000);
        };
        detection.onClose(() => {
            preview.cancel();
            closed = true;
            if (!verifying) restoreUnpaired();
        });

        session.setHandler('get_context', async () => ({
            mode: 'pair',
            address: ipAddress,
            ...pairTransport,
            addressLabel: this.profile.addressModes?.[pairTransport.addressMode ?? '']?.label,
            driverId: this.id,
            slowDetection: !!this.profile.addressModes,
            analyticsConsent: analyticsConsent(this.homey),
            appPermissions: hasAppPermissions(this.homey.version),
            indoorSupported: !!this.profile.indoorSensorFeed
        }));

        session.setHandler('get_detection', async () => detection.current());

        session.setHandler('resolve_pairing_device', async (choices: any) => {
            if (!ipAddress || closed || verifying || editingPump(ipAddress) || !allRoles.includes(choices?.role)
                || this.getDevices().some(d => d.getSettings().address === ipAddress && roleOf(d.getData()) === choices.role))
                throw new Error('This device is no longer available for pairing.');
            const live = existingConnection(ipAddress);
            if (live && (!live.matchesProfile(this.profile) || !live.matchesTransport(this.pairingTransport(pairTransport))))
                throw new Error('Pump settings changed. Restart pairing.');
            const identity = this.pairingIdentity(ipAddress);
            if (identity && identity !== pumpId)
                throw new Error('Pump identity changed. Restart pairing.');
            const result = detection.current();
            this.validateTank(choices.role, choices.hotwater);
            const template = this.deviceTemplate(ipAddress, choices.role, result?.recommendations ?? {}, result?.samples ?? {},
                pairTransport, result?.addresses, choices);
            const sibling = this.getDevices().find(d => d.getSettings().address === ipAddress);
            const interval = sibling?.getSettings().pollInterval;
            if (interval !== undefined) Object.assign(template.settings, {pollInterval: interval});
            if (choices.smart && !((choices.role === 'heating' && this.profile.autopilotFeed)
                || (choices.role === 'hotwater' && this.profile.autopilotHotwater)))
                throw new Error('Smart mode is unavailable for this device.');
            const extras = pairingAnswers(choices.role, choices.smart, !!verified);
            if (choices.role === 'hotwater' && choices.smart?.mode === 'autopilot' && !template.store.selection.hotwater?.litres)
                throw new Error(this.homey.__('autopilot.hotwater_setting.no_tank'));
            return {...template, store: {...template.store, ...extras, pumpId}};
        });

        session.setHandler('get_pairing_devices', async () => {
            const result = detection.current();
            const candidates = this.pairingCandidates(ipAddress!, result, pairTransport);
            this.log(`onPair get_pairing_devices: offering ${candidates.length} device(s) —`,
                candidates.map((c) => `${c.role}${c.detected ? '*' : ''}`).join(', '),
                result ? '' : '(detection skipped → all enabled)');
            return candidates;
        });
    }

    async onRepair(repairSession: PairSession, device: any): Promise<void> {
        const role = roleOf(device.getData());
        const run = new SetupRun(this.homey, 'repair', this.id, role);
        const session = run.watch(repairSession);
        const endpoint = () => {
            const {address, port, unitId, addressMode} = device.getSettings();
            return JSON.stringify([address, port, unitId, addressMode]);
        };
        const opened = endpoint();
        const checkEndpoint = () => {
            if (opened !== endpoint() || editingPump(device.getSettings().address))
                throw new Error(this.homey.__('pair.setup.restart'));
        };
        this.log(`onRepair: started for role ${role} —`,
            JSON.stringify(device.getStoreValue('selection') ?? null));
        const detection = this.detectionSession(session, run, 'repair',
            (progress, signal) => device.probeForDetection(progress, signal), checkEndpoint);

        run.registerHandlers(session, message => this.log(message));
        const checkSelection = () => {
            checkEndpoint();
            if (device.savingSelection || device.indoorBusy())
                throw new Error(this.homey.__('pair.setup.review_again'));
        };
        this.registerIndoorHandlers(session, device, checkSelection);
        const spa = this.profile.spaSwitches;
        const smart = (role === 'heating' && !!this.profile.autopilotFeed)
            || (role === 'hotwater' && (!!this.profile.autopilotHotwater || !!spa))
            || (role === 'pool' && !!spa?.poolInfluence) || (role === 'cooling' && !!spa?.cooling);
        if (smart) {
            const checked = this.checkedSession(session, checkEndpoint);
            this.registerSmartModeHandlers(checked, device);
            if (role === 'heating') {
                const preview = device.expensiveSetup().visit();
                registerExpensive(checked, preview);
                detection.onClose(() => preview.cancel());
            }
        }

        // Main has the home's own settings once Autopilot runs for something.
        const home = role === 'main' && device.carriesAway();
        if (home) this.registerHomeSetupHandlers(this.checkedSession(session, checkEndpoint), false);

        const seen = () => device.getStoreValue('featuresSeen');
        session.setHandler('get_context', async () => ({
            mode: 'repair', smart, home,
            installed: device.getCapabilities(),
            address: device.getSettings().address,
            deviceName: device.getName(),
            slowDetection: !!this.profile.addressModes,
            role,
            indoorSensors: device.getStoreValue('indoorSensors') ?? null,
            indoorNativeAddress: device.getStoreValue('indoorNativeAddress') ?? 116,
            // A feature already on the device is not news, whichever version brought it.
            groups: this.groupInfo(role).map(group => ({...group, registers: group.registers.map((register: any) =>
                ({...register, isNew: addedAfter(register.since, seen()) && !device.hasCapability(register.name)}))})),
            selection: (device.getStoreValue('selection') ?? null) as Selection | null,
            // Only the hot water view uses this, but the role is right here and inferring it in
            // the view from which groups came back would break the day a group moves.
            tanks: this.tankChoices(role),
            analyticsConsent: analyticsConsent(this.homey),
            appPermissions: hasAppPermissions(this.homey.version),
            indoorSupported: !!this.profile.indoorSensorFeed,
            powerLimit: role === 'main' && this.profile.powerLimit
                ? {isNew: addedAfter(this.profile.powerLimit.since, seen())} : null
        }));

        // The pump holds this setting, so it is read when the page opens and changed when Repair saves.
        session.setHandler('power_limit_status', async () => {
            checkEndpoint();
            return device.powerLimitStatus();
        });
        session.setHandler('set_power_limit', async (data: any) => {
            checkSelection();
            return device.setUpPowerLimit(data?.on === true);
        });

        // Missing readings inform the review. An installed feature stays selected by default.
        session.setHandler('get_detection', async () => {
            const result = detection.current();
            return result
                ? {
                    ...result,
                    unsupported: this.unsupportedCapabilities(role, result),
                    values: this.foundValues(role, result),
                    // Overwrite the raw choices with the role-filtered, localised form the view
                    // expects — same shape the pairing flow hands over in `pairingCandidates`.
                    choices: this.choicesForRole(role, result.choices)
                }
                : null;
        });

        // The client reviews the same plan the device will apply. A token is valid
        // for one session, one draft and the same installed state only.
        const plan = (raw: any) => {
            checkSelection();
            this.validateTank(role, raw?.hotwater);
            const stored = device.getStoreValue('selection') as Selection | undefined;
            const indoor = device.getStoreValue('indoorSensors');
            const result = detection.current();
            const discard = role === 'heating' && raw?.discardPending === true && indoor?.state === 'pending';
            // Pausing an external feed leaves its display on BT50. A return to native
            // without a source picker must use the previous address, even after Skip.
            const choices = discard && !raw?.sources?.measure_temperature && stored?.addresses?.measure_temperature === 26
                ? {...raw, sources: {...raw.sources, measure_temperature: device.getStoreValue('indoorNativeAddress') ?? 116}}
                : raw;
            const selection = resolveSetup(this.profile, role, {
                mode: 'repair', choices, stored, samples: result?.samples ?? {}, addresses: result?.addresses,
                indoorActive: indoor?.state === 'active'
            });
            const installed = [...device.getCapabilities()].sort();
            const preview = device.previewCapabilities?.(selection);
            const wanted: string[] = preview?.wanted ?? capabilitySyncPlan(this.profile, role, selection, installed).wanted;
            const toRemove = installed.filter(name => !wanted.includes(name));
            const toAdd = wanted.filter(name => !installed.includes(name));
            const signature = JSON.stringify({stored, selection, installed, indoor, discard, toRemove, toAdd, mode: preview?.smart});
            const unchanged = !discard && !toRemove.length && !toAdd.length && isDeepStrictEqual(stored, selection);
            return {selection, toRemove, toAdd, discard, signature, unchanged};
        };
        let reviewed: {token: string; signature: string} | undefined;
        const featureLabels = () => {
            const titles = new Map(this.groupInfo(role).flatMap(group =>
                group.registers.map(r => [r.name, r.title] as const)));
            return (name: string) => titles.get(name) || this.extraDisplayTitle(role, name,
                this.homey.i18n.getLanguage() === 'sv' ? 'sv' : 'en');
        };
        session.setHandler('preview_selection', async (raw) => {
            const {signature, toRemove, toAdd, discard, unchanged} = plan(raw);
            const label = featureLabels();
            reviewed = {signature, token: randomUUID()};
            return {token: reviewed.token, remove: toRemove.map(label), add: toAdd.map(label), discard, unchanged};
        });
        session.setHandler('selection_done', async (raw) => {
            const {selection, signature, toRemove, discard} = plan(raw);
            if (!reviewed || reviewed.token !== raw?.token || reviewed.signature !== signature
                || (toRemove.length && raw.confirmRemoval !== true))
                throw new Error(this.homey.__('pair.setup.review_again'));
            reviewed = undefined;
            this.log('onRepair: selection:', JSON.stringify(selection));
            try {
                await device.applySelection(selection, discard);
            } catch (error) {
                const failed = (error as {failedCapabilities?: string[]})?.failedCapabilities;
                if (!failed) throw error;
                throw new Error(this.homey.__('pair.setup.saved_retry') + ' · ' + failed.map(featureLabels()).join(', '));
            }
            // Without a scan nothing was marked, so the marks are kept for the next Repair.
            const version = this.appVersion();
            if (version && detection.current()) await device.setStoreValue('featuresSeen', version).catch(this.error);
            // After the device has the new selection, not before — the profile must describe what
            // the install now is, and applySelection() can throw.
            track('Changed Device Set', {
                action: 'reconfigured',
                role,
                groups_enabled: Object.entries(selection.groups ?? {})
                    .filter(([, on]) => on).map(([id]) => id)
            });
            this.syncInstallProfile();
            return true;
        });
    }

    private flowId(id: string): string {
        return (this.profile.flowPrefix ?? "") + id;
    }

    /** How Autopilot is set up: each function's Smart mode, the hot water safety net, solar and
     *  where the day type comes from. Only what this install has; never a reading. */
    private autopilotFacts(devices: any[]): InstallProfile['autopilot'] {
        const of = (role: string) => devices.find((d) => roleOf(d.getData()) === role);
        const heating = of('heating'), hotwater = of('hotwater');
        const solar = readSolarAnswer(this.homey.settings.get(SOLAR_SETTING));
        return {
            ...heating?.smartMode ? {smartModeHeating: analyticsSmartMode(heating.smartMode())} : {},
            ...hotwater?.smartMode ? {smartModeHotwater: analyticsSmartMode(hotwater.smartMode())} : {},
            // Only while Autopilot runs the function: the mode does nothing otherwise.
            ...heating?.smartMode && autopilotRuns(heating.smartMode()) ? {heatingMode: String(heating.heatingRange())} : {},
            ...hotwater?.smartMode && autopilotRuns(hotwater.smartMode()) ? {hotwaterMode: String(hotwater.hotwaterComfort())} : {},
            home: {...heating?.smartMode && autopilotRuns(heating.smartMode()) ? heating.houseFacts() : {},
                ...hotwater?.smartMode && autopilotRuns(hotwater.smartMode())
                    ? {...hotwater.waterFacts(), days_off_count: daysOff(this.dayTypeState()).length} : {}},
            ...solar ? {solarLive: solar.live, solarForecast: solar.forecast} : {},
            ...this.profile.autopilotHotwater && hotwater
                ? {dayTypeSource: typeSet(this.dayTypeState()) ? 'set' as const : 'calendar' as const} : {},
        };
    }

    /** The household's day type, set from the Main device or a Flow, for today: one app setting
     *  for the home, shown on every Main device that carries it. Throws on a value that is not a day type, so a
     *  Flow says what went wrong. Away is left as it is (see day-type.ts). */
    async setDayType(type: unknown, source: DayTypeSource = 'device') {
        if (!isDayType(type)) throw new Error(`Unknown day type: ${String(type)}`);
        await this.storeDayType(recordDayType(this.dayTypeState(), type, Date.now(), localClock(this.homey.clock.getTimezone())), source);
    }

    /** The home's one Away, from the Main device's switch or a Flow: hot water keeps only its
     *  safety net and every Autopilot heating device's thermostat goes to its Away temperature.
     *  With `until`, Away ends by itself then, and heating is warm again by that time; without
     *  it, Away holds until turned off. Throws on an end time that has passed. */
    async setAway(on: boolean, until?: number, source: 'device' | 'flow' | 'end' = 'device') {
        if (on && until !== undefined && !(until > Date.now())) throw new Error(this.homey.__('autopilot.heating.away_time_past'));
        const before = awayOn(this.dayTypeState());
        const untilBefore = before ? readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING)) : undefined;
        if (on && until !== undefined) this.homey.settings.set(AWAY_UNTIL_SETTING, until);
        else this.homey.settings.unset(AWAY_UNTIL_SETTING);
        if (before !== on) track('Changed Autopilot Setting', {role: 'main', setting: 'away', setting_value: on ? 'on' : 'off'});
        this.log(`Away ${on ? 'on' : 'off'} (${source}${until !== undefined ? `, until ${new Date(until).toISOString()}` : ''}).`);
        // A new return time moves hot water's plan as much as Away itself does.
        await this.storeDayType(recordAway(this.dayTypeState(), on, Date.now()), undefined, on && untilBefore !== until);
        // Without a return time the house warms only after the owner is back: say once how to set one.
        if (on && !before && until === undefined) {
            await this.homey.notifications.createNotification({excerpt: this.homey.__('autopilot.heating.away_no_return')})
                .catch(this.error);
        }
    }

    /** The "Away until" Flow token: when Away ends, empty while home or with no end time. */
    private awayUntilToken?: any;

    private awayUntilText(): string {
        const until = awayOn(this.dayTypeState()) ? readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING)) : undefined;
        return until === undefined ? ''
            : awayUntilLabel(until, Date.now(), this.homey.clock.getTimezone(), this.homey.i18n?.getLanguage?.() ?? 'en');
    }

    /** End Away when its end time has come. Logged, never thrown: there is nobody to tell. */
    private endAwayIfDue() {
        // "Thu 18:00" becomes "18:00" on the day: the token follows the clock.
        const text = this.awayUntilText();
        if (this.awayUntilToken && this.awayUntilToken.value !== text) this.awayUntilToken.setValue(text).catch(this.error);
        const until = readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING));
        if (!awayEnded(until, Date.now())) return;
        if (!awayOn(this.dayTypeState())) {
            this.homey.settings.unset(AWAY_UNTIL_SETTING);
            return;
        }
        this.log(`Away ends by itself (until ${new Date(until!).toISOString()}).`);
        this.setAway(false, undefined, 'end').catch((error: unknown) => this.error('Ending Away failed:', error));
    }

    private dayTypeState() {
        return readDayType(this.homey.settings.get(DAY_TYPE_SETTING));
    }

    /** Store the state and bring every device in line with it: Main shows the day type, Autopilot
     *  and Away, Autopilot heating follows Away. */
    private async storeDayType(state: DayTypeState | undefined, source?: DayTypeSource, returnMoved = false) {
        const before = this.dayTypeState();
        const now = Date.now(), clock = localClock(this.homey.clock.getTimezone());
        // A nightly Flow setting the day type already in force replaces no plan.
        const typeChanged = homeDayTypeAt(state, now, clock) !== homeDayTypeAt(before, now, clock);
        const changed = returnMoved || typeChanged || awayOn(state) !== awayOn(before) || !isDeepStrictEqual(daysOff(state), daysOff(before));
        if (state) this.homey.settings.set(DAY_TYPE_SETTING, state);
        // Told when the day type in force changed, not when a nightly Flow sets what it already is.
        if (source && typeChanged) track('Changed Day Type', {day_type: dayTypeAt(state, now, clock), source});
        if (typeSet(state) !== typeSet(before)) this.syncInstallProfile();
        const away = awayOn(state);
        // Away ended some other way (the Main device's day type): its end time goes with it.
        if (!away) this.homey.settings.unset(AWAY_UNTIL_SETTING);
        await this.awayUntilToken?.setValue(this.awayUntilText()).catch(this.error);
        for (const driver of this.homey.drivers.getDrivers ? Object.values(this.homey.drivers.getDrivers()) as any[] : [this])
            for (const d of driver.getDevices() as any[]) {
                await d.showDayType?.();
                await d.followTarget?.();
                // Away, its end time and the day type all move heating's target: plan for it now.
                d.replanHeating?.();
                if (changed) d.replanHotwater?.();
            }
    }

    /** Hot water setup's tank, stored ahead of Save changes when Autopilot is turned on with it.
     *  Into the stored selection as Save changes would put it (a stored inlet override kept); a
     *  device with no stored selection gets its role's, everything on, which is what it had. */
    private async storeTank(device: any, raw: any) {
        const tank = cleanTankChoice(raw, this.profile.hotwaterTank?.tanks ?? []);
        // No usable size (none, or a custom one out of range) never replaces the stored tank.
        if (!tank || tank.litres === null) return;
        const stored = device.getStoreValue('selection') as Selection | null;
        const before = stored?.hotwater;
        if (before?.tankId === tank.tankId && before?.litres === tank.litres) return;
        if (before?.inletC !== undefined) tank.inletC = before.inletC;
        await device.applySelection({...stored ?? {groups: {}, overrides: {}}, hotwater: tank});
    }

    /** Repair → Smart mode (assets/pair/setup.js `smart`), on Heating, Hot water, Pool and Cooling. */
    private checkedSession(session: SetupSession, check: () => void): PairSession {
        return Object.create(session, {setHandler: {value: (event: string, handler: (data: any) => unknown) =>
            session.setHandler(event, async (data: any) => { check(); return handler(data); })}});
    }

    private registerSmartModeHandlers(session: SetupSession, device: any) {
        session.setHandler('smart_status', async () => {
            const status = await device.smartModeStatus();
            if (status.role !== 'heating') return status;
            const facts = await this.outdoorFacts();
            return {...status, outdoorSensor: facts.outdoorSensor, outdoorName: facts.outdoorName};
        });
        session.setHandler('smart_choose', async (data: any) => {
            const value = data?.value;
            // Hot water setup turns Autopilot on before Save changes stores the tank it needs: the
            // tank picked in this visit goes with it, stored the way Save changes stores it.
            if (device.role === 'hotwater' && value === 'autopilot' && data?.tank) await this.storeTank(device, data.tank);
            await device.chooseSmartMode(value === 'spa' || value === 'test' || value === 'autopilot' ? value : 'off');
            return true;
        });
        if (device.role === 'hotwater') {
            session.setHandler('hotwater_household', async (data: any) => { await device.setHousehold(data ?? null); return true; });
            session.setHandler('hotwater_comfort', async (data: any) => { await device.setHotwaterComfort(data?.value); return true; });
            session.setHandler('hotwater_legionella', async (data: any) => { await device.setLegionella(data); return true; });
            session.setHandler('hotwater_learned', async () => device.hotwaterLearned());
        }
        this.registerHomeSetupHandlers(session, device.role === 'heating');
        if (device.role === 'heating') session.setHandler('activate_autopilot', async () => device.activateAutopilotHeating());
        // Heat curve advice (autopilot/curve-advice.ts): the owner's choice, and Undo.
        if (device.role === 'heating') {
            session.setHandler('heating_curve', async (data: any) => ({applied: await device.setCurveChoice(data?.value) ?? null}));
            session.setHandler('heating_curve_preview', async (data: any) => device.curveChoicePreview(data?.value));
            session.setHandler('heating_curve_status', async () => device.heatCurveStatus());
            session.setHandler('heating_curve_undo', async () => { await device.undoCurveAdjust(); return device.heatCurveStatus(); });
        }
        // The comfort range from setup's range step (Repair): one of the explained ranges.
        if (device.role === 'heating') session.setHandler('heating_home', async (data: any) => { await device.setHome(data); return true; });
        if (device.role === 'heating') session.setHandler('heating_range', async (data: any) => {
            const value = String(data?.value);
            if (value !== 'off' && !(RANGE_IDS as readonly string[]).includes(value)) throw new Error(`Unknown heating mode ${value}`);
            const expensive = data?.expensive === undefined ? undefined : readExpensive(data.expensive);
            if (data?.expensive !== undefined && !expensive) throw new Error('Unknown price limit or target temperature');
            await device.setAutopilotProfile(value, expensive);
            return true;
        });
    }

    /** This app's devices that use the solar excess: hot water and heating, where the model has
     *  Autopilot for them. */
    private solarUsers(): string[] {
        const roles = new Set(this.getDevices().map((d) => roleOf(d.getData())));
        return [...this.profile.autopilotHotwater ? ['hotwater'] : [], ...this.profile.autopilotFeed ? ['heating'] : []]
            .filter((role) => roles.has(role as any));
    }

    /** Setup that is the home's, not a device's, so Repair and pairing share it: solar (in Hot
     *  water setup, Heating setup and Main's, read by every function), the default days off beside
     *  it, and heating's outdoor sensor. */
    private registerHomeSetupHandlers(session: SetupSession, outdoor: boolean) {
        // The devices that share the solar excess, for the Solar screen's picture.
        session.setHandler('solar_scan', async () => ({...await scanSolar(this.homey), functions: this.solarUsers()}));
        session.setHandler('solar_save', async (data: any) => {
            if (typeof data?.live !== 'boolean' || typeof data?.forecast !== 'boolean') throw new Error('live and forecast must be on or off');
            const before = readSolarAnswer(this.homey.settings.get(SOLAR_SETTING));
            this.homey.settings.set(SOLAR_SETTING, {live: data.live, forecast: data.forecast,
                ...(typeof data.meter === 'string' ? {meter: data.meter} : {})});
            for (const [setting, on] of [['solar_live', data.live], ['solar_forecast', data.forecast]] as const)
                if (before?.[setting === 'solar_live' ? 'live' : 'forecast'] !== on)
                    track('Changed Autopilot Setting', {role: 'hotwater', setting, setting_value: on ? 'on' : 'off'});
            this.syncInstallProfile();
            SolarSurplus.refresh();
            return true;
        });
        // `flow`: whether the Main device has the day type, and with it the Set day type card.
        session.setHandler('days_off', async () => ({days: [...daysOff(this.dayTypeState())],
            flow: this.getDevices().some((d) => d.hasCapability(DAY_TYPE_CAPABILITY))}));
        session.setHandler('days_off_save', async (data: any) => {
            const days = readDaysOff(data?.days);
            if (!days) throw new Error('days must be weekdays, 0 to 6');
            // Only that it changed is told: the days are the household's.
            if (!isDeepStrictEqual(days, [...daysOff(this.dayTypeState())]))
                track('Changed Autopilot Setting', {role: 'main', setting: 'days_off'});
            await this.storeDayType(recordDaysOff(this.dayTypeState(), days));
            this.syncInstallProfile();
            return true;
        });
        if (!outdoor) return;
        session.setHandler('get_outdoor_sensors', async () => {
            const chosen = this.homey.settings.get(OUTDOOR_SENSOR_SETTING);
            return indoorChoices(this.homey, chosen?.deviceId ? [chosen] : []);
        });
        session.setHandler('set_outdoor_sensor', async (ref: any) => {
            const had = this.homey.settings.get(OUTDOOR_SENSOR_SETTING);
            const chosen = !!ref && typeof ref.deviceId === 'string' && typeof ref.capabilityId === 'string';
            if (chosen) this.homey.settings.set(OUTDOOR_SENSOR_SETTING, {deviceId: ref.deviceId, capabilityId: ref.capabilityId});
            else this.homey.settings.unset(OUTDOOR_SENSOR_SETTING);
            // Which sensor is the home's; only whether one is used is told.
            if (chosen ? had?.deviceId !== ref.deviceId || had?.capabilityId !== ref.capabilityId : !!had)
                track('Changed Autopilot Setting', {role: 'heating', setting: 'outdoor_sensor', setting_value: chosen ? 'on' : 'off'});
            this.syncInstallProfile();
            return true;
        });
    }

    /** A capability's name as the owner sees it, in their language, derived ones included. */
    /** The heating status's outdoor-sensor facts, from the app setting. */
    private async outdoorFacts(): Promise<{outdoorSensor: any; outdoorName: string | null; outdoor: number | null}> {
        const ref = this.homey.settings.get(OUTDOOR_SENSOR_SETTING) as {deviceId: string; capabilityId: string} | null;
        const sensor = ref ? (await indoorInventory(this.homey).catch(() => []))
            .find((s) => s.deviceId === ref.deviceId && s.capabilityId === ref.capabilityId) : undefined;
        return {outdoorSensor: ref ?? null,
            outdoorName: sensor ? `${sensor.name}${sensor.room ? ' · ' + sensor.room.split(' / ').slice(-1)[0] : ''}` : null,
            outdoor: sensor && typeof sensor.value === 'number' ? sensor.value : null};
    }

    /** Smart mode's facts during pairing, before any device exists: SPA from detection, room-sensor
     *  control read from the pump, the rest from the home. The mode shown is what the pump runs. */
    private async pairSmartStatus(role: string, host: string, transport: PairTransport, detection: DetectionResult | null) {
        const spa = this.profile.spaSwitches;
        const on = (name?: string) => {
            const v = name ? detection?.samples[name]?.value : undefined;
            return v === undefined ? undefined : v !== 0;
        };
        const fn = role === 'hotwater' ? 'hotwater' : 'heating';
        const spaIsOn = !!spa && on(spa.master) === true && on(spa[fn]) === true;
        const base = {role: fn, mode: (spaIsOn ? 'spa' : 'off') as SmartMode, spa: !!spa, spaOn: spaIsOn, autopilot: true};
        if (fn === 'hotwater') {
            const takeover = this.profile.autopilotHotwater?.takeover;
            const sample = (name?: string) => {
                const v = name ? detection?.samples[name]?.value : undefined;
                return typeof v === 'number' && Number.isFinite(v) ? v : null;
            };
            return {...base, prices: !await fixedPrice(this.homey), tank: true, household: null, comfort: null, legionella: null,
                // Not in the scan: the pump's own periodic hot water can't be turned off from here.
                ...takeover ? {periodicStays: !!detection && sample(takeover.periodic) === null, small: {startC: sample(takeover.startSmall), stopC: sample(this.profile.autopilotHotwater!.stops[DEMAND_SMALL]), own: null, low: null}} : {}};
        }
        const room = await withPump(this.profile, host, this.pairingTransport(transport),
            (pump) => readRoomControl(pump, this.profile)).catch(() => undefined);
        const indoor = detection?.samples['measure_temperature']?.value;
        const target = detection?.samples['target_temperature']?.value;
        const prices = await pricesFor(this.homey).info().then((info) => info.dynamic).catch(() => false);
        return {...base, verified: false, roomControl: room ?? null, indoor: typeof indoor === 'number' ? indoor : null,
            target: typeof target === 'number' ? target : null,
            prices, status: null, range: null, ranges: rangeFacts(),
            ...await this.outdoorFacts()};
    }
}
