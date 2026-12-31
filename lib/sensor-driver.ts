// The Room sensor driver: pairs NIBE room units as devices of their own. No pump search and no
// detection: the pump is paired already, so the pairing view reads the slots over its live
// connection. See docs/room-sensor-devices-plan.md.
import {Driver} from 'homey';
import PairSession from 'homey/lib/PairSession';
import {existingConnection} from './connection';
import {editingPump, sharedPumpId} from './pump-settings';
import {ModelProfile} from './profile';
import {SENSOR_CAPABILITIES, SENSOR_CAPABILITY_OPTIONS, heatingSlotCapabilities, sensorDeviceId} from './room-sensors';
import {roleOf} from './roles';
import {SetupRun} from './setup-run';

export interface PairingSensor {
    slot: number;
    name: string;
    temperature?: number;
    humidity: number;
    // The title of the Heating capability this slot moves off, when Heating carries it today.
    onHeating?: string;
    device: any;
}

export interface PairingPump {
    host: string;
    title: string;
    responding: boolean;
    sensors: PairingSensor[];
    // Units found that already have a device, so "none found" and "all added" read differently.
    added: number;
}

export abstract class NibeSensorDriver extends Driver {
    abstract profile: ModelProfile;
    // The pump driver whose devices own the connections this driver reads through.
    abstract pumpDriverId: string;

    private pumpDevices(): any[] {
        try {
            return this.homey.drivers.getDriver(this.pumpDriverId).getDevices() as any[];
        } catch {
            return [];
        }
    }

    // The title a capability shows on a device, in the owner's language.
    private capabilityTitle(device: any, name: string): string {
        const language = this.homey.i18n.getLanguage();
        const pick = (title: any) => typeof title === 'string' ? title
            : title?.[language] ?? title?.en;
        try {
            const title = pick(device.getCapabilityOptions(name)?.title);
            if (title) return title;
        } catch {
            // A capability created without options throws here; fall back to the declared title.
        }
        return pick(this.profile.compose.capabilitiesOptions?.[name]?.title) ?? name;
    }

    async pairingPumps(): Promise<PairingPump[]> {
        const byHost = new Map<string, any[]>();
        for (const device of this.pumpDevices()) {
            const host = String(device.getSettings?.().address);
            byHost.set(host, [...(byHost.get(host) ?? []), device]);
        }
        // By address and slot, not id: the id keeps the address the sensor was paired at, and
        // movePump() changes only the setting.
        const pairedKey = (host: string, slot: number) => `${host}#${slot}`;
        const paired = new Set((this.getDevices() as any[])
            .map((device) => pairedKey(String(device.getSettings().address), device.getData().slot)));
        const used = new Set(this.getDevices().map(d => d.getData().id));
        const slotCapabilities = heatingSlotCapabilities(this.profile);
        const pumps: PairingPump[] = [];
        for (const [host, devices] of byHost) {
            const main = devices.find((device) => roleOf(device.getData()) === 'main') ?? devices[0];
            const heating = devices.find((device) => roleOf(device.getData()) === 'heating');
            const pump: PairingPump = {host, title: `${main.getName()} · ${host}`, responding: false, sensors: [], added: 0};
            pumps.push(pump);
            const connection = existingConnection(host);
            if (!connection?.isConnected())
                continue;
            let found;
            try {
                found = await connection.readRoomSensors();
            } catch (error) {
                this.error(`Reading room sensors on ${host} failed`, error);
                continue;
            }
            if (editingPump(host) || existingConnection(host) !== connection) continue;
            const pumpId = sharedPumpId([...devices, ...this.getDevices().filter(d => d.getSettings().address === host)]);
            pump.responding = true;
            const store = devices[0].getSettings();
            for (const {slot, temperature, humidity} of found) {
                const base = sensorDeviceId(host, slot);
                let id = base;
                for (let n = 2; used.has(id); n++) id = `${base}#${n}`;
                if (paired.has(pairedKey(host, slot))) {
                    pump.added++;
                    continue;
                }
                const capability = slotCapabilities.get(slot);
                const onHeating = heating && capability && heating.hasCapability(capability)
                    ? this.capabilityTitle(heating, capability) : undefined;
                const name = onHeating ?? this.homey.__('pair.sensors.default_name');
                pump.sensors.push({slot, name, temperature, humidity, onHeating, device: {
                    name,
                    data: {id, slot},
                    settings: {address: host},
                    store: {pumpId,
                        transport: {port: store.port, unitId: store.unitId, addressMode: store.addressMode}},
                    capabilities: SENSOR_CAPABILITIES,
                    capabilitiesOptions: SENSOR_CAPABILITY_OPTIONS
                }});
            }
            this.log(`Room sensors on ${host}: ${found.length} found, ${pump.sensors.length} not added yet`
                + (found.length ? ` (slots ${found.map((s) => s.slot + 1).join(', ')})` : ''));
        }
        return pumps;
    }

    async onPair(pairSession: PairSession): Promise<void> {
        const run = new SetupRun(this.homey, 'pair', this.id);
        const session = run.watch(pairSession);
        run.registerHandlers(session, message => this.log(message));
        session.setHandler('disconnect', async () => {});
        session.setHandler('get_sensors', async () => this.pairingPumps());
    }
}
