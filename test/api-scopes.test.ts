import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {hasAppPermissions} from '../lib/indoor-sensors';

const managers = require('homey-api/assets/specifications/HomeyAPIV3Local.json').managers;

function sources(dir: string): string[] {
    return readdirSync(dir, {withFileTypes: true}).flatMap((f) => (f.isDirectory() ? sources(join(dir, f.name))
        : f.name.endsWith('.ts') ? [join(dir, f.name)] : []));
}

test('the app asks Homey for exactly the permissions its Web API calls need, and none that changes anything', () => {
    const needed = new Set<string>();
    for (const file of [...sources('lib'), ...sources('drivers'), 'app.ts'])
        for (const [, manager, method] of readFileSync(file, 'utf8').matchAll(/\bapi\.(\w+)\.(\w+)\(/g)) {
            const spec = Object.values<any>(managers).find((m) => m.idCamelCase === manager || m.id === manager);
            // `homey.api.realtime()` and the like are the Apps SDK, not the Web API.
            if (!spec) continue;
            const scopes = spec.operations[method]?.scopes;
            assert.ok(scopes, `${file}: ${manager}.${method} is not in the Homey API`);
            scopes.forEach((s: string) => needed.add(s));
        }
    const asked = JSON.parse(readFileSync('.homeycompose/app.json', 'utf8')).apiScopes;
    assert.deepEqual([...asked].sort(), [...needed].sort());
    assert.ok(asked.every((s: string) => s.endsWith('.readonly')));
});

test('App Permissions is named only on a Homey that has it', () => {
    for (const has of ['13.7.1', '13.7.1-rc.5', '13.8.0', '14.0.0']) assert.equal(hasAppPermissions(has), true, has);
    for (const not of ['12.4.5', '13.7.0', '13.6.9', '', undefined]) assert.equal(hasAppPermissions(not), false, String(not));
});
