import {publishDiagnostic} from './dev-syslog';

export interface JournalEntry {at: string; kind: 'start' | 'uncaught' | 'rejection'; message?: string; stack?: string; uptimeS?: number}

// Preserve the status endpoint's array shape without storing past events on Homey.
const startedAt = new Date().toISOString();
export function readJournal(): JournalEntry[] {
    return [{at: startedAt, kind: 'start'}];
}

export function record(entry: Omit<JournalEntry, 'at'>) {
    publishDiagnostic('lifecycle', entry, entry.kind === 'start' ? 'log' : 'err');
}

export function errorEntry(kind: 'uncaught' | 'rejection', error: any): Omit<JournalEntry, 'at'> {
    return {kind, message: String(error?.message ?? error).slice(0, 500),
        stack: typeof error?.stack === 'string' ? error.stack.slice(0, 2000) : undefined, uptimeS: Math.round(process.uptime())};
}
