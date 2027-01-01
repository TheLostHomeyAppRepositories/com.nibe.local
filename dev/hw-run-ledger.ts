/** Reconstruct what was observable, in receipt order. The charge event is
 * published after the write path returns. Its payload's at is a plan time.
 * Neither timestamp proves when compressor priority changed. */
import {DrawProbe, MAX_SAMPLE_GAP, MINUTE, validProbe} from './lib/hotwater-draw';
import {MIX_C} from '../lib/hotwater';
import {SLOT_MS} from '../lib/autopilot/prices';
import {chargeDecision} from '../lib/autopilot/hotwater-plan';
import type {DecisionSnapshot} from '../lib/autopilot/hotwater-snapshot';
import {replayDecision, restoreSnapshot} from './hw-replay';

type RecordLine = {seq: number; t: string; topic: string; data: any};
type Request = {plannedAt: number; loggedAt: number; reason: string; targetC?: number; minutes?: number};
type Status = 'waiting' | 'heating' | 'priority ended' | 'gap' | 'restart' | 'superseded' | 'unknown baseline' | 'already running';
interface Entry {
    request?: Request;
    since: number;
    status: Status;
    lastObserved?: number;
    switchBy?: number;
    endBy?: number;
    confirmedAboveMix?: number;
    reachedTarget?: number;
    stopReadings: {at: number; stopC: number}[];
}

export function runLedger(records: RecordLine[]) {
    const entries: Entry[] = [];
    const decisions = new Map<number, {snapshot: DecisionSnapshot; received: number; segment: number} | null>();
    const requests = new Map<number, {request: Request; segment: number}[]>();
    let previous: DrawProbe | undefined, sequence: number | undefined;
    let active: Entry | undefined;
    let aboveSince: number | undefined;
    let simulated = 0, pumpNotices = 0, restarts = 0, missing = 0;
    function close(status: Status) {
        if (active) active.status = status;
        active = undefined;
        aboveSince = undefined;
    }
    for (const r of records) {
        const at = Date.parse(r.t);
        if (!Number.isSafeInteger(at) || !Number.isSafeInteger(r.seq)) throw Error('Invalid syslog record');
        if (sequence !== undefined && r.seq !== sequence + 1) {
            if (r.seq < sequence && r.seq === 1) { restarts++; close('restart'); }
            else { missing++; close('gap'); }
            previous = undefined;
        }
        sequence = r.seq;
        if (r.topic === 'hw.decision') {
            const s = r.data as DecisionSnapshot;
            // Conflicts cannot explain an observed request.
            if (Number.isSafeInteger(s.slot)) decisions.set(s.slot, decisions.has(s.slot) ? null :
                {snapshot: s, received: at, segment: restarts + missing});
        }
        if (r.topic === 'hw.charge') {
            const e = r.data;
            if (e.phase === 'simulated' || e.shadow) { simulated++; continue; }
            if (e.phase === 'observed' && e.by === 'pump') { pumpNotices++; continue; }
            if (e.phase !== 'requested' || e.by !== 'autopilot' || !Number.isSafeInteger(e.at)) continue;
            const request = {plannedAt: e.at, loggedAt: at, reason: e.reason, targetC: e.targetC, minutes: e.minutes};
            const slot = Math.floor(e.at / SLOT_MS);
            const group = requests.get(slot) ?? [];
            group.push({request, segment: restarts + missing});
            requests.set(slot, group);
            const status = !previous || previous.at > at || at - previous.at > MAX_SAMPLE_GAP ? 'unknown baseline'
                : previous.charging ? 'already running' : 'waiting';
            const entry: Entry = {request, since: at, status, stopReadings: []};
            entries.push(entry);
            if (active?.status === 'waiting') close('superseded');
            if (status === 'waiting') active = entry;
        }
        if (r.topic === 'hw.tank' && active) {
            const t = Date.parse(r.data.t), stopC = r.data.stop62;
            if (t >= active.since && t <= at && r.data.more === 1 && Number.isFinite(stopC) &&
                active.stopReadings[active.stopReadings.length - 1]?.stopC !== stopC)
                active.stopReadings.push({at: t, stopC});
        }
        if (r.topic !== 'hw.probes') continue;
        const p: DrawProbe = r.data;
        if (!validProbe(p) || p.at > at || at - p.at > MAX_SAMPLE_GAP) {
            close('gap'); previous = undefined; continue;
        }
        if ((previous && (p.at <= previous.at || p.at - previous.at > MAX_SAMPLE_GAP)) ||
            (active && p.at < active.since)) {
            close('gap'); previous = undefined;
        }
        if (p.charging) {
            if (!active) {
                active = {since: p.at, status: 'heating', stopReadings: [],
                    switchBy: previous?.charging === false ? p.at : undefined};
                entries.push(active);
            }
            if (active.status === 'waiting') {
                active.status = 'heating';
                active.switchBy = p.at;
            }
            if (p.bt6! > MIX_C && p.bt7! > MIX_C) {
                aboveSince ??= p.at;
                if (p.at - aboveSince >= 2 * MINUTE) active.confirmedAboveMix ??= p.at;
            } else aboveSince = undefined;
            if (active.request?.targetC != null && p.bt6! >= active.request.targetC) active.reachedTarget ??= p.at;
        } else if (active?.status === 'heating') {
            active.endBy = p.at;
            if (active.request?.targetC != null && p.bt6! >= active.request.targetC) active.reachedTarget ??= p.at;
            close('priority ended');
        }
        if (active) active.lastObserved = p.at;
        previous = p;
    }
    const comparisons = [];
    for (const slot of new Set([...decisions.keys(), ...requests.keys()])) {
        const decision = decisions.get(slot);
        const s = decision?.snapshot;
        const matches = requests.get(slot) ?? [];
        let verified = false;
        if (s?.schema === 1) {
            try { verified = replayDecision(s).match; } catch { /* malformed export */ }
        }
        if (!decision || !s || !verified) {
            comparisons.push({slot, result: 'unverified decision'}); continue;
        }
        if (!matches.length && s.observed.action !== 'start' && s.observed.action !== 'rescue') continue;
        const d = chargeDecision(restoreSnapshot(s));
        const request = matches.length === 1 ? matches[0].request : undefined;
        const result = !matches.length ? 'no request observed' : !request ? 'ambiguous requests'
            : request.reason === 'legionella' ? 'maintenance'
            : decision.received > request.loggedAt || decision.segment !== matches[0].segment ? 'disconnected'
            : 'skip' in d ? 'unexpected request'
            : request.targetC !== d.event.targetC ? 'different stop'
            : request.minutes !== d.event.minutes ? 'different duration' : 'matched request';
        comparisons.push({slot, result, planned: s.observed.next, decision: 'skip' in d ? undefined : d.event.targetC,
            requested: request?.targetC});
    }
    return {restarts, sequenceBreaks: missing, simulated, pumpNotices, entries, comparisons};
}

/** Local time is a rendering choice only. A high temperature does not
 * establish a shower volume and an ended priority need not mean success. */
export function explainRun(e: Entry, zone: string) {
    const clock = new Intl.DateTimeFormat('en-GB', {timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit'});
    const time = (ms: number) => clock.format(Math.ceil(ms / 1000) * 1000);
    const lines: string[] = [];
    if (e.request) {
        const {plannedAt, loggedAt, targetC, minutes} = e.request;
        lines.push(`Planned for ${time(plannedAt)}. Request logged at ${time(loggedAt)}.`);
        if (targetC != null && minutes != null) lines.push(`Requested ${targetC} °C for an estimated ${minutes} minutes.`);
    }
    if (e.switchBy != null) lines.push(`Hot-water priority observed by ${time(e.switchBy)}.`);
    else if (!e.request) lines.push(`Already heating at ${time(e.since)}. Start time unknown.`);
    for (const r of e.stopReadings) lines.push(`The stop setting read ${r.stopC} °C at ${time(r.at)}.`);
    if (e.confirmedAboveMix != null)
        lines.push(`Both probes had stayed above ${MIX_C} °C for two minutes by ${time(e.confirmedAboveMix)}.`);
    if (e.reachedTarget != null) lines.push(`BT6 reached the requested temperature by ${time(e.reachedTarget)}.`);
    if (e.endBy != null) lines.push(`Hot-water priority ended by ${time(e.endBy)}.`);
    if (e.status === 'gap' || e.status === 'restart') lines.push('Observation interrupted. Completion is unknown.');
    if (e.status === 'superseded') lines.push('Another request was logged before a switch was observed.');
    if (e.status === 'waiting') lines.push('No switch was observed before the recording ended.');
    if (e.status === 'heating') lines.push('Heating was still active at the last observation.');
    if (e.status === 'already running') lines.push('Hot water already had priority when the request was logged.');
    if (e.status === 'unknown baseline') lines.push('The pump state before this request is unknown.');
    return lines.join(' ');
}
