import type {Driver, FlowCard} from 'homey';
import type {ModelProfile} from './profile';
import {Dir, Register, enumConditionValue, flowPredicates, isAdjustable} from './registers';
import {HOTWATER_VOLUME_CAPABILITY, roleOf} from './roles';
import {track} from './analytics';
import {failureKind} from './pump-command';

// Homey card IDs, legacy arguments and translations stay at this boundary.
// The device is responsible for resolving and validating the requested setting.
export class PumpFlows {
    private readonly actionSpecs: Record<string, unknown>;
    private readonly conditionSpecs: Record<string, unknown>;

    constructor(private readonly profile: ModelProfile, private readonly homey: Driver['homey'],
                private readonly log: (message: string) => void,
                private readonly regToAutofill: (register: Register) => {id: string; name: string}) {
        this.actionSpecs = Object.fromEntries(profile.compose.actions.map((a: any) => [a.id, a]));
        this.conditionSpecs = Object.fromEntries(profile.compose.conditions.map((c: any) => [c.id, c]));
    }

    // Wraps a Flow card's run listener so every card reports through one place. Applied at the
    // registration sites rather than card by card, so a card added later is instrumented by
    // construction rather than by remembering. A failed run is tracked too (`ok: false`) and then
    // rethrown untouched — an action that fails because the model lacks the register is exactly
    // the signal worth having, and swallowing the error to report it would be worse than useless.
    private tracked(kind: 'action' | 'condition', card: string, register: Register | null,
                    run: (args: any, state: any) => any) {
        const event = kind === 'action' ? 'Ran THEN Card' : 'Checked AND Card';
        // `role` answers "which function was this run on?" — heating, hotwater, cooling, main …
        // Every device this app creates carries an explicit `role` in its data (see
        // deviceTemplate), so this is exact for real devices. It is NOT routed through roleOf()'s
        // `?? "main"` default on a missing device, though: that default is right for the app (a
        // device without a role IS main) but would silently attribute any unreadable device to
        // Main here — inflating the exact number this property exists to measure. A card that
        // somehow arrives without a device reports 'unknown', which is visible in Amplitude.
        const describe = (args: any) => {
            const data = args?.device?.getData?.();
            return {
                card,
                register: register?.name ?? args?.register?.id,
                role: data ? roleOf(data) : 'unknown'
            };
        };
        return async (args: any, state: any) => {
            try {
                const result = await run(args, state);
                track(event, {
                    ...describe(args),
                    ok: true,
                    ...(kind === 'condition' ? {result: result === true} : {})
                });
                return result;
            } catch (error) {
                // The Flow shows the owner why; without this a diagnostic report shows only the request.
                this.log(`Flow: ${card} failed: ${(error as Error)?.message ?? error}`);
                track(event, {...describe(args), ok: false,
                    ...(kind === 'action' ? {failure: failureKind(error)} : {})});
                throw error;
            }
        };
    }

    // `kind` decides whether the run listener is instrumented. Trigger cards go through here too,
    // but their run listener is a *filter* that Homey calls for every Flow listening to the card —
    // tracking there would count Flow subscriptions, not trigger fires. Triggers are instrumented
    // once at the point they actually fire, in device.ts's checkTrigger.
    private registerAutofillFlow(flow: FlowCard, registerFilter: (reg: Register) => boolean,
                                 run: (args: any, state: any) => any,
                                 kind: 'action' | 'condition' | 'trigger' = 'action') {
        return flow
            .registerArgumentAutocompleteListener("register", async (query, args) =>
                (args.device.wantedRegisters() as Register[])
                    .filter(registerFilter)
                    .map(this.regToAutofill)
                    .filter((result: any) => result.name.toLowerCase().includes(query.toLowerCase())))
            .registerRunListener(kind === 'trigger'
                ? async (args, state) => run(args, state)
                : this.tracked(kind, flow.id, null, (args, state) => {
                    if (kind === 'action') {
                        const register = this.profile.registerByName[args.register?.id];
                        if (!register || !registerFilter(register) || register.internal)
                            throw new Error('This register is not available for this action');
                    }
                    return run(args, state);
                }));
    }

    private async writeNumeric(device: any, register: Register, value: number) {
        this.log(`Flow: ${device.getName()} set ${register.name} = ${value}`);
        await device.writeRegister(register, value, 'flow');
    }

    // A Flow variable for a numeric picker, rounded to the picker's whole steps the way the other
    // number cards round to their register's resolution. Its values are contiguous (a test holds
    // that), so the range is the whole message.
    private pickerNumber(register: Register, value: unknown): number {
        const rounded = Math.round(Number(value));
        const values = register.pickerValues ?? [];
        if (!values.includes(rounded))
            throw new Error(this.homey.__('flow.whole_number', {min: Math.min(...values), max: Math.max(...values)}));
        return rounded;
    }

    private flowId(id: string): string {
        return (this.profile.flowPrefix ?? "") + id;
    }

    // A picker's choices as its capability defines them in the manifest — the same ids and
    // translated titles its own dropdown on the tile shows, so card and tile always agree.
    private pickerOptions(name: string): {id: string; name: string}[] {
        const language = this.homey.i18n.getLanguage();
        const type = name.split('.')[0];
        const values = (this.homey.manifest as any)?.capabilities?.[type]?.values ?? [];
        return values.map((value: any) => ({
            id: String(value.id),
            name: value.title?.[language] || value.title?.en || String(value.id)
        }));
    }

    register() {
        for (const register of this.profile.registers) {
            if (!register.enum && !register.picker)
                continue;
            const enumOptions = async (query: string) =>
                (register.enum
                    ? Object.entries(register.enum as any).map((parts: any) => ({
                        id: parts[0],
                        name: this.homey.__(parts[1]) || parts[1]
                    }))
                    : this.pickerOptions(register.name))
                    .filter((result: any) => result.name.toLowerCase().includes(query.toLowerCase()));

            if (this.actionSpecs[register.name + ".enum"]) {
                this.homey.flow.getActionCard(this.flowId(register.name + ".enum"))
                    .registerArgumentAutocompleteListener("mode", async (query) => enumOptions(query))
                    .registerRunListener(this.tracked('action', register.name + ".enum", register,
                        async (args: any) => {
                            this.log(`Flow: ${args.device.getName()} set ${register.name} = ${args.mode.name}`);
                            await args.device.writeRegister(register, args.mode.id, 'flow');
                        }));
            }
            if (this.conditionSpecs[register.name + ".enum"]) {
                this.homey.flow.getConditionCard(this.flowId(register.name + ".enum"))
                    .registerArgumentAutocompleteListener("mode", async (query) => enumOptions(query))
                    .registerRunListener(this.tracked('condition', register.name + ".enum", register,
                        async (args: any) => {
                            const expected = enumConditionValue(register, args.mode.id,
                                (key) => this.homey.__(key));
                            return args.device.hasCapability(register.name)
                                && args.device.getCapabilityValue(register.name) === expected;
                        }));
            }
        }

        // A picker that became a number keeps its hidden ".enum" cards under the old name, so Flows
        // built with them still run: the stored option id is the number itself.
        for (const [oldName, name] of Object.entries(this.profile.renamedRegisters ?? {})) {
            const register = this.profile.registerByName[name];
            const card = oldName + ".enum";
            if (!register || register.enum || register.picker)
                continue;
            const options = async (query: string) => this.pickerOptions(oldName)
                .filter((option) => option.name.toLowerCase().includes(query.toLowerCase()));
            if (this.actionSpecs[card])
                this.homey.flow.getActionCard(this.flowId(card))
                    .registerArgumentAutocompleteListener("mode", options)
                    .registerRunListener(this.tracked('action', card, register,
                        async (args: any) => this.writeNumeric(args.device, register, Number(args.mode.id))));
            if (this.conditionSpecs[card])
                this.homey.flow.getConditionCard(this.flowId(card))
                    .registerArgumentAutocompleteListener("mode", options)
                    .registerRunListener(this.tracked('condition', card, register,
                        async (args: any) => args.device.hasCapability(name)
                            && args.device.getCapabilityValue(name) === Number(args.mode.id)));
        }

        // Dedicated less/greater-than card for a register whose value is a number even though its
        // capability is a picker (heat curve displacement: "3" on the tile). The generic "Value
        // comparison" card stays scaled-only, since widening it to pickers would offer operating
        // mode and the hot water modes, where greater-than means nothing.
        for (const register of this.profile.registers) {
            if (!this.conditionSpecs[register.name + ".compare"])
                continue;
            this.homey.flow.getConditionCard(this.flowId(register.name + ".compare"))
                .registerRunListener(this.tracked('condition', register.name + ".compare", register,
                    async (args: any) => {
                        if (!args.device.hasCapability(register.name))
                            return false;
                        const value = Number(args.device.getCapabilityValue(register.name) ?? NaN);
                        if (!Number.isFinite(value))
                            return false;
                        return args.comparison === "<" ? value < args.value : value > args.value;
                    }));
        }

        // Gated on the card, like ".compare": a declared card always gets its listener. A numeric
        // picker (heat curve, displacement) has one because a dropdown cannot take a Flow variable.
        for (const register of this.profile.registers) {
            if (!isAdjustable(register) || !this.actionSpecs[register.name + ".set"])
                continue;
            this.homey.flow.getActionCard(this.flowId(register.name + ".set"))
                .registerRunListener(this.tracked('action', register.name + ".set", register,
                    async (args: any) => this.writeNumeric(args.device, register,
                        register.picker ? this.pickerNumber(register, args.value) : args.value)));
        }

        for (const register of this.profile.registers) {
            if (!register.writeOnly || !this.actionSpecs[register.name + ".reset"])
                continue;
            this.homey.flow.getActionCard(this.flowId(register.name + ".reset"))
                .registerRunListener(this.tracked('action', register.name + ".reset", register,
                    async (args: any) => {
                        this.log(`Flow: ${args.device.getName()} reset ${register.name}`);
                        await args.device.writeRegister(register, true, 'flow');
                    }));
        }

        // Dedicated per-register on/off cards ("More hot water – On/Off"): the way to switch a
        // register from a Flow. The generic enable/disable-feature cards duplicated them and are
        // deprecated — hidden from new Flows, still run for existing ones. Flow-only registers
        // (SG Ready's 3032) get one too. The `state` dropdown carries id "on"/"off".
        for (const register of this.profile.registers) {
            if (register.direction !== Dir.Out || register.noAction || !register.bool || (register.writeOnly && !register.flowOnly))
                continue;
            if (!this.actionSpecs[register.name + ".onoff"])
                continue;
            this.homey.flow.getActionCard(this.flowId(register.name + ".onoff"))
                .registerRunListener(this.tracked('action', register.name + ".onoff", register,
                    async (args: any) => {
                        const on = (args.state?.id ?? args.state) === 'on';
                        this.log(`Flow: ${args.device.getName()} set ${register.name} = ${on}`);
                        await args.device.writeRegister(register, on, 'flow');
                    }));
        }

        if (this.actionSpecs["set_numeric_value"])
            this.registerAutofillFlow(this.homey.flow.getActionCard(this.flowId("set_numeric_value")),
            flowPredicates.numericAction,
            async (args: any) => this.writeNumeric(args.device, this.profile.registerByName[args.register.id], args.value));

        // `noAction` excludes a register from every generic write card, not just the numeric one:
        // it marks a holding register the app reads for context but must never write. Without
        // that check the "Room sensor regulation active" flag — legacy on zone firmware, where
        // writing it does nothing useful — would be offered as something to switch.
        if (this.actionSpecs["enable_feature"])
            this.registerAutofillFlow(this.homey.flow.getActionCard(this.flowId("enable_feature")),
            flowPredicates.boolAction,
            async (args: any) => {
                const register = this.profile.registerByName[args.register.id];
                this.log(`Flow: ${args.device.getName()} enable ${register.name}`);
                await args.device.writeRegister(register, true, 'flow');
            });

        if (this.actionSpecs["disable_feature"])
            this.registerAutofillFlow(this.homey.flow.getActionCard(this.flowId("disable_feature")),
            flowPredicates.boolAction,
            async (args: any) => {
                const register = this.profile.registerByName[args.register.id];
                this.log(`Flow: ${args.device.getName()} disable ${register.name}`);
                await args.device.writeRegister(register, false, 'flow');
            });

        this.registerAutofillFlow(this.homey.flow.getConditionCard(this.flowId("numeric_value_comparison")),
            flowPredicates.numericCondition,
            (args: any) => {
                if (!args.device.hasCapability(args.register.id))
                    return false;
                const capabilityValue = args.device.getCapabilityValue(args.register.id);
                if (typeof capabilityValue !== 'number' || !Number.isFinite(capabilityValue))
                    return false;
                return args.comparison === "<" ? capabilityValue < args.value : capabilityValue > args.value;
            }, 'condition');

        this.registerAutofillFlow(this.homey.flow.getConditionCard(this.flowId("feature_enabled")),
            flowPredicates.boolState,
            (args: any) => args.device.hasCapability(args.register.id) && args.device.getCapabilityValue(args.register.id),
            'condition');

        this.registerAutofillFlow(this.homey.flow.getDeviceTriggerCard(this.flowId("capability_changed")),
            flowPredicates.enumTrigger,
            (args: any, state: any) => args.register.id === state.register.id, 'trigger');

        this.registerAutofillFlow(this.homey.flow.getDeviceTriggerCard(this.flowId("capability_turned_on")),
            flowPredicates.boolState,
            (args: any, state: any) => args.register.id === state.register.id && state.value, 'trigger');

        this.registerAutofillFlow(this.homey.flow.getDeviceTriggerCard(this.flowId("capability_turned_off")),
            flowPredicates.boolState,
            (args: any, state: any) => args.register.id === state.register.id && !state.value, 'trigger');

        // The litres estimate is derived rather than a register, so the generic autocomplete cards
        // above cannot see it (their predicates take a Register) and it gets two cards of its own.
        // Both are scoped by the compose file's $filter to devices that actually carry it.
        if (this.conditionSpecs["hotwater_volume_below"])
            this.homey.flow.getConditionCard(this.flowId("hotwater_volume_below"))
            .registerRunListener(async (args: any) => {
                const value = args.device.getCapabilityValue(HOTWATER_VOLUME_CAPABILITY);
                // Blank until the tank has been measured. False is the safe answer: a Flow that
                // waits for hot water to run low must not fire because we cannot see it yet.
                if (typeof value !== 'number')
                    return false;
                return value < args.litres;
            });

        // Derived too, so the same reason for a card of its own. No figure (extract and outdoor air
        // too close, or a sensor missed) answers false, like the litres card.
        if (this.conditionSpecs["heat_recovery_below"])
            this.homey.flow.getConditionCard(this.flowId("heat_recovery_below"))
            .registerRunListener(async (args: any) => {
                const value = args.device.currentRecovery();
                return typeof value === 'number' && value < args.percent;
            });

        // Fires on the downward crossing only. The device fires this whenever the estimate falls
        // at all, so the threshold test lives here — `previous` is the value before the drop, and
        // requiring it to have been at or above the limit is what stops every subsequent poll of a
        // still-falling tank re-triggering the same Flow.
        if (this.profile.hotwaterTank)
            this.homey.flow.getDeviceTriggerCard(this.flowId("hotwater_volume_dropped_below"))
            .registerRunListener(async (args: any, state: any) => {
                const crossed = state.previous >= args.litres && state.litres < args.litres;
                // Tracked here rather than at the device, so the event counts a Flow actually
                // firing rather than the estimate ticking down a litre — see fireHotwaterDropped.
                if (crossed)
                    track('Fired WHEN Card', {
                        card: 'hotwater_volume_dropped_below',
                        role: roleOf(args.device.getData())
                    });
                return crossed;
            });
    }
}
