import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..');
const dirs = ['assets', 'lib', 'drivers', 'locales', '.homeycompose', 'test', 'widgets', 'settings'];
const text = /\.(ts|js|css|html|json)$/;

function files(dir: string): string[] {
    if (!fs.existsSync(dir))
        return [];
    return fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory())
            return entry.name === 'node_modules' ? [] : files(full);
        return text.test(entry.name) ? [full] : [];
    });
}

// A merge resolution once shipped a lone `=======` in pair.css. CSS skips the next rule after it
// without complaint, and nothing else catches that.
test('no merge conflict markers are left in shipped or test files', () => {
    const found: string[] = [];
    for (const file of dirs.flatMap((dir) => files(path.join(root, dir))))
        fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
            if (/^(<{7} |={7}$|>{7} )/.test(line))
                found.push(`${path.relative(root, file)}:${i + 1}`);
        });
    assert.deepEqual(found, []);
});
