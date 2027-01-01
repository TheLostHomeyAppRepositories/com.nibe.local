import type {PumpConnection} from './connection';
import {encodeRegisterValue, Register} from './registers';

interface IndoorPump {
    connection(): PumpConnection | null;
    register(): Register | undefined;
    input(address: number): Promise<number | null>;
}

// Both modes use the same BT50 mailbox and write queue. Autopilot only
// maintains the display when the pump explicitly requests external BT50.
// Only room control verifies the effective input and changes the selection.
export class IndoorDelivery {
    constructor(private pump: IndoorPump) {}

    private async write(value: number, ownsFeed: () => boolean, displayOnly: boolean) {
        const register = this.pump.register();
        const connection = this.pump.connection();
        if (!register || !connection || !ownsFeed()) throw new Error('Heating feed is unavailable.');
        const generation = connection.sessionGeneration();
        const valid = () => this.pump.connection() === connection && ownsFeed() && connection.canWrite()
            && connection.sessionGeneration() === generation;
        await connection.runCommand(async () => {
            if (!valid()) throw new Error('Heating feed is unavailable.');
            if (displayOnly) {
                const enabled = await this.pump.input(5986);
                if (enabled === 0) return;
                if (enabled !== 1) throw new Error('Could not verify the external BT50 setting.');
            }
            await connection.writeRegisterValue(register, encodeRegisterValue(register, value), valid);
        }, {source: 'indoor-feed', setting: register.name, address: register.address});
        return {connection, valid};
    }

    async maintainDisplay(value: number, ownsFeed: () => boolean) {
        await this.write(value, ownsFeed, true);
    }

    async deliver(value: number, ownsFeed: () => boolean) {
        const {connection, valid} = await this.write(value, ownsFeed, false);
        // Keep ownership during confirmation, but release the queue for other commands.
        let measured: number | null = null;
        for (let attempt = 0; attempt < 16; attempt++) {
            await connection.waitForReadback(750);
            if (!valid()) throw new Error('Heating feed changed before confirmation.');
            measured = await this.pump.input(26);
            if (!valid()) throw new Error('Heating feed changed during confirmation.');
            if (measured === Math.round(value * 10)) break;
        }
        if (measured !== Math.round(value * 10))
            throw new Error(`BT50 confirmation is still pending. Sent ${value.toFixed(1)} °C; `
                + (measured === null ? 'no BT50 reading was returned.' : `the pump reports ${(measured / 10).toFixed(1)} °C.`)
                + ' The saved feed will retry in the background.');
        return measured / 10;
    }
}
