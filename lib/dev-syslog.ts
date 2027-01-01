// Dev logging: on a Homey with a syslog server set in the app setting `run_log_syslog` ("host:port"),
// every console line of the app, its drivers and devices is routed to it by UDP. One RFC 5424 message
// per line, app name com.nibe.local, a JSON line {t, l: 'log' | 'err', m} as its text. A syslog server on
// the LAN then owns retention. Delivery is best effort, especially if Homey stops the process.
//
// The setting is the only switch, and no screen has it: an owner's Homey never sends. The app cannot ask
// Homey how it was installed, as that needs the permission to view every app. Without a server set,
// console lines go to Homey's own log as usual: a diagnostic report must never be empty. Diagnostics never do.
// The setting is read again when it changes; the development probes follow it at the next start. Set it with:
//   homey api apps set-app-setting --id com.nibe.local --name run_log_syslog --value 192.168.1.20:5514
import {createSocket, Socket} from 'dgram';
import {format} from 'util';

/** The app setting naming the syslog server. env.json does not reach an installed app, so it is a
 *  setting. The name predates dev logging and is kept so a Homey that has it set keeps working. */
export const SYSLOG_SETTING = 'run_log_syslog';
/** A line longer than this is cut: a stack trace or a dump must not fill a datagram. */
export const MAX_LINE = 4_000;

export interface LogLine {t: string; l: 'log' | 'err'; m: string}

/** One console call as a line. Pure. */
export function logLine(at: number, level: LogLine['l'], args: unknown[]): LogLine {
    const m = format(...args);
    return {t: new Date(at).toISOString(), l: level, m: m.length > MAX_LINE ? `${m.slice(0, MAX_LINE)}…` : m};
}

/** "host:port" as a syslog target, or undefined. Pure. */
export function syslogTarget(value: unknown): {host: string; port: number} | undefined {
    const m = typeof value === 'string' ? /^([\w.-]+):(\d{1,5})$/.exec(value.trim()) : null;
    const port = m ? Number(m[2]) : NaN;
    return m && port > 0 && port < 65536 ? {host: m[1], port} : undefined;
}

/** One line as an RFC 5424 message: facility user, severity info or error. Pure. */
export function syslogMessage(line: LogLine, json: string): string {
    return `<${line.l === 'err' ? 11 : 14}>1 ${line.t} homey com.nibe.local - - - ${json}`;
}

interface HomeyLike {
    settings: {get(key: string): unknown; on(event: 'set', fn: (key: string) => void): unknown};
}

let started = false;
let syslog: {socket: Socket; host: string; port: number} | undefined;

const sequence = {hw: 0, ap: 0};
export function devSyslogActive(): boolean {
    return !!syslog;
}

/** The hot water stream, with dev logging only. Structured data has no console copy: sensor values
 *  should not fill the Homey log. */
export function publishHotwater(topic: 'tank' | 'probes' | 'slot' | 'day' | 'charge' | 'decision' | 'plan', data: object) {
    structured('hw', topic, data);
}

export function publishDiagnostic(topic: 'heating' | 'plan' | 'orchestrator' | 'lifecycle' | 'power_limit', data: object, level: LogLine['l'] = 'log') {
    structured('ap', topic, data, level);
}

function structured(stream: keyof typeof sequence, topic: string, data: object, level: LogLine['l'] = 'log') {
    if (!syslog) return;
    try {
        const now = Date.now(), seq = ++sequence[stream];
        const emit = (body: object) => send({t: new Date(now).toISOString(), l: level,
            m: JSON.stringify({topic: stream + '.' + topic, v: 1, seq, ...body})});
        // Keep each datagram below a typical LAN MTU, even after JSON escaping. Longer
        // records use independently numbered fragments so missing packets are detectable.
        const bytes = Buffer.from(JSON.stringify(data));
        if (bytes.length <= 900) return emit({data});
        const parts = Math.ceil(bytes.length / 750);
        for (let part = 0; part < parts; part++)
            emit({part, parts, base64: bytes.subarray(part * 750, (part + 1) * 750).toString('base64')});
    } catch { /* a faulty diagnostic must not break the control loop */ }
}

function send(line: LogLine) {
    if (!syslog) return;
    const {socket, host, port} = syslog;
    // No disk or console fallback, including on asynchronous DNS and socket failures.
    try { socket.send(syslogMessage(line, JSON.stringify(line)), port, host, () => undefined); }
    catch { /* diagnostics must never interrupt control */ }
}

function configure(value: unknown) {
    const target = syslogTarget(value);
    if (syslog && (!target || target.host !== syslog.host || target.port !== syslog.port)) {
        try { syslog.socket.close(); } catch { /* already closed */ }
        syslog = undefined;
    }
    if (!target || syslog) return;
    try {
        const socket = createSocket('udp4');
        socket.on('error', () => undefined);
        socket.unref();
        syslog = {socket, ...target};
    } catch { /* no local fallback */ }
}

/** Takes over the console. Called first at start, so the start-up lines are sent too. */
export function startDevSyslog(homey: HomeyLike) {
    if (started) return;
    started = true;
    const methods = ['log', 'error', 'warn', 'info', 'debug'] as const;
    configure(homey.settings.get(SYSLOG_SETTING));
    homey.settings.on('set', (key) => {
        if (key === SYSLOG_SETTING) configure(homey.settings.get(SYSLOG_SETTING));
    });
    for (const method of methods) {
        const level = method === 'error' || method === 'warn' ? 'err' : 'log';
        const original = console[method];
        console[method] = (...args: any[]) => {
            if (!devSyslogActive()) return original.apply(console, args);
            try { send(logLine(Date.now(), level, args)); } catch { /* unserialisable */ }
        };
    }
}
