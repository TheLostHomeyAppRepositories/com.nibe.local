import {averageSensors, cleanIndoorConfig, indoorInventory} from './indoor-sensors';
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
    ADVANCED_EXTRAS, HEAT_RECOVERY_CAPABILITY, HOTWATER_TANK_CAPABILITIES, HOTWATER_VOLUME_CAPABILITY, METER_CAPABILITY, possibleExtraCapabilities,
    Role, TOTAL_COP_CAPABILITY, allRoles, energyTitle, capabilitySyncPlan, extraCapabilityOptions,
    extraCapabilitySupport, functionRoles, powerTitle, roleGroups, deviceClass,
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
        new PumpFlows(this.profile, this.homey, message => this.log(message), this.regToAutofill).register();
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
                        optIn: false,
                        retired: false,
                        advanced: ADVANCED_EXTRAS.includes(name),
                        hiddenOnDevice: ADVANCED_EXTRAS.includes(name),
                        manualOnly: false,
                        calculated: true,
                        since: ADVANCED_EXTRAS.includes(name) ? undefined : '1.2.0',
                        description: this.homey.__(name === HOTWATER_VOLUME_CAPABILITY ? 'pair.setup.tank_detail' : 'pair.setup.inlet_detail')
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
                    en: "Electricity used while the pump is idle, since the device was added",
                    sv: "El som används när pumpen går på tomgång, sedan enheten lades till"
                } : {
                    en: "Electricity this function has used since the device was added (Homey Energy tab)",
                    sv: "El denna funktion använt sedan enheten lades till (Homeys energiflik)"
                },
                [ACTIVE_POWER_CAPABILITY]: isMain ? {
                    en: "Power the pump is drawing right now while idle",
                    sv: "Effekt pumpen drar just nu på tomgång"
                } : {
                    en: "Power the pump is drawing right now, when this function is the active one",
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
            store: {selection, ...(this.appVersion() ? {featuresSeen: this.appVersion()} : {}), ...(choices?.indoorSensors && role === 'heating' && this.profile.indoorSensorFeed
                ? {indoorSensors: cleanIndoorConfig(choices.indoorSensors)} : {})},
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
                caps.push({
                    name: HOTWATER_VOLUME_CAPABILITY,
                    title: this.extraDisplayTitle(role, HOTWATER_VOLUME_CAPABILITY, lang),
                    detected: samples
                        ? extraCapabilitySupport(
                            this.profile, role, (name) => samples[name])[HOTWATER_VOLUME_CAPABILITY]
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
            if (devices.some(d => d.indoorBusy?.() || d.getStoreValue('indoorSensors')?.state === 'active'))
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
        session.setHandler('get_indoor_sensors', async () => indoorInventory(this.homey));
        session.setHandler('validate_indoor_sensors', async (raw: any) => {
            const config = cleanIndoorConfig(raw);
            return {config, value: averageSensors(config, await indoorInventory(this.homey))};
        });
        if (device && roleOf(device.getData()) === 'heating') {
            session.setHandler('indoor_status', async () => device.indoorSetupStatus());
            session.setHandler('activate_indoor', async (raw: any) => { check(); return device.activateIndoor(raw); });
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
        session.setHandler('disconnect', async () => cancel());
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
                detection.reset();
                pumpId = known ?? randomUUID();
            }
            ipAddress = data.ipaddress;
            pairTransport = transport;
            return true;
        });

        run.registerHandlers(session, message => this.log(message));
        this.registerIndoorHandlers(session);

        session.setHandler('get_context', async () => ({
            mode: 'pair',
            address: ipAddress,
            ...pairTransport,
            addressLabel: this.profile.addressModes?.[pairTransport.addressMode ?? '']?.label,
            driverId: this.id,
            slowDetection: !!this.profile.addressModes,
            analyticsConsent: analyticsConsent(this.homey),
            indoorSupported: !!this.profile.indoorSensorFeed
        }));

        session.setHandler('get_detection', async () => detection.current());

        session.setHandler('resolve_pairing_device', async (choices: any) => {
            if (!ipAddress || editingPump(ipAddress) || !allRoles.includes(choices?.role)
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
            return {...template, store: {...template.store, pumpId}};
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

        const seen = () => device.getStoreValue('featuresSeen');
        session.setHandler('get_context', async () => ({
            mode: 'repair',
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
            const {toRemove, toAdd} = capabilitySyncPlan(this.profile, role, selection, installed);
            const signature = JSON.stringify({stored, selection, installed, indoor, discard, toRemove, toAdd});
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
}
