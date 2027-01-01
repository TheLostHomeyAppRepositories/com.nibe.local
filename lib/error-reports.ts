// Error reports to Sentry, off unless the owner shares usage data: the same choice as lib/analytics.ts.
//
// Three things are sent: an error that stopped the app, a rejection nobody handled, and a fault in our own
// code that was caught and logged. A pump that does not answer is none of these. Each error goes once per
// app run. What leaves the Homey is built field by field in `clean()`; docs/analytics.md lists it.
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'fs';
import type {ServerRuntimeClient} from '@sentry/core';
import {AnalyticsHost, analyticsConsent, anonymousId} from './analytics';
import {devSyslogActive} from './dev-syslog';

// A client key: it can only add events, so it is public by design, like the key in lib/analytics.ts.
// The project is in Sentry's EU region, which the host in the key decides.
const DSN = 'https://22e24415150e83449c3e98b7a1950167@o4512703548686336.ingest.de.sentry.io/4512703564087376';

/** An app that stops cannot wait for an upload: the error waits here for the next start. */
export const CRASH_FILE = '/userdata/last-crash.json';
export const MAX_PER_RUN = 20;

type Kind = 'crash' | 'rejection' | 'caught';
type Logger = (...args: any[]) => void;

/** Faults in the code, not in the network or the heat pump. JSON's SyntaxError quotes what it read, so it is not here. */
const FAULTS = ['TypeError', 'ReferenceError', 'RangeError'];
function codeFault(error: any): boolean {
    // Node names a failed request a TypeError too.
    return error instanceof Error && FAULTS.includes(error.name) && error.message !== 'fetch failed';
}

/** The fault a logged text holds with its stack, as an error again. Pure. */
function faultIn(text: string): Error | undefined {
    const m = /\b(TypeError|ReferenceError|RangeError)(?: \[\w+\])?: (.*)((?:\n\s+at .*)+)/.exec(text);
    if (!m) return undefined;
    const error = new Error(m[2]);
    error.name = m[1];
    error.stack = `${m[1]}: ${m[2]}${m[3]}`;
    return error;
}

/** An error's text without anything from the home. A fault in the code names properties and keeps them. Any
 *  other text may quote a name, an address or a reading, so quotes and numbers go. Pure. */
export function cleanText(text: unknown, type: unknown): string {
    const fault = FAULTS.includes(String(type));
    let out = String(text ?? '').split('\n')[0];
    if (!fault) out = out.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '"…"');
    // Node's own argument errors end with the value they were given.
    out = out.replace(/\bReceived\b.*/, 'Received …').replace(/\S+@\S+|\w+:\/\/\S+/g, '…')
        .replace(/\b[0-9a-f]{2,}(?:[:-][0-9a-f]{2,}){2,}\b/gi, '…')
        .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '…');
    return (fault ? out : out.replace(/\d+(?:[.,]\d+)*/g, '#')).slice(0, 300);
}

/** The event as it is sent: these fields and no others. Pure. */
export function clean(event: any, home: {id: string; release: string; dev: boolean; tags: Record<string, string>}): any {
    return {
        event_id: event.event_id, timestamp: event.timestamp, platform: event.platform, level: event.level,
        sdk: event.sdk,
        release: home.release, environment: home.dev ? 'development' : 'production', tags: home.tags,
        // Sentry looks up the town of the address it gets, and stores it. It gets none of ours.
        user: {id: home.id, ip_address: '0.0.0.0'},
        exception: {values: (event.exception?.values ?? []).map((e: any) => ({
            type: e.type, value: cleanText(e.value, e.type), mechanism: e.mechanism,
            stacktrace: e.stacktrace && {frames: (e.stacktrace.frames ?? []).map((f: any) => ({
                filename: f.filename, function: f.function, module: f.module, lineno: f.lineno, colno: f.colno, in_app: f.in_app
            }))}
        }))}
    };
}

let client: ServerRuntimeClient | undefined;
let host: AnalyticsHost | undefined;
let log: Logger = () => {};
const sent = new Set<string>();

function release(): string {
    return `${host?.manifest?.id}@${host?.manifest?.version}`;
}

/** Makes reality match the stored choice: at start, and whenever the choice changes. */
export function refreshErrorReports(): void {
    if (!host) return;
    const granted = analyticsConsent(host);
    if (granted === !!client) return;
    try {
        if (!granted) {
            const old = client!;
            client = undefined;
            old.getOptions().enabled = false;
            void old.close(0);
            forgetCrash();
            return;
        }
        // Loaded here, so a Homey that does not share never spends the memory. Core rather than @sentry/node,
        // which brings tracing, hooks into every request of the app and ships four times the files.
        const sentry = require('@sentry/core') as typeof import('@sentry/core');
        const mine: ServerRuntimeClient = new sentry.ServerRuntimeClient({
            dsn: DSN, platform: 'node', runtime: {name: 'node', version: process.version},
            integrations: [sentry.linkedErrorsIntegration()],
            stackParser: sentry.createStackParser(sentry.nodeStackLineParser()),
            transport: (options) => sentry.createTransport(options, async ({body}) => {
                if (client !== mine) return {};
                const answer = await fetch(options.url, {method: 'POST', body: body as any, headers: options.headers});
                return {statusCode: answer.status, headers: {
                    'x-sentry-rate-limits': answer.headers.get('x-sentry-rate-limits'), 'retry-after': answer.headers.get('retry-after')}};
            }),
            sendDefaultPii: false, sendClientReports: false,
            beforeSend: (event, hint) => {
                // Never throws: the SDK would send that error itself, past clean().
                try {
                    if (!host || client !== mine || !analyticsConsent(host)) return null;
                    const {kind, from} = hint.data as {kind: Kind; from: string};
                    return clean(event, {id: anonymousId(host), release: from, dev: devSyslogActive(), tags: {kind, node: process.versions.node}});
                } catch { return null; }
            }
        });
        client = mine;
        mine.init();
        sendCrash();
    } catch (error) {
        client = undefined;
        log('Error reports could not start:', error);
    }
}

function send(kind: Kind, error: unknown, from = release()) {
    if (!client) return;
    try {
        const e = error instanceof Error ? error : new Error(String(error));
        const key = `${e.name} ${cleanText(e.message, e.name)} ${e.stack?.split('\n').find((l) => /^\s+at /.test(l)) ?? ''}`;
        if (sent.has(key) || sent.size >= MAX_PER_RUN) return;
        sent.add(key);
        client.captureException(e, {data: {kind, from}, mechanism: {type: kind, handled: kind === 'caught'}});
    } catch { /* a report must never become a fault of its own */ }
}

export function reportRejection(reason: unknown) {
    send('rejection', reason);
}

/** The process is about to end: keep the error for the next start. Synchronous, and never throws. */
export function keepCrash(error: any) {
    if (!client) return;
    try {
        const name = String(error?.name ?? 'Error'), stack = String(error?.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 30);
        writeFileSync(CRASH_FILE, JSON.stringify({name, message: cleanText(error?.message ?? error, name), stack, from: release()}));
    } catch { /* nothing more can be done while stopping */ }
}

function sendCrash() {
    if (!existsSync(CRASH_FILE)) return;
    const text = readFileSync(CRASH_FILE, 'utf8');
    forgetCrash();
    let kept: any;
    try { kept = JSON.parse(text); } catch { return; } // the app was stopped while writing it
    const error = new Error(kept.message);
    error.name = kept.name;
    error.stack = `${kept.name}: ${kept.message}\n${kept.stack.join('\n')}`;
    send('crash', error, kept.from);
}

function forgetCrash() {
    try { unlinkSync(CRASH_FILE); } catch { /* there was none */ }
}

/** Runs from NibeApp.onInit, after dev logging has taken the console. */
export function startErrorReports(homey: AnalyticsHost, logger: Logger): void {
    log = logger;
    if (!host) {
        // `this.error` of the app, a driver and a device all end here, with the error or its text.
        const original = console.error;
        console.error = (...args: any[]) => {
            original.apply(console, args);
            for (const arg of args) {
                const fault = typeof arg === 'string' ? faultIn(arg) : arg;
                if (codeFault(fault)) send('caught', fault);
            }
        };
    }
    host = homey;
    refreshErrorReports();
}
