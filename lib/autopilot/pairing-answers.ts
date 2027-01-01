import {readHome} from './home';
import {readHousehold} from './hotwater-learner';
import {isHotwaterComfort} from './hotwater-comfort';
import {validSetting} from './legionella';
import {smartMode} from './smart-mode';
import {RANGE_IDS} from './live';
import {readExpensive} from './expensive-days';

// Verification belongs to the pairing session. Never accept a client-supplied
// verification flag or copy arbitrary store keys into a new device.
export function pairingAnswers(role: string, draft: any, verified: boolean) {
    if (!draft || (role !== 'heating' && role !== 'hotwater')) return {};
    const mode = smartMode(draft.mode);
    if (mode === 'test' || mode !== draft.mode) throw new Error('Invalid smart mode.');
    if (role === 'heating' && mode === 'autopilot' && !verified)
        throw new Error('Verify Autopilot heating before adding the device.');
    const saved: Record<string, unknown> = {pairedSmartMode: {mode, verified: role === 'heating' && verified,
        range: RANGE_IDS.includes(draft.range) ? draft.range : undefined,
        expensive: readExpensive(draft.expensive),
        curve: ['auto', 'self'].includes(draft.curve) ? draft.curve : undefined}};
    if (role === 'heating') {
        const home = readHome(draft.home);
        if (home) saved.autopilotHome = home;
    }
    if (role === 'hotwater') {
        const household = readHousehold(draft.household);
        if (household) saved.autopilotHotwaterHousehold = household;
        if (isHotwaterComfort(draft.comfort)) saved.autopilotHotwaterComfort = draft.comfort;
        const setting = validSetting(draft.legionella);
        if (setting) saved.autopilotLegionella = setting;
    }
    return saved;
}
