import type {NibePumpDevice} from '../device';
import {LEGIONELLA_STATE_KEY} from './hotwater-controller';
import {DEMAND_SMALL, MAX_FAILURES, OwnerHotwater, RestoreKey, SMALL_STOP_C, TakeoverRecord, TakeoverWrite, gaveUp, holdsCharging, needsLargeStop, noteFailure, noteRestored, noteTaken, noteWrite, readTakeover, restorePlan, retryDelayMs, same, startIsLow, takeoverPlan} from './hotwater-takeover';
import {LEGIONELLA_WHEN_PERIODIC_OFF, LegionellaState, readSetting as readLegionella, readState as readLegionellaState, validSetting as validLegionella} from './legionella';
import {Register} from '../registers';
import {TAKEOVER_STORE} from './device-keys';
import {FactoryRun, factoryRun} from './hotwater-without';

/** The legionella temperature chosen in setup (autopilot/legionella.ts). */
const LEGIONELLA_STORE = 'autopilotLegionella';
/** The demand mode hot water savings are compared with, when it is not the owner's own (0 Small, 1 Medium, 2 Large). No screen sets it. */
const SAVINGS_MODE_SETTING = 'savingsHotwaterMode';
interface HotwaterOwnershipHooks {
    readonly removing: boolean;
    readonly shuttingDown: boolean;
    register(name: string): Register;
    registerTitle(register: Register): string;
    readNamed(name: string): Promise<unknown>;
    /** A switch, on when the pump lacks it; undefined when the read failed. */
    readSwitch(name: string): Promise<boolean | undefined>;
    /** The pump says it has no such setting. */
    lacks(name: string): Promise<boolean>;
}

export class HotwaterOwnership {
    constructor(
        private readonly device: Pick<NibePumpDevice,
            'profile' | 'log' | 'writeRegister' | 'error' |
            'homey' | 'setWarning' | 'getStoreValue' | 'autopilotMode' |
            'setStoreValue' | 'unsetStoreValue'>,
        private readonly hooks: HotwaterOwnershipHooks,
    ) {}


    /** The pump's hot water settings Autopilot takes over, read now; missing where one did not answer. */
    private async readOwnerHotwater(): Promise<OwnerHotwater> {
        const spec = this.device.profile.autopilotHotwater, t = spec?.takeover;
        if (!spec || !t) return {};
        return {demandMode: await this.readTakenValue('demandMode'), startSmallC: await this.readTakenValue('startSmallC'), stopSmallC: await this.readTakenValue('stopSmallC'),
            periodic: await this.readTakenValue('periodic') as boolean | undefined, largeStopC: await this.readTakenValue('largeStopC') as number | undefined,
            largeStartC: spec.largeStart ? await this.readTakenValue('largeStartC') as number | undefined : undefined,
            intervalDays: await this.readNumber(t.interval), periodicStopC: await this.readNumber(t.periodicStop)};
    }

    private async readNumber(name: string): Promise<number | undefined> {
        // A picker (demand mode) reads back as its id in text: "0".
        const v = await this.hooks.readNamed(name);
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
    }

    private takenRegister(key: RestoreKey): string {
        const spec = this.device.profile.autopilotHotwater!, t = spec.takeover!;
        return key === 'demandMode' ? spec.demandMode : key === 'startSmallC' ? t.startSmall : key === 'stopSmallC' ? spec.stops[DEMAND_SMALL] : key === 'periodic' ? t.periodic
            : key === 'largeStartC' ? spec.largeStart! : spec.largeStop;
    }

    async readTakenValue(key: RestoreKey): Promise<any> {
        const name = this.takenRegister(key);
        if (key !== 'periodic') return this.readNumber(name);
        const v = await this.hooks.readNamed(name);
        return typeof v === 'boolean' ? v : undefined;
    }

    /** Writes one setting and reads it back: what the pump holds afterwards, whether or not the
     *  write itself reported a problem (a clamped value fails writeRegister's check, yet it is
     *  what the pump now holds). Undefined when it does not read. */
    private async writeTaken(w: TakeoverWrite, allowed: () => boolean = () => true): Promise<number | boolean | undefined> {
        const name = this.takenRegister(w.key);
        this.device.log(`Autopilot hot water: writing ${name} = ${w.value}`);
        await this.device.writeRegister(this.hooks.register(name), w.key === 'demandMode' ? String(w.value) : w.value, 'autopilot', allowed)
            .catch((error) => this.device.error(`Autopilot hot water: writing ${name} failed:`, error?.message ?? error));
        return this.readTakenValue(w.key);
    }

    /** Live Autopilot holds the pump's own charging and periodic boost; anything else gives them
     *  back. One at a time; whatever is left undone is tried again after a back-off. */
    syncHotwaterTakeover(currentPlan?: () => boolean): Promise<void> {
        return this.queueTakeover(() => this.applyTakeover(currentPlan));
    }

    queueTakeover(work: () => Promise<void>): Promise<void> {
        const run = this.takeoverQueue.then(work);
        this.takeoverQueue = run.catch(() => undefined);
        return run;
    }

    /** Something is left undone: again in 5 min, 30 min, 2 h, then every 6 h. */
    private retryTakeover(why: string) {
        if (this.takeoverWaiting !== why) this.device.log(`Autopilot hot water: the heat pump's own charging not ${why}; trying again later.`);
        this.takeoverWaiting = why;
        if (this.hooks.removing || this.hooks.shuttingDown) return;
        const ms = retryDelayMs(this.takeoverAttempts++);
        this.takeoverTimer = this.device.homey.setTimeout(() => {
            this.takeoverTimer = undefined;
            this.syncHotwaterTakeover().catch(this.device.error);
        }, ms);
    }

    private takeoverDone() {
        this.takeoverWaiting = undefined;
        this.takeoverAttempts = 0;
    }

    /** Settings Autopilot stopped writing after MAX_FAILURES tries, said once on the device by name. */
    private async warnGaveUp(saved: TakeoverRecord, key: string) {
        const keys = (Object.keys(saved.failures ?? {}) as RestoreKey[]).filter((k) => gaveUp(saved, k));
        if (!keys.length) return;
        const names = keys.map((k) => this.hooks.registerTitle(this.hooks.register(this.takenRegister(k)))).join(', ');
        this.device.error(`Autopilot hot water: stopped writing ${names} after ${MAX_FAILURES} failed tries.`);
        await this.device.setWarning(this.device.homey.__(key, {setting: names})).catch(this.device.error);
    }

    /** A store operation may have taken long enough for the pump or its owner to intervene. */
    async canTakeOver(requireIdle = true) {
        const spec = this.device.profile.autopilotHotwater!;
        const spa = await Promise.all(spec.spa.map((name) => this.hooks.readSwitch(name)));
        const wait = !spa.includes(false) ? 'Smart price adaption is on or unread'
            : await this.hooks.readSwitch(spec.allowed) !== true ? 'hot water is off or unread'
            : requireIdle && await this.hooks.readNamed(spec.more) !== false ? 'More hot water is on or unread'
            : await this.readNumber(spec.tank.top) === undefined || (spec.tank.charge && await this.readNumber(spec.tank.charge) === undefined)
                ? 'no tank temperature' : undefined;
        if (wait && wait !== this.waitLogged) this.device.log(`Autopilot hot water: not in control: ${wait}.`);
        this.waitLogged = wait;
        return !wait;
    }

    private async applyTakeover(currentPlan?: () => boolean) {
        if (this.takeoverTimer) this.device.homey.clearTimeout(this.takeoverTimer);
        this.takeoverTimer = undefined;
        const spec = this.device.profile.autopilotHotwater;
        if (!spec?.takeover) return;
        const rawOwner = this.device.getStoreValue(TAKEOVER_STORE);
        let saved = readTakeover(rawOwner);
        if (rawOwner != null && !saved) throw new Error('Hot water owner settings unreadable. Leaving pump settings unchanged.');
        if (this.hooks.shuttingDown) return;
        if (this.hooks.removing) return saved ? this.restoreOnDelete(saved) : undefined;
        const live = this.device.autopilotMode() === 'live';
        if (!live && !saved) return this.takeoverDone();
        if (live && !saved?.restoring) {
            // A retry or a stale planner instance cannot initiate a new handover. Read the
            // actual pump here, inside the queue, before saving or changing owner settings.
            const acquiring = !holdsCharging(saved);
            const current = () => !this.hooks.shuttingDown && !this.hooks.removing && this.device.autopilotMode() === 'live' && (currentPlan ? currentPlan() : !acquiring);
            if (!current()) return;
            const owner = await this.readOwnerHotwater();
            // A model without periodic hot water over Modbus (S330/S332): nothing of the owner's to keep or turn off.
            if (owner.periodic === undefined && !saved?.owner.periodic && await this.hooks.lacks(spec.takeover.periodic)) owner.periodic = false;
            if (!holdsCharging(saved)) {
                if (owner.demandMode === undefined || ![0, 1, 2].includes(owner.demandMode)
                    || owner.largeStopC === undefined || (spec.largeStart && owner.largeStartC === undefined)
                    || owner.periodic === undefined || owner.startSmallC === undefined || owner.stopSmallC === undefined
                    || (owner.periodic && (owner.intervalDays === undefined || owner.periodicStopC === undefined))) return;
                if (!await this.canTakeOver() || !current()) return;
            }
            if (saved?.pendingBoost !== undefined) {
                if (owner.periodic === undefined) return this.retryTakeover('taken over (no reading)');
                saved = noteWrite(saved, 'periodic', owner.periodic);
                await this.device.setStoreValue(TAKEOVER_STORE, saved);
            }
            const plan = takeoverPlan(owner, saved, Date.now());
            if ('skip' in plan) return this.retryTakeover(plan.skip === 'unread' ? 'taken over (no reading)' : 'taken over (Smart control)');
            // The owner's values are kept before anything is written, so a cut-short takeover still restores.
            saved = plan.save ?? saved!;
            // Persist the interval first. A restart can then never find a new owner
            // snapshot without its schedule. Repair missing state from older builds too.
            const state = readLegionellaState(this.device.getStoreValue(LEGIONELLA_STATE_KEY));
            if (plan.save || !state) {
                const next: LegionellaState = state ? {...state} : {since: saved.at};
                delete next.fallbackAt;
                await this.device.setStoreValue(LEGIONELLA_STATE_KEY, next);
            }
            if (plan.save) {
                await this.device.setStoreValue(TAKEOVER_STORE, saved);
                this.device.log('Autopilot hot water saved the original settings before taking control.');
            }
            for (const c of plan.confirmed) saved = noteTaken(saved, c.key, c.value);
            if (plan.confirmed.length) await this.device.setStoreValue(TAKEOVER_STORE, saved);
            for (const w of plan.writes) {
                if (!current()) return;
                if (w.key === 'periodic' && !holdsCharging(saved)) break;
                if (w.key === 'stopSmallC' && !startIsLow(saved)) continue;
                const prior: TakeoverRecord = saved;
                saved = {...prior, pending: w.key};
                await this.device.setStoreValue(TAKEOVER_STORE, saved);
                const demand = await this.readTakenValue('demandMode');
                const start = await this.readTakenValue('startSmallC');
                if (!same(demand, saved.wrote.demandMode ?? saved.owner.demandMode)
                    || !same(start, saved.wrote.startSmallC ?? saved.owner.startSmallC)
                    || (w.key === 'periodic' && await this.readTakenValue('periodic') !== saved.owner.periodic)
                    || !await this.canTakeOver() || !current()) {
                    await this.device.setStoreValue(TAKEOVER_STORE, prior);
                    return;
                }
                saved = noteTaken(saved, w.key, await this.writeTaken(w, current));
                await this.device.setStoreValue(TAKEOVER_STORE, saved);
                if (saved.wrote[w.key] === undefined) break;
            }
            const left = plan.writes.filter((w) => saved!.wrote[w.key] === undefined && (w.key !== 'periodic' || holdsCharging(saved))
                && (w.key !== 'stopSmallC' || startIsLow(saved!)));
            if (!left.length) return this.takeoverDone();
            await this.warnGaveUp(saved!, 'autopilot.hotwater_takeover.gave_up');
            if (left.every((w) => gaveUp(saved, w.key))) return this.takeoverDone();
            // Only what was tried: a setting after a given-up one has not been, and its warning stays.
            const tried = left.filter((w) => saved!.failures?.[w.key] && !gaveUp(saved, w.key));
            if (tried.length) await this.device.setWarning(this.device.homey.__('autopilot.hotwater_takeover.write_failed',
                {settings: tried.map((w) => this.hooks.registerTitle(this.hooks.register(this.takenRegister(w.key)))).join(', ')})).catch(this.device.error);
            return this.retryTakeover('taken over (write failed)');
        }
        // A missing acknowledgement on the last acquisition attempt must never
        // exhaust the attempts available to return that setting to its owner.
        if (!saved!.restoring) {
            saved = {...saved!, restoring: holdsCharging(saved) ? 'includingLarge' : 'taken', failures: {}};
            await this.device.setStoreValue(TAKEOVER_STORE, saved);
        }
        // Determine outstanding work independently of the retry budget. Otherwise a final
        // refused write looks like a successful restore and loses the owner's originals.
        const plan = restorePlan(await this.readOwnerHotwater(), {...saved!, failures: undefined});
        const largeUnread = plan.unread.includes('largeStopC') || plan.unread.includes('largeStartC');
        const failed: TakeoverWrite[] = [];
        for (const w of plan.writes) {
            // 56 back to Large, and the Large start, only once Large's own stop is back.
            const large = (f: TakeoverWrite) => f.key === 'largeStopC' || f.key === 'largeStartC';
            if (needsLargeStop(w) && (largeUnread || failed.some(large))) continue;
            // Small's start only once its stop is back, or given up: the pump would clamp it, attempt after attempt.
            if (w.key === 'startSmallC' && (plan.unread.includes('stopSmallC')
                || failed.some((f) => f.key === 'stopSmallC' && !gaveUp(saved, f.key)))) continue;
            if (gaveUp(saved, w.key)) {
                failed.push(w);
                continue;
            }
            const back = await this.writeTaken(w);
            if (same(back, w.value)) saved = noteRestored(saved!, w.key);
            else {
                // A temperature clamped during restore is still our last write.
                // Keep it eligible for retry unless the owner changes it later.
                if ((w.key === 'startSmallC' || w.key === 'stopSmallC') && typeof back === 'number') saved = noteWrite(saved!, w.key, back);
                saved = noteFailure(saved!, w.key);
                failed.push(w);
            }
            await this.device.setStoreValue(TAKEOVER_STORE, saved);
        }
        await this.warnGaveUp(saved!, 'autopilot.hotwater_takeover.gave_up');
        if (plan.unread.length) return this.retryTakeover('given back (no reading)');
        if (failed.length) {
            if (failed.every((w) => gaveUp(saved, w.key))) return this.takeoverDone();
            await this.device.setWarning(this.device.homey.__('autopilot.hotwater_takeover.restore_failed',
                {settings: failed.map((w) => this.hooks.registerTitle(this.hooks.register(this.takenRegister(w.key)))).join(', ')})).catch(this.device.error);
            return this.retryTakeover('given back (write failed)');
        }
        // Kept: the interval carries on if Autopilot goes live again. The safety net ends with the restore.
        const state = readLegionellaState(this.device.getStoreValue(LEGIONELLA_STATE_KEY));
        if (state?.fallbackAt !== undefined) {
            const next = {...state};
            delete next.fallbackAt;
            await this.device.setStoreValue(LEGIONELLA_STATE_KEY, next);
        }
        await this.device.unsetStoreValue(TAKEOVER_STORE);
        this.takeoverDone();
        this.device.log(`Autopilot hot water gave the heat pump its own charging back: ${plan.writes.length
            ? plan.writes.map((w) => `${w.key} = ${w.value}`).join(', ') : 'nothing to put back'}.`);
    }

    /** Last chance to restore. Keep manual edits and name unread or blocked
     *  settings on the timeline, since a deleted device cannot retry. */
    private async restoreOnDelete(saved: TakeoverRecord) {
        const plan = restorePlan(await this.readOwnerHotwater(), {...saved, failures: undefined});
        const failed: string[] = [];
        const report = (key: RestoreKey) => failed.push(
            `${this.hooks.registerTitle(this.hooks.register(this.takenRegister(key)))} = ${saved.owner[key]}`);
        for (const key of plan.unread) report(key);
        let blocked = plan.unread.includes('largeStopC') || plan.unread.includes('largeStartC');
        for (const w of plan.writes) {
            if (blocked && needsLargeStop(w)) {
                report(w.key);
                continue;
            }
            const back = await this.writeTaken(w).catch(() => undefined);
            if (!same(back, w.value)) {
                report(w.key);
                if (w.key === 'largeStopC' || w.key === 'largeStartC') blocked = true;
            }
        }
        if (!failed.length) return this.device.log('Autopilot hot water: the device was deleted; the heat pump has its own hot water settings back.');
        this.device.error(`AUTOPILOT HOT WATER: the device was deleted but these settings could not be put back on the heat pump: ${failed.join(', ')}`);
        await this.device.homey.notifications?.createNotification({excerpt: this.device.homey.__('autopilot.hotwater_takeover.deleted_failed',
            {settings: failed.join(', ')})}).catch(this.device.error);
    }

    /** The legionella run's temperature and interval while live Autopilot holds the periodic
     *  boost, and the pump's own boost temperature (61) for ending the safety net. */
    legionellaRun(): {targetC: number; intervalDays: number; pumpC?: number} | undefined {
        if (this.device.autopilotMode() !== 'live') return undefined;
        const saved = readTakeover(this.device.getStoreValue(TAKEOVER_STORE));
        if (!saved || !holdsCharging(saved)) return undefined;
        // A refused periodic handover leaves the native scheduler in charge.
        if (saved.owner.periodic && saved.wrote.periodic === undefined) return undefined;
        // An owner who had the periodic boost off: LEGIONELLA_WHEN_PERIODIC_OFF decides.
        if (!LEGIONELLA_WHEN_PERIODIC_OFF && saved.owner.periodic === false) return undefined;
        const setting = readLegionella(this.device.getStoreValue(LEGIONELLA_STORE));
        return {targetC: setting.c, intervalDays: setting.days, pumpC: saved.owner.periodicStopC};
    }

    /** The legionella safety net: the pump's own periodic boost on, or off again once a charge got
     *  there (only if it is still on as Autopilot left it). Recorded as what the pump confirmed, so
     *  stopping Autopilot puts the owner's value back. Throws when the pump does not take it. False: the
     *  pump has no such setting over Modbus, so its own periodic hot water is as the owner set it. */
    async setPeriodicBoost(on: boolean): Promise<boolean> {
        if (await this.periodicMissing()) return false;
        await this.queueTakeover(() => this.applyPeriodicBoost(on));
        return true;
    }

    /** The pump says it has no periodic hot water setting over Modbus. */
    private async periodicMissing(): Promise<boolean> {
        const name = this.device.profile.autopilotHotwater?.takeover?.periodic;
        return !!name && this.hooks.lacks(name);
    }

    private async applyPeriodicBoost(on: boolean) {
        const saved = readTakeover(this.device.getStoreValue(TAKEOVER_STORE));
        if (!saved || !this.legionellaRun() || this.hooks.removing) throw new Error('Hot water control released');
        const now = await this.readTakenValue('periodic');
        if (now === undefined || !this.legionellaRun() || this.hooks.removing) throw new Error('Cannot verify periodic hot water');
        if (now === on || (!on && saved.wrote.periodic !== true)) return;
        await this.device.setStoreValue(TAKEOVER_STORE, {...saved, pendingBoost: on});
        if (!this.legionellaRun() || this.hooks.removing) {
            await this.device.setStoreValue(TAKEOVER_STORE, saved);
            throw new Error('Hot water control released');
        }
        const back = await this.writeTaken({key: 'periodic', value: on});
        if (back !== undefined) await this.device.setStoreValue(TAKEOVER_STORE, noteWrite(saved, 'periodic', back));
        if (back !== on) throw new Error(`Couldn't set "${this.hooks.registerTitle(this.hooks.register(this.takenRegister('periodic')))}"`);
    }

    /** Setup's check of what keeps the pump from heating hot water by itself: Small's start and stop now, the
     *  owner's own while Autopilot holds them, and whether they are as low as Autopilot sets them. */
    async smallStatus() {
        if (!this.device.profile.autopilotHotwater?.takeover) return {};
        const saved = readTakeover(this.device.getStoreValue(TAKEOVER_STORE));
        const startC = await this.readTakenValue('startSmallC'), stopC = await this.readTakenValue('stopSmallC');
        const own = holdsCharging(saved) ? {startC: saved!.owner.startSmallC, stopC: saved!.owner.stopSmallC ?? null} : null;
        return {periodicStays: await this.periodicMissing(), small: {startC: startC ?? null, stopC: stopC ?? null, own,
            low: startC === undefined || stopC === undefined ? null : startC < SMALL_STOP_C && stopC < SMALL_STOP_C + 0.05}};
    }

    /** What hot water savings are compared with: NIBE's factory start and stop for the demand mode the owner had when
     *  Autopilot took over, or for the one an app setting names (SAVINGS_MODE_SETTING). */
    async factoryRun(): Promise<FactoryRun> {
        const chosen = this.device.homey.settings.get(SAVINGS_MODE_SETTING);
        const owner = readTakeover(this.device.getStoreValue(TAKEOVER_STORE))?.owner;
        return factoryRun(typeof chosen === 'number' ? chosen : owner?.demandMode ?? await this.readTakenValue('demandMode'));
    }

    /** Setup's legionella step: the temperature and the days between on average. */
    async setLegionella(raw: any) {
        const setting = validLegionella(raw);
        if (!setting) throw new Error(this.device.homey.__('pair.setup.smart.hw_legionella_invalid'));
        await this.device.setStoreValue(LEGIONELLA_STORE, setting);
        this.device.log(`Autopilot hot water legionella: ${setting.c} °C, every ${setting.days} days`);
    }

    /** What the legionella step shows: the owner's choice, or null before one is made. */
    legionellaStatus() {
        const stored = this.device.getStoreValue(LEGIONELLA_STORE);
        return {legionella: stored == null ? null : readLegionella(stored)};
    }
    private takeoverWaiting?: string;
    /** Why the pump could not be taken over, as last logged. */
    private waitLogged?: string;
    /** Tries in a row that left something undone, for the back-off. */
    private takeoverAttempts = 0;
    takeoverTimer?: any;

    private takeoverQueue: Promise<void> = Promise.resolve();
}
