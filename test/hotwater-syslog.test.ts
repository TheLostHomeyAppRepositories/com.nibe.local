import test from 'node:test';
import assert from 'node:assert/strict';
import {createSocket} from 'node:dgram';
import {once} from 'node:events';
import {useGatewayForTests} from '../lib/gateway';
import {devSyslogActive, publishDiagnostic, publishHotwater, startDevSyslog, SYSLOG_SETTING} from '../lib/dev-syslog';
import {AutopilotCollector} from '../lib/autopilot/collector';
import {TankTrace} from '../lib/autopilot/tank-trace';

test('a dev receiver gets the two meters and tank, skipped plans, charges and recoverable daily records', async (t) => {
    const receiver = createSocket('udp4');
    const original = {log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug};
    const local: unknown[] = [];
    const other: any[] = [];
    let target: string | undefined;
    let refresh: ((key: string) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        receiver.bind(0, '127.0.0.1');
        try { await once(receiver, 'listening'); } catch (error: any) {
            if (error.code === 'EPERM') return t.skip('loopback sockets unavailable in sandbox');
            throw error;
        }
        target = '127.0.0.1:' + receiver.address().port;
        const received: any[] = [];
        const done = new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('missing syslog packets')), 2500);
            receiver.on('message', (message) => {
                const text = message.toString();
                if (!text.includes('hw.')) {
                    other.push(JSON.parse(text.substring(text.indexOf('{'))));
                    if (other.length === 4 && received.length === 15) resolve();
                    return;
                }
                assert.match(text, /^<14>1 .* homey com\.nibe\.local - - - /);
                assert.ok(message.length < 1472);
                received.push(JSON.parse(JSON.parse(text.substring(text.indexOf('{'))).m));
                if (other.length === 4 && received.length === 15) resolve();
            });
        });
        useGatewayForTests({call: async () => undefined} as any);
        console.log = console.error = console.warn = (...args) => { local.push(args); };
        startDevSyslog({settings: {
            get: () => target, on: (_event, fn) => { refresh = fn; },
        }});
        console.log('boot');
        publishDiagnostic('lifecycle', {kind: 'start'});
        publishHotwater('slot', {skip: 'no prices'});
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.ok(devSyslogActive());
        console.warn('warning');
        const collector: any = new AutopilotCollector({clock: {getTimezone: () => 'UTC'}}, 'x.bin', () => {});
        collector.weather.set(9, {te: 3.24});
        collector.recordLive({slot: 9, bias: 0, clamped: [], planned: [0]});
        collector.closeSlot(9, {te: 4, ti: 21, flags: 0});
        let time = 0;
        const trace = new TankTrace({
            pump: () => ({bt6: 28, bt7: 46}), now: () => time, fast: () => true,
            water: async () => ({revision: 2, house: {litres: 2000}, inlet: {litres: 500, flow: 4}}),
            log: () => {}, setInterval: () => 1, clearInterval: () => {},
        });
        trace.start();
        const probe = {at: 100, bt6: 18, bt7: 55, charging: false};
        trace.probes(probe, () => ({litres: 175, inletC: 8}));
        trace.probes(probe, () => { throw Error('missing configuration'); });
        for (let i = 0; i <= 6; i++) {
            trace.probes({at: i * 60_000, bt6: 55 - 4 * i, bt7: 56, charging: false},
                () => ({litres: 175, inletC: 8}));
        }
        time = 10_000;
        await trace.tick();
        trace.stop();
        publishHotwater('charge', {phase: 'requested'});
        const day = {series: Array(900).fill(1)};
        publishHotwater('day', day);
        await done;
        const byTopic = (topic: string) => received.filter((r) => r.topic === 'hw.' + topic);
        assert.deepEqual(local, []);
        assert.ok(other.some(r => r.m === 'boot'));
        assert.ok(other.some(r => r.m === 'warning' && r.l === 'err'));
        const ap = other.filter(r => r.m.startsWith('{')).map(r => JSON.parse(r.m));
        assert.deepEqual(ap.map(r => [r.topic, r.seq]), [['ap.lifecycle', 1], ['ap.heating', 2]]);
        assert.deepEqual([ap[1].data.te, ap[1].data.fc], [4, 3.2], 'the forecast beside the real temperature');
        assert.equal(byTopic('slot')[0].seq, 1);
        assert.equal(byTopic('probes')[0].seq, 2);
        const probes = byTopic('probes').map(r => r.data);
        assert.ok(probes.some(r => r.at === 100 && r.tank?.litres === 175 && r.tank.inletC === 8));
        assert.ok(probes.some(r => !r.tank && r.bt6 === 18 && r.bt7 === 55), 'probes still sent without the tank');
        assert.ok(probes.every(r => !r.meters && !r.water && !('draw' in r) && !('layer' in r)));
        assert.equal(byTopic('slot')[0].data.skip, 'no prices');
        assert.equal(byTopic('charge')[0].data.phase, 'requested');
        const {data} = byTopic('tank')[0];
        assert.equal(data.water, 2000);
        assert.equal(data.bt6, 28);
        assert.equal(data.meters.inlet.litres, 500);
        assert.equal(data.meters.revision, 2);
        const chunks = byTopic('day').sort((a, b) => a.part - b.part);
        assert.equal(chunks.length, chunks[0].parts);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c.base64, 'base64'))).toString()), day);
    } finally {
        if (timer) clearTimeout(timer);
        target = undefined;
        refresh?.(SYSLOG_SETTING);
        Object.assign(console, original);
        useGatewayForTests(undefined);
        receiver.close();
    }
});
