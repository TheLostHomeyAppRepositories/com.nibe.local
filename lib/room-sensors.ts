// Room sensors as their own devices: the pure part. A NIBE room unit (THS 10, RMU S40, HTS 40)
// sits in one of the pump's slots; the slot's temperature and humidity are read over the pump's
// connection by a device of the sensor driver. See docs/room-sensor-devices-plan.md.
import {ModelProfile} from './profile';
import {Dir, Register, Selection, toNumericValue} from './registers';

// What every Room sensor device carries: official types, so Homey's zone climate and its own
// Flow cards see them.
export const SENSOR_CAPABILITIES = ['measure_temperature', 'measure_humidity'];
// The pump reports both in tenths, as Heating's old slot capabilities showed them. Without this,
// Homey shows a whole-degree temperature as "21 °C" (jppun, 1.5.7).
export const SENSOR_CAPABILITY_OPTIONS: Record<string, {decimals: number}> = {
    measure_temperature: {decimals: 1},
    measure_humidity: {decimals: 1}
};

export type RoomSensorConfig = NonNullable<ModelProfile['roomSensors']>;

export interface SlotRegisters {
    temperature: Register;
    humidity: Register;
}

// Synthetic registers, named `__sensor.<address>`: unionRegisters() dedupes by name, and a
// sensor register called `measure_temperature` would replace Heating's. Never a capability.
function slotRegister(address: number, scale: number): Register {
    return {address, name: `__sensor.${address}`, direction: Dir.In, group: 'core', scale,
        info: {en: 'Room sensor slot', sv: 'Rumsgivarplats'}};
}

export function slotRegisters(config: RoomSensorConfig, slot: number): SlotRegisters {
    const address = config.base + 2 * slot;
    return {
        temperature: slotRegister(address, config.scale),
        humidity: slotRegister(address + config.humidityOffset, config.scale)
    };
}

export function validSlot(config: RoomSensorConfig, slot: unknown): slot is number {
    return typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot < config.slots;
}

// A reading, or undefined for the "no value" sentinel (0x8000).
export function slotValue(register: Register, raw: number | undefined): number | undefined {
    return raw === undefined ? undefined : toNumericValue(register, raw);
}

export function sensorDeviceId(host: string, slot: number): string {
    return `${host}#sensor-${slot}`;
}

// Heating's old per-slot capabilities (`measure_temperature.i2800_wireless_1` ...), keyed by the
// slot they read. They are the registers marked `retired`: kept working on devices that have
// them, never offered again, and dropped once the slot has its own sensor device.
export function heatingSlotCapabilities(profile: ModelProfile): Map<number, string> {
    const config = profile.roomSensors;
    const out = new Map<number, string>();
    if (!config)
        return out;
    for (const register of profile.registers) {
        if (!register.retired || register.direction !== Dir.In)
            continue;
        const offset = register.address - config.base;
        if (offset >= 0 && offset % 2 === 0 && offset / 2 < config.slots)
            out.set(offset / 2, register.name);
    }
    return out;
}

// Heating's selection with the slot capabilities of `slots` switched off. Returns the same object
// when nothing changes, so the caller can skip the store write. Only an opt-in override that is on
// can carry one of these capabilities, so that is the only thing touched.
export function dropMovedSensors(profile: ModelProfile, selection: Selection | null,
                                 slots: Iterable<number>): Selection | null {
    if (!selection?.overrides)
        return selection;
    const capabilities = heatingSlotCapabilities(profile);
    let next: Selection | null = null;
    for (const slot of slots) {
        const name = capabilities.get(slot);
        if (!name || selection.overrides[name] !== true)
            continue;
        next ??= {...selection, overrides: {...selection.overrides}};
        delete next.overrides[name];
    }
    return next ?? selection;
}
