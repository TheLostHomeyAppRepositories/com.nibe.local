import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

/** The logger starts once per process, so each setting gets a process of its own. */
const run = (setting: string) => {
    const {stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
        const {devSyslogActive, publishHotwater, startDevSyslog} = require('./lib/dev-syslog.ts');
        startDevSyslog({settings: {get: () => ${JSON.stringify(setting)}, on: () => {}}});
        if (devSyslogActive()) process.stdout.write('probe\\n');
        console.log('start-up'); publishHotwater('slot', {secret: 1}); console.error('broken');`],
    {encoding: 'utf8'});
    return {out: stdout.trim().split('\n').filter(Boolean), err: stderr.trim()};
};

test('console lines reach Homey\'s own log unless a syslog server is set, and probes run only with one', () => {
    for (const none of ['', 'not a server']) assert.deepEqual(run(none), {out: ['start-up'], err: 'broken'}, none);
    assert.deepEqual(run('127.0.0.1:9'), {out: ['probe'], err: ''}, 'sent, so not kept here too');
});
