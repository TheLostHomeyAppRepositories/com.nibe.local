import type {ModelProfile} from '../profile';
import type {PumpObservation} from '../pump-observation';
import {toNumericValue} from '../registers';
import type {Controls} from './collector';
import type {Sample} from './history';

// Only accepted values from this poll. The connection cache can contain a
// different zone, a background read or a reading from the previous session.
export function pollValue(profile: ModelProfile, poll: PumpObservation, name?: string) {
    if (!name) return undefined;
    const raw = poll.raw(name);
    const register = profile.registerByName[name];
    return raw === undefined || !register ? undefined : toNumericValue(register, raw);
}

export function heatingObservation(profile: ModelProfile, poll: PumpObservation,
    indoor: {readonly readsForAutopilot: boolean; readonly indoorNow: number | undefined}) {
    const history = profile.autopilotHistory!;
    const c = history.controls;
    const value = (name?: string) => pollValue(profile, poll, name);
    const controls: Controls = {comfort: value(c?.comfort), mode: value(c?.mode), thresholds: {
        stopHeating: value(c?.stopHeating), stopAddHeat: value(c?.stopAddHeat), startCooling: value(c?.startCooling)}};
    const sample: Sample = {};
    for (const [field, name] of Object.entries(history.numeric))
        sample[field as keyof typeof history.numeric] = value(name);
    // A stale Homey sensor is a gap, never permission to switch back to BT50.
    if (indoor.readsForAutopilot) sample.ti = indoor.indoorNow;
    const priority = value(history.priority.register);
    if (priority !== undefined) {
        sample.dhw = priority === history.priority.hotwater;
        if (history.priority.heating !== undefined) sample.heat = priority === history.priority.heating;
    }
    const immersion = value(history.immersion);
    if (immersion !== undefined) sample.aux = immersion !== 0;
    return {controls, sample};
}
