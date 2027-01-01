// A fifth picker entry is only available in a disposable build. Never modify the release tree.
import {cpSync, existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const command = process.argv[2] ?? 'validate';
if (!['validate', 'install'].includes(command)) throw new Error('Expected validate or install');
const stage = mkdtempSync(join(tmpdir(), 'homey-plan-'));
try {
    const files = execFileSync('git', ['ls-files', '-z', '--cached'], {encoding: 'utf8'}).split('\0');
    for (const file of files) {
        if (!file || /^(dev|test|tasks|docs|help|\.github)\//.test(file) || !existsSync(file)) continue;
        cpSync(file, join(stage, file));
    }
    if (existsSync('env.json')) cpSync('env.json', join(stage, 'env.json'));
    cpSync('node_modules', join(stage, 'node_modules'), {recursive: true, dereference: true});
    cpSync('dev/cost_check', join(stage, 'widgets/cost_check'), {recursive: true});
    execFileSync('homey', ['app', command], {cwd: stage, stdio: 'inherit'});
} finally {
    rmSync(stage, {recursive: true, force: true});
}
