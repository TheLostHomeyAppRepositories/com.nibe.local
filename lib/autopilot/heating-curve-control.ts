import type {NibePumpDevice} from '../device';
import {AutopilotCollector} from './collector';
import {HeatingFeed, LiveMode} from './live';
import {readBaseOffset, shiftBaseOffset} from './base-offset';
import {Advice, CurveStore, DEFAULT_STEP_K, RECOMMEND_MIN_DAYS, RECOMMEND_WINDOW_DAYS, REPEAT_DAYS, curveVerdict, isNews, noteDay, choiceAppliesStart, readCurveStore, startCurve, startFineTune, startRecommendation, trimShiftFor} from './curve-advice';
import {readSettle, settleDone} from './settling';
import {dayNumber} from '../hotwater';
import {BASE_OFFSET_STORE, SETTLE_STORE} from './device-keys';
import {track} from '../analytics';
import {curveChange} from './analytics';

/** Heat curve advice (autopilot/curve-advice.ts): the owner's choice, daily samples, the last change. */
const CURVE_STORE = 'autopilotHeatCurve';

/** Autopilot heating has started live on this device: a later Verify leaves the curve and base offset alone. */
const HEATING_RAN_STORE = 'autopilotHeatingRan';
interface HeatingCurveControlHooks {
    readonly autopilot: AutopilotCollector | null;
    readonly heatingFeed: HeatingFeed | null;
    readonly heatingMode: LiveMode;
    readNamed(name: string): Promise<unknown>;
    autopilotAway(): boolean;
    showAdviceWarning(message?: string): Promise<void>;
}

export class HeatingCurveControl {
    constructor(
        private readonly device: Pick<NibePumpDevice,
            'getStoreValue' | 'getCapabilityValue' | 'profile' | 'role' |
            'setStoreValue' | 'error' | 'writeRegister' | 'log' |
            'homey' | 'homeThermostat'>,
        private readonly hooks: HeatingCurveControlHooks,
    ) {}


    // ---- Heat curve advice (autopilot/curve-advice.ts) ----

    heatCurveStore(): CurveStore {
        return readCurveStore(this.device.getStoreValue(CURVE_STORE));
    }

    /** For Heating setup: the owner's choice, the change Autopilot made (for Undo), the advice now,
     *  and the offset that holds the home target (`recommend`: the start recommendation, null
     *  without enough history and during Away), with what it stands on: `readings` in the window
     *  of `days`, `heatLoss` W per °C, `stepK` supply K per offset step (`measured` across
     *  `offsets`, else NIBE's example), `supplyK` the supply change that holds the target, `needed`
     *  the offset for it before the `MAX_STEPS` limit. A fact the model lacks is left out. `wait`:
     *  too little history yet (`days` of the `needed`), else null. */
    heatCurveStatus() {
        const store = this.heatCurveStore();
        const target = this.homeTarget();
        const estimate = this.curveEstimate();
        const rec = store.offset === undefined ? undefined : startRecommendation({...estimate, offset: store.offset});
        const stepK = estimate?.stepK !== undefined && estimate.stepK > 0 ? estimate.stepK : DEFAULT_STEP_K;
        const house = rec ? undefined : this.hooks.autopilot?.houseSummary();
        return {choice: store.choice, offset: store.offset ?? null,
            adjusted: store.adjusted ? {from: store.adjusted.from, to: store.adjusted.to, at: store.adjusted.at} : null,
            advice: store.told && dayNumber(Date.now()) - store.told.day < REPEAT_DAYS ? store.told : null,
            recommend: rec && target !== undefined && estimate ? {from: rec.from, to: rec.to, target,
                days: estimate.windowDays ?? RECOMMEND_WINDOW_DAYS, needed: rec.from + Math.round(rec.supplyK / stepK),
                supplyK: rec.supplyK, stepK, measured: estimate.stepK !== undefined && estimate.stepK > 0,
                ...estimate.offsets?.length ? {offsets: estimate.offsets} : {},
                ...estimate.readings !== undefined ? {readings: estimate.readings} : {},
                ...estimate.heatLoss !== undefined ? {heatLoss: Math.round(estimate.heatLoss)} : {}} : null,
            wait: house && !house.ready && house.days < RECOMMEND_MIN_DAYS && !this.hooks.autopilotAway()
                ? {days: house.days, needed: RECOMMEND_MIN_DAYS} : null};
    }

    /** The house model's estimate of the base offset that holds the home target on the curve as fitted
     *  (collector `curveEstimate`); none during Away, when the thermostat is not the home target. */
    /** The base offset the offset in force needs (curve-advice.ts `startRecommendation`), K: the estimate
     *  for a base offset nothing has learned yet, the same the curve step shows and the start sets. */
    curveBaseOffsetEstimate(): number | undefined {
        const offset = this.heatCurveStore().offset;
        const estimate = this.curveEstimate();
        return offset === undefined || !estimate ? undefined : startRecommendation({...estimate, offset})?.baseOffset;
    }

    /** Whether the base offset has learned on live slots: its estimate is then replaced, never reused. */
    private baseOffsetLearned(): boolean {
        return this.storedBaseOffset()?.ring.some((s) => s.usable) ?? false;
    }

    private curveEstimate() {
        const target = this.homeTarget();
        return this.hooks.autopilotAway() || target === undefined ? undefined : this.hooks.autopilot?.curveEstimate(target);
    }

    /** The owner's normal thermostat (base-offset.ts `homeTarget`): the feed's, else the stored base offset's,
     *  else the home's thermostat temperature. */
    homeTarget(): number | undefined {
        const known = this.hooks.heatingFeed?.homeTarget ?? this.storedBaseOffset()?.homeTarget;
        if (known !== undefined) return known;
        const v = this.device.homeThermostat();
        return Number.isFinite(v) ? v : undefined;
    }

    /** Autopilot heating's first start on this device (Verify, or pairing's): the start
     *  recommendation (curve-advice.ts `startCurve`). Never on a later start, whose base offset is learned,
     *  nor during Away. The base offset is set to the estimate at the offset in force. With "auto" the
     *  offset is written once, as Curve check writes it (dated and kept for Undo, so `REPEAT_DAYS`
     *  and Undo hold), and the base offset handed over to the new curve with the same gain the steps were
     *  counted with. The offset is stored as written first, so the read-back does not move it again.
     *  With "self" the owner is told. Either way it goes to the Timeline and Autopilot Setup shows it. */
    async applyStartCurve() {
        const name = this.device.profile.autopilotFeed?.curveOffset;
        if (this.device.role !== 'heating' || !name || !this.hooks.autopilot) return;
        // Fed live before (the flag, or a base offset that learned on live slots): the base offset is learned.
        if (this.device.getStoreValue(HEATING_RAN_STORE) === true || this.baseOffsetLearned()) return;
        await this.startCurveOnce(name);
        // Only once it went through: a write the pump refused is tried again at the next start.
        await this.device.setStoreValue(HEATING_RAN_STORE, true).catch(this.device.error);
    }

    /** The start recommendation, applied (`applyStartCurve`). `keepBaseOffset`: Autopilot already runs,
     *  so its base offset is learned, not the estimate; only the hand-over to the new curve moves it. */
    private async startCurveOnce(name: string, keepBaseOffset = false): Promise<{from: number; to: number} | undefined> {
        const planned = await this.startCurvePlan(name, this.heatCurveStore().choice);
        if (!planned) return undefined;
        const {plan, store, today} = planned;
        const rec = plan.advice;
        const fmt = (v: number) => (v > 0 ? `+${v}` : String(v));
        const tokens = {from: fmt(rec.from), to: fmt(rec.to)};
        if (plan.write) {
            // Written first: nothing is stored unless the pump took it. Its read-back is left to
            // this write (`curveWriting`). The store follows the pump at once, so a failure moving
            // the base offset below never reads back later as someone else's change, handed over twice.
            this.curveWriting = rec.to;
            try {
                await this.device.writeRegister(this.device.profile.registerByName[name], rec.to);
                const now = Date.now();
                await this.device.setStoreValue(CURVE_STORE, {...this.heatCurveStore(), offset: rec.to, changed: today, wrote: today, moved: {from: rec.from, to: rec.to},
                    told: undefined, adjusted: {day: today, at: now, from: rec.from, to: rec.to}, start: {day: today, from: rec.from, to: rec.to, applied: true}});
                // The estimate, then the hand-over to the new curve: b and the ring move together, once.
                if (!keepBaseOffset) await this.setBaseOffset(plan.baseOffset);
                await this.handOverBaseOffset(plan.handOver);
            } finally {
                this.curveWriting = undefined;
            }
            track('Changed Heat Curve', {changed_by: 'autopilot', curve_reason: 'start', ...curveChange(rec.from, rec.to)});
            this.device.log(`Heat curve at start: offset ${rec.from} -> ${rec.to} (base offset ${rec.baseOffset.toFixed(2)} K, ${rec.supplyK.toFixed(1)} K of supply).`);
            await this.device.homey.notifications.createNotification({excerpt: this.device.homey.__('autopilot.heating.curve.adjusted', tokens)}).catch(this.device.error);
            return {from: rec.from, to: rec.to};
        }
        if (!keepBaseOffset) await this.setBaseOffset(plan.baseOffset);
        if (!plan.change || store.choice !== 'self') {
            this.device.log(`Heat curve at start: offset ${rec.from} kept (base offset ${rec.baseOffset.toFixed(2)} K).`);
            return undefined;
        }
        await this.device.setStoreValue(CURVE_STORE, {...this.heatCurveStore(), start: {day: today, from: rec.from, to: rec.to, applied: false}});
        track('Suggested Heat Curve', {curve_reason: 'start', ...curveChange(rec.from, rec.to)});
        this.device.log(`Heat curve at start told: offset ${rec.from} -> ${rec.to} (base offset ${rec.baseOffset.toFixed(2)} K).`);
        await this.device.homey.notifications.createNotification({excerpt: this.device.homey.__('autopilot.heating.curve.advise', tokens)}).catch(this.device.error);
        return undefined;
    }

    /** The start recommendation for `choice` at the offset on the pump (curve-advice.ts
     *  `startCurve`): what `startCurveOnce` does, and what Heating setup's review says Save will do. */
    private async startCurvePlan(name: string, choice: CurveStore['choice']) {
        const raw = await this.hooks.readNamed(name);
        const offset = raw === null || raw === undefined ? NaN : Number(raw);
        if (!Number.isFinite(offset)) return undefined;
        const store = this.heatCurveStore();
        const today = dayNumber(Date.now());
        const plan = startCurve({...this.curveEstimate(), offset, ranBefore: false, choice, away: this.hooks.autopilotAway(), today});
        return plan ? {plan, store, today} : undefined;
    }

    /** Setup's choice: Autopilot changes the offset, or tells the owner to. "Set it for me" while
     *  Autopilot runs live, with no start recommendation in force (`choiceAppliesStart`), applies
     *  one now: the curve step showed it. Thrown to the setup view if
     *  the pump refuses it. */
    async setCurveChoice(value: unknown): Promise<{from: number; to: number} | undefined> {
        if (value !== 'auto' && value !== 'self') throw new Error(`Unknown heat curve choice ${value}`);
        await this.device.setStoreValue(CURVE_STORE, {...this.heatCurveStore(), choice: value});
        const name = this.device.profile.autopilotFeed?.curveOffset;
        if (!name || !choiceAppliesStart(this.heatCurveStore(), value, this.hooks.heatingMode === 'live')) return undefined;
        // A base offset nothing has learned yet is the estimate, set first, then handed over: kept, it
        // would carry an estimate made for another curve (0.9 K at +3,
        // where +3 needs 14.8 K, handed over to −13 K at +7).
        return this.startCurveOnce(name, this.baseOffsetLearned());
    }

    /** What `setCurveChoice(value)` would write now, for Heating setup's review: the same checks,
     *  nothing stored or written. */
    async curveChoicePreview(value: unknown): Promise<{from: number; to: number} | null> {
        if (value !== 'auto' && value !== 'self') throw new Error(`Unknown heat curve choice ${value}`);
        const name = this.device.profile.autopilotFeed?.curveOffset;
        if (!name || !choiceAppliesStart({...this.heatCurveStore(), choice: value}, value, this.hooks.heatingMode === 'live')) return null;
        const planned = await this.startCurvePlan(name, value);
        return planned?.plan.write ? {from: planned.plan.advice.from, to: planned.plan.advice.to} : null;
    }

    /** Hourly, after the house fit: today's sample of the base offset, and the advice once it is steady.
     *  With the owner's "auto", the offset is written once (at most every 30 days); otherwise the
     *  advice goes to the timeline once and, with the setting on, to the device warning. */
    async checkHeatCurve(): Promise<string | undefined> {
        const name = this.device.profile.autopilotFeed?.curveOffset;
        const collector = this.hooks.autopilot;
        if (this.device.role !== 'heating' || !name || !collector || !this.hooks.heatingFeed || this.hooks.heatingMode !== 'live') return undefined;
        // Read the pump first: the store is read after it, so an offset change a poll saved meanwhile
        // (curveOffsetRead) is not overwritten. Nibe's "not available" reads as null, not offset 0.
        const raw = await this.hooks.readNamed(name);
        const offset = raw === null || raw === undefined ? NaN : Number(raw);
        const store = this.heatCurveStore();
        const today = dayNumber(Date.now());
        const facts = collector.curveFacts();
        // A day with Away has no sample, and nothing is written or told while it is on (`noteDay`).
        const away = this.hooks.autopilotAway();
        // b is the base offset for the home target, whatever the thermostat says this hour (a setback).
        const target = this.homeTarget() ?? NaN;
        const noted = noteDay(store, {today, away, baseOffset: this.hooks.heatingFeed.learnedBaseOffset, te: facts.te, target, gap: this.hooks.heatingFeed.baseOffsetGap});
        if (away) {
            await this.device.setStoreValue(CURVE_STORE, {...this.heatCurveStore(), away: noted.away, samples: noted.samples});
            return undefined;
        }
        store.samples = noted.samples;
        const readyDays = facts.readyAt === undefined ? undefined : (Date.now() - facts.readyAt) / 86_400_000;
        // A new curve number is a new curve, like a new offset: only what came after it is read.
        const changed = facts.curveSince === undefined ? store.changed : Math.max(store.changed ?? -Infinity, facts.curveSince);
        const verdict = curveVerdict({today, samples: store.samples, offset: Number.isFinite(offset) ? offset : undefined,
            readyDays, curveGain: facts.curveGain, stepK: facts.stepK, changed, wrote: store.wrote, fineTune: startFineTune(store),
            ...Number.isFinite(target) ? {target} : {}});
        // Getting started's step 3. Autopilot's own offset change can come while settling: the advice
        // reads the base offset, which steadies days before the house reaches the thermostat (settling.ts).
        // What the owner is told (an offset to set) waits for Calibrating, the step that asks.
        const settled = settleDone(readSettle(this.device.getStoreValue(SETTLE_STORE)));
        const advice = verdict && verdict.to !== verdict.from && (settled || store.choice === 'auto') ? verdict : undefined;
        // Getting started's "the curve already fits" (settling.ts): the offset needs no change.
        const fits = verdict === undefined ? store.fits : verdict.to === verdict.from ? today : undefined;
        const fmt = (v: number) => (v > 0 ? `+${v}` : String(v));
        const text = (key: string, a: Advice) => this.device.homey.__(`autopilot.heating.curve.${key}`, {from: fmt(a.from), to: fmt(a.to)});
        let said: string | undefined;
        let warning: string | undefined;
        let failed = false;
        if (advice && store.choice === 'auto') {
            // Written first, stored only once the pump took it: a failed write leaves everything as
            // it was and the next check tries again. The write reads itself back through setValue →
            // curveOffsetRead, which moves the base offset once from the offset as polled (`offset`,
            // advice.from); the store below keeps what that read-back saved. The change is dated
            // here, so the 30-day wait holds even if the read-back never comes.
            this.ownWrite = advice.to;
            try {
                await this.device.writeRegister(this.device.profile.registerByName[name], advice.to);
            } catch (error: any) {
                failed = true;
                this.ownWrite = undefined;
                this.device.log('Heat curve advice: writing the offset failed, trying again at the next check:', error?.message ?? error);
            }
            if (!failed) {
                const now = this.heatCurveStore();
                await this.device.setStoreValue(CURVE_STORE, {...now, offset: now.offset ?? advice.from, changed: today, wrote: today,
                    adjusted: {day: today, at: Date.now(), from: advice.from, to: advice.to}});
                track('Changed Heat Curve', {changed_by: 'autopilot', curve_reason: 'check', ...curveChange(advice.from, advice.to)});
                this.device.log(`Heat curve advice: offset ${advice.from} -> ${advice.to} (base offset ${advice.baseOffset.toFixed(2)} K, `
                    + `${advice.supplyK.toFixed(1)} K of supply).`);
                said = text('adjusted', advice);
            }
        } else if (advice && isNews(advice, store.told, today)) {
            said = text('advise', advice);
            track('Suggested Heat Curve', {curve_reason: 'check', ...curveChange(advice.from, advice.to)});
            this.device.log(`Heat curve advice told: offset ${advice.from} -> ${advice.to}.`);
        }
        let told = store.told;
        if (advice && store.choice !== 'auto') {
            told = {day: told && !isNews(advice, told, today) ? told.day : today, to: advice.to};
            warning = text('warning_offset', advice);
        }
        // Fresh again after the awaits: only the samples and what was told are this job's to save.
        await this.device.setStoreValue(CURVE_STORE, {...this.heatCurveStore(), samples: store.samples, told, fits});
        await this.hooks.showAdviceWarning(warning);
        return said;
    }

    /** The heat curve took over `shift` K of the base offset (base-offset.ts `shiftBaseOffset`): through the feed when
     *  it runs, so its state in memory follows. */
    private async handOverBaseOffset(shift: number) {
        if (!shift) return;
        if (this.hooks.heatingFeed) this.hooks.heatingFeed.shiftBaseOffset(shift);
        else await this.device.setStoreValue(BASE_OFFSET_STORE, shiftBaseOffset(this.storedBaseOffset() ?? {b: 0, ring: []}, shift));
    }

    /** The base offset set outright: through the
     *  feed when it runs, so its state in memory follows. */
    private async setBaseOffset(b: number) {
        if (this.hooks.heatingFeed) this.hooks.heatingFeed.setBaseOffset(b);
        else await this.device.setStoreValue(BASE_OFFSET_STORE, shiftBaseOffset(this.storedBaseOffset() ?? {b: 0, ring: []}, b - (this.storedBaseOffset()?.b ?? 0)));
    }

    /** The heating base offset as stored; none, and the feed starts from the model's estimate. */
    storedBaseOffset() {
        return readBaseOffset(this.device.getStoreValue(BASE_OFFSET_STORE));
    }

    async curveOffsetRead(value: number) {
        if (!Number.isFinite(value) || value === this.curveWriting) return;
        const store = this.heatCurveStore();
        if (store.offset === value) return;
        if (store.offset !== undefined) {
            // Logged before `offsetMoved`, which sets `store.offset` to the new value.
            this.device.log(`Heat curve offset ${store.offset} -> ${value}.`);
            // Autopilot's own write and Undo are told where they are made. Only while Autopilot runs heating:
            // otherwise the curve is the owner's alone.
            if (value !== this.ownWrite && this.hooks.heatingMode === 'live')
                track('Changed Heat Curve', {changed_by: 'other', ...curveChange(store.offset, value)});
            this.ownWrite = undefined;
            this.offsetMoved(store.offset, value, store, this.hooks.autopilot?.curveFacts() ?? {});
        }
        store.offset = value;
        await this.device.setStoreValue(CURVE_STORE, store);
    }

    /** One offset change, counted once: the base offset moves, and advice waits for the new curve. */
    private offsetMoved(from: number, to: number, store: CurveStore, facts: {curveGain?: number; stepK?: number}) {
        if (from === to) return;
        this.handOverBaseOffset(trimShiftFor(to - from, facts.curveGain, facts.stepK)).catch(this.device.error);
        store.offset = to;
        store.changed = dayNumber(Date.now());
        store.moved = {from, to};
        store.told = undefined;
        // A change Autopilot made and someone has since changed again is no longer one to undo:
        // its Undo would write a value nobody chose now.
        if (store.adjusted && store.adjusted.to !== to) store.adjusted = undefined;
    }

    /** Heating setup's Undo: the offset back to what it was before Autopilot changed it, and
     *  from then on only told, never changed. */
    async undoCurveAdjust() {
        const name = this.device.profile.autopilotFeed?.curveOffset;
        const store = this.heatCurveStore();
        if (!name || !store.adjusted) throw new Error(this.device.homey.__('autopilot.heating.curve.nothing_to_undo'));
        // The base offset moves back through setValue → curveOffsetRead, as for any change.
        const {from, to} = store.adjusted;
        this.ownWrite = from;
        await this.device.writeRegister(this.device.profile.registerByName[name], from).catch((error) => { this.ownWrite = undefined; throw error; });
        track('Changed Heat Curve', {changed_by: 'undo', ...curveChange(to, from)});
        await this.device.setStoreValue(CURVE_STORE, {...this.heatCurveStore(), choice: 'self', adjusted: undefined, wrote: dayNumber(Date.now())});
        await this.hooks.showAdviceWarning();
    }
    /** The heat curve offset Autopilot is writing (`applyStartCurve`): its read-back is the
     *  writer's to store, not a change by someone else to move the base offset for. */
    private curveWriting?: number;
    /** The offset the hourly check or Undo is writing: its read-back is not someone else's change. */
    private ownWrite?: number;
}
