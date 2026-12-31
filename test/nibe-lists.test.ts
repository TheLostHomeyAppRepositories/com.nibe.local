// The release check against NIBE's register lists and release notes, on small made-up files.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Dir} from '../lib/registers';

const header = 'Title\tType\tRegister\tScale\tUnit\tSize\n';
const list = (rows: string[][]) => header + rows.map(row => row.join('\t')).join('\n') + '\n';

test('a list comparison shows what is new, gone or changed, and skips a first proper name', async () => {
    const {parseList, compareLists} = await import('../dev/check-nibe.mjs');
    const before = parseList(list([
        ['Pump speed (GP1)', 'MODBUS_INPUT_REGISTER', '1102', '1', '%', '4'],
        ['Meter (BE6)', 'MODBUS_INPUT_REGISTER', '396', '10', 'kWh', '6'],
        ['id:26703', 'MODBUS_HOLDING_REGISTER', '5217', '10', '°C', '2'],
        ['Price level', 'MODBUS_HOLDING_REGISTER', '844', '1', '', '4']]));
    const after = parseList(list([
        ['Pump speed (GP1)', 'MODBUS_INPUT_REGISTER', '1102', '1', '%', 'u8'],
        ['Meter (BE6)', 'MODBUS_INPUT_REGISTER', '398', '10', 'kWh', '6'],
        ['Outdoor temperature', 'MODBUS_HOLDING_REGISTER', '5217', '10', '°C', '2'],
        ['Price mode', 'MODBUS_HOLDING_REGISTER', '844', '10', '', '4']]));
    assert.deepEqual(compareLists(before, after).map((c: any) => `${c.key} ${c.text}`), [
        'input 398 new: Meter (BE6) (kWh)',
        'holding 844 title "Price level" is now "Price mode"',
        'holding 844 scale "1" is now "10"',
        'input 396 gone: Meter (BE6)'], 'u8 and its code 4 are the same size');
});

test('a name at two addresses is reported where the app uses only one', async () => {
    const {parseList, doubles} = await import('../dev/check-nibe.mjs');
    const rows = parseList(list([
        ['Pump speed (GP1)', 'MODBUS_INPUT_REGISTER', '1102', '1', '%', '4'],
        ['Pump speed  (gp1)', 'MODBUS_INPUT_REGISTER', '1636', '1', '%', '4'],
        ['Pump speed (GP1)', 'MODBUS_HOLDING_REGISTER', '9', '1', '%', '4'],
        ['Room', 'MODBUS_INPUT_REGISTER', '116', '10', '°C', '2'],
        ['Room', 'MODBUS_INPUT_REGISTER', '26', '10', '°C', '2']]));
    const table = [
        {name: 'pump', address: 1102, direction: Dir.In, altAddresses: [1636]},
        {name: 'room', address: 116, direction: Dir.In, sources: [{address: 26}]}];
    assert.deepEqual(doubles(rows, table).map((d: any) => [d.name, d.others]), [['pump', [1636]]],
        'a fallback address still counts: it is only read where the first does not answer');
});

test('the release notes are read per version, across page breaks, down to the last one gone through', async () => {
    const {parseNotes, notesSince} = await import('../dev/check-nibe.mjs');
    const page = '\n  Latest revision of this document: 2026-12-11\n  Listed below changes are official firmware versions.\n  Version history\n   NIBE S-series\n';
    const notes = parseNotes(page + 'Version: 4.15.12\n CHANGES\n  • One\nNIBE Energy Systems\nBox 14\n\f' + page
        + ' Version: 4.14.6\n  • Two\nnibe.eu\n\f' + page + '\fVersion: 4.14.6\n  • Three\n' + page + 'Version: 4.13.12\n  • Four\n');
    assert.equal(notes.revised, '2026-12-11');
    assert.deepEqual(notes.entries.map((e: any) => [e.version, e.lines.map((l: string) => l.trim())]), [
        ['4.15.12', ['CHANGES', '• One']], ['4.14.6', ['• Two', '• Three']], ['4.13.12', ['• Four']]]);
    assert.deepEqual(notesSince(notes.entries, '4.14.6').map((e: any) => e.version), ['4.15.12']);
    assert.equal(notesSince(notes.entries, '1.0').length, 3, 'an unknown version shows everything');
});
