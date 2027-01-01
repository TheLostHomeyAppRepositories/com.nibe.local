import {PumpRound} from './orchestrator';

/** What the heating and hot water controllers of one pump share. Found by address when a device
 *  first needs it, then held by the device, so an address change cannot part them. */
export class PumpShared {
    private static pumps = new Map<string, PumpShared>();

    readonly round = new PumpRound();

    static for(host: string): PumpShared {
        let shared = PumpShared.pumps.get(host);
        if (!shared) PumpShared.pumps.set(host, shared = new PumpShared());
        return shared;
    }

    /** The pump is at another address. Called by each of its devices: the first one moves it. */
    static moved(from: string, to: string): PumpShared {
        const shared = PumpShared.pumps.get(from);
        if (!shared || from === to) return PumpShared.for(to);
        PumpShared.pumps.delete(from);
        PumpShared.pumps.set(to, shared);
        return shared;
    }
}
