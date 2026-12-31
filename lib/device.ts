import {asCommandError, failureKind, CommandError, checkRequirements, requestedRegister, writeAndConfirm} from './pump-command';
import type {PumpObservation} from './pump-observation';
import {CaptureSummary, logCaptureSummary} from './diagnostic-capture';
import {IndoorConfig, selectedReadings} from './indoor-sensors';
import {Device} from 'homey';
import {IndoorFeed} from './indoor-feed';
import {createHash} from 'node:crypto';
import {PowerLimit, PowerLimitError, PowerLimitState} from './power-limit';
import {systemClock} from './pump-runtime';
import net from 'net';
import {performance} from 'node:perf_hooks';
import {editingPump, finishPumpEdits, recoverPumpEdit} from './pump-settings';
import {analyticsConsent, setAnalyticsConsent, track} from './analytics';
import {
    Dir, Register, Selection, encodeRegisterValue, toNumericValue, enumLabel, hiddenOnDevice, isPollable, isUnavailableRaw,
    resolvedAddress, signedValue, withResolvedAddresses
} from './registers';
import {keepInstalled, resolveSetup} from './pump-setup';
import {
    ACTIVE_POWER_CAPABILITY, ADVANCED_EXTRAS, ALARM_ACTIVE_CAPABILITY, ALARM_TEXT_CAPABILITY,
    FUNCTION_COP_CAPABILITY, HEAT_RECOVERY_CAPABILITY, HOTWATER_INLET_CAPABILITY, HOTWATER_VOLUME_CAPABILITY, METER_CAPABILITY,
    PUMP_ACTIVE_CAPABILITY, Role, SOLAR_METER_CAPABILITY, TOTAL_COP_CAPABILITY,
    capabilitySyncPlan, extraCapabilities, extraCapabilityOptions, functionRoles, heatRecoverySources, mirrorOptions,
    mirrorsForRole, registersForRole, roleClass, roleOf, roleRegisters, deviceClass, roomThermostatActive,
    GroupMove, movedGroups
} from './roles';
import {CopState, EnergyMeter} from './energy-state';
import {TankState, keepColdSamples} from './tank-state';
import {ALARM_SOURCE_URL, AlarmRecord, AlarmState, alarmAdvice, alarmDescription, prependAlarm} from './alarms';
import {
    ColdSample, DEFAULT_INLET_C, MAX_TANK_LITRES, MIN_TANK_LITRES, MIX_C,
    dayNumber, learnedInletC
} from './hotwater';
import {formatHotwaterDay} from './hotwater-runs';
import {heatRecoveryEfficiency} from './heat-recovery';
import type {LocalizedText, ModelProfile} from './profile';
import {ConnectionProblem, PumpConnection, PumpSubscriber, POLL_SECONDS_DEFAULT, Transport,
    clampPollSeconds, inLanguage} from './connection';

// One logical function of the physical pump (see roles.ts). All devices share a single
// PumpConnection per pump host; this class is the Homey-facing subscriber: it maps its role's
// registers to capabilities, and — for function roles — keeps the energy bucket the
// connection's allocator feeds it. Model-specific data comes from the concrete subclass's
// `profile` (S or F).
export abstract class NibePumpDevice extends Device implements PumpSubscriber {
    abstract profile: ModelProfile;

    role: Role = 'main';
    private capabilitiesSynced = false;
    private temperatureOptionsPending = false;
    private connection: PumpConnection | null = null;
    private thermostatSync: Promise<void> | null = null;

    private selectionAppliedAt = 0;
    private readonly feed = new IndoorFeed({
        address: () => this.host(),
        otherFeed: () => (this.driver.getDevices() as any[]).some(d => d !== this
            && d.getSettings().address === this.host() && d.getStoreValue('indoorSensors')?.state === 'active'),
        config: () => this.getStoreValue('indoorSensors'),
        save: config => config ? this.setStoreValue('indoorSensors', config) : this.unsetStoreValue('indoorSensors'),
        native: () => this.getStoreValue('indoorNativeAddress'),
        saveNative: address => this.setStoreValue('indoorNativeAddress', address),
        selection: () => this.getSelection(),
        apply: selection => this.applySelection(selection),
        ensureTemperature: () => this.withSelectionUpdate(async () => {
            // The selection can survive a failed Homey capability operation.
            // Retry just the missing tile or its options without another store write.
            const name = 'measure_temperature';
            if (!this.hasCapability(name)) {
                await this.addCapability(name);
                this.temperatureOptionsPending = true;
            }
            if (this.temperatureOptionsPending) {
                await this.ensureCapabilityOptions(name, this.options(name));
                this.temperatureOptionsPending = false;
            }
        }),
        sensors: config => this.readIndoorSensors(config),
        enabled: () => this.indoorRaw(5986),
        deliver: (value, valid) => this.deliverIndoor(value, valid),
        warning: message => message ? this.setWarning(message) : this.unsetWarning(),
        failed: message => this.log('Indoor feed update failed, retrying:', message),
        alert: async message => {
            await this.setWarning(message).catch(this.error);
            await this.homey.notifications.createNotification({
                excerpt: 'Nibe Live: indoor temperature feed needs attention. Open Heating → Repair. ' + message
            }).catch(this.error);
        }
    }, systemClock);

    // ---- External power limitation (Main only) ----

    // Unset on every other device and on a model without the function.
    private powerLimit?: PowerLimit;
    private powerLimitLog?: Promise<any>;
    private powerLimitReported?: boolean;

    private startPowerLimit() {
        const config = this.profile.powerLimit;
        if (this.role !== 'main' || !config) return;
        this.powerLimit = new PowerLimit({
            read: setting => this.readPowerLimit(this.profile.registerByName[config[setting]]),
            write: (setting, value) => this.writePowerLimit(this.profile.registerByName[config[setting]], value),
            reconnect: () => this.reopenForPowerLimit(),
            record: state => { this.recordPowerLimit(state).catch(this.error); },
            log: message => this.log(message)
        }, config.selected, () => systemClock.elapsed());
    }

    private powerLimitConnection(): PumpConnection {
        if (!this.connection?.canWrite()) throw new Error(this.homey.__('pair.not_connected'));
        return this.connection;
    }

    // Untracked: a pump without the function answers with an exception, which is no fault.
    private async readPowerLimit(register: Register): Promise<any> {
        const raw = await this.powerLimitConnection().readRegisterRaw(register, false, 'write');
        return raw === undefined ? undefined : this.fromRegisterValue(register, raw) ?? undefined;
    }

    private async writePowerLimit(register: Register, value: number | boolean) {
        const connection = this.powerLimitConnection();
        const generation = connection.sessionGeneration();
        const valid = () => this.connection === connection && connection.sessionGeneration() === generation;
        await connection.runCommand(() => writeAndConfirm(register, value, {
            valid, read: r => this.readPowerLimit(r), decode: (r, raw) => this.fromRegisterValue(r, raw),
            write: (r, raw, check) => connection.writeRegisterValue(r, raw, check),
            wait: ms => connection.waitForReadback(ms)
        }), {source: 'setup', setting: register.name, address: register.address});
    }

    private async reopenForPowerLimit() {
        const connection = this.powerLimitConnection();
        connection.reconnect('the power limit can be read only on a new connection');
        for (let attempt = 0; attempt < 60; attempt++) {
            await connection.waitForReadback(500);
            if (this.connection !== connection) break;
            if (connection.canWrite()) return;
        }
        throw new Error(this.homey.__('pair.not_connected'));
    }

    // One app log in Homey Insights, made the first time there is something to log: the limit in
    // force, 0 while it is off. A log needs no capability, so nothing is added to the device.
    private async recordPowerLimit({on, watts}: {on: boolean; watts?: number}) {
        const value = on ? watts : 0;
        if (value === undefined) return; // on, but the pump has not said at what
        const log = await (this.powerLimitLog ??= this.openPowerLimitLog().catch(error => {
            this.powerLimitLog = undefined;
            throw error;
        }));
        await log.createEntry(value);
    }

    private powerLimitLogId(): string {
        // Per pump, and from the id Homey gave at pairing, which outlives a change of address.
        return `powerlimit${createHash('sha1').update(String(this.getData().id)).digest('hex').slice(0, 8)}`;
    }

    private openPowerLimitLog(): Promise<any> {
        const several = this.driver.getDevices().filter(d => roleOf(d.getData()) === 'main').length > 1;
        const title = this.homey.__('pair.power_limit.title') + (several ? ` · ${this.getName()}` : '');
        const id = this.powerLimitLogId();
        return this.homey.insights.getLog(id)
            .catch(() => this.homey.insights.createLog(id, {title, type: 'number', units: 'W', decimals: 0}));
    }

    private async deletePowerLimitLog() {
        if (!this.powerLimit) return;
        const log = await this.homey.insights.getLog(this.powerLimitLogId()).catch(() => null); // none was ever made
        if (log) await this.homey.insights.deleteLog(log).catch(this.error);
    }

    // Undefined until the pump has answered.
    powerLimitSetUp(): boolean | undefined {
        return this.powerLimit?.current?.setUp;
    }

    // The install profile goes out at start, before the first answer from the pump.
    private reportPowerLimit() {
        const setUp = this.powerLimitSetUp();
        if (setUp === undefined || setUp === this.powerLimitReported) return;
        this.powerLimitReported = setUp;
        (this.driver as any).syncInstallProfile?.();
    }

    async powerLimitStatus(): Promise<PowerLimitState> {
        if (!this.powerLimit) return {setUp: false, reason: 'not_offered'};
        this.powerLimitConnection();
        return this.powerLimit.status();
    }

    async setUpPowerLimit(on: boolean): Promise<PowerLimitState> {
        if (!this.powerLimit) throw new Error(this.homey.__('pair.power_limit.not_offered'));
        this.log(`Repair: power limit set from Homey = ${on}`);
        try {
            return await this.powerLimit.setUp(on);
        } catch (error: any) {
            this.log(`Repair: power limit not changed: ${error?.message ?? error}`);
            throw error instanceof PowerLimitError ? new Error(this.homey.__(`pair.power_limit.${error.reason}`)) : error;
        }
    }

    async indoorSetupStatus() {
        const config = this.getStoreValue('indoorSensors') as IndoorConfig | undefined;
        return {...this.feed.status, config, online: !!this.connection?.isConnected(), enabled: await this.indoorRaw(5986),
            measured: await this.indoorCelsius(26), zone: await this.indoorCelsius(116)};
    }

    private async indoorRaw(address: number) {
        const raw = await this.connection?.readRegisterRaw({address, direction: Dir.In} as Register, false, 'write');
        return raw === undefined || isUnavailableRaw(raw) ? null : signedValue(raw);
    }

    private async indoorCelsius(address: number) {
        const raw = await this.indoorRaw(address);
        return raw === null ? null : raw / 10;
    }

    protected readIndoorSensors(config: IndoorConfig) { return selectedReadings(this.homey, config.sensors); }

    private async deliverIndoor(value: number, ownsFeed: () => boolean) {
        const register = this.profile.registerByName['external_temperature.h5987_bt50'];
        if (!register || !this.connection || !ownsFeed()) throw new Error('Heating feed is unavailable.');
        const connection = this.connection;
        const generation = connection.sessionGeneration();
        const valid = () => this.connection === connection && ownsFeed() && connection.canWrite()
            && connection.sessionGeneration() === generation;
        // The feed owns BT50 through the slow effective-input check. Release
        // the command queue after the mailbox write so other controls can run.
        await connection.runCommand(() => connection.writeRegisterValue(register, encodeRegisterValue(register, value), valid),
            {source: 'indoor-feed', setting: register.name, address: register.address});
        let measured: number | null = null;
        for (let attempt = 0; attempt < 16; attempt++) {
            await connection.waitForReadback(750);
            if (!valid()) throw new Error('Heating feed changed before confirmation.');
            measured = await this.indoorRaw(26);
            if (!valid()) throw new Error('Heating feed changed during confirmation.');
            if (measured === Math.round(value * 10)) break;
        }
        if (measured !== Math.round(value * 10))
            throw new Error(`BT50 confirmation is still pending. Sent ${value.toFixed(1)} °C; `
                + (measured === null ? 'no BT50 reading was returned.' : `the pump reports ${(measured / 10).toFixed(1)} °C.`)
                + ' The saved feed will retry in the background.');
        return measured / 10;
    }

    indoorBusy() { return this.feed.busy; }

    async activateIndoor(raw: unknown) {
        if (editingPump(this.host())) throw new Error('Pump settings are changing. Try again.');
        if (this.role !== 'heating') throw new Error('Only Heating can supply BT50.');
        return this.feed.activate(raw);
    }

    async pauseIndoor() {
        if (this.connection?.isConnected()) throw new Error('The pump is online. Verify the handover instead.');
        await this.feed.pause();
    }

    discardPendingIndoor() { return this.feed.discardPending(); }

    deactivateIndoor() { return this.feed.deactivate(); }

    private readonly meter = new EnergyMeter();
    private readonly cop = new CopState();
    private readonly alarms = new AlarmState();
    private readonly tank = new TankState(Date.now());

    private host(): string {
        return this.getSettings().address;
    }

    // Verbose logging, off by default. Without it the app logs only the things a user acts on
    // — pairing/repair, Flow actions, manual changes and alarms — so a log dump stays readable.
    // Turn on "Debug logging" (Advanced settings) for polling, connection and energy detail.
    private debugLoggingOverride?: boolean;

    onDiagnosticSummary(summary: CaptureSummary) {
        if (this.role !== 'main') return;
        void this.setStoreValue('fDiagnosticSummary', summary).catch(this.error);
    }

    debugEnabled(): boolean {
        return this.debugLoggingOverride ?? !!this.getSettings().debugLogging;
    }

    protected debug(...args: any[]) {
        if (this.debugEnabled())
            this.log(...args);
    }

    // Transport for this device: the model defaults, optionally overridden by per-device
    // port/unit-id settings (F gateways). S has no such settings → falls back to 502/1.
    private transport(settings = this.getSettings()): Transport {
        return {
            port: settings.port || this.profile.transport.port,
            unitId: settings.unitId || this.profile.transport.unitId,
            addressBase: this.profile.addressModes?.[settings.addressMode]?.addressBase ?? this.profile.addressBase
        };
    }

    private options(name: string): any {
        return (this.profile.compose.capabilitiesOptions as any)[name];
    }

    // One that was on the device before it became advanced stays visible: what the device shows now decides.
    private registerOptions(register: Register, adding: boolean): any {
        const options = this.options(register.name);
        return hiddenOnDevice(register, options) ? this.hiddenWhenAdded(register.name, options, adding) : options;
    }

    private hiddenWhenAdded(name: string, options: any, adding: boolean): any {
        let shown = !adding;
        if (shown) {
            try {
                shown = this.getCapabilityOptions(name)?.uiComponent !== null;
            } catch { /* no options stored yet */ }
        }
        return shown ? options : {...options, uiComponent: null};
    }

    private getSelection(): Selection | null {
        return (this.getStoreValue('selection') ?? null) as Selection | null;
    }

    // Migrate old register names and catalogue-only tank choices in one store
    // write. No selection is a valid legacy installation with all groups on.
    private async restoreSetup() {
        await this.withSelectionUpdate(() => this.restoreStoredSetup(), true);
    }

    private async restoreStoredSetup() {
        const stored = this.getSelection();
        const next = keepInstalled(this.profile,
            stored && resolveSetup(this.profile, this.role, {mode: 'restore', stored}), this.getCapabilities());
        if (next !== stored) await this.setStoreValue('selection', next).catch(this.error);
    }

    // Hand a moved feature group's selection from the device it left to the device it joined
    // (see movedGroups). Devices of one pump initialise in no guaranteed order, so both ends try
    // and whichever comes second completes it:
    //   - the destination adopts from the source if the source exists yet, and otherwise stores
    //     the group as off, flagged 'default' — the status quo for an owner without that device;
    //   - the source pushes its state to a destination that has no key yet or only the default.
    // A Repair on the destination flags it 'set', after which nothing overwrites the owner's choice.
    private async migrateMovedGroups() {
        for (const move of movedGroups) {
            if (this.role === move.to) {
                const selection = this.getSelection();
                if (!selection || selection.groups?.[move.group] !== undefined)
                    continue;
                const source = this.sibling(move.from);
                await this.adoptMoved(move, source ? source.getStoreValue('selection') ?? null : undefined);
            } else if (this.role === move.from) {
                const target = this.sibling(move.to);
                const pending = target?.getStoreValue(`moved.${move.group}`) === 'default'
                    || (target?.getStoreValue('selection')
                        && target.getStoreValue('selection').groups?.[move.group] === undefined);
                if (target && pending)
                    await target.adoptMoved(move, this.getSelection()).catch(this.error);
            }
        }
    }

    // Heating's old per-slot room sensor capabilities go once the slot has a Room sensor device of
    // its own. Runs at start only (the owner chose that over dropping them the moment the sensor
    // is added), from this device's onInit and from each sensor's, whichever runs second, since
    // drivers initialise their devices in no guaranteed order.
    // From a sensor, only once this device has finished its own onInit: before that its onInit
    // still runs the drop itself, and a write in the middle of its migrations could be overwritten.
    async dropMovedRoomSensors(fromSensor = false) {
        await this.withSelectionUpdate(() => this.dropSensorCapabilities(fromSensor), true);
    }

    private async dropSensorCapabilities(fromSensor = false) {
        if (fromSensor && !this.capabilitiesSynced)
            return;
        const selection = this.getSelection();
        const drivers = Object.values(this.homey.drivers.getDrivers()) as any[];
        const slots = drivers.flatMap((driver) => driver.getDevices() as any[])
            .filter((device) => device.getSettings?.().address === this.host()
                && typeof device.getData?.().slot === 'number')
            .map((device) => device.getData().slot as number);
        if (!selection) return;
        const next = resolveSetup(this.profile, 'heating', {mode: 'restore', stored: selection, slots});
        if (next === selection)
            return;
        const dropped = Object.keys(selection.overrides).filter((name) => !(name in next.overrides));
        this.log(`Room sensor devices now carry ${dropped.join(', ')}; dropping from Heating`);
        await this.saveSelection(next);
        if (this.capabilitiesSynced)
            await this.syncCapabilities();
    }

    async adoptMoved(move: GroupMove, source: Selection | null | undefined) {
        await this.withSelectionUpdate(() => this.adoptMovedGroup(move, source), true);
    }

    private async adoptMovedGroup(move: GroupMove, source: Selection | null | undefined) {
        const selection = this.getSelection();
        if (!selection)
            return;
        if (this.getStoreValue(`moved.${move.group}`) === 'set') return;
        const next = resolveSetup(this.profile, move.to, {mode: 'restore', stored: selection,
            moved: {source, group: move.group}});
        this.log(`Moving the ${move.group} selection from ${move.from} to ${move.to}: `
            + (source === undefined ? `no ${move.from} device, so it stays off` : `${next.groups[move.group] ? 'on' : 'off'}, as on ${move.from}`));
        await this.saveSelection(next);
        await this.setStoreValue(`moved.${move.group}`, source === undefined ? 'default' : 'adopted');
        // Before this device's own onInit has synced, that sync will pick the selection up.
        if (this.capabilitiesSynced)
            await this.syncCapabilities();
    }

    private sibling(role: Role): any {
        return (this.driver.getDevices() as any[]).find((device) => device !== this
            && device.getSettings?.().address === this.host() && roleOf(device.getData()) === role);
    }

    private enabledGroupsSummary(): string {
        const selection = this.getSelection();
        if (!selection)
            return 'all (no selection stored)';
        const on = Object.entries(selection.groups).filter(([, v]) => v).map(([g]) => g);
        const overrides = Object.entries(selection.overrides ?? {});
        return (on.join(',') || 'none')
            + (overrides.length ? ` | overrides: ${overrides.map(([k, v]) => `${k}=${v}`).join(',')}` : '');
    }

    private fromRegisterValue(register: Register, raw: number) {
        // 0x8000 / 0x80000000 is Nibe's "value not available" sentinel. Show as no value.
        if (isUnavailableRaw(raw, register.size, register.unavailableRaw))
            return null;
        let value = register.signed === false ? raw : signedValue(raw, register.size);
        if (register.scale)
            return value / register.scale;
        // Picker before enum, because a register can carry both: the operating mode is a picker
        // capability (whose own definition holds the labels) while still needing `enum` so the
        // mode-specific Flow cards can build their autocomplete. Checking enum first returned the
        // label where the capability wanted the raw id — "Manual" against "Expected: 0,1,2".
        if (register.picker)
            return "" + value;
        if (register.enum) {
            if (register.enum[value] === undefined)
                this.noteUnnamedCode(register, value);
            return enumLabel(register, value, (key) => this.homey.__(key));
        }
        if (register.bool)
            return value !== (register.offValue ?? 0);
        return value;
    }

    // Resolves the address for the same reason writeRegister() does — and it has to, because the
    // two are used as a pair. Every Flow card that writes then reads back to confirm
    // (writeNumeric, the .onoff and enable/disable cards) went through writeRegister here and
    // readRegister there, so on a pump where detection relocated a register the write landed at
    // the resolved address and the confirmation read the *unresolved* one. That reads the wrong
    // register — or nothing — and the card then reports a failure for a write that worked.
    async readRegister(register: Register): Promise<any> {
        if (!this.connection)
            return undefined;
        const address = resolvedAddress(register, this.getSelection());
        const raw = await this.connection.readRegisterRaw({...register, address}, true, 'write');
        return raw === undefined ? undefined : this.fromRegisterValue(register, raw);
    }

    // The address is resolved here rather than baked into the register when the capability
    // listener was created: listeners are registered once at init, but a repair can re-run
    // detection and move a relocated register, and reading the selection at write time picks
    // that up without a restart.
    private selectionRevision = 0;
    private selectionUpdate?: Promise<void>;

    get savingSelection() { return !!this.selectionUpdate; }

    // Repair must never queue a draft validated against an older device state.
    // Startup work may wait because it recomputes from the current store.
    private async withSelectionUpdate(work: () => Promise<void>, startup = false) {
        while (this.selectionUpdate) {
            if (!startup) throw new Error(this.homey.__('pair.setup.review_again'));
            await this.selectionUpdate;
        }
        let release!: () => void;
        this.selectionUpdate = new Promise(resolve => { release = resolve; });
        try { await work(); }
        finally {
            this.selectionUpdate = undefined;
            release();
        }
    }

    async writeRegister(request: Register, value: unknown, source: 'tile' | 'flow' = 'tile'): Promise<void> {
        try {
            return await this.submitRegister(request, value, source);
        } catch (error) {
            throw asCommandError(error);
        }
    }

    // A hand on a control: a capability listener only fires for a set from outside the app (the tile,
    // the mobile app, the web API), while polls write through setValue(). Changed Capability is sent
    // after the write, so it means the value changed; a change that failed is an event of its own.
    private async changeByHand(capability: string, write: () => Promise<unknown>) {
        try {
            await write();
        } catch (error) {
            track('Failed Capability Change', {capability, role: this.role, failure: failureKind(error)});
            throw error;
        }
        track('Changed Capability', {capability, role: this.role});
    }

    private async submitRegister(request: Register, value: unknown, source: 'tile' | 'flow') {
        const register = requestedRegister(this.profile, this.role, request);
        const indoorRevision = this.feed.version;
        if (register.name === 'external_temperature.h5987_bt50' && !this.feed.manualAllowed(indoorRevision))
            throw new Error('BT50 is managed by the automatic indoor sensor feed.');
        const connection = this.connection;
        if (!connection) throw new Error('Not connected to the heat pump');
        const generation = connection.sessionGeneration();
        const revision = this.selectionRevision;
        const address = resolvedAddress(register, this.getSelection());
        const valid = () => !this.savingSelection && !editingPump(this.host())
            && this.connection === connection && this.selectionRevision === revision
            && connection.sessionGeneration() === generation && resolvedAddress(register, this.getSelection()) === address
            && (register.name !== 'external_temperature.h5987_bt50' || this.feed.manualAllowed(indoorRevision));
        const command = () => this.executeWrite(connection, register, value, address, valid);
        await connection.runCommand(command, {source, setting: register.name, address});
    }

    private async executeWrite(connection: PumpConnection, register: Register, value: unknown,
                               address: number, valid: () => boolean) {
        if (!valid()) throw new CommandError('superseded', 'Device configuration changed before write');
        const read = (input: Register) => this.readRegister(input);
        await checkRequirements(this.profile, register, value, read,
            message => inLanguage(message, this.homey.i18n.getLanguage()));
        try {
            if (register.keepsLevel)
                register = {...register, onValue: await this.lastLevel(connection, register, address)};
            for (const mirror of mirrorsForRole(this.profile, this.role)) {
                if (mirror.register !== register.name || !mirror.writable || !mirror.validate)
                    continue;
                if (typeof value !== 'number' || !Number.isFinite(value))
                    throw new Error('Expected a numeric setpoint');
                const problem = mirror.validate(value, name => this.getCapabilityValue(name));
                if (problem)
                    throw new Error(inLanguage(problem, this.homey.i18n.getLanguage()));
            }
            const powerLimit = this.powerLimitSetting(register);
            if (powerLimit)
                this.powerLimit?.requested(powerLimit, this.fromRegisterValue(register, encodeRegisterValue(register, value)));
            const receipt = await writeAndConfirm({...register, address}, value, {
                valid, read,
                decode: (r, raw) => this.fromRegisterValue(r, raw),
                write: (r, raw, check) => connection.writeRegisterValue(r, raw, check),
                wait: ms => connection.waitForReadback(ms)
            }, this.profile.writeReadbackIntervalMs);
            if (receipt.status === 'confirmed') {
                const canonical = receipt.value;
                this.recentWrites.set(register.name, {value: canonical, at: Date.now()});
                // A level set through its own control belongs to the switch on the same register too.
                const levelSwitch = this.profile.registers.find(r => r.keepsLevel && r.address === register.address);
                if (levelSwitch) this.noteLevel(levelSwitch, encodeRegisterValue(register, canonical));
                // A failed Homey update cannot undo a confirmed pump write.
                // Report it locally and let the next poll refresh the capability.
                await this.setValue(register, canonical).catch(this.error);
                if (powerLimit) this.powerLimit?.refresh().catch(this.error);
                await this.applyClearOnDisable(connection, register, canonical, valid);
            }
            return receipt;
        } catch (error) {
            const failure = asCommandError(error);
            const reason = failure.status !== 'superseded' && await this.refusalReason(register, read)
                || failure.message;
            throw new CommandError(failure.status, `Could not set "${this.registerTitle(register)}": ${reason}`, failure.refused);
        }
    }

    private async refusalReason(register: Register, read: (register: Register) => Promise<unknown>) {
        const rule = this.profile.refusedWhile?.[register.name];
        const observed = rule && await read(this.profile.registerByName[rule.register]);
        return rule && observed != null && rule.values.includes(Number(observed))
            ? inLanguage(rule.message, this.homey.i18n.getLanguage()) : undefined;
    }

    // The level a `keepsLevel` switch turns on to: the one in force, else the last one seen. Read
    // before every write, so switching off also remembers a level set since the latest poll.
    private async lastLevel(connection: PumpConnection, register: Register, address: number): Promise<number> {
        const raw = await connection.readRegisterRaw({...register, address}, false, 'write');
        if (raw !== undefined && this.noteLevel(register, raw)) return raw;
        return this.getStoreValue('switchLevels')?.[register.name] ?? register.onValue ?? 1;
    }

    // Whether `raw` is a level that counts as on.
    private noteLevel(register: Register, raw: number): boolean {
        if (raw <= (register.offValue ?? 0) || raw > (register.onValue ?? 1)) return false;
        const levels = this.getStoreValue('switchLevels') ?? {};
        if (levels[register.name] !== raw)
            this.setStoreValue('switchLevels', {...levels, [register.name]: raw}).catch(this.error);
        return true;
    }

    // See profile.role.clearOnDisable: the complement to connection.ts's priority-change reset
    // rules, for the case those can never fire — the pump never makes the transition on its own
    // once Homey has already cut the function off. Cheap to call unconditionally from every
    // writable register's listener; only ever does anything for a bool register turned off that
    // the profile actually names.
    private async applyClearOnDisable(connection: PumpConnection, register: Register, value: any, valid: () => boolean) {
        if (!register.bool || value !== false)
            return;
        for (const rule of this.profile.role.clearOnDisable ?? []) {
            if (rule.register !== register.name)
                continue;
            for (const name of rule.clears) {
                const target = this.profile.registerByName[name];
                if (!target || !this.hasCapability(target.name))
                    continue;
                if (this.getCapabilityValue(target.name) === false)
                    continue; // already off — nothing to clear
                this.log(`${register.name} disabled — also clearing ${target.name}`);
                await this.executeWrite(connection, target, false, resolvedAddress(target, this.getSelection()), valid)
                    .catch((error) => this.error(`Failed to clear ${target.name} after disabling ${register.name}`, error));
            }
        }
    }

    private get alarmTrigger() {
        return this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + "alarm_occurred");
    }
    private get priorityChangedTrigger() {
        return this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + "priority_changed");
    }
    private get capabilityChangedTrigger() {
        return this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + "capability_changed");
    }
    private get hotwaterDroppedTrigger() {
        return this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + "hotwater_volume_dropped_below");
    }
    private get turnedOnTrigger() {
        return this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + "capability_turned_on");
    }
    private get turnedOffTrigger() {
        return this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + "capability_turned_off");
    }

    private powerLimitSetting(register: Register): 'active' | 'limit' | undefined {
        const config = this.profile.powerLimit;
        return register.name === config?.active ? 'active' : register.name === config?.limit ? 'limit' : undefined;
    }

    private registerTitle(register: Register): string {
        if (this.powerLimitSetting(register)) return this.homey.__('pair.power_limit.title');
        const option: any = this.options(register.name);
        const language = this.homey.i18n.getLanguage();
        return option?.title?.[language] || option?.title?.en || register.name;
    }

    private checkTrigger(register: Register, value: any) {
        if (register.writeOnly)
            return;
        const name = this.registerTitle(register);
        const state = {register: {id: register.name}, value: value};
        // .catch on every one of these, like alarmTrigger and priorityChangedTrigger already do:
        // trigger() returns a promise, and a Flow whose card throws would otherwise surface as an
        // unhandled rejection from inside a poll rather than a line naming the register.
        //
        // Analytics get which trigger fired and for which register, never the reading. The
        // register name is a fact about the model; the value would be a timestamped record of when
        // the compressor ran and when someone drew hot water — not what the consent box asks for.
        const report = (card: string) => track('Fired WHEN Card', {
            card, register: register.name, role: this.role
        });
        if (register.bool && value) {
            report('capability_turned_on');
            this.turnedOnTrigger.trigger(this, {register: name}, state).catch(this.error);
        } else if (register.bool && !value) {
            report('capability_turned_off');
            this.turnedOffTrigger.trigger(this, {register: name}, state).catch(this.error);
        } else if (register.enum) {
            report('capability_changed');
            this.capabilityChangedTrigger.trigger(this, {value: `${value}`, register: name}, state)
                .catch(this.error);
        }
    }

    // A register with its own "<name>.changed" card fires it with the new value: a mode's label
    // (operating mode, fan mode) or a number (heat curve displacement). These replace the generic
    // "Register changed" card, which most devices offered for a single register. Only stepwise
    // registers get one, so it fires per change and stays out of the poll-loop firehose
    // docs/analytics.md warns of. A missing old value is the first reading of a new device, a
    // "now known", not a change.
    private checkChangedTrigger(register: Register, oldValue: any, value: any) {
        const id = register.name + ".changed";
        if (oldValue === null || oldValue === undefined
            || !this.profile.compose.triggers.some((card: any) => card.id === id))
            return;
        let token: string | number;
        if (register.enum) {
            // A picker holds the raw id ("0"), an enum capability its label already.
            token = register.picker
                ? enumLabel(register, Number(value), (key) => this.homey.__(key)) : `${value}`;
        } else {
            token = Number(value);
            if (!Number.isFinite(token))
                return;
        }
        track('Fired WHEN Card', {card: id, register: register.name, role: this.role});
        this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? "") + id)
            .trigger(this, {value: token}).catch(this.error);
    }

    // Pickers whose current pump value is outside the shortlist they offer, so the warning is
    // logged once per register rather than on every poll.
    private unlistedPickerValues = new Set<string>();

    // Enum codes the register table has no name for, keyed by register AND code so a pump that
    // later moves to a second unknown code still says so once — the code is the whole point of
    // the line, since naming it is the fix.
    private unnamedEnumCodes = new Set<string>();

    private noteUnnamedCode(register: Register, value: number) {
        const seen = `${register.name}:${value}`;
        if (this.unnamedEnumCodes.has(seen))
            return;
        this.unnamedEnumCodes.add(seen);
        this.log(`Register ${register.address} reads ${value}, which "${register.name}" has no `
            + `name for. Showing the bare code — add it to the register table's map to give it `
            + `one. Nibe adds codes per model and firmware, so this is a gap, not a fault.`);
    }

    // Values this app has just written, so the poll that reads them back is not mistaken for the
    // pump acting on its own. The timestamp lets an entry expire rather than suppressing a
    // genuine later change that happens to land on the same value.
    private recentWrites = new Map<string, {value: any; at: number}>();
    private static readonly WRITE_ECHO_MS = 30_000;
    // At most one pump-side line per register per this interval.
    private lastExternalNote = new Map<string, number>();
    private static readonly EXTERNAL_NOTE_MS = 10 * 60 * 1000;

    // Publish a register's value into any bare capability mirroring it (the thermostat tile and
    // Homey's Climate view read root ids, which the register itself cannot own — see `mirrors`
    // on ModelProfile). Separate capabilities with their own presence test, so this runs before
    // setValue()'s early return for a register this device doesn't carry.
    private async publishMirrors(register: Register, value: any) {
        for (const mirror of mirrorsForRole(this.profile, this.role)) {
            if (mirror.register !== register.name || !this.hasCapability(mirror.capability))
                continue;
            await this.setCapabilityValue(mirror.capability, value).catch(this.error);
        }
    }

    // A settable register that changed without this app writing it was changed by something
    // else: the pump's own schedule, its front panel, or myUplink. None of those are readable
    // over Modbus, and their absence from the log is what let a blocking schedule hide for a
    // day — every setting read correct, and nothing recorded that the pump had overridden them.
    //
    // Writes from Homey are already attributed at their own call sites ("Manual set …" from a
    // tile, "Flow: … set …" from a Flow card), so this is the third case and the only one the
    // app can otherwise not see.
    private noteExternalChange(register: Register, oldValue: any, value: any) {
        if (register.direction !== Dir.Out || oldValue === null || oldValue === undefined)
            return;
        // `noAction` marks a holding register that is a reading rather than a setting — Nibe puts
        // degree minutes in one — and nobody "changed" those, the pump just recomputed them.
        if (register.noAction)
            return;
        // Right after Repair the "old" value may belong to another address: switching the
        // thermostat from zone 1 to zone 2 logged zone 2's setpoint as a pump-side change.
        if (Date.now() - this.selectionAppliedAt < NibePumpDevice.WRITE_ECHO_MS)
            return;
        const ours = this.recentWrites.get(register.name);
        if (ours && ours.value === value && Date.now() - ours.at < NibePumpDevice.WRITE_ECHO_MS)
            return;
        // Rate limit whatever is left. A register that turns out to move on its own would
        // otherwise flood the log with one line per poll: degree minutes and its limit twin
        // produced a line a minute each until this was added, drowning the events worth seeing.
        const lastSaid = this.lastExternalNote.get(register.name) ?? 0;
        if (Date.now() - lastSaid < NibePumpDevice.EXTERNAL_NOTE_MS)
            return;
        this.lastExternalNote.set(register.name, Date.now());
        this.log(`Pump-side change: ${this.registerTitle(register)} (register ${register.address}) `
            + `went ${oldValue} -> ${value}, not set from Homey. A schedule, the pump's own panel `
            + `or myUplink can do this.`);
    }

    async setValue(register: Register, value: any) {
        await this.publishMirrors(register, value);
        if (register.writeOnly || !this.hasCapability(register.name))
            return;
        // A picker offers a curated shortlist; the register's domain is wider. Homey rejects an
        // enum value it was never told about, and the resulting throw happens on every poll for
        // as long as the pump holds that value. Leave the picker alone instead — none of its
        // options describe the truth — and say so once. The numeric twin of the same register
        // carries the real value, so nothing is actually hidden from the user.
        if (register.picker && register.pickerValues
            && !register.pickerValues.map(String).includes(String(value))) {
            if (!this.unlistedPickerValues.has(register.name)) {
                this.unlistedPickerValues.add(register.name);
                this.log(`Register ${register.address} reads ${value}, which "${register.name}" `
                    + `does not offer (${register.pickerValues.join(', ')}). Leaving that picker `
                    + `unset — the pump accepts values this shortlist does not list.`);
            }
            if (this.getCapabilityValue(register.name) != null)
                await this.setCapabilityValue(register.name, null);
            return;
        }
        this.unlistedPickerValues.delete(register.name);
        const oldValue = this.getCapabilityValue(register.name);
        await this.setCapabilityValue(register.name, value);
        if (oldValue !== value) {
            this.noteExternalChange(register, oldValue, value);
            this.checkTrigger(register, value);
            this.checkChangedTrigger(register, oldValue, value);
        }
    }

    private async ensureCapabilityOptions(name: string, option: any) {
        if (!option || !this.hasCapability(name))
            return;
        // getCapabilityOptions() throws "Invalid Capability" for a capability instance that has
        // no options stored yet (the COP sensors, when a device was created without them). Don't
        // give up in that case — fall through and set them (which is what creates them). Freshly
        // paired devices now carry these options from the start (deviceTemplate), so this path is
        // only the self-heal for devices paired before that.
        let current: any = null;
        try {
            current = this.getCapabilityOptions(name) ?? {};
        } catch {
            current = null;
        }
        if (current) {
            const differs = Object.keys(option).some(
                (key) => JSON.stringify(current[key]) !== JSON.stringify(option[key]));
            if (!differs)
                return;
        }
        // syncCapabilities records each failure so Repair can report partial success.
        await this.setCapabilityOptions(name, option);
    }

    // Per-instance options for the non-register energy/COP capabilities (same capability id,
    // role-specific title — which the shared compose file can't express).
    private extraOptions(name: string): any {
        return mirrorOptions(this.profile, this.role, name)
            ?? extraCapabilityOptions(this.role, name, this.profile);
    }

    // Range-checked here as well as in the setup resolver, because the two arrive by
    // different routes: repair goes through the driver, but pairing writes the store value
    // client-side via Homey.createDevice() and never passes through a server-side validator.
    private tankConfig(): {tankId: string; litres: number | null; inletC: number} {
        const stored = this.getSelection()?.hotwater;
        const litres = Number(stored?.litres);
        const inletC = Number(stored?.inletC);
        return {
            tankId: stored?.tankId ?? 'none',
            litres: Number.isFinite(litres) && litres >= MIN_TANK_LITRES && litres <= MAX_TANK_LITRES
                ? litres : null,
            // Learned in preference to guessed. `inletC` in the selection is a stored override that
            // nothing writes any more — the picker used to ask for this and no longer does, because
            // almost nobody knows their mains temperature. Honoured if present so a device
            // configured by the old picker keeps its answer.
            inletC: Number.isFinite(inletC) && inletC >= 0 && inletC < MIX_C
                ? inletC
                : (this.learnedInlet() ?? DEFAULT_INLET_C)
        };
    }

    // --- the cold-water inlet, observed rather than asked for ---------------------------
    private coldSamples(): ColdSample[] {
        const stored = this.getStoreValue('coldSamples');
        return Array.isArray(stored)
            ? stored.filter((s: any) => typeof s?.day === 'number' && typeof s?.minC === 'number')
            : [];
    }

    private learnedInlet(): number | null {
        return learnedInletC(this.coldSamples(), dayNumber(Date.now()));
    }

    private finishColdDay(finished: ColdSample, today: number) {
        const kept = keepColdSamples(this.coldSamples(), finished, today);
        this.setStoreValue('coldSamples', kept).catch(this.error);
        this.logHotwaterDay();
        this.debug(`Hot water: cold-water inlet estimated at ${learnedInletC(kept, today) ?? '?'} °C `
            + `(lowest the bottom sensor reached across ${kept.length} days)`);
        this.publishTankState();
    }

    // Two read-only rows: the tank the owner told us, and the inlet we worked out. Both are inputs
    // to the litres figure, so a figure that looks wrong has no invisible terms behind it.
    private publishTankState() {
        const {litres} = this.tankConfig();
        const tank = litres === null
            ? this.homey.__('hotwater.tank_setup')
            : `${Math.round(litres)} L`;
        const learned = this.learnedInlet();
        if (this.hasCapability(HOTWATER_INLET_CAPABILITY) && this.getCapabilityValue(HOTWATER_INLET_CAPABILITY) !== learned)
            this.setCapabilityValue(HOTWATER_INLET_CAPABILITY, learned).catch(this.error);
        const inlet = learned === null
            ? `${DEFAULT_INLET_C} °C (${this.homey.__('hotwater.inlet_assumed')})`
            : `${learned} °C`;
        for (const device of this.driver.getDevices() as any[]) {
            if (device.getSettings?.().address !== this.host())
                continue;
            const current = device.getSettings();
            // Guarded: setSettings writes to flash, and this is reached whenever a day rolls.
            if (current.hotwater_tank === tank && current.hotwater_inlet === inlet)
                continue;
            device.setSettings({hotwater_tank: tank, hotwater_inlet: inlet}).catch(this.error);
        }
    }

    // Worked out once per poll, and only from a poll that read all three temperatures: a sensor
    // that missed this round still shows its last value, and a ratio of readings from different
    // minutes is not the unit's efficiency. Read from the poll's own values, not the capabilities,
    // which are still being written when the poll completes.
    private recovery?: {value: number; at: number};

    currentRecovery(): number | undefined {
        if (this.hasCapability(HEAT_RECOVERY_CAPABILITY) && this.recovery && performance.now() - this.recovery.at <= 2 * this.pollSeconds() * 1000)
            return this.recovery.value;
        return undefined;
    }

    private updateHeatRecovery(poll: PumpObservation) {
        this.recovery = undefined;
        if (!this.hasCapability(HEAT_RECOVERY_CAPABILITY))
            return;
        const sources = heatRecoverySources(this.profile);
        if (!sources.length || !sources.every((name) => poll.has(name)))
            return;
        const [extract, supply, outdoor] = sources.map((name) => {
            const raw = poll.raw(name);
            return raw === undefined ? null : toNumericValue(this.profile.registerByName[name], raw);
        });
        const efficiency = heatRecoveryEfficiency(extract, supply, outdoor);
        if (efficiency !== null) this.recovery = {value: efficiency, at: performance.now()};
        if (efficiency !== this.getCapabilityValue(HEAT_RECOVERY_CAPABILITY))
            this.setCapabilityValue(HEAT_RECOVERY_CAPABILITY, efficiency).catch(this.error);
    }

    private updateHotwaterVolume() {
        if (!this.hasCapability(HOTWATER_VOLUME_CAPABILITY))
            return;
        const {litres, inletC} = this.tankConfig();
        const {previous, current} = this.tank.volume(litres, inletC);
        this.setCapabilityValue(HOTWATER_VOLUME_CAPABILITY, current).catch(this.error);
        if (previous !== null && current !== null && current < previous)
            this.fireHotwaterDropped(previous, current);
    }

    // First run on a version that has the accumulator: the stored copSamples pair an absolute
    // pump counter with an app-accumulated series and cannot be reconciled with it, so they are
    // discarded rather than migrated. The COP goes blank and rebuilds within a day or two —
    // better than continuing to publish a number we know to be wrong.
    private async loadCopAccumulator() {
        const stored = this.getStoreValue('copProducedAccum');
        this.cop.restoreProduction(typeof stored === 'number' ? stored : 0);
        if (typeof stored === 'number') return;
        await this.setStoreValue('copProducedAccum', 0).catch(this.error);
        if ((this.getStoreValue('copSamples') ?? []).length) {
            this.log('Discarding COP history: it was measured against the pump\'s own counter, '
                + 'which keeps running while the app cannot. The COP will rebuild over the next '
                + 'day or two.');
            await this.setStoreValue('copSamples', []).catch(this.error);
        }
    }

    private copCapability(): string | null {
        if (this.role === 'main')
            return TOTAL_COP_CAPABILITY;
        return functionRoles.includes(this.role) ? FUNCTION_COP_CAPABILITY : null;
    }

    private resetCop() {
        const capability = this.copCapability();
        if (capability && this.hasCapability(capability))
            this.setCapabilityValue(capability, null).catch(this.error);
        this.cop.resetHistory();
        this.setStoreValue('copSamples', []).catch(this.error);
    }

    private updateRollingCop(at: number) {
        const capability = this.copCapability();
        if (!capability || !this.hasCapability(capability)) return;
        const result = this.cop.estimate(at, () => this.getStoreValue('copSamples') ?? []);
        if (!result) return;
        if (result.save) this.setStoreValue('copSamples', result.save).catch(this.error);
        if (result.value !== this.getCapabilityValue(capability))
            this.setCapabilityValue(capability, result.value).catch(this.error);
    }

    private applyBaseline(register: Register, value: number): number {
        const canonical = this.profile.registerByName[register.name];
        const suffix = canonical && register.address !== canonical.address ? '.' + register.address : '';
        const key = `baseline.${register.name}${suffix}`;
        let baseline = this.getStoreValue(key);
        if (typeof baseline !== 'number') {
            baseline = value;
            this.setStoreValue(key, baseline).catch(this.error);
        }
        return value - baseline;
    }

    // Reconcile the device's capabilities with its selection. Returns the capabilities that
    // failed, so a repair can tell the user rather than claiming success it didn't have.
    //
    // Every step here still continues past a failure — one capability the SDK won't add must not
    // abandon the twenty after it, and at onInit there is nobody to tell anyway. What changed is
    // that the failures are no longer only logged: repair used to report success unconditionally
    // while the device silently lacked exactly the capabilities the user had just ticked.
    private async syncCapabilities(): Promise<string[]> {
        const selection = this.getSelection();
        const {registers: roleRegs, extras, toRemove} =
            capabilitySyncPlan(this.profile, this.role, selection, this.getCapabilities());
        const failed: string[] = [];
        const note = (name: string, what: string) => (error: any) => {
            this.error(`Failed to ${what} capability ${name}:`, error);
            if (!failed.includes(name))
                failed.push(name);
        };

        for (const name of toRemove) {
            this.debug(`Removing capability ${name}`);
            await this.removeCapability(name).catch(note(name, 'remove'));
        }

        for (const register of roleRegs) {
            const adding = !this.hasCapability(register.name);
            if (adding) {
                this.debug(`Adding capability ${register.name}`);
                await this.addCapability(register.name).catch(note(register.name, 'add'));
            }
            await this.ensureCapabilityOptions(register.name, this.registerOptions(register, adding))
                .catch(note(register.name, 'set options on'));
        }
        for (const extra of extras) {
            const adding = !this.hasCapability(extra);
            if (adding) {
                this.debug(`Adding capability ${extra}`);
                await this.addCapability(extra).catch(note(extra, 'add'));
            }
            const options = this.extraOptions(extra);
            await this.ensureCapabilityOptions(extra,
                ADVANCED_EXTRAS.includes(extra) ? this.hiddenWhenAdded(extra, options, adding) : options)
                .catch(note(extra, 'set options on'));
        }
        if (this.profile.roomThermostat && this.role === 'heating') {
            const wanted = deviceClass(this.profile, this.role, selection);
            if (this.getClass() !== wanted) await this.setClass(wanted as any).catch(note('class', 'set'));
            if (this.hasCapability('target_temperature')) {
                const source = this.profile.registerByName[this.profile.roomThermostat.target];
                this.registerCapabilityListener('target_temperature', (value) =>
                    this.changeByHand('target_temperature', () => this.writeRegister(source, value)));
                const value = this.getCapabilityValue(source.name);
                if (typeof value === 'number') await this.setCapabilityValue('target_temperature', value);
            }
        }
        this.temperatureOptionsPending = failed.includes('measure_temperature');
        return failed;
    }

    private async saveSelection(selection: Selection) {
        this.selectionRevision++;
        this.recovery = undefined;
        try {
            await this.setStoreValue('selection', selection);
        } finally {
            this.connection?.selectionChanged();
        }
    }

    async applySelection(selection: Selection, discardPending = false) {
        await this.withSelectionUpdate(async () => {
            await this.applySelectionChanges(selection);
            if (discardPending) await this.discardPendingIndoor();
        });
    }

    private async applySelectionChanges(selection: Selection) {
        this.log("Applying selection", JSON.stringify(selection));
        this.selectionAppliedAt = Date.now();
        await this.saveSelection(selection);
        // The owner has now chosen moved groups here themselves; no handover may overwrite that.
        for (const move of movedGroups)
            if (this.role === move.to && selection.groups?.[move.group] !== undefined)
                await this.setStoreValue(`moved.${move.group}`, 'set');
        const failed = await this.syncCapabilities();
        if (this.hasCapability(METER_CAPABILITY))
            await this.setCapabilityValue(METER_CAPABILITY, this.meter.kwh).catch(this.error);
        // A repair can change the tank, and everything downstream of it is now stale: the litres
        // and the settings labels. Without this the capability appeared and published correctly
        // while the settings still read "Pick your tank in Repair" — exactly the sort of
        // contradiction that makes an app look broken.
        if (this.role === 'hotwater' && this.profile.hotwaterTank) {
            this.publishTankState();
            this.updateHotwaterVolume();
        }
        if (failed.length)
            throw Object.assign(new Error('Selection saved. Failed to apply: ' + failed.join(', ')),
                {failedCapabilities: failed});
    }

    // Which zone the thermostat writes, once per start and un-gated: a thermostat on a zone that
    // only displays looks exactly like a pump ignoring its writes, and the stored selection is
    // otherwise invisible in a diagnostic report.
    private logThermostatZone() {
        const target = this.role === 'heating' ? this.profile.registerByName['target_temperature'] : undefined;
        if (!target?.sources || target.sources.length < 2 || !this.hasCapability(target.name))
            return;
        const address = resolvedAddress(target, this.getSelection());
        const source = target.sources.find((s) => s.address === address);
        this.log(`Thermostat sets ${source?.label.en ?? 'an unlisted address'} (register ${address})`);
    }

    async probeForDetection(onProgress: (pass: number, passes: number) => void, signal?: AbortSignal) {
        if (!this.connection || !this.getAvailable())
            throw new Error(this.homey.__("pair.not_connected"));
        return this.connection.probe(onProgress, signal);
    }

    async onInit() {
        await recoverPumpEdit(this);
        this.role = roleOf(this.getData());
        // Before anything reads the selection: carry it across any register this model has
        // renamed, so an upgraded device keeps its overrides and its resolved addresses.
        await this.restoreSetup();
        await this.migrateMovedGroups().catch(this.error);
        if (this.role === 'heating')
            await this.dropMovedRoomSensors().catch(this.error);
        this.startPowerLimit();
        this.debug(`Device init: role ${this.role}, host ${this.host()}, groups [${this.enabledGroupsSummary()}]`);
        this.logThermostatZone();

        const wantedClass = deviceClass(this.profile, this.role, this.getSelection());
        if (this.getClass() !== wantedClass) {
            this.debug(`Updating device class: ${this.getClass()} -> ${roleClass[this.role]}`);
            await this.setClass(wantedClass as any).catch(this.error);
        }

        if (this.role === 'solar')
            await this.setEnergy({meterPowerExportedCapability: SOLAR_METER_CAPABILITY}).catch(this.error);

        if (functionRoles.includes(this.role) || this.role === 'main') {
            this.meter.restore(this.getSettings().cumulativeEnergy || 0);
            // Tidy a total stored before it was rounded. persistCumulativeEnergy() only writes
            // once the figure has moved 0.01 kWh, so an idle device would otherwise keep showing
            // the full float for as long as it stays idle. Guarded, so this is a no-op after the
            // first start rather than a flash write on every one.
            const tidy = Math.round(this.meter.kwh * 1000) / 1000;
            if (tidy !== this.meter.kwh)
                await this.setSettings({cumulativeEnergy: tidy}).catch(this.error);
        }
        if (functionRoles.includes(this.role))
            await this.loadCopAccumulator();
        // Restore the tank settings. The first accepted poll supplies both temperatures.
        if (this.role === 'hotwater' && this.profile.hotwaterTank)
            this.publishTankState();
        // Re-render the alarm line from the stored log. It is otherwise written only when a NEW
        // alarm arrives, so a device that has been quiet for weeks keeps whatever format it was
        // last written in — and a change to renderAlarmLine would never reach it.
        this.republishAlarmLine();
        // The consent checkbox in device settings is a VIEW of the app-level answer, which is the
        // single source of truth every track() reads. Mirror it in at init so the box shows what
        // is actually true — including for a device paired before the box existed, or one whose
        // sibling flipped it.
        this.syncConsentFromApp();

        // Capability setup can fail on an individual device (a capability RPC error, a
        // stale capability type, etc.). Catch it so onInit still reaches attach() below:
        // a throw here used to leave the device unsubscribed from the pump connection, and
        // the allocator then silently charged its draw to Main/idle instead of its own
        // meter — the root cause of the inflated "idle energy".
        try {
            // Failures are already logged by syncCapabilities(); at init there is no user
            // waiting on an answer, so unlike applySelection() this does not escalate them.
            await this.withSelectionUpdate(async () => {
                await this.syncCapabilities();
                this.capabilitiesSynced = true;
            }, true);
            this.debug(`Device capabilities synced:${this.getCapabilities().length} — `
                + this.getCapabilities().join(', '));

            if (this.hasCapability(METER_CAPABILITY))
                await this.setCapabilityValue(METER_CAPABILITY, this.meter.kwh).catch(this.error);

            for (const register of roleRegisters(this.profile, this.role)) {
                if (register.direction === Dir.Out && !register.noAction) {
                    this.registerCapabilityListener(register.name, async (value) => {
                        this.log(`Manual set ${register.name} = ${value}`);
                        await this.changeByHand(register.name, () => this.writeRegister(register, value));
                    });
                }
            }

            // A writable mirror is the same setting as its source register, reached through the
            // bare capability the thermostat tile renders. Forward the write, then update the
            // source capability too so the tile's dial and the named row underneath never
            // disagree while waiting for the next poll.
            for (const mirror of mirrorsForRole(this.profile, this.role)) {
                const source = this.profile.registerByName[mirror.register];
                if (!mirror.writable || !source || !this.hasCapability(mirror.capability))
                    continue;
                this.registerCapabilityListener(mirror.capability, async (value) => {
                    await this.changeByHand(mirror.capability, async () => {
                        // Validated before the write, not after: the tile makes an invalid value one
                        // gesture away, and the pump would accept a crossed band without complaint.
                        const problem = mirror.validate?.(value,
                            (name) => this.getCapabilityValue(name));
                        if (problem)
                            throw new Error(inLanguage(problem, this.homey.i18n.getLanguage()));
                        this.log(`Manual set ${mirror.capability} (${mirror.register}) = ${value}`);
                        await this.writeRegister(source, value);
                    });
                });
            }

            // Main's on/off is the bare `onoff`, pinned ON: the pump is always operating and has
            // no whole-pump on/off command. It is declared not settable (see
            // extraCapabilityOptions), so there is nothing to listen for — it just holds its
            // value. Function devices are different: their on/off is a real writable enable
            // register whose listener is wired above.
            if (this.role === 'main' && this.hasCapability(PUMP_ACTIVE_CAPABILITY))
                await this.setCapabilityValue(PUMP_ACTIVE_CAPABILITY, true).catch(this.error);
        } catch (err) {
            this.error('Capability setup failed in onInit; attaching to the pump anyway so '
                + 'this device still receives its energy allocation', err);
        }

        if (this.role === 'main' && this.profile.diagnosticSweep && this.debugEnabled()) {
            const retained = this.getStoreValue('fDiagnosticSummary') as CaptureSummary | undefined;
            if (retained?.registers) {
                this.log('Retained diagnostic capture from before restart:');
                logCaptureSummary(retained, (line) => this.log(line));
            }
        }
        const connection = PumpConnection.get(this.host(), this.profile, this.transport());
        this.connection = connection;
        try { connection.attach(this); }
        catch (error) {
            this.connection = null;
            throw error;
        }
        if (this.role === 'heating') await this.feed.start();
    }

    // ---- PumpSubscriber ----

    pollSeconds(): number {
        const stored = this.getSettings().pollInterval;
        const seconds = typeof stored === 'number' && stored > 0 ? stored : POLL_SECONDS_DEFAULT;
        return clampPollSeconds(seconds);
    }

    // See PumpSubscriber.absentRegisters. Main keeps the pump's answer; one copy is enough.
    absentRegisters(): string[] {
        return this.role === 'main' ? (this.getStoreValue('absentRegisters') ?? []) : [];
    }

    onAbsentRegisters(names: string[]) {
        if (this.role === 'main')
            this.setStoreValue('absentRegisters', names).catch(this.error);
    }

    wantedRegisters(): Register[] {
        const selected = registersForRole(this.profile, this.role, this.getSelection());
        if (this.role !== 'heating' || !this.profile.roomThermostat) return selected;
        const needed = Object.values(this.profile.roomThermostat).map((n) => this.profile.registerByName[n]);
        return [...new Map([...selected, ...needed].map((r) => [r.name, r])).values()];
    }

    // The pump switched what it is producing. Only the main device carries the priority
    // capability (and so the trigger card's $filter), so only it fires. `from` is undefined on
    // the first reading after connect — that's a "now known", not a change, so it's skipped
    // rather than firing every flow on every app restart.
    onPriorityChange(from: number | undefined, to: number | undefined,
                     _role: Role, reason: LocalizedText | undefined) {
        if (this.role !== 'main' || from === undefined || to === undefined)
            return;
        track('Fired WHEN Card', {card: 'priority_changed', register: 'priority', role: this.role});
        this.priorityChangedTrigger.trigger(this, {
            priority: this.priorityLabel(to),
            previous: this.priorityLabel(from),
            reason: inLanguage(reason, this.homey.i18n.getLanguage())
        }, {priority: to, previous: from}).catch(this.error);
    }

    // Missing priority leaves the run open. Treating it as idle would
    // manufacture a stop whenever the priority register misses a poll.
    private hotwaterHeating(poll: PumpObservation): boolean | undefined {
        const priority = this.profile.role.priorityRegisterName;
        const raw = priority ? poll.raw(priority) : undefined;
        return raw === undefined ? undefined : this.profile.role.priorityToRole[raw] === 'hotwater';
    }

    private observeTank(poll: PumpObservation) {
        const tank = this.profile.hotwaterTank;
        if (!tank || this.role !== 'hotwater') return;
        const reading = (name?: string) => {
            if (!name) return null;
            const raw = poll.raw(name);
            return raw === undefined ? null : toNumericValue(this.profile.registerByName[name], raw) ?? null;
        };
        const heating = this.hotwaterHeating(poll);
        const finished = this.tank.temperatures(poll.completedAt,
            reading(tank.topRegister), reading(tank.lowerRegister), heating);
        if (finished) this.finishColdDay(finished, dayNumber(poll.completedAt));
        this.updateHotwaterVolume();
        this.tank.record(poll.completedAt, heating, reading(this.profile.role.producedRegisterForRole.hotwater));
    }

    private logHotwaterDay(title?: string) {
        const day = this.tank.closeDay();
        const {tankId, litres, inletC} = this.tankConfig();
        if (litres === null) return;
        this.log(formatHotwaterDay({tankId, litres, inletC, ...day}, this.homey.clock.getTimezone(), title));
    }

    private fireHotwaterDropped(previous: number, litres: number) {
        this.hotwaterDroppedTrigger.trigger(this, {litres}, {litres, previous}).catch(this.error);
    }

    // The priority code as the same text the capability shows ("Heating"), falling back to the
    // bare code for a value the profile doesn't map — which is enumLabel's job, and the reason
    // this no longer spells the fallback out for itself.
    private priorityLabel(raw: number): string {
        const name = this.profile.role.priorityRegisterName;
        return enumLabel(name ? this.profile.registerByName[name] : undefined, raw,
            (key) => this.homey.__(key));
    }

    onRegisterRaw(register: Register, raw: number) {
        if (register.sources?.length) {
            const canonical = this.profile.registerByName[register.name];
            // A reply from before Repair may still be in flight.
            if (canonical && register.address !== resolvedAddress(canonical, this.getSelection())) return;
            if (register.name === this.profile.role.producedRegisterForRole[this.role]) {
                if (this.cop.productionAddress !== register.address) {
                    const previous = this.cop.productionAddress ?? this.getStoreValue('copSource');
                    if (previous != null && previous !== register.address) this.resetCop();
                    this.setStoreValue('copSource', register.address).catch(this.error);
                    this.cop.selectSource(register.address);
                    this.resetDeliveredCheck();
                }
            }
        }
        if (register.keepsLevel) this.noteLevel(register, raw);
        const rawValue = this.fromRegisterValue(register, raw);
        // Missing evidence never changes a confirmed alarm, boolean or enum.
        if (rawValue === null) return;

        // The alarm register carries a bare fault code. Its capability is the *text*
        // (alarm_text_NIBE), and it also drives the derived alarm_generic flag and the alarm
        // log — so updateAlarm owns the capability value; don't write the raw number over it.
        if (this.profile.alarm && register.name === this.profile.alarm.registerName) {
            if (typeof rawValue === 'number') this.updateAlarm(rawValue);
            return;
        }

        const value = register.relative && typeof rawValue === 'number'
            ? this.applyBaseline(register, rawValue)
            : rawValue;
        this.setValue(register, value).catch(this.error);

        const rawScaled = typeof rawValue === 'number' ? rawValue : null;
        const {totalProductionRegister, totalConsumptionRegister, producedRegisterForRole} = this.profile.role;
        if (this.role === 'main') {
            if (register.name === totalProductionRegister && this.cop.mainCounter('produced', rawScaled))
                this.resetCop();
            if (register.name === totalConsumptionRegister && this.cop.mainCounter('used', rawScaled))
                this.resetCop();
        } else if (register.name === producedRegisterForRole[this.role]) {
            this.noteDeliveredCounter(rawScaled);
            if (this.cop.functionCounter(rawScaled)) this.resetCop();
            if (this.cop.needsSave()) this.persistProduction();
        }
    }

    // Reflect the pump's alarm number as a native alarm flag + a human-readable description,
    // and fire the "alarm occurred" trigger when a *new* alarm appears (code 0 = cleared).
    private updateAlarm(code: number) {
        const change = this.alarms.observe(code);
        if (!change) return;
        const {previous, active, raised} = change;
        const series = this.profile.alarm!.series;
        const description = alarmDescription(series, code, this.homey.i18n.getLanguage());
        this.log(`Alarm ${previous ?? '?'} -> ${code}: ${description}`);
        if (this.hasCapability(ALARM_ACTIVE_CAPABILITY))
            this.setCapabilityValue(ALARM_ACTIVE_CAPABILITY, active).catch(this.error);
        if (this.hasCapability(ALARM_TEXT_CAPABILITY))
            this.setCapabilityValue(ALARM_TEXT_CAPABILITY, description).catch(this.error);
        // Only fire on a real alarm, not on the initial read or when one clears. `previous`
        // is undefined on the first poll after start — don't re-announce a standing alarm.
        if (raised) {
            // The code, not the description: the code is the model's own identifier and is what
            // makes "which alarms actually occur in the wild" answerable across languages.
            track('Raised Alarm', {code});
            this.alarmTrigger.trigger(this, {code, description}, {}).catch(this.error);
        }
        // Record every alarm (including one already standing at startup) in the log.
        if (active)
            this.appendAlarmLog(code, description, alarmAdvice(series, code)).catch(this.error);
    }

    // Rolling alarm history, kept in the device store and rendered into the read-only
    // "Alarm log" setting. This is the app's own record — the pump's Modbus interface exposes
    // only the *current* alarm number, not its internal alarm history — so it covers the time
    // the app has been running.
    private alarmWrite?: Promise<void>;

    private async appendAlarmLog(code: number, text: string, advice?: string) {
        const entry = {t: Date.now(), code, text};
        const host = this.host();
        const device = this.getName();
        // A second fault can arrive while Homey is still saving the previous
        // one. Keep the device history, sibling labels and app history in order.
        const save = () => this.saveAlarm(entry, host, device, advice);
        const pending = this.alarmWrite ? this.alarmWrite.then(save, save) : save();
        this.alarmWrite = pending;
        return pending;
    }

    private async saveAlarm(entry: AlarmRecord, host: string, name: string, advice?: string) {
        const log = prependAlarm<AlarmRecord>(this.getStoreValue('alarmLog') ?? [], entry, 'device');
        await this.setStoreValue('alarmLog', log).catch(this.error);
        // Device settings can only render a flat label, so they show just the newest alarm as
        // an at-a-glance line; the full history with NIBE's cause/action lives in the app's own
        // settings page (the label's hint points there). Homey renders the driver's settings
        // form on every device of this driver, so mirror it onto all devices of this pump —
        // the alarm is pump-wide and should read the same wherever you open it.
        const latest = this.renderAlarmLine(entry);
        for (const device of this.driver.getDevices() as any[])
            if (device.getSettings?.().address === host)
                await device.setSettings({alarm_log: latest}).catch(this.error);
        const full = {...entry, advice: advice ?? null, device: name, host, source: ALARM_SOURCE_URL};
        const history = prependAlarm(this.homey.settings.get('alarmHistory') ?? [], full, 'app');
        this.homey.settings.set('alarmHistory', history);
    }

    private republishAlarmLine() {
        const log: AlarmRecord[] = this.getStoreValue('alarmLog') ?? [];
        if (!log.length)
            return;
        const latest = this.renderAlarmLine(log[0]);
        for (const device of this.driver.getDevices() as any[])
            if (device.getSettings?.().address === this.host()
                && device.getSettings().alarm_log !== latest)
                device.setSettings({alarm_log: latest}).catch(this.error);
    }

    private renderAlarmLine(entry?: AlarmRecord): string {
        if (!entry)
            return '';
        // sv-SE renders as "2026-07-24 11:26" — unambiguous and sorts naturally.
        const when = new Date(entry.t).toLocaleString('sv-SE',
            {timeZone: this.homey.clock.getTimezone(), dateStyle: 'short', timeStyle: 'short'});
        // Timestamp on its own line: the alarm text runs long enough that a single line wraps
        // mid-sentence and the date stops being scannable.
        return `${when}\n${entry.text}`;
    }

    onConnectionUp() {
        this.setAvailable().catch(this.error);
        // Main's on/off is pinned ON — re-assert it on every (re)connect.
        if (this.role === 'main' && this.hasCapability(PUMP_ACTIVE_CAPABILITY))
            this.setCapabilityValue(PUMP_ACTIVE_CAPABILITY, true).catch(this.error);
        if (this.role === 'main') {
            this.updatePumpInfo().catch(this.error);
            this.powerLimit?.connected();
            this.dumpAfterPoll = 'connected';
        }
    }

    // Read the pump's identity once per connect and surface it to the read-only "Heat pump"
    // settings labels + the log. Addresses come from the profile; skipped if the model doesn't
    // declare them.
    private async updatePumpInfo() {
        if (!this.connection || !this.profile.pumpInfo)
            return;
        const {typeAddress, firmwareAddress} = this.profile.pumpInfo;
        // Synthetic `__` names: these are optional one-shot info reads, not capabilities, and
        // a model that doesn't publish them is normal. The prefix keeps them out of the
        // read-failure report (which otherwise announced them as broken registers, and printed
        // the address twice — "1496 @1496" — because an unnamed register is keyed by address).
        const type = typeAddress === undefined ? undefined
            : await this.connection.readRegisterRaw(
                {address: typeAddress, name: '__pumpinfo.type', direction: Dir.In} as Register);
        const firmware = firmwareAddress === undefined ? undefined
            : await this.connection.readRegisterRaw(
                {address: firmwareAddress, name: '__pumpinfo.firmware', direction: Dir.In} as Register);
        this.debug(`Pump info: heat-pump type ${type ?? '?'}, firmware ${firmware ?? '?'}`);
        const info: {firmware?: string; heatpump_type?: string} = {};
        if (typeof firmware === 'number')
            info.firmware = String(firmware);
        if (typeof type === 'number')
            info.heatpump_type = String(type);
        if (!Object.keys(info).length)
            return;
        for (const device of this.driver.getDevices() as any[])
            if (device.getSettings?.().address === this.host())
                await device.setSettings(info).catch(this.error);
        // The model code is only known once the pump has answered, which is why the install
        // profile is (re)sent from here rather than from onInit — at onInit there is no model yet.
        (this.driver as any).syncInstallProfile?.();
    }

    // A one-shot read of every register the model knows about, logged when debug logging is on.
    //
    // Nearly every problem in this app's history has been "the pump doesn't report what we
    // assumed", and each one cost two or three round-trips with a user to establish something
    // the pump could have said in one. This turns a support thread into a single report.
    //
    // Deliberately ignores the user's feature selection: what matters is what the *pump* can
    // report, not what this device happens to display, and a register missing from the
    // selection is exactly the kind of thing worth seeing.
    //
    // Raw and decoded values are both printed, because the decode is as likely to be wrong as
    // the reading. Every decode bug found so far — the 0x8000 "not available" sentinel
    // rendering as a plausible -3276.8, register 2727 sitting at zero while the compressor
    // pulled 3.3 kW, 32-bit counters read as 16-bit — is obvious with both and invisible with
    // only the decoded value.
    private dumping = false;
    // Set at connect and when debug is switched on; the dump runs after the next completed poll.
    private dumpAfterPoll: string | null = null;

    // What the last poll read, for every register this model knows. It makes no reads of its own:
    // it used to re-read the whole table — every group the pump doesn't have included — and each
    // of those answered "Illegal function". Which registers a pump has is Repair's question.
    async dumpRegisters(reason: string) {
        // Main only. The debug setting is mirrored onto every device of the pump.
        if (this.role !== 'main' || !this.connection || !this.debugEnabled() || this.dumping)
            return;
        this.dumping = true;
        try {
            const selection = this.getSelection();
            const all = withResolvedAddresses(this.profile.registers.filter(isPollable), selection);
            const enabled = new Set(registersForRole(this.profile, this.role, selection)
                .map((r) => r.name));
            const primary = new Map(this.profile.registers.map((r) => [r.name, r.address]));
            const byGroup = new Map<string, string[]>();
            let answered = 0;
            for (const register of all) {
                const raw = this.connection.lastRawFor(register.name);
                const value = raw === undefined ? undefined : this.fromRegisterValue(register, raw);
                if (raw !== undefined)
                    answered += 1;
                const shown = raw !== undefined ? `${value === null ? 'n/a' : value} (raw ${raw})`
                    : this.connection.onCooldown(register.name) ? 'absent' : 'not polled';
                // `internal` registers are engine infrastructure with no capability, so they
                // are never "enabled" — say so rather than implying the user switched them off.
                const mark = register.internal ? ' [internal]'
                    : enabled.has(register.name) ? '' : ' [off]';
                // Say so when detection put this register somewhere other than its own address,
                // so a support log answers "which address is it actually reading?" outright.
                const moved = primary.get(register.name);
                const from = moved !== undefined && moved !== register.address ? ` [was ${moved}]` : '';
                const list = byGroup.get(register.group) ?? [];
                list.push(`${register.address} ${register.name}=${shown}${mark}${from} {${this.connection.describeLastRead(register.name)}}`);
                byGroup.set(register.group, list);
            }
            // Grouped into a dozen long lines rather than a hundred short ones: a diagnostic
            // report is a rolling buffer of unknown size, and fewer lines survive it better.
            this.log(`Register dump (${reason}) — ${answered}/${all.length} read by the last poll. `
                + `[off] marks one this device is not currently showing.`);
            for (const [group, lines] of byGroup)
                this.log(`  ${group}: ${lines.join(' | ')}`);
        } catch (error) {
            this.error('Register dump failed', error);
        } finally {
            this.dumping = false;
        }
    }

    onConnectionDown(problem: ConnectionProblem) {
        this.recovery = undefined;
        this.cop.disconnect();
        this.resetDeliveredCheck();
        this.tank.disconnect();
        // Say why on the tile. A bare greyed-out device is what turned "the router gave the pump
        // a new address" into a support mail.
        this.setUnavailable(this.homey.__(`connection.${problem}`, {host: this.host()})).catch(this.error);
    }

    // The connection has failed to reach the pump for minutes. The driver sweeps the subnet and
    // suggests a possible new address to the owner. A host name is the user's own answer
    // to changing addresses, so it is never replaced with a number.
    async searchForPump(stillMissing: () => boolean): Promise<void> {
        if (!net.isIP(this.host()))
            return;
        await (this.driver as any).relocatePump(this.host(), this.transport(), stillMissing);
    }

    // Every register answers 0xFFFF. The driver logs what is at this address and on the subnet.
    async diagnoseNoData(): Promise<void> {
        await (this.driver as any).diagnoseNoData(this.host(), this.transport());
    }

    // Point this device at another address. Called for every device of the pump by
    // applyPumpEdit(), after its `address` setting has been written (or, for the
    // device the user is editing, with the settings Homey is about to save).
    reconnectTo(host: string, from: string, settings?: {[key: string]: any}) {
        this.feed.moved(from, host);
        this.connection?.detach(this);
        this.connection = PumpConnection.get(host, this.profile, this.transport(settings));
        this.connection.attach(this);
    }

    pumpIdentity(): string | undefined {
        return this.getStoreValue('pumpId') || undefined;
    }

    onPollComplete(poll: PumpObservation) {
        if (this.dumpAfterPoll) {
            const reason = this.dumpAfterPoll;
            this.dumpAfterPoll = null;
            this.dumpRegisters(reason).catch(this.error);
        }
        if (this.profile.roomThermostat && this.role === 'heating' && !this.thermostatSync && !this.savingSelection
            && Object.values(this.profile.roomThermostat).every(name => poll.has(name))) {
            const active = roomThermostatActive(this.profile, (name) => {
                if (!poll.has(name)) return undefined;
                const raw = poll.raw(name);
                return raw === undefined ? undefined : toNumericValue(this.profile.registerByName[name], raw);
            });
            if (active !== !!this.getSelection()?.roomThermostat) {
                this.thermostatSync = this.applySelection({...this.getSelection()!, roomThermostat: active})
                    .catch(this.error).finally(() => { this.thermostatSync = null; });
            }
        }
        this.powerLimit?.poll().then(() => this.reportPowerLimit()).catch(error => this.debug('Power limit was not read:', error?.message ?? error));
        this.observeTank(poll);
        this.updateHeatRecovery(poll);
        const produced = this.profile.role.producedRegisterForRole[this.role];
        if (produced && !poll.has(produced)) this.cop.productionGap();
        const required = this.role === 'main'
            ? [this.profile.role.totalProductionRegister, this.profile.role.totalConsumptionRegister]
            : [produced];
        if (required.some((name) => !name || !poll.has(name)) ||
            (this.role !== 'main' && !this.cop.measuring)) {
            const capability = this.copCapability();
            if (capability && this.hasCapability(capability))
                this.setCapabilityValue(capability, null).catch(this.error);
            return;
        }
        this.updateRollingCop(poll.completedAt);
    }

    // No power source read this poll, so nothing could be measured. Drop the produced reference
    // so the energy the pump delivers during the blind stretch is never added to the COP
    // numerator — the denominator cannot see it either.
    onEnergyUnavailable() {
        this.cop.powerGap();
    }

    // ---- Measuring the allocator against the pump's own books ----------------------------
    // OBSERVATION ONLY. Nothing here changes a meter; it exists to find out how far the
    // allocator's per-function attribution actually drifts from the pump's own accounting,
    // because that has never been measured.
    //
    // What IS measured: the whole-pump integral tracks the pump's counter within a few percent
    // over a day (a since-removed shadow monitor measured -5.3% at 24 h). So the integration is sound.
    //
    // What is NOT measured, and what this logs: how well that good total is *split* between
    // functions. A single 24 h comparison suggested hot water was over-attributed by 37%, but
    // its reference was 3823 — which lags about an hour and steps in 0.1 kWh — and it produced
    // the impossible result of one function exceeding the whole pump's consumption, which says
    // the reference was understated rather than the allocator inflated.
    //
    // The likely mechanism, if a real gap shows up: the allocator charges the ENTIRE pump draw
    // to whichever function is prioritised, including circulation pumps and electronics that
    // the pump books separately or to no function at all. If the numbers bear that out, the
    // fix is to subtract a measured standby baseline before attributing — not to scale the
    // result blindly.
    private bookedThisHour = 0;   // what the allocator credited this function since the last hour
    private loggedEnergyComparison = false;

    // ---- Measuring the delivered counter against the pump's hourly log --------------------
    // OBSERVATION ONLY, like the used-side check above. A ground-source S-series owner on
    // firmware 536 saw 1575 (hot water delivered) climb ~53 kWh in a day that the pump's own
    // hourly log booked ~3 kWh of hot-water electricity for — a COP near 15, while the used side
    // matched the log within 0.5%. Both delivered figures are the pump's; this logs them side
    // by side so a diagnostic report says which one is wrong.
    //
    // The cumulative pair is the one to read. The lifetime counters lag the hourly log by about
    // an hour (measured for 3823) and 1575 steps in 0.1 kWh, so single hours can disagree from
    // timing alone; a day of them cannot.
    private deliveredCounterLast: number | null = null;  // last 1575/1577/... reading
    private deliveredCounterHour = 0;                     // its movement since the last log step
    private deliveredCheckPrimed = false;                 // false = the current hour is partial
    private deliveredTotals = {counter: 0, log: 0, hours: 0};

    private noteDeliveredCounter(value: number | null) {
        if (value !== null && this.deliveredCounterLast !== null)
            this.deliveredCounterHour += value - this.deliveredCounterLast;
        this.deliveredCounterLast = value;
    }

    // A gap or a source switch leaves the current hour covered by the log but only partly by
    // the counter, so that hour is discarded rather than compared. Totals so far are kept.
    private resetDeliveredCheck() {
        this.deliveredCounterLast = null;
        this.deliveredCounterHour = 0;
        this.deliveredCheckPrimed = false;
    }

    private compareDelivered(logged: number | undefined) {
        const counter = this.deliveredCounterHour;
        this.deliveredCounterHour = 0;
        if (logged === undefined)
            return;
        // The first step after start or a gap closes an hour the counter only partly saw.
        if (!this.deliveredCheckPrimed) {
            this.deliveredCheckPrimed = this.deliveredCounterLast !== null;
            return;
        }
        const totals = this.deliveredTotals;
        totals.counter += counter;
        totals.log += logged;
        totals.hours += 1;
        // An idle hour adds nothing and, on a function that never runs (a pool), was half of a
        // debug report's lines. The totals carry on and print with the next hour that moved.
        if (logged === 0 && counter === 0)
            return;
        const name = this.profile.role.producedRegisterForRole[this.role] ?? 'delivered counter';
        const ratio = totals.log >= 0.5
            ? ` (counter ÷ log ${(totals.counter / totals.log).toFixed(2)})`
            : '';
        this.debug(`Delivered check — the pump's hourly log booked ${logged.toFixed(2)} kWh delivered `
            + `last hour, ${name} moved ${counter.toFixed(2)} kWh. Over ${totals.hours} h: log `
            + `${totals.log.toFixed(2)} kWh, counter ${totals.counter.toFixed(2)} kWh${ratio}.`);
    }

    resetEnergyDiagnostics() {
        this.bookedThisHour = 0;
        this.resetDeliveredCheck();
    }

    onEnergyLogHour(used: number | undefined, produced: number | undefined) {
        this.compareDelivered(produced);
        const booked = this.bookedThisHour;
        this.bookedThisHour = 0;
        if (used === undefined)
            return;
        if (!this.loggedEnergyComparison) {
            this.loggedEnergyComparison = true;
            this.log('Now comparing this function\'s energy against the pump\'s own hourly '
                + 'figures. Nothing is being changed by this — it is measurement, so the real '
                + 'attribution error can be seen before anything is built on it.');
        }
        // An idle hour is dominated by the pump's own 0.01 kWh resolution, so a ratio from it
        // would be noise. Report the pair anyway; just do not dress it up as a ratio.
        const ratio = booked >= 0.05 && used >= 0.01
            ? ` (ratio ${(used / booked).toFixed(3)}, we are `
              + `${(((booked - used) / used) * 100).toFixed(1)}% ${booked >= used ? 'high' : 'low'})`
            : ' (too small to draw a ratio from)';
        this.debug(`Attribution check — the pump booked ${used} kWh for this function last hour, `
            + `the allocator credited ${booked.toFixed(3)} kWh${ratio}.`);
    }

    onEnergy(deltaKwh: number, watts: number) {
        if (deltaKwh) {
            // Record what the allocator credited, for the hourly comparison. The meter itself
            // is untouched — this is measurement, not correction.
            if (this.debugEnabled()) this.bookedThisHour += deltaKwh;
            this.meter.add(deltaKwh);
            if (this.hasCapability(METER_CAPABILITY))
                this.setCapabilityValue(METER_CAPABILITY, this.meter.kwh).catch(this.error);
            this.persistCumulativeEnergy();
        }
        if (functionRoles.includes(this.role)) {
            this.cop.allocate(this.meter.kwh);
        }
        if (this.hasCapability(ACTIVE_POWER_CAPABILITY))
            this.setCapabilityValue(ACTIVE_POWER_CAPABILITY, watts).catch(this.error);
    }

    // Homey settings and store writes can outlive a poll. Serialize each
    // series independently and mark a snapshot durable only after success.
    private savingMeter?: Promise<void>;
    private savingProduction?: Promise<void>;

    private async persistCumulativeEnergy(force = false) {
        if (force) await this.savingMeter;
        if (this.savingMeter || !this.meter.needsSave(force)) return;
        this.savingMeter = this.flushEnergy(this.meter, () => this.meter.kwh,
            kwh => this.setSettings({cumulativeEnergy: Math.round(kwh * 1000) / 1000}))
            .finally(() => { this.savingMeter = undefined; });
        await this.savingMeter;
    }

    private async persistProduction(force = false) {
        if (force) await this.savingProduction;
        if (this.savingProduction || !this.cop.needsSave(force)) return;
        this.savingProduction = this.flushEnergy(this.cop, () => this.cop.productionKwh,
            kwh => this.setStoreValue('copProducedAccum', kwh))
            .finally(() => { this.savingProduction = undefined; });
        await this.savingProduction;
    }

    private async flushEnergy(series: EnergyMeter | CopState, current: () => number,
                              save: (kwh: number) => Promise<unknown>) {
        try {
            do {
                const kwh = current();
                await save(kwh);
                series.savedAt(kwh);
            } while (series.needsSave());
        } catch (error) {
            this.error(error); // Keep the dirty value for the next poll or shutdown.
        }
    }

    // ---- lifecycle ----

    // App answer -> this device's checkbox. Guarded on a real difference: setSettings writes to
    // flash, and this runs at every init.
    private syncConsentFromApp() {
        const consent = analyticsConsent(this.homey);
        if (!('analyticsConsent' in this.getSettings()) || this.getSettings().analyticsConsent === consent)
            return;
        this.setSettings({analyticsConsent: consent}).catch(this.error);
    }

    async onSettings({oldSettings, newSettings, changedKeys}: {
        oldSettings: {[key: string]: any}, newSettings: {[key: string]: any}, changedKeys: string[]
    }) {
        const shared = ['address', 'port', 'unitId', 'addressMode', 'pollInterval'];
        if (shared.some(k => changedKeys.includes(k))) {
            await (this.driver as any).configurePump(this, oldSettings, newSettings, changedKeys);
            if (changedKeys.includes('pollInterval'))
                this.connection?.refreshPollInterval(newSettings.pollInterval);
            if (!changedKeys.includes('address') && ['port', 'unitId', 'addressMode'].some(k => changedKeys.includes(k)))
                this.connection?.applyTransport(this.transport(newSettings));
        }
        if (changedKeys.includes('cumulativeEnergy')) {
            // Finish a pending flush before Homey commits the manual edit.
            await this.savingMeter;
            this.meter.restore(newSettings.cumulativeEnergy || 0);
            if (functionRoles.includes(this.role)) {
                this.cop.editMeter(this.meter.kwh);
                this.resetCop();
            }
            if (this.hasCapability(METER_CAPABILITY))
                this.setCapabilityValue(METER_CAPABILITY, this.meter.kwh).catch(this.error);
        }
        if (changedKeys.includes('analyticsConsent')) {
            const consent = !!newSettings.analyticsConsent;
            this.log(`Anonymous usage data ${consent ? 'enabled' : 'disabled'}`);
            // Writes the app-level setting, which closes or opens the gate immediately rather than
            // at the next restart, and opts the Amplitude SDK out as well so anything already in
            // its batcher is dropped rather than flushed after the user said no.
            setAnalyticsConsent(this.homey, consent);
            // The driver mirrors the setting to every device with a Privacy control.
        }
        if (changedKeys.includes('debugLogging')) {
            const on = !!newSettings.debugLogging;
            this.log(`Debug logging ${on ? 'enabled' : 'disabled'}`);
            // Pump-wide diagnostic switch: mirror onto the pump's other devices so one toggle
            // covers the whole pump, and refresh the shared connection's own verbosity.
            // Homey still exposes the old settings during onSettings. Apply the new
            // pump-wide value in memory before refreshDebug inspects any subscriber.
            this.debugLoggingOverride = on;
            for (const device of this.driver.getDevices() as NibePumpDevice[]) {
                if (device !== this && device.getSettings().address === this.host())
                    device.debugLoggingOverride = on;
            }
            this.syncToSiblings('debugLogging', on).catch(this.error);
            this.connection?.refreshDebug();
            // Dump again on enable, not only at connect. A diagnostic report is a rolling
            // buffer, so a dump written at startup is the first thing an hour of debug output
            // pushes out — toggling debug off and on just before submitting puts a fresh one
            // at the end, where a tail keeps it.
            if (on)
                this.dumpAfterPoll = 'debug logging enabled';
        }
    }

    // Mirror a setting onto the other devices of the same pump. Guarded on the value actually
    // differing, so the resulting onSettings on each sibling is a no-op and this can't recurse.
    private async syncToSiblings(key: string, value: any) {
        const host = this.host();
        for (const device of this.driver.getDevices() as any[]) {
            if (device === this || device.getSettings?.().address !== host)
                continue;
            if (device.getSettings()[key] === value)
                continue;
            await device.setSettings({[key]: value}).catch(this.error);
        }
    }

    async onUninit() {
        await this.feed.stop();
        if (this.role === 'hotwater')
            this.logHotwaterDay('Hot water so far today (app stopping)');
        // Flush the debounced meter before going away, so an orderly restart or a repair keeps
        // the fraction of a kWh the 0.01 step was still holding.
        this.connection?.detach(this);
        this.connection = null;
        await Promise.all([this.persistCumulativeEnergy(true),
            functionRoles.includes(this.role) ? this.persistProduction(true) : undefined,
            this.alarmWrite?.catch(this.error)]);
    }

    // onAdded, not onInit: onInit runs on every app start, so counting devices there would report
    // an "install" each time the hub reboots. onAdded fires once, when the device is really created.
    async onAdded() {
        track('Changed Device Set', {action: 'added', role: roleOf(this.getData())});
        (this.driver as any).syncInstallProfile?.();
    }

    async onDeleted() {
        await this.feed.stop();
        // The driver may already omit the deleted device, but siblings still
        // need its saved settings to retire the last completed edit.
        const siblings = Object.values(this.homey.drivers.getDrivers()).flatMap(driver => driver.getDevices())
            .filter(d => d !== this && d.getSettings().address === this.host());
        await finishPumpEdits([this, ...siblings]).catch(this.error);
        await this.deletePowerLimitLog().catch(this.error);
        this.log('Nibe device has been deleted');
        track('Changed Device Set', {action: 'removed', role: roleOf(this.getData())});
        this.connection?.detach(this);
        this.connection = null;
        // After detach, so the profile describes the install as it now stands. The driver still
        // lists this device at this point on some SDK versions; the debounce means the snapshot
        // taken a few seconds later is the settled one either way.
        (this.driver as any).syncInstallProfile?.();
    }
}
