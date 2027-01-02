export {COST_CHECK_STORE} from './autopilot/device-keys';
import {fixedPrice} from './gateway-prices';
import {dayPlanWidget, settleWidget, overviewWidget, hotwaterTankWidget, costCheckWidget, savingsWidget, plansSoon} from './autopilot/device-widgets';
import {InsightsLogs, heatingNow, heatingPlan, monthFindings, monthSavings, dayHistory, heatingSeasonStart, insightsHistory, hotwaterNow, hotwaterCharges} from './companion-device';
import {isDeepStrictEqual} from 'node:util';
import {HotwaterOwnership} from './autopilot/hotwater-ownership';
import {HeatingCurveControl} from './autopilot/heating-curve-control';
import {SavingsHistory} from './autopilot/savings-history';
import {localeDate, localeTime, numberFormat} from './intl';
import {PRIORITY} from './gateway';
import {MeterReadings, TRACE_METERS_SETTING, TankTrace, meterBinding, readBoundMeters} from './autopilot/tank-trace';
import {devSyslogActive, publishDiagnostic} from './dev-syslog';
import {withApi} from './indoor-sensors';
import {pollValue, heatingObservation} from './autopilot/observations';
import {AutopilotCollector, OUTDOOR_SENSOR_SETTING} from './autopilot/collector';
import {BACKFILL_FIELDS, BackfillField, LogSource, anyLogRead, backfillSources, fetchHeatingInsights} from './autopilot/heating-insights';
import {newHistoryFileName} from './autopilot/store-file';
import {SavingsDay, dayHours, shiftDate} from './autopilot/savings';
import {HotwaterAutopilot, ownDeviceId} from './autopilot/hotwater-controller';
import {holdsCharging, readTakeover, same} from './autopilot/hotwater-takeover';
import {MIN_SUPPLY_STORE, minSupplyStep, readMinSupply} from './autopilot/min-supply';
import {DEFAULT_RESERVE_LITRES} from './autopilot/hotwater-planner';
import {LearnedHousehold, learn, learnedHousehold, localClock, readHousehold} from './autopilot/hotwater-learner';
import {fetchTankInsights, pointsFromInsights} from './autopilot/hotwater-insights';
import {DAY_TYPE_SETTING, DEFAULT_DAY_TYPE, DayTypeState, awayOn, dayTypeAt, daysOff, homeDayTypeAt, readDayType} from './autopilot/day-type';
import {AWAY_LIMITS, AWAY_SUN_TRUST, HeatingFeed, LiveMode, PumpFacts, StopReason, VERIFY_GAP_MS, VERIFY_TRIES, liveMode, profileLimits, rangeFacts, readResume, storedRange, sunTrust, surplusPrices, withHotwater} from './autopilot/live';
import {COMFORT_RULES, HOTWATER_COMFORT_STORE, HotwaterComfort, hotwaterComfort, isHotwaterComfort} from './autopilot/hotwater-comfort';
import {AUTOPILOT_FUNCTIONS, SMART_MODE_STORE, SmartFunction, SmartMode, autopilotRuns, shownSmartMode, smartMode, smartModeWrites, spaOn} from './autopilot/smart-mode';
import {HeatingStatus, heatingStarting, heatingStatus, priceShift} from './autopilot/heating-status';
import {PeriodWatch, pricePeriods, shownStatus, startedTrigger} from './autopilot/heating-flows';
import {AWAY_DEFAULT_C, AWAY_UNTIL_SETTING, awayUntilLabel, readAwayUntil} from './autopilot/away';
import {forecastCorrection} from './autopilot/outdoor';
import {LOW_SETTLE_SLOTS, awayAt, lowAt, onTheWay} from './autopilot/base-offset';
import {ExpensiveSettings, readExpensive, targetAt} from './autopilot/expensive-days';
import {ExpensiveSetup, pastDays} from './expensive-setup';
import {ComfortDay, ComfortSlot, addComfortSlot, addPlan, readComfortDays} from './autopilot/comfort-days';
import {PlanNote, addNote, planLogLines, readNotes} from './autopilot/plan-log';
import {homeAnswerFacts, houseAnswers, readHome} from './autopilot/home';
import {HomeFacts, holdsHeatGroup, householdGroup, known, tankGroup} from './autopilot/home-facts';
import {LiveCounter} from './live-use';
import {SLOT_MS, localDate, localMinutes} from './autopilot/prices';
import {CompanionError, phasesOf, PlanCharge} from './companion';
import {InsightsWindow, SensorSeries} from './companion-insights';
import {CurveView, SettleEvent, SettleState, calibrateDay, change, checkedWhileSettling, readSettle, scoreDay, settleDone, stepOf} from './autopilot/settling';
import {ChoiceMark, Started, firstSaving, newMilestones, noteChoice, weekDue, weekScores} from './autopilot/results';
import {LEARNED_MIN_DAYS} from './autopilot/hotwater-learner';
import {CostDay, PlannedCost, addDay, chargeCosts, costDay} from './autopilot/cost-check';
import {COP} from './autopilot/planner';
import {Edge, FORECAST_SLOTS, BlockedBy, IndoorForecast, analyticsSmartMode, heatingBlock, heatingDayScore} from './autopilot/analytics';
import {SOLAR_SETTING, SolarSurplus, readSolarAnswer, solarOn} from './autopilot/solar-surplus';
import {PlannedCharge, PumpRound, chargesAtStart, savedBusy} from './autopilot/orchestrator';
import {PumpShared} from './autopilot/pump-shared';
import {startUpDone} from './autopilot/start-up';
import {encodeRegisterValue} from './registers';
import {ADVANCED_EXTRAS, AWAY_CAPABILITY, AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY, AUTOPILOT_FED_CAPABILITY, AUTOPILOT_OUTDOOR_CAPABILITY, AUTOPILOT_SHIFT_CAPABILITY, AUTOPILOT_STATUS_CAPABILITY, DAY_TYPE_CAPABILITY, HOTWATER_INLET_CAPABILITY, autopilotInputs, withAutopilotInputs} from './roles';
import {AUTOPILOT_HOTWATER_NOTE} from './profile';
import {dateFormat} from './intl';
import {asCommandError, failureKind, CommandError, checkRequirements, requestedRegister, writeAndConfirm} from './pump-command';
import type {PumpObservation} from './pump-observation';
import {CaptureSummary, logCaptureSummary} from './diagnostic-capture';
import {IndoorConfig, SensorReading, anyRefused, managesIndoor, selectedReadings} from './indoor-sensors';
import {Device} from 'homey';
import {IndoorDelivery} from './indoor-delivery';
import {IndoorFeed} from './indoor-feed';
import {createHash} from 'node:crypto';
import {PowerLimit, PowerLimitError, PowerLimitState} from './power-limit';
import {systemClock} from './pump-runtime';
import net from 'net';
import {performance} from 'node:perf_hooks';
import {editingPump, finishPumpEdits, recoverPumpEdit} from './pump-settings';
import {analyticsConsent, setAnalyticsConsent, track} from './analytics';
import {Dir, Register, Selection, toNumericValue, enumLabel, hiddenOnDevice, isPollable, isUnavailableRaw, resolvedAddress, signedValue, withResolvedAddresses} from './registers';
import {keepInstalled, resolveSetup} from './pump-setup';
import {ACTIVE_POWER_CAPABILITY, ALARM_ACTIVE_CAPABILITY, ALARM_TEXT_CAPABILITY, FUNCTION_COP_CAPABILITY, HEAT_RECOVERY_CAPABILITY, HOTWATER_VOLUME_CAPABILITY, METER_CAPABILITY, PUMP_ACTIVE_CAPABILITY, Role, SOLAR_METER_CAPABILITY, TOTAL_COP_CAPABILITY, capabilitySyncPlan, extraCapabilityOptions, functionRoles, heatRecoverySources, mirrorOptions, mirrorsForRole, registersForRole, roleClass, roleOf, roleRegisters, deviceClass, roomThermostatActive, GroupMove, movedGroups} from './roles';
import {CopState, EnergyMeter} from './energy-state';
import {TankState, keepColdSamples} from './tank-state';
import {ALARM_SOURCE_URL, AlarmRecord, AlarmState, alarmAdvice, alarmDescription, isFault, prependAlarm} from './alarms';
import {ColdSample, DEFAULT_INLET_C, MAX_TANK_LITRES, MIN_TANK_LITRES, MIX_C, dayNumber, learnedInletC} from './hotwater';
import {formatHotwaterDay} from './hotwater-runs';
import {heatRecoveryEfficiency} from './heat-recovery';
import type {LocalizedText, ModelProfile} from './profile';
import {ConnectionProblem, PumpConnection, PumpSubscriber, POLL_SECONDS_DEFAULT, Transport, clampPollSeconds, inLanguage} from './connection';
import {START_MESSAGE_STORE, BASE_OFFSET_STORE, TAKEOVER_STORE, SETTLE_STORE, SAVINGS_STORE, SAVINGS_CURRENCY_STORE, MODE_MARKS_STORE, FIRST_LIVE_STORE, BASELINE_STORE, COST_CHECK_STORE, HOUR_MS, CHOICE_MARKS_STORE, STARTED_STORE, WATER_DAYS_STORE, WEEK_TOLD_STORE} from './autopilot/device-keys';

/** How far the hot water left moves before open cards are told. Less is standing loss: their next minute will do. */
const CARD_LITRES = 3;

/** Hot water's charges as last published to the plan round (orchestrator.ts), so a restart hands
 *  heating the hours hot water holds the compressor before hot water's first plan is in. */
export const HOTWATER_ROUND_STORE = 'autopilotRoundCharges';

/** The meter's last two days per 15 minutes (live-use.ts), so a restart leaves no gap. */
const LIVE_USE_STORE = 'liveUse';

/** The indoor sensor read or feed set the device warning (clearIndoorWarning). */
const INDOOR_WARNING_STORE = 'indoorWarning';
/** What the app reads from other devices, in the order the warning picks one. */
const ACCESS = ['indoor', 'outdoor', 'meter'] as const;
type Access = typeof ACCESS[number];
/** Which of them the owner keeps from the app now: giving access back restarts the app. */
const ACCESS_STORE = 'lostAccess';
/** When access is checked: soon after a start, once Solar has looked for its meter, then now and then. */
const ACCESS_CHECKS_MS = [30_000, 2 * 60_000, 5 * 60_000];
/** Set while the heating feed's warning is on the device: Homey keeps the warning across a restart, the feed does not. */
const FEED_WARNING_STORE = 'autopilotFeedWarning';
// Set once the warning 1.9.0 could leave behind has been cleared (see clearLeftWarning).
const LEFT_WARNING_STORE = 'leftWarningCleared';

/** This device's Homey id from the device list, where the SDK gives none (homeyDeviceId). It never changes. */
const HOMEY_ID_STORE = 'homeyDeviceId';

const TIMELINE_FROM_MIN = 7 * 60;

/** Getting started scores yesterday from 00:15, once its last quarter-hour is in, so the widget
 *  shows it overnight; the timeline lines wait until 07:00 rather than arrive at night. */
const SETTLE_FROM_MIN = 15;

/** Getting started and curve advice timeline lines written overnight, sent from TIMELINE_FROM_MIN. */
const HELD_LINES_STORE = 'autopilotHeldLines';

/** Hot water setup's one-off learn from Insights is kept this long (`hotwaterLearned`). */
const LEARNED_KEEP_MS = 10 * 60_000;

/** Heating's time in range, day by day (comfort-days.ts). */
const COMFORT_DAYS_STORE = 'autopilotComfortDays';

/** The comfort range, set in Heating setup (no capability: it is not changed from the device). */
const RANGE_STORE = 'autopilotRange';

/** Smart mode chosen in pairing, applied once when the device first runs (applyPairedSmartMode). */
const PAIRED_SMART_STORE = 'pairedSmartMode';

/** Device store key (Hot water): setup's household answers, Autopilot hot water's starting profile. */
const HOUSEHOLD_STORE = 'autopilotHotwaterHousehold';
/** Device store key (Heating): setup's answers about the home (autopilot/home.ts). */
const HOME_STORE = 'autopilotHome';

// The Away return whose warm-up has started (live.ts `warmingFor`).
const WARMING_STORE = 'autopilotWarmingFor';
// When the next warm-up starts (live.ts `warmUpStart`).
const WARMUP_START_STORE = 'autopilotWarmUpStart';
/** The return the warm-up has begun for, for the widget: kept while the plan pauses it for cheaper
 *  hours, so the target shown does not go back and forth. */
const WARMED_STORE = 'autopilotWarmedFor';

// The home's thermostat temperature while Away or an expensive day shows its own on the dial (`followTarget`), °C.
const HOME_TARGET_STORE = 'autopilotHomeTarget';

/** Prioritize savings' price limit and target temperature on expensive days (expensive-days.ts). */
const EXPENSIVE_STORE = 'autopilotExpensive';
/** The average price per local day, from two days back to tomorrow: a restart has them before the prices
 *  are fetched again. */
const DAY_PRICES_STORE = 'autopilotDayPrices';
/** Homey stores a dial change after its listener returns: showing the target again waits for that. */
const DIAL_BACK_MS = 1000;

/** The heating feed's plan in force and held shifts, so a start resumes them (live.ts `resume`). */
const RESUME_STORE = 'autopilotHeatingResume';

/** What was planned over the last days and why it changed (autopilot/plan-log.ts). */
const PLAN_LOG_STORE = 'autopilotPlanLog';

/** Device store key: the heating status last told, so a restart only tells a status that differs. */
const HEATING_STATUS_STORE = 'autopilotHeatingStatus';

/** The trim the base offset replaced: Autopilot is unreleased, so it is only deleted (`startHeatingFeed`). */
const TRIM_STORE = 'autopilotTrim';

const BACKFILL_TRIES = 6;

const BACKFILL_RETRY_MS = 10 * 60_000;

/** The backfill waits for init to settle, then retries while the device has no Homey id yet. */
const BACKFILL_FIRST_MS = 3 * 60_000;

/** Device store key (Heating): when the one-time Insights backfill of Autopilot's history ran
 *  (autopilot/heating-insights.ts) and how many slots it put in. Set once it ran, found or not. */
const BACKFILL_STORE = 'autopilotBackfill';
/** Heating's start message goes out without the backfill after this long. */
const START_MESSAGE_WAIT_MS = 15 * 60_000;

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
    connection: PumpConnection | null = null;
    private thermostatSync: Promise<void> | null = null;

    private selectionAppliedAt = 0;
    private readonly indoorDelivery = new IndoorDelivery({
        connection: () => this.connection,
        register: () => this.profile.registerByName['external_temperature.h5987_bt50'],
        input: address => this.indoorRaw(address)
    });
    private readonly feed = new IndoorFeed({
        address: () => this.host(),
        otherFeed: () => (this.driver.getDevices() as any[]).some(d => d !== this
            && d.getSettings().address === this.host() && managesIndoor(d.getStoreValue('indoorSensors'))),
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
        sensors: async config => {
            const readings = await this.readIndoorSensors(config);
            this.indoorSeen = {at: Date.now(), readings};
            return readings;
        },
        enabled: () => this.indoorRaw(5986),
        deliver: (value, valid) => this.indoorDelivery.deliver(value, valid),
        maintainDisplay: (value, valid) => this.indoorDelivery.maintainDisplay(value, valid),
        showAverage: async value => {
            if (this.hasCapability('measure_temperature') && this.getCapabilityValue('measure_temperature') !== value)
                await this.setCapabilityValue('measure_temperature', value);
        },
        warning: message => message ? this.setIndoorWarning(message) : this.clearIndoorWarning(),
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
    // The last state sent to dev logging, which gets changes only.
    private powerLimitLine?: string;

    /** The limit while it is on, for the Heat pump card. */
    powerLimitOn(): {watts?: number} | undefined {
        const state = this.powerLimit?.current;
        return state?.setUp && state.on ? {watts: state.watts} : undefined;
    }

    private startPowerLimit() {
        const config = this.profile.powerLimit;
        if (this.role !== 'main' || !config) return;
        this.powerLimit = new PowerLimit({
            read: setting => this.readPowerLimit(this.profile.registerByName[config[setting]]),
            write: (setting, value) => this.writePowerLimit(this.profile.registerByName[config[setting]], value),
            reconnect: () => this.reopenForPowerLimit(),
            record: state => {
                const line = JSON.stringify(state);
                if (line !== this.powerLimitLine) publishDiagnostic('power_limit', {on: state.on, watts: state.watts ?? null});
                this.powerLimitLine = line;
                this.recordPowerLimit(state).catch(this.error);
            },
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

    /** The room sensors as last read, for the Heat pump card's span. */
    private indoorSeen?: {at: number; readings: SensorReading[]};

    /** The chosen room sensors' temperatures, all of them read in the last ten minutes; else none. */
    indoorSpread(): number[] {
        const chosen = (this.getStoreValue('indoorSensors') as IndoorConfig | null)?.sensors ?? [];
        if (!this.indoorSeen || Date.now() - this.indoorSeen.at > 10 * 60_000) return [];
        const values = chosen.map(ref => this.indoorSeen!.readings.find(r => r.deviceId === ref.deviceId
            && r.capabilityId === ref.capabilityId && r.available)?.value);
        return values.every((v): v is number => typeof v === 'number') ? values : [];
    }

    protected readIndoorSensors(config: IndoorConfig) { return selectedReadings(this.homey, config.sensors); }

    async readIndoorForAutopilot(raw: unknown) {
        if (this.role !== 'heating' || !this.profile.autopilotFeed || editingPump(this.host()))
            throw new Error('Heating feed is unavailable.');
        return this.feed.useForAutopilot(raw);
    }

    async stopReadingIndoor() {
        if (managesIndoor(this.getStoreValue('indoorSensors'))) await this.feed.deactivate();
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
        // Autopilot's own inputs are on the device while it runs, whatever the owner chose.
        const inputs = autopilotInputs(this.profile, this.role, this.smartMode());
        const next = keepInstalled(this.profile, stored && resolveSetup(this.profile, this.role, {mode: 'restore', stored}),
            this.getCapabilities().filter(name => !inputs.includes(name)));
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

    async writeRegister(request: Register, value: unknown, source: 'tile' | 'flow' | 'autopilot' = 'tile', allowed: () => boolean = () => true): Promise<void> {
        const submit = async () => {
            try { await this.submitRegister(request, value, source, allowed); }
            catch (error) { throw asCommandError(error); }
        };
        if (request.name !== 'target_temperature' || this.role !== 'heating' || !this.profile.autopilotFeed) return submit();
        // Away writes use their own listener, which itself queues a dial refresh.
        if (this.awayOnDial()) return this.setAwayFromDial(Number(value));
        return this.queueTarget(async () => {
            await submit();
            // The previous normal target remains authoritative until restoration completes, even
            // across midnight or when a second command follows one below the expensive target.
            if (typeof this.getStoreValue(HOME_TARGET_STORE) === 'number' || this.dialTarget() !== undefined) {
                await this.setStoreValue(HOME_TARGET_STORE, Number(value));
                await this.refreshTarget();
                // Homey can put the requested value on the tile after the listener returns.
                this.homey.setTimeout(() => {
                    if (!this.removing && !this.shuttingDown) this.followTarget().catch(this.error);
                }, DIAL_BACK_MS);
            }
            if (this.ownsTarget()) this.replanHeating();
        });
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

    private async submitRegister(request: Register, value: unknown, source: 'tile' | 'flow' | 'autopilot', allowed: () => boolean) {
        const register = requestedRegister(this.profile, this.role, request);
        const outdoor = register.name === this.profile.autopilotFeed?.bt1;
        if (outdoor && this.heatingFeed?.running) throw new Error('BT1 is managed by Autopilot heating.');
        const indoorRevision = this.feed.version;
        if (register.name === 'external_temperature.h5987_bt50' && !this.feed.manualAllowed(indoorRevision))
            throw new Error('BT50 is managed by the automatic indoor sensor feed.');
        const connection = this.connection;
        if (!connection) throw new Error('Not connected to the heat pump');
        const generation = connection.sessionGeneration();
        const revision = this.selectionRevision;
        const address = resolvedAddress(register, this.getSelection());
        const valid = () => allowed() && !this.shuttingDown && !(outdoor && this.heatingFeed?.running) && !this.savingSelection && !editingPump(this.host())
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
            throw new CommandError(failure.status, `Could not set "${this.registerTitle(register)}": ${reason}`, failure.refused, failure.code);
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
        // Right after a write from Homey, the pump moving another setting is its answer to that
        // write: it keeps linked settings consistent (a start below its stop: 2026-12-08, the
        // Large stop written to 44 took the Large start 42 → 41). Logged as such, not blamed on
        // a schedule or myUplink.
        const cause = [...this.recentWrites].filter(([name, w]) => name !== register.name
            && Date.now() - w.at < NibePumpDevice.WRITE_ECHO_MS).map(([name, w]) => `${this.registerTitle(this.register(name))} = ${w.value}`);
        if (cause.length) {
            this.log(`Heat pump adjusted: ${this.registerTitle(register)} (register ${register.address}) went ${oldValue} -> ${value} `
                + `right after Homey wrote ${cause.join(', ')}.`);
            return;
        }
        this.log(`Pump-side change: ${this.registerTitle(register)} (register ${register.address}) `
            + `went ${oldValue} -> ${value}, not set from Homey. A schedule, the pump's own panel `
            + `or myUplink can do this.`);
    }

    /** Autopilot heats: the thermostat in Homey is its target, and the pump's own copy is not read back.
     *  It steers nothing there (Autopilot runs only with the pump's room control off), and an S1155
     *  (fw 4.15.12) undid it four times in one day (2026-12-23). */
    private ownsTarget(): boolean {
        return this.role === 'heating' && !!this.profile.autopilotFeed && this.smartMode() === 'autopilot';
    }

    /** Whether a reading of the thermostat's register is one `ownsTarget` ignores: not what Homey just
     *  wrote. A thermostat with no value yet takes the pump's. */
    private ignoresPumpTarget(register: Register, value: any): boolean {
        if (register.name !== 'target_temperature' || !this.ownsTarget()) return false;
        const kept = this.getCapabilityValue(register.name);
        if (typeof kept !== 'number' || kept === value) return false;
        if (this.dialTarget() !== undefined) return true; // the home temperature, read back while the dial shows another
        const ours = this.recentWrites.get(register.name);
        if (ours && ours.value === value && Date.now() - ours.at < NibePumpDevice.WRITE_ECHO_MS) return false;
        if (Date.now() - (this.lastExternalNote.get(register.name) ?? 0) >= NibePumpDevice.EXTERNAL_NOTE_MS) {
            this.lastExternalNote.set(register.name, Date.now());
            this.log(`The heat pump's own target reads ${value} °C. Autopilot keeps the thermostat at ${kept} °C.`);
        }
        return true;
    }

    async setValue(register: Register, value: any) {
        if (register.name === 'measure_temperature' && this.role === 'heating' && this.feed.readsForAutopilot) return;
        if (this.ignoresPumpTarget(register, value)) return;
        await this.publishMirrors(register, value);
        const spa = this.profile.spaSwitches;
        // Awaited: a write by heat curve advice or Undo reads its own change back through here.
        if (register.name === this.profile.autopilotFeed?.curveOffset && this.role === 'heating')
            await this.curveControl.curveOffsetRead(value === null || value === undefined ? NaN : Number(value)).catch(this.error);
        if (spa && Object.values(spa).includes(register.name)) {
            const before = this.spaSeen.has(register.name) ? this.spaSeen.get(register.name) : null;
            this.spaSeen.set(register.name, value);
            if (value === true && before === false) this.spaSwitchedOn().catch(this.error);
        }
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

    // The inlet we worked out, as a capability: an input to the litres figure, so a figure that
    // looks wrong has no invisible terms behind it. Blank until learned; the litres use
    // DEFAULT_INLET_C meanwhile. The tank size is shown and changed in Repair.
    private publishTankState() {
        if (!this.hasCapability(HOTWATER_INLET_CAPABILITY))
            return;
        const learned = this.learnedInlet();
        if (this.getCapabilityValue(HOTWATER_INLET_CAPABILITY) !== learned)
            this.setCapabilityValue(HOTWATER_INLET_CAPABILITY, learned).catch(this.error);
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

    /** The litres open cards were last told of, so hot water running shows while it runs. */
    private cardLitres?: number;

    private updateHotwaterVolume() {
        if (!this.hasCapability(HOTWATER_VOLUME_CAPABILITY))
            return;
        const {litres, inletC} = this.tankConfig();
        const {previous, current} = this.tank.volume(litres, inletC);
        this.setCapabilityValue(HOTWATER_VOLUME_CAPABILITY, current).catch(this.error);
        if (current !== null && Math.abs(current - (this.cardLitres ?? -Infinity)) >= CARD_LITRES) {
            if (this.cardLitres !== undefined) (this.homey.app as any).cardsChanged?.('litres');
            this.cardLitres = current;
        }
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
            capabilitySyncPlan(this.profile, this.role, selection, this.getCapabilities(), this.capabilitySmartMode(), this.carriesAway());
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
                this.registerCapabilityListener('target_temperature', async (value) => {
                    await this.changeByHand('target_temperature', () => this.writeRegister(source, value));
                    this.heatingFeed?.replanSoon();
                });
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
        this.migrateSolarSetting();
        if (this.role === 'heating')
            await this.dropMovedRoomSensors().catch(this.error);
        await this.clearLeftWarning().catch(this.error);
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

        if (this.role === 'hotwater') this.tank.restorePlateau(this.getStoreValue('tankPlateau'));
        if (functionRoles.includes(this.role) || this.role === 'main') {
            this.meter.restore(this.getSettings().cumulativeEnergy || 0);
            this.live.resume(this.getStoreValue(LIVE_USE_STORE), this.meter.kwh, Date.now());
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
            // The day type is household state in an app setting; the capability only shows and
            // sets it. Registered whether or not the device carries it yet, like the registers
            // above, so turning Autopilot on later needs no restart.
            if (this.role === 'main' && (this.profile.autopilotHotwater || this.profile.autopilotFeed)) {
                this.registerCapabilityListener(DAY_TYPE_CAPABILITY, async (value) => {
                    this.log(`Day type set to ${value}`);
                    await (this.driver as any).setDayType(value);
                });
                this.registerCapabilityListener(AWAY_CAPABILITY, async (value) => (this.driver as any).setAway(value === true));
                await this.showDayType();
            }
            // Autopilot heating's own controls: registered whether or not the device carries them.
            if (this.role === 'heating' && this.profile.autopilotFeed) {
                this.registerCapabilityListener(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY, async (value) => {
                    this.log(`Away temperature set to ${value}`);
                    // A temperature is a setpoint: only that it changed is told, never to what.
                    if (value !== this.getCapabilityValue(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY)) this.trackSetting('away_temperature');
                    // Set here: The companion app calls this listener directly, and the plan below reads the capability.
                    await this.setCapabilityValue(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY, Number(value));
                    await this.followTarget();
                    if (this.autopilotAway()) this.replanHeating();
                });
                await this.initAutopilotControls();
                await this.followTarget();
            }
        } catch (err) {
            this.error('Capability setup failed in onInit; attaching to the pump anyway so '
                + 'this device still receives its energy allocation', err);
        }

        this.watchAccess();
        this.printPlanLog('the app started');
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
        await this.startAutopilot();
    }

    private pairedModeTimer?: ReturnType<typeof setTimeout>;
    private shuttingDown = false;

    private async startAutopilot() {
        if (!this.profile.autopilotFeed && !this.profile.autopilotHotwater) return;
        if (this.role === 'heating') await this.startAutopilotHistory().catch(this.error);
        if (this.role === 'hotwater') {
            await this.syncHotwaterAutopilot().catch(this.error);
            if (devSyslogActive() && !this.shuttingDown && !this.removing) this.startTankTrace();
        }
        if (this.role === 'heating' || this.role === 'hotwater') {
            if (!Array.isArray(this.getStoreValue(MODE_MARKS_STORE))) await this.savingsHistory.markMode(this.smartMode()).catch(this.error);
            await this.noteMode().catch(this.error);
            // Ran before this was kept: how long its first weeks took is not known.
            if (this.smartMode() === 'autopilot' && !this.getStoreValue(STARTED_STORE)) await this.setStoreValue(STARTED_STORE, {told: []}).catch(this.error);
            // Heating and Hot water read Insights a few minutes apart, so their requests don't meet.
            // Sooner when nothing was ever read: the Energy costs card waits for it.
            const first = !Array.isArray(this.getStoreValue(SAVINGS_STORE));
            this.savingsHistory.scheduleSavings(this.role === 'heating' ? first ? 30_000 : 90_000 : first ? 45_000 : 3 * 60_000);
        }
        if (this.getStoreValue(PAIRED_SMART_STORE)) {
            this.pairedModeTimer = this.homey.setTimeout(() => {
                if (!this.shuttingDown && !this.removing) this.applyPairedSmartMode().catch(this.error);
            }, 15_000);
        }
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
        const selected = registersForRole(this.profile, this.role, withAutopilotInputs(this.profile, this.role, this.getSelection(), this.capabilitySmartMode()));
        // Hot water Autopilot follows the immersion heater (1029, Main's) for the compressor ceiling.
        const immersion = this.profile.autopilotHotwater?.immersion;
        if (this.role === 'hotwater' && immersion && this.autopilotMode() !== 'off' && this.profile.registerByName[immersion]
            && !selected.some((r) => r.name === immersion))
            return [...selected, this.profile.registerByName[immersion]];
        if (this.role !== 'heating') return selected;
        const names = Object.values(this.profile.roomThermostat ?? {});
        const autopilot = this.profile.autopilotHistory;
        if (autopilot) names.push(...Object.values(autopilot.numeric) as string[], autopilot.priority.register, autopilot.immersion,
            ...Object.values(autopilot.controls ?? {}) as string[]);
        const needed = names.map((n) => this.profile.registerByName[n]).filter((r) => r);
        // Selected last, so a register the user moved (Selection.addresses) keeps its address:
        // onRegisterRaw drops a reply from any other one, which froze the indoor reading.
        return [...new Map([...needed, ...selected].map((r) => [r.name, r])).values()];
    }

    // The pump switched what it is producing. Only the main device carries the priority
    // capability (and so the trigger card's $filter), so only it fires. `from` is undefined on
    // the first reading after connect — that's a "now known", not a change, so it's skipped
    // rather than firing every flow on every app restart.
    onPriorityChange(from: number | undefined, to: number | undefined,
                     _role: Role, reason: LocalizedText | undefined) {
        if (this.role !== 'main' || from === undefined || to === undefined)
            return;
        (this.homey.app as any).cardsChanged?.();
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
        const top = reading(tank.topRegister);
        const lower = reading(tank.lowerRegister);
        this.hotwaterAutopilot?.noteTop(top ?? undefined);
        if (this.tankTrace && devSyslogActive())
            this.tankTrace.probes({at: poll.completedAt, bt6: lower, bt7: top, charging: heating ?? null}, () => this.tankConfig());
        this.pollHotwaterCeiling(poll, lower ?? top ?? undefined);
        const finished = this.tank.temperatures(poll.completedAt,
            top, lower, heating);
        if (finished) this.finishColdDay(finished, dayNumber(poll.completedAt));
        const plateau = this.tank.plateauToSave(heating);
        if (plateau) this.setStoreValue('tankPlateau', plateau).catch(this.error);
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
    // and fire the "alarm occurred" trigger when a *new* alarm appears (code 0 = cleared). A code for
    // normal operation, such as defrosting, shows as text only: no flag, trigger or log entry.
    private updateAlarm(code: number) {
        const series = this.profile.alarm!.series;
        const change = this.alarms.observe(code, isFault(series, code));
        if (!change) return;
        const {previous, active, raised} = change;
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
        const when = dateFormat('sv-SE', {
            timeZone: this.homey.clock.getTimezone(), dateStyle: 'short', timeStyle: 'short'
        }).format(new Date(entry.t));
        // Timestamp on its own line: the alarm text runs long enough that a single line wraps
        // mid-sentence and the date stops being scannable.
        return `${when}\n${entry.text}`;
    }

    onConnectionUp() {
        this.setAvailable().catch(this.error);
        // A feed a connection loss stopped (three failed cycles) resumes once the pump answers.
        if (this.role === 'heating' && this.heatingFeed) this.syncHeatingFeed();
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
        this.connectionProblem = problem;
        this.autopilot?.markReconnect();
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
        this.shared = PumpShared.moved(from, host);
        this.connection?.detach(this);
        this.connection = PumpConnection.get(host, this.profile, this.transport(settings));
        this.connection.attach(this);
    }

    pumpIdentity(): string | undefined {
        return this.getStoreValue('pumpId') || undefined;
    }

    onPollComplete(poll: PumpObservation) {
        if (this.autopilot && this.connection && this.profile.autopilotHistory) {
            const {controls, sample} = heatingObservation(this.profile, poll, this.feed);
            // The history's target is the one heating aims for, not the pump's copy of it.
            const target = this.heatingTarget();
            if ((this.ownsTarget() || this.autopilotAway()) && Number.isFinite(target)) controls.comfort = sample.tset = target;
            this.autopilot.setControls(controls);
            this.autopilot.sample(this.connection.currentPollSeconds(), sample);
        }
        this.syncMinSupply(poll);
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
        const tankTop = this.profile.autopilotHotwater?.tank.top;
        if (this.freshPolls < 2 && tankTop && poll.has(tankTop) && this.allocatedWatts !== undefined) this.freshPolls++;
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
        this.allocatedWatts = undefined;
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

    // The allocator runs before onPollComplete. A Homey capability update can
    // finish later, or fail, and must never carry an old charge into this poll.
    private allocatedWatts?: number;
    /** Polls since the start with both the tank and the power. The second finds the first's values on the device. */
    private freshPolls = 0;

    onEnergy(deltaKwh: number, watts: number) {
        this.allocatedWatts = watts;
        this.noteLiveSlot(deltaKwh);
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
        if (changedKeys.includes('adviceWarnings') && this.role === 'heating')
            this.homey.setTimeout(() => this.showAdviceWarning().catch(this.error), 1000);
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
            if (on) for (const device of this.driver.getDevices() as NibePumpDevice[])
                if (device === this || device.getSettings().address === this.host()) device.printPlanLog('debug logging enabled');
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
        this.shuttingDown = true;
        if (this.pairedModeTimer) this.homey.clearTimeout(this.pairedModeTimer);
        if (this.accessTimer) this.homey.clearTimeout(this.accessTimer);
        const stopping = this.feed.stop();
        // No write of the real outdoor temperature: a restart must not end the shift in force
        // (2026-11-27). The pump's own guard ends it within minutes if the app does not return.
        await this.stopHeatingFeed(false);
        // History first: an app update may not wait for the rest. If it doesn't wait at all, the
        // hourly save bounds the loss to an hour, and the model re-anchors across the gap.
        if (this.backfillTimer) this.homey.clearTimeout(this.backfillTimer);
        await this.autopilot?.stop(this.connection?.currentPollSeconds() ?? 10).catch(this.error);
        this.autopilot = null;
        this.hotwaterAutopilot?.stop();
        if (this.hotwaterAutopilot) this.round().setHotwater(undefined);
        this.hotwaterAutopilot = null;
        if (this.ownership.takeoverTimer) this.homey.clearTimeout(this.ownership.takeoverTimer);
        this.tankTrace?.stop();
        this.roundOff?.();
        if (this.dayTypeTimer) this.homey.clearTimeout(this.dayTypeTimer);
        this.savingsHistory.savingsStopped = true;
        if (this.savingsHistory.savingsTimer) this.homey.clearTimeout(this.savingsHistory.savingsTimer);
        this.surplusService?.release(this);
        this.surplusService = undefined;
        await stopping;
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
        this.removing = true;
        if (this.pairedModeTimer) this.homey.clearTimeout(this.pairedModeTimer);
        if (this.accessTimer) this.homey.clearTimeout(this.accessTimer);
        await this.stopHeatingFeed();
        await this.restoreMinSupply();
        await this.feed.stop();
        if (this.backfillTimer) this.homey.clearTimeout(this.backfillTimer);
        await this.autopilot?.remove().catch(this.error);
        this.autopilot = null;
        await this.hotwaterAutopilot?.remove().catch(this.error);
        if (this.hotwaterAutopilot) this.round().setHotwater(undefined);
        this.hotwaterAutopilot = null;
        // The heat pump gets its own charging back while the connection is still up.
        if (this.role === 'hotwater' && this.profile.autopilotHotwater) await this.ownership.syncHotwaterTakeover().catch(this.error);
        if (this.ownership.takeoverTimer) this.homey.clearTimeout(this.ownership.takeoverTimer);
        this.tankTrace?.stop();
        this.roundOff?.();
        this.homey.settings.unset(`autopilotHotwaterFile.${this.getData().id}`);
        this.homey.settings.unset(`autopilotHistoryFile.${this.getData().id}`);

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
    // Autopilot history, collected on Heating (lib/autopilot). Reads only.
    autopilot: AutopilotCollector | null = null;
    private backfillTimer: any;
    // Runs only on Hot water. Pump access is gated by the current mode and stored ownership.
    hotwaterAutopilot: HotwaterAutopilot | null = null;
    /** Hot water setup's one-off learn from Insights, while Autopilot is not running (`hotwaterLearned`). */
    private learnedOnce?: {at: number; value: LearnedHousehold | null};
    heatingFeed: HeatingFeed | null = null;
    /** Autopilot heating's reason line, for the widget and Heating setup. Not a capability: a
     *  sentence cut off on a tile (removed 2026-12-10). */
    private heatingReasonLine?: string;
    /** The expensive and cheap periods' Flow triggers (heating-flows.ts), checked each minute. */
    private periodWatch = new PeriodWatch();
    // The heating Smart mode as a feed mode, as last applied (syncHeatingFeed).
    heatingMode: LiveMode = 'off';
    /** The advice shown as the device warning, and whether a problem's warning is up instead
     *  (problems always win; advice shows only with the adviceWarnings setting on). */
    private adviceWarning?: string;
    private problemWarning = false;
    private adviceShown = false;
    /** The device warning and the unavailable reason as last set, for the Overview widget (Homey
     *  gives neither back). */
    warningText?: string;
    unavailableText?: string;
    /** Why the heat pump is not connected. `connecting`: the first attempt is still under way. */
    connectionProblem?: ConnectionProblem;
    /** Since when the heat pump has been unreachable, for Autopilot Setup's "check it" after an hour. */
    unavailableSince?: number;
    /** A "paused" line went to the timeline, so the "resumed" after it is told too. */
    private pauseAnnounced = false;
    private heatingStatusShown?: HeatingStatus;
    /** Analytics, edge-triggered: the heating status and block last reported, and heating's day. */
    private heatingStateTold = new Edge<HeatingStatus>();
    private heatingBlockTold = new Edge<BlockedBy | undefined>();
    private indoorForecast = new IndoorForecast();
    // Hosts whose SPA switches Smart mode is writing right now, so its own writes are not taken
    // for the pump (or the owner) turning SPA on.
    private static smartWriting = new Set<string>();
    // The SPA switches as last polled, also on a device that hides them (Autopilot runs), so the
    // pump turning SPA on is still seen.
    private spaSeen = new Map<string, any>();

    /** Pairing chose this function's Smart mode before the device existed: apply it once, through
     *  the same writes Repair makes, now the device has its connection. Autopilot heating was
     *  verified on the pump in pairing (pairing-pump.ts), so it is stored as verified. A failure
     *  is said on the device, never dropped: the owner can finish it in Repair. */
    private async applyPairedSmartMode() {
        const paired = this.getStoreValue(PAIRED_SMART_STORE) as {mode?: string; verified?: boolean; range?: string; expensive?: unknown; curve?: string} | null;
        if (!paired?.mode) return;
        await this.unsetStoreValue(PAIRED_SMART_STORE);
        const mode = smartMode(paired.mode);
        try {
            if (this.role === 'heating' && mode === 'autopilot') {
                if (!paired.verified) throw new Error(this.homey.__('autopilot.smart.verify_first'));
                await this.setStoreValue('autopilotHeatingVerified', true);
                await this.writeSmartMode('autopilot');
                await this.storeSmartMode('autopilot');
            } else {
                await this.chooseSmartMode(mode);
            }
            this.log(`Smart mode from pairing applied: ${this.role} = ${mode}`);
            // The comfort range chosen in setup, once Autopilot's controls are on the device.
            if (this.role === 'heating' && paired.range && (mode === 'autopilot' || mode === 'test'))
                await this.setAutopilotProfile(paired.range, readExpensive(paired.expensive));
            if (this.role === 'heating' && (paired.curve === 'auto' || paired.curve === 'self')) await this.curveControl.setCurveChoice(paired.curve);
            if (this.role === 'heating' && mode === 'autopilot')
                await this.curveControl.applyStartCurve().catch((error) => this.error('Heat curve at start:', error?.message ?? error));
        } catch (error: any) {
            this.error('Smart mode from pairing could not be applied:', error?.message ?? error);
            await this.setWarning(this.homey.__('autopilot.smart.paired_failed', {reason: error?.message ?? String(error)})).catch(this.error);
        }
    }

    /** What applySelection would leave this device with, for Repair's What changes: the same plan
     *  syncCapabilities follows, with this device's Smart mode as it now is. */
    previewCapabilities(selection: Selection): {wanted: string[]; smart: SmartMode} {
        const smart = this.capabilitySmartMode();
        return {wanted: capabilitySyncPlan(this.profile, this.role, selection, this.getCapabilities(), smart, this.carriesAway()).wanted, smart};
    }

    /** This function's Smart mode, stored on its own device (Heating or Hot water). Hot water has
     *  no Simulated mode (2026-12-10): one stored before then is Off. */
    smartMode(): SmartMode {
        const mode = smartMode(this.getStoreValue(SMART_MODE_STORE));
        return this.role === 'hotwater' && mode === 'test' ? 'off' : mode;
    }

    /** The Smart mode of one of this pump's functions, from its device; Off without one. */
    private smartModeOf(fn: SmartFunction): SmartMode {
        const device = this.role === fn ? this : this.sibling(fn);
        return device?.smartMode?.() ?? 'off';
    }

    /** Autopilot hot water for this pump, from hot water's Smart mode: live or off. */
    autopilotMode(): 'off' | 'live' {
        return this.smartModeOf('hotwater') === 'autopilot' ? 'live' : 'off';
    }

    /** Whether this device's function has a Smart mode: heating, hot water, pool and cooling. */
    private smartFunction(): SmartFunction | undefined {
        const fn = this.role as SmartFunction;
        return fn === 'heating' || fn === 'hotwater' || fn === 'pool' || fn === 'cooling' ? fn : undefined;
    }

    /** The Smart mode that decides this device's capabilities: its own for a function (Autopilot's
     *  capabilities, or SPA's), hot water's for Main (the day type). */
    private capabilitySmartMode(): SmartMode {
        if (this.smartFunction()) return this.smartMode();
        if (this.role === 'main') return this.smartModeOf('hotwater');
        return 'off';
    }

    /** Whether this device carries the home's Away: Main, while Autopilot runs for hot water or heating. */
    carriesAway(): boolean {
        return this.role === 'main' && (autopilotRuns(this.smartModeOf('hotwater')) || autopilotRuns(this.smartModeOf('heating')));
    }

    private dayTypeTimer?: any;
    /** The household's day type on Main while Autopilot hot water runs: the one set today, or the
     *  default days off, so it is checked again at each hour's turn. The setting
     *  always exists: when none was ever set, Main stores a placeholder with no change logged. */
    async showDayType() {
        if (!readDayType(this.homey.settings.get(DAY_TYPE_SETTING)))
            this.homey.settings.set(DAY_TYPE_SETTING, {type: DEFAULT_DAY_TYPE, log: []} satisfies DayTypeState);
        if (this.dayTypeTimer) this.homey.clearTimeout(this.dayTypeTimer);
        this.dayTypeTimer = undefined;
        if (!this.hasCapability(DAY_TYPE_CAPABILITY) && !this.hasCapability(AWAY_CAPABILITY)) return;
        const now = Date.now();
        const state = readDayType(this.homey.settings.get(DAY_TYPE_SETTING));
        const type = homeDayTypeAt(state, now, localClock(this.homey.clock.getTimezone()));
        if (this.getCapabilityValue(DAY_TYPE_CAPABILITY) !== type)
            await this.setCapabilityValue(DAY_TYPE_CAPABILITY, type).catch(this.error);
        if (this.hasCapability(AWAY_CAPABILITY) && this.getCapabilityValue(AWAY_CAPABILITY) !== awayOn(state))
            await this.setCapabilityValue(AWAY_CAPABILITY, awayOn(state)).catch(this.error);
        this.dayTypeTimer = this.homey.setTimeout(() => this.showDayType().catch(this.error), 3_600_000 - now % 3_600_000 + 5_000);
    }

    /** Applies the pump's Smart modes to this device: its capabilities follow them, the Hot water
     *  device starts or stops Autopilot, the Heating device its feed. */
    async applyAutopilot() {
        if ((this.role === 'main' || this.role === 'heating' || this.role === 'hotwater') && this.capabilitiesSynced) {
            const {toAdd, toRemove} = capabilitySyncPlan(this.profile, this.role, this.getSelection(), this.getCapabilities(),
                this.capabilitySmartMode(), this.carriesAway());
            if (toAdd.length || toRemove.length) await this.withSelectionUpdate(async () => { await this.syncCapabilities(); }, true);
            if (this.role === 'main') await this.showDayType();
            if (this.role === 'heating') {
                await this.initAutopilotControls();
                await this.followTarget();
            }
        }
        if (this.role === 'hotwater') await this.syncHotwaterAutopilot();
        if (this.role === 'heating' && this.heatingFeed) this.syncHeatingFeed();
    }

    /** Hot water setup: what was learned, answer by answer (hotwater-learner.ts `learnedHousehold`).
     *  From the running model, else learned once from the tank's Insights for an owner turning
     *  Autopilot on, kept for LEARNED_KEEP_MS so the setup's screens ask Insights once. Null when
     *  nothing can be read: setup then shows the answers alone. */
    async hotwaterLearned(): Promise<LearnedHousehold | null> {
        const model = this.hotwaterAutopilot?.learnedModel();
        const dayTypes = readDayType(this.homey.settings.get(DAY_TYPE_SETTING));
        if (model) return learnedHousehold(model, daysOff(dayTypes));
        const caps = this.profile.autopilotHotwater?.tank;
        if (!caps) return null;
        const kept = this.learnedOnce;
        if (kept && Date.now() - kept.at < LEARNED_KEEP_MS) return kept.value;
        const value = await withApi(this.homey, async (api) => {
            const id = await this.homeyDeviceId(api);
            if (!id) return null;
            const points = pointsFromInsights(await fetchTankInsights(api, id, caps));
            if (points.length < 48) return null;
            const clock = localClock(this.homey.clock.getTimezone());
            for (const point of points) point.dayType = dayTypeAt(dayTypes, point.t, clock);
            // Without the household: the facts are the tank's, not the answers'.
            return learnedHousehold(learn(points, clock, Date.now()), daysOff(dayTypes));
        }, PRIORITY.owner).catch((error: any) => { this.log('Hot water setup: nothing learned from Insights:', error?.message ?? error); return null; });
        this.learnedOnce = {at: Date.now(), value};
        return value;
    }

    /** The hot water Autopilot always keeps under this comfort, litres: the fixed minimum, or none
     *  under Prioritize savings (COMFORT_RULES). No longer the owner's to set (2026-12-10). */
    minimumLitres(): number {
        return COMFORT_RULES[this.hotwaterComfort()].minimum ? DEFAULT_RESERVE_LITRES : 0;
    }

    /** Hot water comfort (hotwater-comfort.ts): stored on the Hot water device, Prioritize comfort
     *  when never chosen, which is the plan as it was before the choice existed. */
    hotwaterComfort(): HotwaterComfort {
        return hotwaterComfort(this.getStoreValue(HOTWATER_COMFORT_STORE));
    }

    /** Sets hot water comfort, from setup or a Flow. Read again at the next slot, so no replan is
     *  needed. A Flow (`flow`) needs Autopilot running hot water; setup may save it first, in the
     *  same visit that turns Autopilot on. */
    async setHotwaterComfort(raw: unknown, flow = false) {
        if (this.role !== 'hotwater' || (flow && !autopilotRuns(this.smartMode())))
            throw new Error(this.homey.__('autopilot.hotwater_comfort.not_on'));
        if (!isHotwaterComfort(raw)) throw new Error(this.homey.__('autopilot.hotwater_comfort.invalid'));
        if (raw === this.getStoreValue(HOTWATER_COMFORT_STORE)) return;
        const from = this.hotwaterComfort();
        await this.setStoreValue(HOTWATER_COMFORT_STORE, raw);
        await this.noteMode();
        this.trackSetting('hotwater_mode', raw, from);
        this.log(`Autopilot hot water comfort set to ${raw}.`);
    }

    /** The Flow condition: throws, as the action does, when Autopilot does not run hot water. */
    hotwaterComfortIs(value: unknown): boolean {
        if (this.role !== 'hotwater' || !autopilotRuns(this.smartMode()))
            throw new Error(this.homey.__('autopilot.hotwater_comfort.not_on'));
        return this.hotwaterComfort() === value;
    }

    /** Setup's answers about the home: stored. The next fit starts from them until the model has learned. */
    async setHome(raw: any) {
        const home = readHome(raw);
        if (!!home !== !!readHome(this.getStoreValue(HOME_STORE))) this.trackSetting('home', home ? 'on' : 'off');
        await this.setStoreValue(HOME_STORE, home ?? null);
        (this.driver as any)?.syncInstallProfile?.();
        this.log(`Autopilot home: ${home ? JSON.stringify(home) : 'cleared'}`);
    }

    /** Setup's household answers: stored, and learned from at once. */
    async setHousehold(raw: any) {
        const household = raw == null ? undefined : readHousehold(raw);
        if (raw != null && !household) throw new Error(this.homey.__('pair.setup.smart.household_invalid'));
        if (!!household !== !!readHousehold(this.getStoreValue(HOUSEHOLD_STORE))) this.trackSetting('household', household ? 'on' : 'off');
        await this.setStoreValue(HOUSEHOLD_STORE, household ?? null);
        (this.driver as any)?.syncInstallProfile?.();
        this.log(`Autopilot hot water household: ${household ? JSON.stringify(household) : 'cleared'}`);
        this.hotwaterAutopilot?.relearn();
    }

    /** For the Flow condition. False while Autopilot hot water is off. */
    hotwaterChargePlannedWithin(hours: number): boolean {
        return this.hotwaterAutopilot?.chargePlannedWithin(hours) ?? false;
    }

    private async syncHotwaterAutopilot() {
        const spec = this.profile.autopilotHotwater;
        if (!spec) return;
        if (this.autopilotMode() === 'off') {
            this.hotwaterAutopilot?.stop();
            if (this.hotwaterAutopilot) this.log('Autopilot hot water stopped.');
            this.hotwaterAutopilot = null;
            this.round().setHotwater(undefined);
            await this.setStoreValue(HOTWATER_ROUND_STORE, null).catch(this.error);
            await this.unsetWarning().catch(this.error);
            await this.ownership.syncHotwaterTakeover();
            return;
        }
        // Resume an existing handover. A first handover needs a usable planner step below.
        if (this.getStoreValue(TAKEOVER_STORE) != null) await this.ownership.syncHotwaterTakeover();
        if (this.hotwaterAutopilot) return;
        let file = this.getStoreValue('autopilotHotwaterFile') as string | undefined;
        if (!file) await this.setStoreValue('autopilotHotwaterFile', file = newHistoryFileName());
        // Mirrored to an app setting so the log can be found through the Homey API.
        this.homey.settings.set(`autopilotHotwaterFile.${this.getData().id}`, file);
        const number = (name?: string) => {
            if (!name || !this.hasCapability(name)) return undefined;
            const raw = this.getCapabilityValue(name);
            const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
            return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
        };
        const register = (name: string) => this.profile.registerByName[name];
        const readPump = async (name: string) => {
            const value = register(name) ? await this.readRegister(register(name)).catch(() => undefined) : undefined;
            return value ?? undefined;
        };
        const live = () => this.autopilotMode() === 'live' ? 'live' : 'shadow';
        this.hotwaterAutopilot = new HotwaterAutopilot(this.homey, String(this.getData().id), file, spec.tank, () => {
            const mode = number(spec.demandMode);
            const {litres, inletC} = this.tankConfig();
            return {
                now: {litres: number(spec.tank.litres), top: number(spec.tank.top), charge: number(spec.tank.charge), powerW: number(spec.power),
                    more: this.hasCapability(spec.more) ? this.getCapabilityValue(spec.more) === true : undefined,
                    stopC: mode === undefined ? undefined : number(spec.stops[mode]), largeStopC: number(spec.largeStop), produced: number(spec.tank.produced)},
                tank: litres === null ? undefined : {litres, inletC},
            };
        }, (...args) => this.log(...args), {
            homeyId: (api) => this.homeyDeviceId(api),
            settled: () => this.freshPolls >= 2 && !plansSoon(this.pumpDevices().find((d) => d.role === 'heating')),
            mode: live,
            takeover: spec.takeover ? {
                needed: () => !holdsCharging(readTakeover(this.getStoreValue(TAKEOVER_STORE))),
                acquire: async (current) => {
                    if (this.ownership.takeoverTimer) return false;
                    await this.ownership.syncHotwaterTakeover(current);
                    return holdsCharging(readTakeover(this.getStoreValue(TAKEOVER_STORE)));
                },
            } : undefined,
            // The fixed minimum; comfortInputs drops it under Prioritize savings.
            reserveLitres: () => DEFAULT_RESERVE_LITRES,
            comfort: () => this.hotwaterComfort(),
            solar: () => this.solarAllowed(),
            surplus: (slot) => this.solarSurplus().forUser('hotwater', slot),
            expectedSurplus: (slot) => this.solarSurplus().expectedForUser('hotwater', slot),
            reserveSurplus: (kw) => this.solarSurplus().budget.reserve('hotwater', kw),
            dayType: () => {
                const state = readDayType(this.homey.settings.get(DAY_TYPE_SETTING));
                const awayUntil = awayOn(state) ? readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING)) : undefined;
                return state && awayUntil !== undefined ? {...state, awayUntil} : state;
            },
            pumpFacts: async () => {
                const num = async (name: string) => {
                    const v = Number(await readPump(name));
                    return Number.isFinite(v) ? v : undefined;
                };
                const spa = await Promise.all(spec.spa.map((name) => this.readSwitch(name)));
                return {top: await num(spec.tank.top), charge: spec.tank.charge ? await num(spec.tank.charge) : undefined, largeStopC: await num(spec.largeStop), demandMode: await num(spec.demandMode),
                    allowed: await this.readSwitch(spec.allowed),
                    spaHotwater: spa.includes(false) ? false : spa.every((on) => on === true) ? true : undefined};
            },
            write: (what, value) => this.ownership.queueTakeover(async () => {
                // A manual change or a new permission can arrive between 62 and
                // the start command. Extensions legitimately run with More on.
                const saved = readTakeover(this.getStoreValue(TAKEOVER_STORE));
                const released = () => this.shuttingDown || this.removing || live() !== 'live';
                if (released() || (spec.takeover && (!saved || !holdsCharging(saved)
                    || !await this.ownership.canTakeOver(what === 'more' && value === true)
                    || !same(await this.ownership.readTakenValue('startSmallC'), saved.wrote.startSmallC ?? saved.owner.startSmallC)
                    || await this.ownership.readTakenValue('demandMode') !== 0 || released())))
                    throw new Error('Hot water control released before write');
                if (what === 'boost' && !spec.moreHours) throw new Error('More hot water in hours is not available on this heat pump');
                const name = what === 'stop' ? spec.largeStop : what === 'boost' ? spec.moreHours! : spec.more;
                this.log(`Autopilot hot water: writing ${name} = ${value}`);
                if (what !== 'boost') return this.writeRegister(register(name), value, 'autopilot', () => !released());
                await this.writeBoost(Number(value), () => !released());
            }),
            legionella: () => this.ownership.legionellaRun(),
            periodicBoost: (on) => this.ownership.setPeriodicBoost(on),
            store: {get: (key) => this.getStoreValue(key), set: (key, value) => this.setStoreValue(key, value)},
            starting: (why, forMs) => this.connection?.noteReason(AUTOPILOT_HOTWATER_NOTE, why, forMs),
            charged: (tokens) => {
                this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? '') + 'hotwater_charge_started')
                    .trigger(this, tokens).catch(this.error);
            },
            warn: (text) => {
                (text ? this.setWarning(text) : this.unsetWarning()).catch(this.error);
            },
            household: () => readHousehold(this.getStoreValue(HOUSEHOLD_STORE)),
            looked: (plans) => { this.sendStartMessage(plans ? 'hotwater' : 'hotwater_learning').catch(this.error); },
            track: (event, properties) => track(event, properties),
            note: (text, hourly) => this.notePlan(text, hourly),
            planned: (from, charges) => {
                this.noteCostPlan(from, chargeCosts(charges, SLOT_MS));
            },
            preheat: (slot) => this.round().preheat(slot, chargesAtStart(this.savedCharges(), process.uptime() * 1000)),
            replanned: (charges) => this.publishCharges(charges, live() !== 'live'),
            runChanged: () => (this.homey.app as any).cardsChanged?.(),
        });
        // A charge's own draw is what the meter would otherwise export: added back to the live reading.
        this.solarSurplus().draw(this, () => number(spec.power));
        this.log(`Autopilot hot water started (${live() === 'live' ? 'live' : 'test run'}).`);
        await this.hotwaterAutopilot.start();
    }

    /** Publish hot water's charges to the plan round and keep them for the next start. */
    private publishCharges(charges: PlannedCharge[], simulated: boolean) {
        this.round().setHotwater(charges, simulated);
        const kept = {charges: charges.map((c) => ({at: c.at, minutes: c.minutes, kwh: c.kwh}))};
        if (JSON.stringify(kept) !== JSON.stringify(this.getStoreValue(HOTWATER_ROUND_STORE)))
            this.setStoreValue(HOTWATER_ROUND_STORE, kept).catch(this.error);
    }

    /** The charges hot water last published, while its Autopilot is on; undefined otherwise. */
    savedCharges(): PlannedCharge[] | undefined {
        if (this.autopilotMode() === 'off') return undefined;
        const v = this.getStoreValue(HOTWATER_ROUND_STORE) as {charges?: PlannedCharge[]} | null;
        return Array.isArray(v?.charges) ? v!.charges : undefined;
    }

    /** More hot water for `hours` (697's hours picker, as text, as a Flow card sends it). Its
     *  read-back may not match: the pump may report the hours left rather than the hours written
     *  (not verified on hardware). So a boost that reads on afterwards has started, and a mismatch
     *  is only logged. */
    async writeBoost(hours: number, allowed: () => boolean = () => true) {
        const spec = this.profile.autopilotHotwater;
        if (!spec?.moreHours) throw new Error('More hot water in hours is not available on this heat pump');
        try {
            await this.writeRegister(this.register(spec.moreHours), String(hours), 'autopilot', allowed);
        } catch (error: any) {
            if (!allowed() || !(error instanceof CommandError) || error.status !== 'uncertain'
                || (await this.readNamed(spec.more)) !== true) throw error;
            this.log(`Autopilot hot water: More hot water is on after writing ${hours} h, though the read-back differed:`,
                error?.message ?? error);
        }
    }
    // Development builds: the per-minute tank and water meter log (lib/autopilot/tank-trace.ts).
    private tankTrace?: TankTrace;
    private waterMeterId?: string | null;

    private startTankTrace() {
        if (this.tankTrace) return;
        const pick: Record<string, string> = {bt6: 'measure_temperature.i9_hot_water', bt7: 'measure_temperature.i8_warmwater_top',
            heat: 'meter_kwh_NIBE.i1575_hotwater_produced', prio: 'measure_priority_NIBE.i1028_priority_value',
            hz: 'measure_frequency.i1046_compressor', stop62: 'target_temperature.h62_hotwater_stop_large',
            more: 'boolean_NIBE.h697_more_hotwater'};
        this.tankTrace = new TankTrace({
            pump: () => {
                const out: Record<string, number | undefined> = {};
                for (const [key, name] of Object.entries(pick)) {
                    const register = this.profile.registerByName[name];
                    const raw = register ? this.connection?.lastRawFor(name) : undefined;
                    const value = raw === undefined ? undefined : this.fromRegisterValue(register!, raw);
                    out[key] = typeof value === 'boolean' ? Number(value) : typeof value === 'number' ? value : undefined;
                }
                const litres = this.getCapabilityValue('measure_volume_NIBE.hotwater_estimate');
                out.litres = typeof litres === 'number' ? litres : undefined;
                return out;
            },
            water: () => this.readWaterMeters(),
            fast: () => devSyslogActive() && !!meterBinding(this.homey.settings.get(TRACE_METERS_SETTING))?.inlet,
            log: (...args) => this.log(...args),
            now: () => Date.now(),
            setInterval: (fn, ms) => this.homey.setInterval(fn, ms),
            clearInterval: (timer) => this.homey.clearInterval(timer),
        });
        this.tankTrace.start();
    }

    // Without a binding, the first water meter found is the household total.
    // Only an explicit binding can add an inlet, and only while dev syslog is active.
    private async readWaterMeters(): Promise<MeterReadings | undefined> {
        const raw = this.homey.settings.get(TRACE_METERS_SETTING);
        const binding = meterBinding(raw);
        if (raw != null && !binding) return {status: 'invalid'};
        if (!binding && this.waterMeterId === undefined) {
            const devices = await withApi(this.homey, (api) => api.devices.getDevices({$timeout: 10000}));
            const found = Object.values(devices as Record<string, any>).find((d) => d.capabilities?.includes('meter_water'));
            this.waterMeterId = found ? String(found.id) : null;
            this.log(`Tank trace: water meter ${found ? `"${found.name}"` : 'not found'}.`);
        }
        const house = binding?.house ?? this.waterMeterId;
        if (!house) return undefined;
        const inlet = devSyslogActive() ? binding?.inlet : undefined;
        return readBoundMeters({house, inlet, revision: binding?.revision ?? 0}, (id) =>
            withApi(this.homey, (api) => api.devices.getDevice({id, $cache: false, $timeout: 10000})));
    }
    /** Set while the device is being deleted: Autopilot gives the settings back whatever its mode. */
    private removing = false;

    /** This poll for the hot water compressor ceiling: is a charge running, is the immersion heater
     *  on, and the charge sensor (BT6, else the top). */
    private pollHotwaterCeiling(readNames: PumpObservation, c: number | undefined) {
        const spec = this.profile.autopilotHotwater;
        if (!this.hotwaterAutopilot || !spec) return;
        const watts = this.allocatedWatts;
        const charging = readNames.priority === undefined || watts === undefined || !Number.isFinite(watts)
            ? undefined : watts > 0;
        const immersion = pollValue(this.profile, readNames, spec.immersion);
        this.hotwaterAutopilot.poll({at: readNames.completedAt, charging,
            immersion: immersion === undefined ? undefined : immersion !== 0, c});
    }

    private async startAutopilotHistory() {
        if (!this.profile.autopilotHistory || this.autopilot) return;
        // Collected before the feature was named Autopilot under `smartHistoryFile`; carried over so
        // that history keeps its file (whose name stays `smart-…`).
        let file = (this.getStoreValue('autopilotHistoryFile') ?? this.getStoreValue('smartHistoryFile')) as string | undefined;
        file ??= newHistoryFileName();
        if (this.getStoreValue('autopilotHistoryFile') !== file) await this.setStoreValue('autopilotHistoryFile', file);
        if (this.getStoreValue('smartHistoryFile') != null) await this.unsetStoreValue('smartHistoryFile');
        // Mirrored to an app setting so a script can find it through the Homey
        // API (`homey api apps get-app-setting`); a device store is not readable from outside.
        this.homey.settings.unset(`smartHistoryFile.${this.getData().id}`);
        this.homey.settings.set(`autopilotHistoryFile.${this.getData().id}`, file);
        this.autopilot = new AutopilotCollector(this.homey, file, (...args) => this.log(...args),
            () => houseAnswers(readHome(this.getStoreValue(HOME_STORE))));
        this.autopilot.onFit = () => { this.afterFit().catch(this.error); };
        this.autopilot.onPrices = () => { this.pricesFetched().catch(this.error); };
        await this.autopilot.start();
        this.scheduleBackfill(BACKFILL_FIRST_MS, BACKFILL_TRIES);
        this.startHeatingFeed();
    }

    private scheduleBackfill(ms: number, tries: number) {
        if (this.getStoreValue(BACKFILL_STORE) != null) return;
        this.backfillTimer = this.homey.setTimeout(() => {
            this.backfillTimer = undefined;
            this.backfillAutopilotHistory(tries).catch((error) => this.log('Autopilot history: backfill failed:', error?.message ?? error));
        }, ms);
    }

    /** Once per device: fill Autopilot's history before its first polled slot from this pump's
     *  Insights, so the house model fits on day one. Runs off init; needs the device's Homey id,
     *  which a just-paired device may not have yet, so it retries a few times and otherwise tries
     *  again at the next start. Reads only. */
    private async backfillAutopilotHistory(tries: number) {
        const collector = this.autopilot;
        const spec = this.profile.autopilotHistory;
        if (!collector || !spec || this.getStoreValue(BACKFILL_STORE) != null) return;
        const done = (slots: number) => this.setStoreValue(BACKFILL_STORE, {at: Date.now(), slots});
        if (!collector.backfillWindow()) return done(0);
        const {te, ...rest} = spec.numeric;
        const named: Record<string, string | undefined> = {...rest, bt1: te};
        const capabilities = Object.fromEntries(BACKFILL_FIELDS.filter((f) => named[f]).map((f) => [f, named[f]])) as
            Partial<Record<BackfillField, string>>;
        const ref = this.homey.settings.get(OUTDOOR_SENSOR_SETTING) as LogSource | null;
        const sensor = ref?.deviceId && ref.capabilityId ? ref : undefined;
        const found = await withApi(this.homey, async (api) => {
            const ownId = await this.homeyDeviceId(api);
            if (!ownId) return undefined;
            const devices = await this.pumpDevicesById(api);
            const sources = backfillSources(devices, ownId, Object.keys(devices), capabilities, sensor);
            const pause = (ms: number) => new Promise<void>((resolve) => this.homey.setTimeout(resolve, ms));
            return fetchHeatingInsights(api, sources, pause);
        }, PRIORITY.background).catch((error: any) => {
            this.log('Autopilot history: could not read Insights for the backfill:', error?.message ?? error);
            return undefined;
        });
        if (this.autopilot !== collector) return;
        if (!found || !anyLogRead(found)) {
            if (tries > 1) this.scheduleBackfill(BACKFILL_RETRY_MS, tries - 1);
            return;
        }
        await done(await collector.backfill(found, sensor && `${sensor.deviceId}/${sensor.capabilityId}`));
    }

    /** Autopilot heating (live.ts), run by heating's Smart mode: `test` plans and reports,
     *  `autopilot` feeds BT1. */
    private startHeatingFeed() {
        const spec = this.profile.autopilotFeed;
        const collector = this.autopilot;
        if (!spec || !collector || this.heatingFeed) return;
        // The trim the base offset replaced (unreleased): nothing reads it any more.
        if (this.getStoreValue(TRIM_STORE) != null) this.unsetStoreValue(TRIM_STORE).catch(this.error);
        if (this.getStoreValue(FEED_WARNING_STORE)) {
            this.unsetStoreValue(FEED_WARNING_STORE).catch(this.error);
            this.unsetWarning().catch(this.error);
        }
        this.heatingFeed = new HeatingFeed({
            mode: () => this.heatingMode,
            limits: (home) => this.heatingLimits(home),
            neutral: () => this.heatingRange() === 'off',
            sunTrust: (home) => this.autopilot?.sunReady()
                ? this.autopilotAway() && !home ? AWAY_SUN_TRUST : sunTrust(this.heatingRange()) : 0,
            indoor: (slot) => this.autopilot?.indoorAt(slot),
            plan: (slot) => {
                const planned = this.autopilot?.liveInputs(slot);
                if (!planned) return planned;
                this.scoreHeatingSlot(slot, planned.ti, planned.forecast[0]?.te, planned.forecast[0]?.sun);
                // Hot water goes first (the plan round, orchestrator.ts): while it has the compressor,
                // the house gets nothing from it.
                // Right after a start hot water may not have planned yet: its charges as last
                // published stand in, so a running charge is not taken for heat (2026-11-27).
                const busy = this.round().deliveryFree(slot, planned.forecast.length)
                    ?? this.savedHotwaterBusy(slot, planned.forecast.length);
                const input = {...planned, forecast: withHotwater(planned.forecast, busy)};
                // Solar surplus left for heating after hot water took its share makes those slots cheap.
                if (!this.solarAllowed()) return input;
                return {...input, forecast: surplusPrices(input.forecast, slot, this.solarSurplus().forUser('heating', slot), input.lever)};
            },
            planChanged: (change) => {
                publishDiagnostic('plan', change);
                this.notePlan(change.text);
            },
            note: (text, hourly) => this.notePlan(text, hourly),
            planMade: (dropped) => {
                this.comfortDays = addPlan(this.comfortLog(), localDate(Date.now(), this.homey.clock.getTimezone(), 0), dropped);
            },
            // The goal (base-offset.ts): the thermostat, or the Away temperature while away.
            setpoint: () => {
                const v = this.heatingTarget();
                return this.hasCapability('target_temperature') && Number.isFinite(v) ? v : undefined;
            },
            // Away with an end time: back to the home's temperature then (autopilot/away.ts).
            awayReturn: () => this.awayReturn(),
            away: () => this.autopilotAway(),
            // Prioritize savings: an expensive day's lower target (autopilot/expensive-days.ts).
            targets: (slot, n) => this.targetsFrom(slot, n),
            normal: () => (this.expensiveNow() ? this.homeThermostat() : undefined),
            // The warm-up for a return holds across a restart (live.ts `warmingFor`).
            loadWarming: () => {
                const v = Number(this.getStoreValue(WARMING_STORE));
                return Number.isFinite(v) && v > 0 ? v : undefined;
            },
            loadWarmUpStart: () => {
                const v = this.getStoreValue(WARMUP_START_STORE);
                return Number.isFinite(v?.at) && Number.isFinite(v?.slot) ? {at: v.at, slot: v.slot} : undefined;
            },
            saveWarmUpStart: (start) => {
                (start ? this.setStoreValue(WARMUP_START_STORE, start) : this.unsetStoreValue(WARMUP_START_STORE)).catch(this.error);
            },
            saveWarming: (at) => {
                (at === undefined ? this.unsetStoreValue(WARMING_STORE) : this.setStoreValue(WARMING_STORE, at)).catch(this.error);
                if (at !== undefined) this.setStoreValue(WARMED_STORE, at).catch(this.error);
            },
            loadBaseOffset: () => this.curveControl.storedBaseOffset(),
            estimateBaseOffset: () => this.curveControl.curveBaseOffsetEstimate(),
            loadResume: () => readResume(this.getStoreValue(RESUME_STORE)),
            saveResume: (resume) => { this.setStoreValue(RESUME_STORE, resume).catch(this.error); },
            saveBaseOffset: (state) => { this.setStoreValue(BASE_OFFSET_STORE, state).catch(this.error); },
            pump: () => this.heatingPumpFacts(),
            outdoor: () => collector.outdoorNow(),
            write: (celsius, stopping) => this.writeBt1(celsius, stopping ? 'handback' : 'feed'),
            readBack: () => this.readFedOutdoor(),
            feeding: (on) => collector.setFeeding(on),
            // Waiting on the forecast with a model in hand is not a problem to warn about. An
            // unreachable heat pump is told in the connection's own words.
            warn: (reason) => {
                this.problemWarning = !!reason && !(reason === 'no_model' && this.autopilot?.houseSummary());
                (this.problemWarning ? this.setStoreValue(FEED_WARNING_STORE, true) : this.unsetStoreValue(FEED_WARNING_STORE)).catch(this.error);
                const text = reason === 'no_pump' ? this.homey.__('connection.unreachable', {host: this.host()})
                    : this.homey.__(`autopilot.heating.warning.${reason}`);
                (this.problemWarning ? this.setWarning(text) : this.showAdviceWarning(true)).catch(this.error);
            },
            changed: () => {
                const state = this.heatingFeed?.state;
                // Hot water steers clear of heating's price pre-heats only, not of its catch-up.
                const biases = state && priceShift(state);
                this.round().setHeating(state?.slot !== undefined && biases ? {slot: state.slot, biases} : undefined,
                    this.heatingMode === 'test');
                this.showHeatingStatus().catch(this.error);
                // A plan that starts or stops counting shows at once, not at the cards' next minute.
                const planned = state?.slot !== undefined && !state.stopped;
                if (planned !== this.cardPlanned) (this.homey.app as any).cardsChanged?.();
                this.cardPlanned = planned;
            },
            tick: () => {
                this.checkPricePeriods();
                this.followTarget().catch(this.error);
            },
            log: (...args) => this.log(...args),
            debug: () => {
                const v = (cap: string) => { const n = Number(this.getCapabilityValue(cap)); return this.hasCapability(cap) && Number.isFinite(n) ? n.toFixed(1) : '-'; };
                return `indoor ${v('measure_temperature')}, supply ${v('measure_temperature.i5_heating_supply')} `
                    + `(calculated ${v('measure_temperature.i1017_calculated_supply')}), degree minutes ${v('measure_degree_minutes_NIBE.h11_degree_minutes')}`;
            },
            // Yesterday in Plan vs actual's ledger: the hours whose cost is known so far.
            dayCost: () => {
                const day = this.costLedger().find((d) => d.date === localDate(Date.now(), this.homey.clock.getTimezone(), -1));
                const known = day?.actual.filter((v): v is number => v !== null) ?? [];
                return known.length ? `${known.reduce((a, b) => a + b, 0).toFixed(2)} (${known.length} of ${day!.actual.length} h known)` : undefined;
            },
            record: (entry) => {
                const state = this.heatingFeed?.state;
                if (state?.mode === 'live' && state.slot !== undefined && entry.planned.length) {
                    const i = entry.slot - state.slot;
                    entry.phase = phasesOf(state)[i];
                    entry.expected = state.indoor?.[i];
                    entry.shift = priceShift(state)?.[i];
                    entry.back = !!state.warmUp && entry.slot >= state.warmUp.from && entry.slot < state.warmUp.to || undefined;
                }
                collector.recordLive(entry);
            },
            // Each slot's heat at the COP the plan priced it at (the learned COP, which follows the
            // supply and the brine), so the check holds the plan to its own figures. Without a
            // trusted COP the plan used a constant: the 30-day COP is closer than that. The 30-day
            // COP alone ran 4–11 % under a cold week's real one (2026-11-23…27).
            planned: (slot, forecast, heat, cop) => {
                const rolling = Number(this.getCapabilityValue('measure_cop_NIBE.rolling'));
                const fallback = Number.isFinite(rolling) && rolling > 1 ? rolling : COP;
                const at = (k: number) => (cop && cop[k] > 1 ? cop[k] : fallback);
                // Keep the planner's electrical kWh directly. Dividing cost by price fails in free hours.
                this.widgetForecast = {slot, kwh: heat.map((v, k) => v / at(k))};
                startUpDone(this.homey, 'plan');
                this.noteCostPlan(slot * SLOT_MS, forecast.map((f, k) => ({at: (slot + k) * SLOT_MS, cost: (heat[k] ?? 0) / at(k) * f.price})));
            },
            setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
            clearTimeout: (timer) => this.homey.clearTimeout(timer),
            sleep: (ms) => new Promise((resolve) => this.homey.setTimeout(resolve, ms)),
            now: () => Date.now(),
        });
        // Hot water's charges moved: replan around them within the slot (hot water first).
        this.roundOff?.();
        this.roundOff = this.round().onCharges(() => this.heatingFeed?.replanSoon());
        this.syncHeatingFeed();
    }

    /** Away with an end time: when it ends and the temperature the home goes back to. */
    awayReturn(): {at: number; setpoint: number} | undefined {
        const at = this.autopilotAway() ? readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING)) : undefined;
        const setpoint = at === undefined ? NaN : this.targetOn(at);
        return at !== undefined && Number.isFinite(setpoint) ? {at, setpoint} : undefined;
    }

    private shared?: PumpShared;

    private pumpShared(): PumpShared {
        return this.shared ??= PumpShared.for(this.host());
    }

    /** This pump's plan round (orchestrator.ts). */
    round(): PumpRound {
        return this.pumpShared().round;
    }

    /** Hot water's saved charges as busy slots, for heating before hot water's first plan. */
    private savedHotwaterBusy(from: number, n: number): boolean[] | undefined {
        return savedBusy(this.pumpDevices().find((d) => d.role === 'hotwater')?.savedCharges(), from, n, process.uptime() * 1000);
    }

    private roundOff?: () => void;

    dashboardText = (key: string, values?: Record<string, string | number>) =>
        this.homey.__(key.includes('.') ? key : 'dashboard.' + key, values);

    widgetForecast?: {slot: number; kwh: number[]};
    /** Heating had a plan in force when its cards were last told. */
    private cardPlanned = false;

    dayPlanWidget() {
        return dayPlanWidget(this);
    }

    private register(name: string): Register {
        return this.profile.registerByName[name];
    }

    private async readNamed(name: string): Promise<any> {
        return this.register(name) ? await this.readRegister(this.register(name)).catch(() => undefined) : undefined;
    }

    /** The pump says it has no such setting. A read that failed proves nothing, so it is false then. */
    private async lacks(name: string): Promise<boolean> {
        const value = await this.readNamed(name);
        // null: the pump answered "not available" (fromRegisterValue).
        const lacks = value === null || (value === undefined && !!this.connection?.lacks(name));
        if (lacks && !this.lacksLogged.has(name)) {
            this.lacksLogged.add(name);
            this.log(`Autopilot: this heat pump has no ${name}.`);
        }
        return lacks;
    }
    private readonly lacksLogged = new Set<string>();

    /** A switch that has to allow or block Autopilot. One the pump lacks counts as on: without Allow
     *  hot water (195) nothing forbids it, and without a hot water switch for Smart price adaption
     *  (846) its master decides. Undefined when the read failed. */
    private async readSwitch(name: string): Promise<boolean | undefined> {
        const value = await this.readNamed(name);
        return typeof value === 'boolean' ? value : await this.lacks(name) ? true : undefined;
    }

    /** Room-sensor control for climate system 1 (2978), or undefined where it does not read. */
    private async readRoomControl(): Promise<number | undefined> {
        const address = this.profile.autopilotFeed?.roomControl;
        if (address === undefined) return undefined;
        const raw = await this.connection?.readRegisterRaw({address, direction: Dir.Out} as Register, false, 'write');
        return raw === undefined || isUnavailableRaw(raw) ? undefined : raw & 0xff;
    }

    private async heatingPumpFacts(): Promise<PumpFacts> {
        const spec = this.profile.autopilotFeed!;
        const c = this.profile.autopilotHistory?.controls;
        const priority = this.profile.autopilotHistory?.priority;
        const num = async (name?: string) => {
            // A picker register (operating mode) reads back as its id in text: "0".
            const v = name ? await this.readNamed(name) : undefined;
            const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
            return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
        };
        const spa = await Promise.all(spec.spa.map((name) => this.readNamed(name)));
        return {
            mode: await num(c?.mode),
            thresholds: {stopHeating: await num(c?.stopHeating), stopAddHeat: await num(c?.stopAddHeat),
                startCooling: await num(c?.startCooling)},
            spaHeating: spa.every((v) => v === true),
            roomControl: await this.readRoomControl(),
            addHeat: (await this.readNamed(spec.addHeat)) === true,
            cooling: priority?.cooling !== undefined && await num(priority.register) === priority.cooling,
        };
    }

    /** Write BT1 (5217) directly: the feed and Verify own it; Flows are locked out (writeRegister). */
    private async writeBt1(celsius: number, purpose: 'feed' | 'handback' | 'verify') {
        const spec = this.profile.autopilotFeed!;
        if (!this.connection) throw new Error('Not connected to your heat pump');
        const connection = this.connection;
        const generation = connection.sessionGeneration();
        const register = this.register(spec.bt1);
        const owner = this.heatingFeed;
        const revision = this.selectionRevision;
        const ownsInput = () => purpose === 'verify' ? !owner?.running && !this.removing
            : purpose === 'handback' ? !!owner && !owner.running
            : !!owner?.running && this.smartMode() === 'autopilot' && !this.removing;
        const valid = () => !this.shuttingDown && ownsInput() && this.connection === connection && generation === connection.sessionGeneration()
            && owner === this.heatingFeed && revision === this.selectionRevision && !this.savingSelection
            && connection.canWrite() && !editingPump(this.host());
        await connection.runCommand(() => connection.writeRegisterValue(register, encodeRegisterValue(register, celsius), valid),
            {source: 'autopilot', address: register.address, setting: register.name});
    }

    /** What the pump takes as outdoor temperature (input 1), °C. */
    private async readFedOutdoor(): Promise<number | undefined> {
        const raw = await this.connection?.readRegisterRaw(this.register(this.profile.autopilotFeed!.outdoor), false, 'write');
        return raw === undefined || isUnavailableRaw(raw) ? undefined : signedValue(raw) / 10;
    }

    /** Start or stop the feed to match heating's Smart mode. */
    private syncHeatingFeed() {
        const feed = this.heatingFeed;
        this.heatingMode = liveMode(this.smartMode());
        if (!feed) return;
        const on = this.heatingMode !== 'off';
        if (on && !feed.running) feed.start();
        else if (!on && feed.running) feed.stop('mode_off').catch(this.error);
        this.showHeatingStatus().catch(this.error);
    }

    /** `handBack` false for an app stop or restart: the pump keeps the value fed for about 5 min
     *  and then goes back to its own sensor, so a quick restart finds the shift still held and
     *  carries on (`adoptHeld`), and a longer stop needs no write to end it. */
    private async stopHeatingFeed(handBack = true) {
        await this.heatingFeed?.stop('mode_off', handBack).catch(this.error);
        this.heatingFeed = null;
        this.heatingReasonLine = undefined;
        this.roundOff?.();
        this.roundOff = undefined;
        if (this.role === 'heating') this.round().setHeating(undefined);
    }

    /** Plan heating again now: Away's end time changed (driver `setAway`). */
    replanHeating() {
        this.heatingFeed?.replanSoon();
    }

    /** Plan hot water again now: Away or the day type changed (driver `storeDayType`). */
    replanHotwater() {
        // Never thrown: Away must still reach the pump's other devices.
        try {
            this.hotwaterAutopilot?.replan();
        } catch (error) {
            this.error('Autopilot hot water: replanning failed, the next step plans:', error);
        }
    }

    /** The "expensive / cheap period starts in …" triggers: the periods the Heating status names,
     *  from the plan in force, each fired once per Flow at its lead (heating-flows.ts). After each
     *  30 s feed cycle, so only while Autopilot heating plans, live or Simulated. */
    private checkPricePeriods() {
        const state = this.heatingFeed?.state;
        if (!state || state.mode === 'off' || state.stopped || state.slot === undefined || !state.forecast?.length) {
            this.periodWatch.pause();
            return;
        }
        const now = Date.now();
        const periods = pricePeriods(state.forecast.map((f) => f.price), state.slot, now);
        for (const trigger of this.periodWatch.check(periods, now)) {
            this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? '') + `autopilot_heating_${trigger.kind}_soon`)
                .trigger(this, {start: this.clock(trigger.start), end: this.clock(trigger.end)}, trigger).catch(this.error);
        }
    }

    clock = (ms: number) => localeTime(ms, 'sv-SE', {timeZone: this.homey.clock.getTimezone(), hour: '2-digit', minute: '2-digit'});

    /** A time, with the weekday in the owner's language when it is not today: "Thu 18:00". */
    clockOn(ms: number): string {
        const timeZone = this.homey.clock.getTimezone();
        const date = (t: number) => localeDate(t, 'en-CA', {timeZone});
        if (date(ms) === date(Date.now())) return this.clock(ms);
        const day = localeDate(ms, this.homey.i18n?.getLanguage?.() ?? 'en', {timeZone, weekday: 'short'});
        return `${day} ${this.clock(ms)}`;
    }

    /** Away, for the widgets: undefined at home. `until` and its label only with a return time. */
    widgetAway(): {title: string; until?: number; label?: string} | undefined {
        if (!awayOn(readDayType(this.homey.settings.get(DAY_TYPE_SETTING)))) return undefined;
        const until = readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING));
        if (until === undefined) return {title: this.homey.__('autopilot.hotwater_use.away')};
        const label = awayUntilLabel(until, Date.now(), this.homey.clock.getTimezone(), this.homey.i18n?.getLanguage?.() ?? 'en');
        return {title: this.dashboardText('awayUntil', {until: label}), until, label};
    }

    /** What Autopilot heating does with the house while Away; undefined when it does nothing. */
    awayLine(): string | undefined {
        if (!this.autopilotAway()) return undefined;
        const home = this.awayReturn()?.setpoint ?? this.homeThermostat(), low = this.awayTemperature();
        const c = (v: number) => `${numberFormat(this.homey.i18n.getLanguage(), {maximumFractionDigits: 1}).format(v)} °C`;
        if (this.warmingForReturn() && Number.isFinite(home)) return this.dashboardText('awayWarming', {c: c(home)});
        return low < home ? this.dashboardText('awayLowered', {c: c(low)}) : undefined;
    }

    /** For the Flow condition: what Autopilot heating is doing now. */
    heatingStatusNow(): HeatingStatus {
        return (this.getCapabilityValue(AUTOPILOT_STATUS_CAPABILITY) as HeatingStatus | null) ?? 'off';
    }

    /** Status, reason, fed temperature and shift on the Heating device, a Flow trigger when the
     *  status changes, and a timeline line only when it pauses, resumes or finishes learning. */
    private async showHeatingStatus() {
        const feed = this.heatingFeed;
        if (!feed || !this.hasCapability(AUTOPILOT_STATUS_CAPABILITY)) return;
        const house = this.autopilot?.houseSummary();
        const t = (key: string, tokens?: Record<string, string | number>) => this.homey.__(`autopilot.heating.status.${key}`, tokens);
        const state = feed.state;
        const {status, reason} = heatingStatus(state, Date.now(), t, this.clock,
            house, (ms) => this.clockOn(ms), (c) => this.celsius(c));
        const set = async (name: string, value: any) => {
            if (this.hasCapability(name) && this.getCapabilityValue(name) !== value) await this.setCapabilityValue(name, value);
        };
        await set(AUTOPILOT_STATUS_CAPABILITY, status);
        // A reason-less status (Off) reads as its name.
        this.heatingReasonLine = reason || this.homey.__(`autopilot.heating.status_name.${status}`);
        const feeding = !state.stopped && state.fed !== undefined;
        await set(AUTOPILOT_FED_CAPABILITY, feeding ? Math.round(state.fed! * 10) / 10 : null);
        // What BT1 is fed minus the real outdoor temperature: below 0, the pump sees it colder and heats more.
        await set(AUTOPILOT_SHIFT_CAPABILITY, feeding ? Math.round(-state.bias * 10) / 10 + 0 : 0);
        // The real outdoor temperature; the last one stays while there is none (a restart, a pause).
        if (state.real !== undefined && Number.isFinite(state.real)) await set(AUTOPILOT_OUTDOOR_CAPABILITY, Math.round(state.real * 10) / 10);
        const predicted = state.indoor?.[FORECAST_SLOTS - 1];
        if (state.slot !== undefined && predicted !== undefined) this.indoorForecast.predict(state.slot, predicted);
        // The app stopping (Off for a moment) and the first minutes after a start are no change of status:
        // nothing is told, or every restart would run Flows and count as a block.
        if (this.shuttingDown || heatingStarting(state, house)) return;
        this.trackHeating(status, state.stopped);
        if (status === 'learning') this.heatingStarted(house).catch(this.error);
        const before = this.heatingStatusShown ?? (this.getStoreValue(HEATING_STATUS_STORE) as HeatingStatus | null) ?? undefined;
        // A pause told before the restart: its end is told too.
        if (this.heatingStatusShown === undefined && before === 'paused') this.pauseAnnounced = true;
        this.heatingStatusShown = status;
        if (before !== status) this.setStoreValue(HEATING_STATUS_STORE, status).catch(this.error);
        if (before === undefined || shownStatus(before) === shownStatus(status)) return;
        this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? '') + 'autopilot_heating_status_changed')
            .trigger(this, {status: this.homey.__(`autopilot.heating.status_name.${status}`), reason}).catch(this.error);
        const started = startedTrigger(before, status);
        if (started) this.homey.flow.getDeviceTriggerCard((this.profile.flowPrefix ?? '') + `autopilot_heating_${started}_started`)
            .trigger(this, {reason}).catch(this.error);
        const line = status === 'paused' ? 'timeline.paused'
            : before === 'paused' && status !== 'off' ? (this.pauseAnnounced ? 'timeline.resumed' : undefined)
                : before === 'learning' && status !== 'off' ? 'timeline.learned' : undefined;
        if (status === 'paused') this.pauseAnnounced = true;
        else if (before === 'paused') this.pauseAnnounced = false;
        if (!line) return;
        // Learned: settling (settling.ts) brings the house to the thermostat next.
        const setpoint = this.homeThermostat();
        const target = line === 'timeline.learned' && Number.isFinite(setpoint) ? this.celsius(setpoint) : '';
        this.homey.notifications.createNotification({excerpt: this.homey.__(`autopilot.heating.${line}`, {reason, target})})
            .catch(this.error);
    }

    /** Analytics: heating's status and what blocks it, each once per change. */
    private trackHeating(status: HeatingStatus, stopped: StopReason | undefined) {
        const simulation = this.heatingMode === 'test';
        if (this.heatingStateTold.changed(status)) track('Changed Autopilot State', {role: 'heating', state: status, simulation});
        const block = heatingBlock(stopped);
        if (this.heatingBlockTold.changed(block) && block) track('Blocked Autopilot', {role: 'heating', blocked_by: block, simulation});
    }

    /** One slot of heating's day against comfort. The range is the one the plan works inside. */
    private scoreHeatingSlot(slot: number, ti: number, te?: number, sun?: number) {
        const limits = this.heatingLimits();
        const date = localClock(this.homey.clock.getTimezone())(slot * SLOT_MS).date;
        const comfort = this.heatingTarget();
        // Not while the house is on its way to or from an expensive day's target, nor against that target
        // where the heat pump runs on its own (Simulated).
        if (!this.autopilotAway() && (this.expensiveAt(slot) !== this.expensiveAt(slot - LOW_SETTLE_SLOTS)
            || this.expensiveAt(slot) && !this.ownsTarget())) return;
        this.recordComfortSlot({slot, date, ti, comfort, lower: limits.lower, upper: limits.upper, te, sun,
            miss: this.indoorForecast.miss(slot, ti), simulation: this.heatingMode === 'test'});
    }

    // ---- Getting started: the first weeks of Autopilot heating (autopilot/settling.ts) ----
    /** Hourly, after the house fit and the curve advice: from 00:15, yesterday moves Getting
     *  started on (its timeline line waits for 07:00, `afterFit`). Settling scores the day
     *  against the thermostat and tells the timeline; calibrating checks it after a curve change. Nothing is scored while the model learns:
     *  step 1 is the status's (timeline.learned), and settling starts the day it ends. */
    private async checkSettling(): Promise<{excerpt?: string; short?: string} | undefined> {
        const collector = this.autopilot;
        if (this.role !== 'heating' || !collector || this.heatingMode !== 'live' || collector.curveFacts().readyAt === undefined) return undefined;
        const timeZone = this.homey.clock.getTimezone();
        const now = Date.now();
        const yesterday = localDate(now, timeZone, -1);
        let state = readSettle(this.getStoreValue(SETTLE_STORE));
        if (!state) {
            // Started the day before yesterday, so yesterday is the first day scored.
            state = {start: localDate(now, timeZone, -2), days: []};
            await this.setStoreValue(SETTLE_STORE, state);
        }
        if (state.liveAt === undefined && state.live !== undefined) {
            // Done before `liveAt` existed: it has shifted prices since its start, and its savings
            // stand as they are (nothing is read again).
            state = {...state, liveAt: Date.parse(`${state.start}T00:00:00Z`)};
            await this.setStoreValue(SETTLE_STORE, state);
        } else if (state.liveAt === undefined) {
            // Price shifts start with the first plan, once the model is ready (there is no Setup hold).
            // Savings count from the first shifted hour: the start, the baseline (the days before
            // it) and the days are read again from Insights, dated from here (refreshSavings).
            state = {...state, liveAt: now};
            for (const key of [FIRST_LIVE_STORE, BASELINE_STORE, SAVINGS_STORE]) await this.unsetStoreValue(key).catch(this.error);
            this.log('Getting started: price shifts from now (the model is ready); savings dated from now.');
            await this.setStoreValue(SETTLE_STORE, state);
        }
        const last = settleDone(state) ? state.calibrating?.checked : state.checked;
        if (state.live || localMinutes(now, timeZone) < SETTLE_FROM_MIN || (last && last >= yesterday)) return undefined;
        // Away's days and the day the home target changes are skipped (settling.ts `scoredDay`).
        const baseOffset = this.curveControl.storedBaseOffset();
        const home = this.curveControl.homeTarget();
        // So is the first day of an expensive stretch, and the first after it: the house is on its way.
        let low = false;
        const reading = {...collector.indoorDay(yesterday, timeZone, (slot) => {
            low ||= lowAt(baseOffset, slot);
            return awayAt(baseOffset, slot) || onTheWay(baseOffset, slot);
        }), ...home !== undefined ? {home} : {}, ...low ? {low: true as const} : {}};
        // Price shifts run from the model's first plan (above), so Done only says Setup is done.
        const done = this.homey.__('autopilot.heating.settle.done');
        let next: SettleState;
        let excerpt: string | undefined;
        let short: string | undefined;
        if (!settleDone(state)) {
            const scored = scoreDay(state, reading);
            next = scored.state;
            // Settled on a curve that already fits: nothing to calibrate, straight on to Done.
            const view = this.curveView();
            const fits = scored.event?.kind === 'settled' && view.fits && !(view.changed && view.changed > next.start);
            if (fits) next = {...next, live: yesterday, fits: true};
            // Settled on a curve changed while settling, and the days since held the thermostat: checked already.
            const checked = !fits && scored.event?.kind === 'settled' && checkedWhileSettling(next, view);
            if (checked) next = {...next, live: yesterday};
            if (scored.event) excerpt = this.settleMessage(scored.event, fits);
            if (scored.event?.kind === 'settled' && !fits) {
                const held = this.homey.__('autopilot.heating.settle.settled_short', {target: this.celsius(scored.event.day.setpoint)});
                // Checked already: settled and done in one line. Otherwise the short line is calibrating's
                // first, for a curve change in the same hour to follow.
                if (checked) excerpt = `${held} ${done}`;
                else short = held;
            }
        } else {
            const checked = calibrateDay(state, reading, this.curveView());
            next = checked.state;
            if (checked.event) {
                const setpoint = next.calibrating?.days.at(-1)?.setpoint;
                const reason = checked.event.reason;
                excerpt = reason === 'fits' ? `${this.homey.__('autopilot.settle_widget.fits')} ${done}`
                        : reason === 'steady' && setpoint !== undefined
                            ? `${this.homey.__('autopilot.heating.settle.settled_short', {target: this.celsius(setpoint)})} ${done}` : done;
            }
        }
        await this.setStoreValue(SETTLE_STORE, next);
        return excerpt ? {excerpt, ...short ? {short} : {}} : undefined;
    }

    /** Hourly, after the house fit: Getting started, then the curve advice, which acts only once
     *  settling is done (step 3). Their timeline lines go out together: settled and a curve change
     *  in the same hour are one message. Lines from before 07:00 are held and sent with the first
     *  fit after it, so the owner reads the night's news in the morning. */
    private async afterFit() {
        const settle = await this.checkSettling().catch((error) => { this.log('Getting started:', error?.message ?? error); return undefined; });
        const curve = await this.curveControl.checkHeatCurve().catch((error) => { this.log('Heat curve advice:', error?.message ?? error); return undefined; });
        const lines: string[] = [];
        if (settle?.short && curve) lines.push(`${settle.short} ${curve}`);
        else lines.push(...[settle?.excerpt, curve].filter((v): v is string => !!v));
        if (settle && lines.length) this.log(`Getting started: ${lines[0]}`);
        const held: string[] = Array.isArray(this.getStoreValue(HELD_LINES_STORE)) ? this.getStoreValue(HELD_LINES_STORE) : [];
        if (localMinutes(Date.now(), this.homey.clock.getTimezone()) < TIMELINE_FROM_MIN) {
            if (lines.length) await this.setStoreValue(HELD_LINES_STORE, [...held, ...lines]).catch(this.error);
            return;
        }
        if (held.length) await this.unsetStoreValue(HELD_LINES_STORE).catch(this.error);
        for (const excerpt of [...held, ...lines]) await this.homey.notifications.createNotification({excerpt}).catch(this.error);
    }

    /** The curve advice as Getting started reads it, in local dates. */
    curveView(): CurveView {
        const store = this.curveControl.heatCurveStore();
        const date = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10);
        return {fits: store.fits !== undefined && dayNumber(Date.now()) - store.fits <= 1,
            ...store.changed !== undefined ? {changed: date(store.changed)} : {},
            ...store.told?.to !== undefined ? {asked: date(store.told.day)} : {}};
    }

    celsius(v: number): string {
        return `${numberFormat(this.homey.i18n.getLanguage(), {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(v)} °C`;
    }

    private settleMessage(event: SettleEvent, fits = false): string {
        const t = (key: string, tokens: Record<string, string>) => this.homey.__(`autopilot.heating.settle.${key}`, tokens);
        const mean = this.celsius(event.day.mean), target = this.celsius(event.day.setpoint);
        if (event.kind === 'settled') return t(fits ? 'settled_fits_done' : 'settled', {mean, target});
        if (event.kind !== 'progress') return t(event.kind, {mean, target});
        const moved = change(event.day, event.previous);
        if (!moved) return t('first', {mean, target});
        return t(moved.dir, {mean, target, previous: this.celsius(event.previous!.mean)});
    }

    /** Autopilot Setup, a row on the Heat pump card: the first weeks as a story. Per state: the step,
     *  what is happening, one fact (green on track, orange when the owner is asked to act), why,
     *  and an action only when there is one to take. No fixed durations: a when is the card's own
     *  estimate (learning's expected days, settling's projection). The graph walks the days in
     *  every step, and on to Done while settling has a projection. */
    settleWidget(): Record<string, unknown> {
        return settleWidget(this);
    }

    // ---- Heating's comfort promise, day by day (comfort-days.ts) ----
    private comfortDays?: ComfortDay[];
    /** The last 14 days of time in range, loaded from the store on first use. */
    comfortLog(): ComfortDay[] {
        return this.comfortDays ??= readComfortDays(this.getStoreValue(COMFORT_DAYS_STORE));
    }
    /** One plan step's indoor against the range, saved each time so a restart loses nothing; the day
     *  before goes to analytics when a new one starts. Not while the range is Off: there is no
     *  promise to keep then. */
    private recordComfortSlot(s: ComfortSlot) {
        if (this.heatingRange() === 'off') return;
        const before = this.comfortLog();
        const after = addComfortSlot(before, s);
        if (after === before) return;
        this.comfortDays = after;
        this.setStoreValue(COMFORT_DAYS_STORE, after).catch(this.error);
        const done = before[before.length - 1];
        // Only the day before: an older one, from before Autopilot was off, is no news.
        if (done?.date !== shiftDate(s.date, -1)) return;
        const score = heatingDayScore(done);
        if (score) track('Scored Autopilot Day', score);
    }

    // ---- The plan log: the last days' plans, for a diagnostic report (autopilot/plan-log.ts) ----
    private planNotes?: PlanNote[];
    /** One line in the plan log. A new day prints the log, so what led up to a report stays near its end. */
    private notePlan(text: string, hourly?: true) {
        try {
            const clock = localClock(this.homey.clock.getTimezone()), now = Date.now();
            const before = this.planNotes ??= readNotes(this.getStoreValue(PLAN_LOG_STORE));
            const last = before[before.length - 1];
            if (last && clock(last.at).date !== clock(now).date) this.printPlanLog('a new day');
            const after = addNote(before, {at: now, text, ...hourly ? {hourly} : {}});
            if (after === before) return;
            this.planNotes = after;
            this.setStoreValue(PLAN_LOG_STORE, after).catch(this.error);
            // The state is in the log already, each hour and as a run starts.
            if (!hourly) this.log(`Autopilot ${this.role} plan: ${text}`);
        } catch (error) {
            this.error('The plan log failed:', error);
        }
    }

    /** The whole plan log to the app's log: at start, as a day ends, and as debug logging is turned on. */
    printPlanLog(why: string) {
        try {
            const notes = this.planNotes ??= readNotes(this.getStoreValue(PLAN_LOG_STORE));
            if (!notes.length) return;
            const lines = planLogLines(notes, localClock(this.homey.clock.getTimezone()));
            this.log(`Autopilot ${this.role}, the last days' plans (${why}), ${notes.length} notes:`);
            for (const line of lines) this.log(`  ${line}`);
        } catch (error) {
            this.error('The plan log could not be printed:', error);
        }
    }

    /** Heating setup's choices and how long the house holds heat, for analytics (docs/analytics.md). */
    houseFacts(): HomeFacts {
        const house = this.autopilot?.houseSummary(), sensors = this.getStoreValue('indoorSensors')?.sensors;
        return known({...homeAnswerFacts(readHome(this.getStoreValue(HOME_STORE))), house_holds_heat: house?.ready ? holdsHeatGroup(house.insights?.tau) : undefined,
            heat_curve: this.curveControl.heatCurveStore().choice, indoor_sensors: Array.isArray(sensors) ? sensors.length : 0,
            outdoor_sensor: !!this.homey.settings.get(OUTDOOR_SENSOR_SETTING), expensive_days: !!this.expensiveSettings()});
    }

    /** Hot water setup's choices, for analytics. Not the shower hour or which evenings are busy. */
    waterFacts(): HomeFacts {
        const home = readHousehold(this.getStoreValue(HOUSEHOLD_STORE));
        return known({tank_size: tankGroup(this.tankConfig().litres), household_size: householdGroup(home?.people),
            shower_time: home?.workShower, free_day_use: home?.freeDay, busy_evenings: home && (home.busyEvenings?.length ?? 0),
            legionella_days: this.ownership.legionellaStatus().legionella?.days});
    }

    /** Analytics: an Autopilot setting changed, with a bounded value (never a reading or a setpoint).
     *  With `from`, nothing is told when the value did not change. */
    trackSetting(setting: string, value?: string, from?: unknown) {
        if (value !== undefined && from !== undefined && String(from) === value) return;
        track('Changed Autopilot Setting', {role: this.role, setting, ...value === undefined ? {} : {setting_value: value}});
        this.notePlan(`setting changed: ${setting}${value === undefined ? '' : ` to ${value}`}`);
        // The heating and hot water modes are in the install profile too.
        (this.driver as any)?.syncInstallProfile?.();
    }

    // ---- Analytics: what Autopilot delivered (autopilot/results.ts) ----

    /** Heating mode or Hot water mode over time, so a day's result goes to the mode it ran in. */
    private async noteMode() {
        const kept = this.getStoreValue(CHOICE_MARKS_STORE), marks: ChoiceMark[] = Array.isArray(kept) ? kept : [];
        const next = noteChoice(marks, this.role === 'heating' ? this.heatingRange() : this.hotwaterComfort(), Date.now());
        if (next !== marks) await this.setStoreValue(CHOICE_MARKS_STORE, next);
    }

    /** After each savings refresh: last week's result per mode, once, and each learning milestone
     *  as it is reached. Both are marked as told without consent too, so nothing from before the
     *  owner agreed is sent later. */
    private async reportResults() {
        const role = this.role;
        if (role !== 'heating' && role !== 'hotwater') return;
        const timeZone = this.homey.clock.getTimezone(), today = localDate(Date.now(), timeZone);
        const list = (key: string) => { const v = this.getStoreValue(key); return Array.isArray(v) ? v : []; };
        const house = this.autopilot?.houseSummary(), settle = readSettle(this.getStoreValue(SETTLE_STORE));
        const learned = role === 'heating' ? house?.ready === true : (this.hotwaterAutopilot?.learnedDays() ?? 0) >= LEARNED_MIN_DAYS;
        // The model loads a minute or two after a start: until then the step is not known.
        if (role === 'heating' ? !house : !this.hotwaterAutopilot) return;
        const savings: SavingsDay[] = list(SAVINGS_STORE).filter((d: SavingsDay) => !d.fixed);

        const monday = weekDue(today, this.getStoreValue(WEEK_TOLD_STORE) ?? undefined);
        if (monday) {
            await this.setStoreValue(WEEK_TOLD_STORE, monday);
            const scores = weekScores({role, monday, savings, choices: list(CHOICE_MARKS_STORE), live: list(MODE_MARKS_STORE),
                span: (date) => {
                    const hours = dayHours(date, (ms) => localDate(ms, timeZone));
                    return {from: hours[0], to: hours[hours.length - 1] + HOUR_MS};
                },
                ...role === 'heating' ? {comfort: this.comfortLog()} : {water: list(WATER_DAYS_STORE)},
                learningStep: role === 'heating' ? stepOf(settle, learned) : learned ? 'done' : 'learning',
                ...role === 'heating' && !learned ? {stillMissing: house!.missing} : {}});
            for (const score of scores) track('Scored Autopilot Week', score);
            // The house is learned slowly: its group goes along once a week.
            (this.driver as any)?.syncInstallProfile?.();
        }

        const kept = this.getStoreValue(STARTED_STORE) as Started | null;
        if (!kept?.on || this.smartMode() !== 'autopilot') return;
        const on = localDate(kept.on, timeZone);
        const {events, told} = newMilestones(role, on, kept.told, {learned: learned ? today : undefined,
            ...role === 'heating' ? {settled: settle?.settled, settling_stopped: settle?.stopped, setup_done: settle?.live} : {},
            first_saving: firstSaving(role, savings, on)});
        if (!events.length) return;
        await this.setStoreValue(STARTED_STORE, {on: kept.on, told});
        for (const event of events) track('Reached Autopilot Milestone', event);
    }

    private surplusService?: SolarSurplus;
    /** The home's solar surplus (solar-surplus.ts), shared by every function's Autopilot. */
    private solarSurplus(): SolarSurplus {
        return this.surplusService ??= SolarSurplus.acquire(this.homey, (...args: any[]) => this.log(...args), this);
    }

    /** Whether Autopilot may use solar surplus: the owner's answer in setup, home-wide. Before
     *  they answered, the old per-pump setting (on unless turned off), which the first
     *  start after the update carries into the answer when it was off. */
    private solarAllowed(): boolean {
        const answer = readSolarAnswer(this.homey.settings.get(SOLAR_SETTING));
        return answer ? solarOn(answer) : this.getSettings().autopilotSolar !== false;
    }

    /** One-off: an owner who had turned the old "Use solar surplus" setting off has answered no. */
    private migrateSolarSetting() {
        if (this.getSettings().autopilotSolar === false && !readSolarAnswer(this.homey.settings.get(SOLAR_SETTING)))
            this.homey.settings.set(SOLAR_SETTING, {live: false, forecast: false});
    }

    /** This device and its siblings: every device of the pump. */
    pumpDevices(): NibePumpDevice[] {
        const host = this.host();
        return (this.driver.getDevices() as NibePumpDevice[]).filter((d) => d === this || d.getSettings?.().address === host);
    }

    /** The pump's devices by Homey id, with what each carries: where a reading's Insights log is. */
    async pumpDevicesById(api: any): Promise<Record<string, {capabilities: string[]}>> {
        const found: Record<string, {capabilities: string[]}> = {};
        for (const device of this.pumpDevices()) {
            const id = await device.homeyDeviceId(api);
            if (id) found[id] = {capabilities: device.getCapabilities()};
        }
        return found;
    }

    /** Store this function's Smart mode and apply it on every device of the pump: Main's day type
     *  follows hot water's. */
    private async storeSmartMode(mode: SmartMode) {
        const from = this.smartMode();
        if (from !== mode) {
            await this.setStoreValue(SMART_MODE_STORE, mode);
            this.log(`Smart mode: ${this.role} = ${mode}`);
            await this.savingsHistory.markMode(mode);
            if (mode === 'autopilot' && !this.getStoreValue(STARTED_STORE)) {
                await this.setStoreValue(STARTED_STORE, {on: Date.now(), told: []});
                await this.setStoreValue(START_MESSAGE_STORE, Date.now());
            }
            track('Changed Smart Mode', {role: this.role, smart_mode: analyticsSmartMode(mode), from_smart_mode: analyticsSmartMode(from)});
            (this.driver as any).syncInstallProfile?.();
        }
        for (const device of this.pumpDevices()) await device.applyAutopilot();
    }

    /** What happens next, once after Autopilot is first turned on: sent when it is known how long learning takes. */
    private async sendStartMessage(key: string, tokens?: Record<string, string | number>) {
        if (!this.getStoreValue(START_MESSAGE_STORE) || this.smartMode() !== 'autopilot') return;
        await this.unsetStoreValue(START_MESSAGE_STORE);
        await this.homey.notifications.createNotification({excerpt: this.homey.__(`autopilot.start.${key}`, tokens)});
    }

    /** Heating's start message: after the readings from before the start were looked for, which decides the days. */
    private async heatingStarted(house: {expect: number} | undefined) {
        const on = Number(this.getStoreValue(START_MESSAGE_STORE));
        if (!on || !house || (this.getStoreValue(BACKFILL_STORE) == null && Date.now() - on < START_MESSAGE_WAIT_MS)) return;
        await this.sendStartMessage(await fixedPrice(this.homey) ? 'heating_fixed' : 'heating', {n: house.expect});
    }

    /** Refuse a Smart mode this function cannot take; throws the owner-facing reason. */
    private checkSmartMode(value: SmartMode) {
        const t = (key: string) => this.homey.__(`autopilot.smart.${key}`);
        if (value === 'spa' && !this.profile.spaSwitches) throw new Error(t('no_spa'));
        if (!autopilotRuns(value)) return;
        if (!AUTOPILOT_FUNCTIONS.includes(this.role as SmartFunction)) throw new Error(t('soon'));
        if (this.role === 'hotwater') {
            if (value === 'test') throw new Error(t('no_simulated'));
            if (!this.profile.autopilotHotwater) throw new Error(this.homey.__('autopilot.hotwater_setting.no_device'));
            if (this.tankConfig().litres === null) throw new Error(this.homey.__('autopilot.hotwater_setting.no_tank'));
            return;
        }
        if (this.role !== 'heating' || !this.profile.autopilotFeed) throw new Error(t('no_heating'));
        if (value === 'autopilot' && this.getStoreValue('autopilotHeatingVerified') !== true) throw new Error(t('verify_first'));
    }

    /** Write SPA's switches for this function's Smart mode, through the device that carries each
     *  (or this one: a hidden switch is still written). */
    private async writeSmartMode(value: SmartMode) {
        const spa = this.profile.spaSwitches;
        const fn = this.smartFunction();
        if (!spa || !fn) return;
        NibePumpDevice.smartWriting.add(this.host());
        try {
            // The pool's SPA off is its influence at 0: keep what the owner had, to put it back.
            if (fn === 'pool' && spa.poolInfluence && value !== 'spa') {
                const had = Number(await this.readNamed(spa.poolInfluence));
                if (had > 0) await this.setStoreValue('spaPoolInfluence', had);
            }
            const restore = Number(this.getStoreValue('spaPoolInfluence')) || undefined;
            for (const [name, want] of smartModeWrites(fn, value, spa, restore)) {
                const holder = this.pumpDevices().find((d) => d.hasCapability(name)) ?? this;
                const now = await holder.readNamed(name);
                if (typeof want === 'number') {
                    if (Number(now) === want) continue;
                } else if (now === want || (!want && now !== true)) {
                    // Turning a switch off that does not read on is nothing to do: with SPA's master
                    // off the S1155 refuses a write to 844 with Modbus exception 1 (seen 2026-11-12).
                    continue;
                }
                this.log(`Smart mode (${fn} = ${value}): writing ${name} = ${want}`);
                await holder.writeRegister(this.register(name), typeof want === 'number' ? String(want) : want);
            }
        } finally {
            NibePumpDevice.smartWriting.delete(this.host());
        }
    }

    /** Repair → Smart mode on Heating or Hot water. Autopilot for heating goes through Verify
     *  (activateAutopilotHeating) instead; everything else is checked, written and stored here. */
    async chooseSmartMode(value: SmartMode) {
        if (this.role === 'heating' && value === 'autopilot') throw new Error(this.homey.__('autopilot.smart.verify_first'));
        this.checkSmartMode(value);
        // Before any write: turned on without hourly prices it never plans, and Smart price adaption would be off.
        if (this.role === 'hotwater' && value === 'autopilot' && this.smartMode() !== 'autopilot' && await fixedPrice(this.homey))
            throw new Error(this.homey.__('autopilot.energy.no_prices'));
        await this.writeSmartMode(value);
        // A model without a hot water switch for Smart price adaption (S320/S325, S330/S332): only its
        // master can keep it off hot water.
        const hotwater = this.profile.autopilotHotwater;
        if (this.role === 'hotwater' && autopilotRuns(value) && hotwater
            && (await Promise.all(hotwater.spa.map((name) => this.readSwitch(name)))).every((on) => on === true))
            throw new Error(this.homey.__('autopilot.smart.spa_master'));
        // Off or SPA after live Autopilot heating: the pump's own BT1 takes over again, so Verify
        // has to prove it again next time.
        if (this.role === 'heating' && !autopilotRuns(value)) await this.unsetStoreValue('autopilotHeatingVerified');
        await this.storeSmartMode(value);
    }

    /** The pump stays the truth: SPA for a function turned on (pump display, myUplink, a tile)
     *  while Autopilot runs it flips that function to SPA, said once. */
    private async spaSwitchedOn() {
        const spa = this.profile.spaSwitches;
        if (!spa || NibePumpDevice.smartWriting.has(this.host())) return;
        const master = await this.readNamed(spa.master);
        for (const fn of ['heating', 'hotwater'] as const) {
            const device = (this.role === fn ? this : this.sibling(fn)) as NibePumpDevice | undefined;
            if (!device || !autopilotRuns(device.smartMode()) || !spaOn(master, await this.readNamed(spa[fn]))) continue;
            this.log(`Smart mode: Smart price adaption turned on for ${fn}; Autopilot steps aside.`);
            if (fn === 'heating') await device.unsetStoreValue('autopilotHeatingVerified');
            await device.storeSmartMode('spa');
            await this.homey.notifications.createNotification({excerpt: this.homey.__(`autopilot.smart.spa_took_over.${fn}`)})
                .catch(this.error);
        }
    }

    /** Repair → Smart mode → Autopilot → Verify: SPA heating off, the real outdoor temperature
     *  fed once and seen on input 1, then heating's Smart mode set to Autopilot. On failure SPA
     *  heating is put back and nothing is saved. */
    async activateAutopilotHeating(): Promise<{fed: number}> {
        const t = (key: string) => this.homey.__(`autopilot.heating.verify.${key}`);
        if (this.role !== 'heating' || !this.profile.autopilotFeed || !this.autopilot) throw new Error(t('not_heating'));
        if (!this.connection) throw new Error('Not connected to your heat pump');
        if ((await this.readRoomControl() ?? 0) !== 0) throw new Error(t('room_control'));
        const o = this.autopilot.outdoorNow();
        const real = o.sensor ?? (o.forecast === undefined ? undefined : o.forecast + forecastCorrection(o.bias, o.localHour));
        if (real === undefined) throw new Error(t('no_outdoor'));
        const fed = Math.round(real * 10) / 10;
        const spa = this.profile.spaSwitches;
        const spaWas = spa ? await this.readNamed(spa.heating) : undefined;
        try {
            if (spaWas === true) await this.writeSmartMode('autopilot');
            await this.writeBt1(fed, 'verify');
            let seen: number | undefined;
            for (let i = 0; i < VERIFY_TRIES; i++) {
                await new Promise((resolve) => this.homey.setTimeout(resolve, VERIFY_GAP_MS));
                seen = await this.readFedOutdoor();
                if (seen !== undefined && Math.abs(seen - fed) < 0.05) break;
            }
            if (seen === undefined || Math.abs(seen - fed) >= 0.05) throw new Error(t('not_followed'));
        } catch (error) {
            if (spaWas === true) await this.writeSmartMode('spa').catch(this.error);
            throw error;
        }
        await this.setStoreValue('autopilotHeatingVerified', true);
        await this.storeSmartMode('autopilot');
        this.log(`Autopilot heating verified: fed ${fed} °C, the pump took it.`);
        // The heat curve at the start: never what fails the start, which has happened.
        await this.curveControl.applyStartCurve().catch((error) => this.error('Heat curve at start:', error?.message ?? error));
        return {fed};
    }

    /** What Repair → Smart mode shows: the choice, and for heating the checklist's facts. */
    async smartModeStatus() {
        const spa = this.profile.spaSwitches;
        const fn = this.smartFunction() ?? 'heating';
        const master = spa ? await this.readNamed(spa.master) : undefined;
        // The pool's SPA is on when the master is and its influence is above 0.
        const own = !spa ? undefined : fn === 'pool' ? (spa.poolInfluence ? Number(await this.readNamed(spa.poolInfluence)) > 0 : undefined)
            : await this.readNamed(fn === 'cooling' ? spa.cooling ?? '' : spa[fn]);
        const spaIsOn = spa ? spaOn(master, own) : false;
        const base = {role: fn, mode: shownSmartMode(this.smartMode(), spaIsOn), spa: !!spa && (fn !== 'cooling' || !!spa.cooling)
            && (fn !== 'pool' || !!spa.poolInfluence), spaOn: spaIsOn, autopilot: AUTOPILOT_FUNCTIONS.includes(fn)};
        if (this.role === 'hotwater') {
            // `comfort` is null until chosen or run, so setup starts a first run on Balanced; once
            // Autopilot runs it is the comfort it runs on. `heatingAutopilot`:
            // the Smart Price Adaption summary says heating plans better with hot water on Autopilot.
            return {...base, prices: !await fixedPrice(this.homey), tank: this.tankConfig().litres !== null, household: readHousehold(this.getStoreValue(HOUSEHOLD_STORE)) ?? null,
                comfort: this.getStoreValue(HOTWATER_COMFORT_STORE) == null && !autopilotRuns(this.smartMode()) ? null : this.hotwaterComfort(),
                heatingAutopilot: autopilotRuns(this.smartModeOf('heating')), ...this.ownership.legionellaStatus(), ...await this.ownership.smallStatus()};
        }
        if (this.role !== 'heating') return {...base, tank: undefined};
        const indoor = Number(this.getCapabilityValue('measure_temperature'));
        return {
            ...base,
            verified: this.getStoreValue('autopilotHeatingVerified') === true,
            roomControl: await this.readRoomControl() ?? null,
            indoor: Number.isFinite(indoor) ? indoor : null,
            target: Number.isFinite(this.homeThermostat()) ? this.homeThermostat() : null,
            outdoor: this.autopilot?.outdoorNow().sensor ?? null,
            prices: this.autopilot?.hasPrices() ?? false,
            status: this.heatingReasonLine ?? null,
            range: this.heatingRange(),
            home: readHome(this.getStoreValue(HOME_STORE)) ?? null,
            expensive: this.storedExpensive() ?? null,
            curve: this.curveControl.heatCurveStatus(),
            ranges: rangeFacts(),
            // Hot water on SPA: heating cannot plan around its runs.
            hotwaterSpa: this.smartModeOf('hotwater') === 'spa',
        };
    }

    /** The offset as polled: a change from the last one seen, by anyone (Autopilot, Undo, the
     *  owner on the pump or in myUplink), moves the base offset, so curve and base offset never give the same
     *  heat twice. Kept in the store, so a change while Homey was off counts too. */
    /** This device's Homey id, which Insights needs. The SDK's getId() gives it, though its docs leave it
     *  out. Homey's device list is the fallback, asked once and uncached (184 devices is about 1 MB): an
     *  owner who limits the app's devices hides this one from it too (tried 1 Jan 2027). */
    async homeyDeviceId(api: any): Promise<string | undefined> {
        const own = (this as any).getId?.();
        if (typeof own === 'string' && own) return own;
        const kept = this.getStoreValue(HOMEY_ID_STORE);
        if (typeof kept === 'string' && kept) return kept;
        const appId = this.homey.manifest?.id ?? 'com.nibe.local';
        const id = ownDeviceId(await api.devices.getDevices({$cache: false, $timeout: 10_000}), appId, String(this.getData().id));
        if (id) await this.setStoreValue(HOMEY_ID_STORE, id);
        return id;
    }

    /** The device warning when no problem holds it: the advice, if the owner wants advice there. */
    /** `clearing`: the feed's problem has ended, and its warning goes either way (as before). */
    private async showAdviceWarning(clearing = false) {
        if (this.problemWarning) return;
        const on = this.getSettings().adviceWarnings !== false;
        if (on && this.adviceWarning) {
            await this.setWarning(this.adviceWarning);
            this.adviceShown = true;
        } else if (this.adviceShown || clearing) {
            // Only what this device put there: another warning (an indoor alert, a failed pairing
            // step) is not advice's to clear.
            this.adviceShown = false;
            await this.unsetWarning();
        }
    }

    async setAutopilotProfile(profile: string, expensive?: ExpensiveSettings) {
        if (this.role !== 'heating') throw new Error(this.homey.__('autopilot.heating.not_on'));
        const from = this.heatingRange();
        if (expensive) {
            const had = this.storedExpensive();
            await this.setStoreValue(EXPENSIVE_STORE, expensive);
            // Only that they changed is told: a price and a setpoint are the home's own.
            if (had && had.limit !== expensive.limit) this.trackSetting('price_limit');
            if (had?.target !== expensive.target) this.trackSetting('expensive_day_target');
        }
        await this.setStoreValue(RANGE_STORE, profile);
        await this.noteMode();
        this.trackSetting('comfort_range', String(profile), from);
        this.log(`Heating mode set to ${profile}${expensive ? `, days from ${expensive.limit} at ${expensive.target} °C` : ''}.`);
        await this.ensureExpensive();
        await this.followTarget();
        this.heatingFeed?.replanSoon();
    }

    // ---- The Overview widget (widgets/overview) ----

    /** The indoor temperature, today per function over the price, what comes next, and who controls
     *  what (autopilot/pump-card.ts). */
    overviewWidget() {
        return overviewWidget(this);
    }

    /** The tank now, as its tile shows it (read every poll). The planner's own figure is from the
     *  start of its 15-minute slot, up to 100 L or more behind during a shower: only a fallback. */
    tankLitresNow(planned?: number): number | undefined {
        const read = this.hasCapability(HOTWATER_VOLUME_CAPABILITY) ? this.getCapabilityValue(HOTWATER_VOLUME_CAPABILITY) : null;
        return typeof read === 'number' && Number.isFinite(read) ? read : planned;
    }

    hotwaterTankWidget() {
        return hotwaterTankWidget(this);
    }
    /** What the meter added in each 15-minute slot, the last two days. */
    live = new LiveCounter();

    /** Called on every allocation, before `cumulativeEnergy` takes `kwh`. */
    private noteLiveSlot(kwh: number) {
        const save = this.live.note(kwh, this.meter.kwh, Date.now());
        if (save) this.setStoreValue(LIVE_USE_STORE, save).catch(this.error);
    }

    /** Plan vs actual: hold the day to its first plan, from local midnight (the night's pre-heating
     *  and cheap charges count, and the day matches Homey Energy) to the next. */
    private noteCostPlan(from: number, planned: PlannedCost[]) {
        const timeZone = this.homey.clock.getTimezone();
        const date = localDate(from, timeZone);
        const ledger = this.costLedger();
        if (ledger.some((d) => d.date === date)) return;
        const hours = dayHours(date, (ms) => localDate(ms, timeZone));
        const until = hours[hours.length - 1] + HOUR_MS;
        const day = costDay(date, from, until, planned);
        if (!day.expected.some((v) => v > 0)) return;
        this.log(`Plan vs actual: ${date} expected ${day.expected.reduce((a, b) => a + b, 0).toFixed(2)} from ${new Date(day.from).toISOString()}.`);
        this.setStoreValue(COST_CHECK_STORE, addDay(ledger, day)).catch(this.error);
    }

    /** What the Plan vs actual widget draws: this pump's Heating and Hot water, side by side. */
    costCheckWidget() {
        return costCheckWidget(this);
    }

    costLedger(): CostDay[] {
        const v = this.getStoreValue(COST_CHECK_STORE);
        return Array.isArray(v) ? v : [];
    }

    savingsWidget() {
        return savingsWidget(this);
    }

    // ---- Companion API v1 (lib/companion.ts, app.ts `companion`): reads, and writes through the owner's paths ----

    /** Heating: the status the Heating device shows, as codes. */
    heatingNow(now: number) {
        return heatingNow(this, now);
    }

    /** Heating: the plan in force, with hot water's heatings beside it. Undefined without one. */
    heatingPlan(now: number, hotwater: PlanCharge[], pricesUntil?: number) {
        return heatingPlan(this, now, hotwater, pricesUntil);
    }

    /** Heating: the plan's prices from now, for the price summary. */
    heatingPriceSlots(): {at: number; price: number | undefined}[] {
        // A feed stopped by Smart mode Off keeps its last forecast: not today's prices.
        const state = this.smartMode() !== 'off' ? this.heatingFeed?.state : undefined;
        if (state?.slot === undefined || !state.forecast) return [];
        return state.forecast.map((f, k) => ({at: (state.slot! + k) * SLOT_MS, price: f.price}));
    }

    /** Heating: the setpoint's limits, from the thermostat capability. */
    setpointLimits(): {min: number; max: number} {
        const options = this.getCapabilityOptions('target_temperature') ?? {};
        return {min: Number.isFinite(options.min) ? options.min : 5, max: Number.isFinite(options.max) ? options.max : 30};
    }

    /** Heating: the home's thermostat temperature, as the companion app sets it: kept for the return while Away. */
    async setSetpoint(celsius: number) {
        if (this.awayOnDial()) {
            await this.setStoreValue(HOME_TARGET_STORE, celsius);
            this.replanHeating();
            return;
        }
        await this.triggerCapabilityListener('target_temperature', celsius);
    }

    /** Heating: the Away temperature, and setting it as the owner does on the device. */
    awayTemperature(): number {
        const c = Number(this.getCapabilityValue(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY) ?? NaN);
        return Number.isFinite(c) ? c : AWAY_DEFAULT_C;
    }

    /** Whether this device keeps an Away temperature: Autopilot heating is on. */
    hasAwayTemperature(): boolean {
        return this.hasCapability(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY);
    }

    async setAwayTemperature(celsius: number) {
        if (!this.hasCapability(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY)) throw new CompanionError('unavailable', 'Autopilot heating is off');
        await this.triggerCapabilityListener(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY, celsius);
    }

    // A cold read can outlive the HTTP request. Keep one promise per resolution, and replace
    // it immediately if the owner chooses different sensors in Heating setup.
    monthRooms = new Map<string, {at: number; selection: string; logs: Promise<SensorSeries[]>}>();

    /** Heating: the month's hot water cost and the lowest reading of any selected indoor sensor.
     *  Read just the room logs here, without waiting for Analysis's meters and counters. */
    monthFindings(month: string, now: number) {
        return monthFindings(this, month, now);
    }

    /** Heating or hot water: the savings ledger's month. */
    monthSavings(month: string, combined = true) {
        return monthSavings(this, month, combined);
    }

    /** Heating: a local date's hours from the 15-minute history. */
    dayHistory(date: string, timelineAt?: number) {
        return dayHistory(this, date, timelineAt);
    }

    /** The Insights logs behind `insightsHistory`, per resolution, kept 15 minutes: the companion app may ask
     *  on every visit, and Homey rate-limits Insights. */
    insightsLogs = new Map<string, {at: number; logs: Promise<InsightsLogs>}>();

    /** This heating season's start for this Homey: 1 September, or 1 March south of the equator. */
    heatingSeasonStart(now: number): number {
        return heatingSeasonStart(this, now);
    }

    /** Heating: the Insights screen for a period or a chosen range. The 15-minute history covers the
     *  last 28 days; Homey Insights adds what it doesn't reach (older temperatures and meters), the
     *  function meters, compressor starts and run hours, and the indoor sensors, at the finest
     *  resolution that reaches back to the range's start. Logs that can't be read are left out. */
    insightsHistory(window: InsightsWindow, now: number, mainDataId: string | undefined) {
        return insightsHistory(this, window, now, mainDataId);
    }

    /** Hot water: the tank now and the next heating. */
    hotwaterNow(now: number) {
        return hotwaterNow(this, now);
    }

    /** Hot water: the plan's heatings, and where its known prices end. */
    hotwaterCharges(now: number): {charges: PlanCharge[]; pricesUntil?: number} {
        return hotwaterCharges(this, now);
    }

    /** Hot water: the prices it plans with, for the price summary when heating has none. */
    hotwaterPriceSlots(now: number): {at: number; price: number | undefined}[] {
        const from = Math.floor(now / SLOT_MS);
        const o = this.hotwaterAutopilot?.outlook(from, 96);
        return (o?.slots ?? []).map((s, k) => ({at: (from + k) * SLOT_MS, price: s.price}));
    }

    /** The currency the savings ledger counts in, as the savings widgets show it. */
    priceCurrency(): string {
        return String(this.getStoreValue(SAVINGS_CURRENCY_STORE) ?? '');
    }

    /** Hot water: More hot water on or off, as the owner switches it on the device. */
    async boostHotwater(on: boolean) {
        if (!this.canBoostHotwater()) throw new CompanionError('unavailable', 'More hot water is not on this device');
        await this.triggerCapabilityListener(this.profile.autopilotHotwater!.more, on);
    }

    canBoostHotwater(): boolean {
        const name = this.profile.autopilotHotwater?.more;
        return !!name && this.hasCapability(name);
    }

    // ---- Away: heating aims for the Away temperature ----

    /** Whether this Heating device is away: it runs Autopilot heating and the home is away. */
    autopilotAway(): boolean {
        return this.hasCapability(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY) && awayOn(readDayType(this.homey.settings.get(DAY_TYPE_SETTING)));
    }

    /** The indoor temperature heating aims for: the Away temperature while away, else the home's, or an
     *  expensive day's lower one. */
    heatingTarget(): number {
        return this.autopilotAway() ? this.awayTemperature() : this.targetOn(Date.now());
    }

    // ---- Prioritize savings' expensive days (autopilot/expensive-days.ts) ----

    private storedExpensive(): ExpensiveSettings | undefined {
        return readExpensive(this.getStoreValue(EXPENSIVE_STORE));
    }

    /** The settings while they steer: Prioritize savings, with Autopilot heating running or simulated. */
    private expensiveSettings(): ExpensiveSettings | undefined {
        return this.role === 'heating' && this.heatingRange() === 'save' && autopilotRuns(this.smartMode()) ? this.storedExpensive() : undefined;
    }

    /** The target temperature outside Away on the day of `ms`. */
    private targetOn(ms: number): number {
        const home = this.homeThermostat(), settings = this.expensiveSettings();
        if (!settings) return home;
        const averages = this.getStoreValue(DAY_PRICES_STORE) as Record<string, number> | null;
        return targetAt(home, settings, averages?.[localDate(ms, this.homey.clock.getTimezone())]);
    }

    private expensiveAt(slot: number): boolean {
        return this.targetOn(slot * SLOT_MS) < this.homeThermostat();
    }

    private expensiveNow(): boolean {
        return !this.autopilotAway() && this.targetOn(Date.now()) < this.homeThermostat();
    }

    private targetsFrom(slot: number, n: number): number[] | undefined {
        if (!this.expensiveSettings()) return undefined;
        // Days start on the hour, or on a quarter in a few time zones.
        return Array.from({length: n}, (_, k) => this.targetOn((slot + k) * SLOT_MS));
    }

    /** New prices: the days' averages are kept, and heating plans for a day that turned expensive. */
    private async pricesFetched() {
        const timeZone = this.homey.clock.getTimezone(), from = localDate(Date.now(), timeZone, -2);
        const kept = (this.getStoreValue(DAY_PRICES_STORE) ?? {}) as Record<string, number>;
        const averages = Object.fromEntries([...Object.entries(kept), ...(this.autopilot?.dayAverages(timeZone) ?? []).map((d) => [d.date, d.average] as const)]
            .filter(([date, average]) => date >= from && Number.isFinite(average)));
        if (!isDeepStrictEqual(averages, kept)) await this.setStoreValue(DAY_PRICES_STORE, averages);
        await this.ensureExpensive();
        await this.followTarget();
        if (this.expensiveSettings() && !isDeepStrictEqual(averages, kept)) this.replanHeating();
    }

    /** Prioritize savings chosen without its settings (a Flow): the price limit starts from the home's own days. */
    private async ensureExpensive() {
        if (this.heatingRange() !== 'save' || this.storedExpensive()) return;
        const start = await this.expensiveSetup().startSettings();
        if (!start || this.storedExpensive()) return;
        await this.setStoreValue(EXPENSIVE_STORE, start);
        this.log(`Expensive days: from ${start.limit} at ${start.target} °C, from the home's own prices.`);
    }

    private expensiveSetupKept?: ExpensiveSetup;
    /** Heating setup's prices and estimate (expensive-setup.ts). */
    expensiveSetup(): ExpensiveSetup {
        return this.expensiveSetupKept ??= new ExpensiveSetup(this.homey, {
            past: (today, days, timeZone) => pastDays((slot) => this.autopilot?.pastSlot(slot), today, days, timeZone),
            house: () => this.autopilot?.previewHouse(),
            home: () => this.homeThermostat(),
            settings: () => this.storedExpensive(),
        });
    }

    /** Whether the house is being warmed for the end of Away: from the warm-up's first slot until
     *  then, pauses for cheaper hours included. */
    private warmingForReturn(): boolean {
        const until = this.autopilotAway() ? readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING)) : undefined;
        return until !== undefined && (this.getStoreValue(WARMED_STORE) === until || this.getStoreValue(WARMING_STORE) === until);
    }

    /** The home's thermostat temperature: kept in the store while the dial shows Away's or an expensive day's. */
    homeThermostat(): number {
        const kept = this.getStoreValue(HOME_TARGET_STORE);
        return typeof kept === 'number' ? kept : Number(this.getCapabilityValue('target_temperature') ?? NaN);
    }

    /** Whether the dial shows the Away temperature: only where Homey's thermostat is the target. */
    private awayOnDial(): boolean {
        return this.ownsTarget() && this.autopilotAway();
    }

    /** What the dial shows in the home temperature's place: Away's, or an expensive day's. */
    private dialTarget(): number | undefined {
        return this.awayOnDial() ? this.awayTemperature() : this.ownsTarget() && this.expensiveNow() ? this.heatingTarget() : undefined;
    }

    private targetQueue?: Promise<void>;

    private queueTarget(work: () => Promise<void>): Promise<void> {
        const job = (this.targetQueue ?? Promise.resolve()).then(work);
        this.targetQueue = job.catch(() => {});
        return job;
    }

    followTarget(): Promise<void> {
        return this.queueTarget(() => this.refreshTarget());
    }

    /** The dial shows what the house is heated to: the Away temperature while away, an expensive day's
     *  lower one, the home's again after, in Homey alone (the heat pump's own copy steers nothing, `ownsTarget`). */
    private async refreshTarget() {
        if (this.role !== 'heating' || !this.hasCapability('target_temperature')) return;
        const kept = this.getStoreValue(HOME_TARGET_STORE), shown = this.getCapabilityValue('target_temperature');
        try {
            if (!this.autopilotAway() && this.getStoreValue(WARMED_STORE) != null) await this.unsetStoreValue(WARMED_STORE);
            const target = this.dialTarget();
            if (target !== undefined) {
                if (typeof kept !== 'number') {
                    if (typeof shown !== 'number') return;
                    await this.setStoreValue(HOME_TARGET_STORE, shown);
                }
                if (shown !== target) await this.setCapabilityValue('target_temperature', target);
            } else if (typeof kept === 'number') {
                await this.setCapabilityValue('target_temperature', kept);
                await this.unsetStoreValue(HOME_TARGET_STORE);
            }
        } catch (error) {
            this.error('Showing the target temperature failed:', error);
        }
    }

    private async setAwayFromDial(celsius: number) {
        const {min, max} = extraCapabilityOptions(this.role, AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY) as {min: number; max: number};
        if (!(celsius >= min && celsius <= max))
            throw new Error(this.homey.__('autopilot.heating.away_range', {min: this.celsius(min), max: this.celsius(max)}));
        await this.setAwayTemperature(celsius);
    }

    private minSupplyBusy = false;
    private minSupplyAfter = 0;

    /** Keep the heat pump's minimum supply temperature out of Away's way (min-supply.ts), from each
     *  poll. Not for a minute after a write: a poll under way still holds the value before it. */
    private syncMinSupply(poll: PumpObservation) {
        const name = this.role === 'heating' ? this.profile.autopilotFeed?.minSupply : undefined;
        const raw = name ? poll.raw(name) : undefined;
        if (!name || raw === undefined || this.minSupplyBusy || this.removing || Date.now() < this.minSupplyAfter) return;
        const current = toNumericValue(this.register(name), raw);
        if (typeof current !== 'number' || !Number.isFinite(current)) return;
        // Not whether the feed runs: it starts after the first poll, and a restart changes nothing.
        const away = this.awayOnDial() ? this.awayTemperature() : undefined;
        this.stepMinSupply(name, current, away).catch((error) => this.error('Minimum supply temperature: failed, trying again:', error));
    }

    private async stepMinSupply(name: string, current: number, away: number | undefined) {
        this.minSupplyBusy = true;
        try {
            const before = readMinSupply(this.getStoreValue(MIN_SUPPLY_STORE));
            const {record, write} = minSupplyStep(current, away, before);
            if (!isDeepStrictEqual(record, before))
                await (record ? this.setStoreValue(MIN_SUPPLY_STORE, record) : this.unsetStoreValue(MIN_SUPPLY_STORE));
            if (record?.yielded && !before?.yielded)
                this.log(`Minimum supply temperature changed to ${current} °C while Away: left as it is.`);
            if (write === undefined) return;
            this.minSupplyAfter = Date.now() + 600_000; // a refused write waits longer
            this.log(`Minimum supply temperature ${current} -> ${write} °C (${away === undefined ? 'Away is over' : 'Away'}).`);
            await this.writeRegister(this.register(name), write, 'autopilot');
            this.minSupplyAfter = Date.now() + 60_000;
        } finally {
            this.minSupplyBusy = false;
        }
    }

    /** The device is being removed: the owner's minimum goes back while the connection is up. */
    private async restoreMinSupply() {
        const name = this.profile.autopilotFeed?.minSupply;
        if (this.role !== 'heating' || !name || !readMinSupply(this.getStoreValue(MIN_SUPPLY_STORE))) return;
        const current = Number(await this.readNamed(name) ?? NaN);
        if (Number.isFinite(current)) await this.stepMinSupply(name, current, undefined).catch(this.error);
    }

    /** Defaults for Autopilot's own controls when they first appear. */
    private async initAutopilotControls() {
        const init = async (name: string, value: any) => {
            if (this.hasCapability(name) && this.getCapabilityValue(name) === null)
                await this.setCapabilityValue(name, value).catch(this.error);
        };
        await init(AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY, AWAY_DEFAULT_C);
    }

    // A register's value from this poll, decoded the same way capabilities are.
    async setWarning(message?: string | null) {
        this.ownWarning = message || undefined;
        return this.showWarning();
    }

    /** Lost access comes before the device's own warning, which is often its effect and returns after it. */
    private async showWarning() {
        this.warningText = this.accessWarning ?? this.ownWarning;
        // Never super.unsetWarning(): Homey's calls this.setWarning(null), which is ours and would come back here.
        return super.setWarning(this.warningText ?? null);
    }

    private accessTimer?: any;
    private ownWarning?: string;
    accessWarning?: string;

    /** What this device reads from other devices that the owner keeps from the app, the most important
     *  first. What Homey gives no answer on stays as it was. */
    private async lostAccess(before: Access[]): Promise<Access[]> {
        const runs = autopilotRuns(this.smartMode()), heating = this.role === 'heating';
        const indoor = heating ? this.getStoreValue('indoorSensors') as IndoorConfig | null : null;
        const outdoor = heating && runs ? this.homey.settings.get(OUTDOOR_SENSOR_SETTING) as LogSource | null : null;
        // One device tells about the meter: Heating where Autopilot runs it.
        const meter = runs && (heating || !autopilotRuns(this.smartModeOf('heating')));
        const refused: Record<Access, boolean | undefined> = {
            indoor: indoor && managesIndoor(indoor) ? await anyRefused(this.homey, indoor.sensors.map((ref) => ref.deviceId)) : false,
            outdoor: outdoor?.deviceId ? await anyRefused(this.homey, [outdoor.deviceId]) : false,
            meter: meter ? this.surplusService?.refused : false,
        };
        return ACCESS.filter((kind) => refused[kind] ?? before.includes(kind));
    }

    private async checkAccess() {
        // Kept over restarts: changing App Permissions restarts the app, and analytics tells each loss once.
        const stored = this.getStoreValue(ACCESS_STORE), before: Access[] = Array.isArray(stored) ? stored : [];
        const lost = await this.lostAccess(before);
        const gone = lost.filter((kind) => !before.includes(kind)), back = before.filter((kind) => !lost.includes(kind));
        if (gone.length || back.length) {
            await (lost.length ? this.setStoreValue(ACCESS_STORE, lost) : this.unsetStoreValue(ACCESS_STORE));
            for (const kind of gone) track('Lost Device Access', {role: this.role, access_to: kind});
            for (const kind of back) track('Restored Device Access', {role: this.role, access_to: kind});
            this.log(lost.length ? `No access to: ${lost.join(', ')}.` : 'Access to other devices is back.');
        }
        const text = lost.length ? this.homey.__(`access.${lost[0]}`) : undefined;
        if (text === this.accessWarning && !back.length) return;
        this.accessWarning = text;
        await this.showWarning();
    }

    private watchAccess(check = 0) {
        if (this.role !== 'heating' && this.role !== 'hotwater') return;
        this.accessTimer = this.homey.setTimeout(() => {
            this.accessTimer = undefined;
            if (this.shuttingDown || this.removing) return;
            this.checkAccess().catch((error) => this.log('Could not check access to other devices:', error?.message ?? error));
            this.watchAccess(Math.min(check + 1, ACCESS_CHECKS_MS.length - 1));
        }, ACCESS_CHECKS_MS[check]);
    }

    /** The indoor sensor warning, remembered in the store: Homey keeps a device warning across a
     *  restart, so the first good read after one must still know to clear it. */
    private async setIndoorWarning(message: string) {
        await this.setStoreValue(INDOOR_WARNING_STORE, true).catch(this.error);
        await this.setWarning(message).catch(this.error);
    }

    private async clearIndoorWarning() {
        if (!this.getStoreValue(INDOOR_WARNING_STORE)) return;
        await this.unsetStoreValue(INDOOR_WARNING_STORE).catch(this.error);
        await this.unsetWarning().catch(this.error);
    }

    async unsetWarning() {
        this.ownWarning = undefined;
        return this.showWarning();
    }

    /** 1.9.0 could not clear a warning, yet forgot it had set one, and Homey keeps warnings over restarts.
     *  Cleared once. A warning still noted in the store is real, and is cleared when its cause ends. */
    private async clearLeftWarning() {
        if (this.getStoreValue(LEFT_WARNING_STORE)) return;
        const noted = this.getStoreValue(INDOOR_WARNING_STORE) || this.getStoreValue(FEED_WARNING_STORE) || this.getStoreValue(ACCESS_STORE)?.length;
        if (!noted) await this.unsetWarning();
        await this.setStoreValue(LEFT_WARNING_STORE, true);
    }

    async setUnavailable(message?: string | null) {
        this.unavailableText = message || undefined;
        this.unavailableSince ??= Date.now();
        return super.setUnavailable(message);
    }

    async setAvailable() {
        this.unavailableText = undefined;
        this.connectionProblem = undefined;
        this.unavailableSince = undefined;
        return super.setAvailable();
    }

    /** The heating mode Autopilot plans in, set in Heating setup and kept in the store. */
    heatingRange(): string {
        return storedRange(this.getStoreValue(RANGE_STORE));
    }

    /** The limits heating Autopilot plans with: Save most while Away, else the comfort range's. */
    heatingLimits(home = false) {
        if (this.autopilotAway() && !home) return AWAY_LIMITS;
        return profileLimits(this.heatingRange());
    }

    private _ownership?: HotwaterOwnership;
    private get ownership() {
        const device = this;
        return this._ownership ??= new HotwaterOwnership(device, {
            get removing() { return device.removing; },
            get shuttingDown() { return device.shuttingDown; },
            register: name => device.register(name),
            registerTitle: register => device.registerTitle(register),
            readNamed: name => device.readNamed(name),
            readSwitch: name => device.readSwitch(name),
            lacks: name => device.lacks(name),
        });
    }

    private _curveControl?: HeatingCurveControl;
    get curveControl() {
        const device = this;
        return this._curveControl ??= new HeatingCurveControl(device, {
            get autopilot() { return device.autopilot; },
            get heatingFeed() { return device.heatingFeed; },
            get heatingMode() { return device.heatingMode; },
            readNamed: name => device.readNamed(name),
            autopilotAway: () => device.autopilotAway(),
            showAdviceWarning: message => {
                device.adviceWarning = message;
                return device.showAdviceWarning();
            },
        });
    }

    private _savingsHistory?: SavingsHistory;
    get savingsHistory() {
        const device = this;
        return this._savingsHistory ??= new SavingsHistory(device, {
            get autopilot() { return device.autopilot; },
            factoryRun: () => device.ownership.factoryRun(),
            get hotwaterAutopilot() { return device.hotwaterAutopilot; },
            refreshed: () => device.reportResults(),
        });
    }

    get hadPrices() { return this.savingsHistory.hadPrices; }
    heatCurveStatus() { return this.curveControl.heatCurveStatus(); }
    async setCurveChoice(value: unknown) {
        const from = this.curveControl.heatCurveStore().choice ?? 'none';
        const applied = await this.curveControl.setCurveChoice(value);
        this.trackSetting('heat_curve', String(value), from);
        return applied;
    }
    curveChoicePreview(value: unknown) { return this.curveControl.curveChoicePreview(value); }
    undoCurveAdjust() { return this.curveControl.undoCurveAdjust(); }
    async setLegionella(raw: unknown) {
        const from = this.ownership.legionellaStatus().legionella;
        await this.ownership.setLegionella(raw);
        // Only that it changed is told: the temperature and the days are setpoints.
        if (!isDeepStrictEqual(from, this.ownership.legionellaStatus().legionella)) this.trackSetting('legionella');
    }
}
