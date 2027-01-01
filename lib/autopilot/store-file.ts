/** History persistence in /userdata. */
import {promises as fs} from 'fs';
import {randomBytes} from 'crypto';
import {History, applyJournal} from './history';

const DIR = '/userdata';

/** /userdata is served publicly by the Homey web server, so the name is unguessable and is kept
 *  in the device store, never derived from the device. */
export function newHistoryFileName(): string {
    return `autopilot-${randomBytes(12).toString('hex')}.bin`;
}

const journalName = (name: string) => `${name}.journal`;

const readOrUndefined = (path: string) => fs.readFile(path).catch((error: any) => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
});

/** The last full save plus the slots journalled since. */
export async function loadHistory(name: string): Promise<History | undefined> {
    const file = await readOrUndefined(`${DIR}/${name}`);
    const journal = await readOrUndefined(`${DIR}/${journalName(name)}`);
    let history = file ? History.deserialize(file) : undefined;
    if (!journal?.length) return history;
    const fields = history && file ? History.fieldCount(file) : undefined;
    history ??= new History();
    applyJournal(history, journal, fields);
    return history;
}

/** Temp file + rename, so a crash mid-write leaves the previous file intact; then the journal,
 *  now inside the file, is emptied. A crash between the two replays slots already saved, which
 *  writes the same values again. */
export async function saveHistory(name: string, history: History): Promise<void> {
    const path = `${DIR}/${name}`;
    await fs.writeFile(`${path}.tmp`, history.serialize());
    await fs.rename(`${path}.tmp`, path);
    await fs.writeFile(`${DIR}/${journalName(name)}`, Buffer.alloc(0));
}

export async function appendJournal(name: string, record: Buffer): Promise<void> {
    await fs.appendFile(`${DIR}/${journalName(name)}`, record);
}

export async function deleteHistory(name: string): Promise<void> {
    await saving.get(name)?.catch(() => undefined);
    for (const file of [name, readingsName(name), journalName(name), modelFileName(name), shadowLogName(name), shadowStateName(name), daysLogName(name)]) {
        await fs.unlink(`${DIR}/${file}`).catch((error: any) => {
            if (error?.code !== 'ENOENT') throw error;
        });
    }
}

/** The model's state sits beside the history under the same unguessable name. */
export function modelFileName(historyName: string): string {
    return historyName.replace(/\.bin$/, '.model.json');
}

/** Legacy logs are read only for upgrade compatibility. */
export function shadowLogName(historyName: string): string {
    return historyName.replace(/\.bin$/, '.shadow.jsonl');
}

/** Legacy day records are removed only on explicit device reset. */
export function daysLogName(historyName: string): string {
    return historyName.replace(/\.bin$/, '.days.jsonl');
}

export function shadowStateName(historyName: string): string {
    return historyName.replace(/\.bin$/, '.shadow.json');
}

// Each AP device has its own history. Keep one measurement per quarter hour for the
// daily timeline and water learner, never a complete planner response or diagnostic.
const readingsName = (name: string) => `${name}.readings.json`;
export const READING_SLOTS = 28 * 96;
type Reading = {slot: number};
const saving = new Map<string, Promise<void>>();

async function readings<T extends Reading>(file: string): Promise<T[]> {
    const rows = await loadJson<T[]>(readingsName(file));
    return Array.isArray(rows) ? rows.filter(row => Number.isSafeInteger(row?.slot)) : [];
}

export function updateReadings<T extends Reading>(rows: T[], row: T): T[] {
    const latest = rows.reduce((max, r) => Math.max(max, r.slot), row.slot);
    return [...rows.filter(r => r.slot !== row.slot), row].filter(r => r.slot > latest - READING_SLOTS);
}

export async function saveReading<T extends Reading>(file: string, row: T) {
    const write = (saving.get(file) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        await saveJson(readingsName(file), updateReadings(await readings<T>(file), row));
    });
    saving.set(file, write);
    try { await write; }
    finally { if (saving.get(file) === write) saving.delete(file); }
}

export async function loadJson<T>(name: string): Promise<T | undefined> {
    try {
        return JSON.parse(await fs.readFile(`${DIR}/${name}`, 'utf8'));
    } catch (error: any) {
        if (error?.code === 'ENOENT' || error instanceof SyntaxError) return undefined;
        throw error;
    }
}

export async function saveJson(name: string, value: unknown): Promise<void> {
    const path = `${DIR}/${name}`;
    await fs.writeFile(`${path}.tmp`, JSON.stringify(value));
    await fs.rename(`${path}.tmp`, path);
}

/** Remove one file from /userdata; a file already gone is fine. */
export async function deleteFile(name: string): Promise<void> {
    await fs.unlink(`${DIR}/${name}`).catch((error: any) => {
        if (error?.code !== 'ENOENT') throw error;
    });
}

// Read legacy history on upgrades. Once the new snapshot covers a range, skip the
// (much larger) legacy file for that range.
export async function loadReadings<T extends Reading, R = T>(file: string | undefined, first: number, end: number,
    pick: (entry: T) => R = (entry) => entry as unknown as R): Promise<R[]> {
    if (!file) return [];
    await saving.get(file)?.catch(() => undefined);
    const rows = await readings<T>(file).catch(() => []);
    const cutoff = rows.reduce((min, row) => Math.min(min, row.slot), end);
    const old = first < cutoff ? await loadSlotLines(file, first, cutoff, pick) : [];
    return old.concat(rows.filter(r => r.slot >= first && r.slot < end).map(pick));
}

export async function loadSlotLines<T extends {slot: number}, R = T>(file: string | undefined, first: number, end: number,
    pick: (entry: T) => R = (entry) => entry as unknown as R): Promise<R[]> {
    if (!file) return [];
    const result: R[] = [];
    // Bound memory even when two dates load together on Homey.
    const handle = await fs.open(`${DIR}/${shadowLogName(file)}`, 'r').catch(() => undefined);
    if (!handle) return result;
    try {
        for await (const line of handle.readLines({autoClose: false})) {
            const slot = Number(/"slot":(\d+)/.exec(line)?.[1]);
            if (!(slot >= first && slot < end)) continue;
            try {
                const entry = JSON.parse(line) as T;
                if (entry.slot >= first && entry.slot < end) result.push(pick(entry));
            } catch { /* a partial last line */ }
        }
    } catch { /* keep the measurements if the log becomes unavailable */ }
    finally { await handle.close(); }
    return result;
}
