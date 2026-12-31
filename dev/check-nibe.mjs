// Maintainer tool (not shipped). Part of every release: has NIBE changed anything since we last
// looked? It reads the published register lists and the S-series release notes, prints what is new
// since the versions in dev/nibe-reviewed.json, and points out readings the app may take from the
// wrong address. See dev/README.md.
//
//   npm run check:nibe               what changed; exits 1 when there is something to go through
//   npm run check:nibe -- --accept   records the current versions as gone through
//
// Read-only towards NIBE and GitHub. The lists are GPL-3.0, so only their checksums are kept here.
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registers} from '../drivers/nibe_s/registers.ts';
import {Dir} from '../lib/registers.ts';

const REPO = 'https://api.github.com/repos/yozik04/nibe';
const NOTES = 'https://www.nibe.eu/webdav/files/myuplink_changelog/nibe-n.pdf';
const REVIEWED = new URL('nibe-reviewed.json', import.meta.url);
// The S-series: S1155 and its relatives, the S indoor modules and the SMO S controllers.
const isSeriesS = (name) => /^(s\d|vvms|smos).*\.csv$/.test(name);
// How a list spells the size of a variable: some exports write u8, others a code.
const SIZES = {1: 's8', 2: 's16', 3: 's32', 4: 'u8', 5: 'u16', 6: 'u32'};

async function get(url, type) {
    const response = await fetch(url, {
        headers: {'user-agent': 'register-list-check', ...(type ? {accept: type} : {})},
        signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`
        + (response.status === 403 ? '. GitHub allows 60 requests an hour without signing in: try again later' : ''));
    return response;
}
// A past version is still there under its checksum, so the comparison needs no copy of our own.
const pastList = async (sha) => parseList(await (await get(`${REPO}/git/blobs/${sha}`, 'application/vnd.github.raw')).text());

export function parseList(text) {
    const rows = new Map();
    for (const line of text.replace(/^\uFEFF/, '').split('\n').slice(1)) {
        const [title, type, address, scale, unit, size] = line.split('\t').map((cell) => cell.trim());
        const kind = {MODBUS_INPUT_REGISTER: 'input', MODBUS_HOLDING_REGISTER: 'holding'}[type];
        if (kind && address) rows.set(`${kind} ${address}`, {title, scale, unit, size: SIZES[size] ?? size});
    }
    return rows;
}

// A title that is only an id was never a name, so getting one is not a change of meaning.
export function compareLists(before, after) {
    const changes = [];
    for (const [key, row] of after) {
        const old = before.get(key);
        if (!old) changes.push({key, text: `new: ${row.title}${row.unit ? ` (${row.unit})` : ''}`});
        else for (const field of ['title', 'scale', 'unit', 'size'])
            if (old[field] !== row[field] && !/^id:\d+$/.test(old[field])) changes.push({key, text: `${field} "${old[field]}" is now "${row[field]}"`});
    }
    for (const [key, row] of before)
        if (!after.has(key)) changes.push({key, text: `gone: ${row.title}`});
    return changes;
}

const plain = (title) => title.toLowerCase().replace(/\s+/g, ' ');

// Two addresses with one name on the same model. The app may read the one that stays at 0, which is
// how an S2125 showed a pump speed of 0% (GitHub issue 10).
export function doubles(rows, table) {
    const byName = new Map();
    for (const [key, {title}] of rows) {
        if (/^id:\d+$/.test(title)) continue;
        const name = `${key.split(' ')[0]} ${plain(title)}`;
        byName.set(name, [...(byName.get(name) ?? []), key]);
    }
    const found = [];
    for (const keys of byName.values()) {
        if (keys.length < 2) continue;
        for (const register of table) {
            const kind = register.direction === Dir.In ? 'input' : 'holding';
            if (!keys.includes(`${kind} ${register.address}`)) continue;
            const known = [register.address, ...(register.sources ?? []).map((source) => source.address)];
            const others = keys.map((key) => Number(key.split(' ')[1])).filter((address) => !known.includes(address));
            if (others.length) found.push({name: register.name, address: register.address, others, title: rows.get(keys[0]).title});
        }
    }
    return found;
}

// The notes as one entry per version, newest first. A version can continue on the next page.
export function parseNotes(text) {
    const revised = /Latest revision of this document:\s*(\S+)/.exec(text)?.[1];
    const lines = text.split('\n').filter((line) =>
        !/Latest revision|Listed below|Version history|NIBE S-series\s*$|^\s*(NIBE Energy Systems|Box 14|285 21 Markaryd|nibe\.eu)\s*$/.test(line));
    const entries = [];
    for (const line of lines) {
        const version = /^\s*Version:\s*(\S+)/.exec(line.replace(/\f/g, ''))?.[1];
        if (version && entries.at(-1)?.version !== version) entries.push({version, lines: []});
        else if (!version && line.trim()) entries.at(-1)?.lines.push(line.trimEnd());
    }
    return {revised, entries};
}

export function notesSince(entries, version) {
    const at = entries.findIndex((entry) => entry.version === version);
    return at === -1 ? entries : entries.slice(0, at);
}

async function readNotes() {
    const folder = mkdtempSync(join(tmpdir(), 'nibe-notes-'));
    try {
        const file = join(folder, 'notes.pdf');
        writeFileSync(file, Buffer.from(await (await get(NOTES)).arrayBuffer()));
        return parseNotes(execFileSync('pdftotext', ['-layout', file, '-'], {encoding: 'utf8', maxBuffer: 1e8}));
    } catch (error) {
        if (error.code === 'ENOENT') throw new Error('pdftotext is missing: brew install poppler');
        throw error;
    } finally {
        rmSync(folder, {recursive: true, force: true});
    }
}

async function main() {
    const reviewed = JSON.parse(readFileSync(REVIEWED, 'utf8'));
    const [files, notes] = await Promise.all([
        get(`${REPO}/contents/nibe/data`).then((response) => response.json()), readNotes()]);
    const current = Object.fromEntries(files.filter((file) => isSeriesS(file.name)).map((file) => [file.name, file.sha]));
    if (!Object.keys(current).length || !notes.entries.length)
        throw new Error('Found no register lists or no release notes: the format has changed, so nothing was checked');
    const lists = Object.fromEntries(await Promise.all(
        files.filter((file) => file.name in current).map(async (file) => [file.name, parseList(await (await get(file.download_url)).text())])));
    let open = 0;

    const used = new Set(registers.flatMap((r) => [r.address, ...(r.altAddresses ?? []), ...(r.sources ?? []).map((s) => s.address)]
        .map((address) => `${r.direction === Dir.In ? 'input' : 'holding'} ${address}`)));
    console.log('\n=== Register lists ===');
    for (const [name, rows] of Object.entries(lists)) {
        if (reviewed.lists[name] === current[name]) continue;
        open++;
        if (!reviewed.lists[name]) { console.log(`\n${name}: a new list, ${rows.size} registers`); continue; }
        const changes = compareLists(await pastList(reviewed.lists[name]), rows);
        console.log(`\n${name}: ${changes.length} change(s). * marks a register the app uses`);
        for (const {key, text} of changes) console.log(`  ${used.has(key) ? '*' : ' '} ${key}  ${text}`);
    }
    for (const name of Object.keys(reviewed.lists))
        if (!current[name]) { open++; console.log(`\n${name}: no longer published`); }

    console.log('\n=== The same name at an address the app does not use ===');
    const pairs = new Map();
    for (const [name, rows] of Object.entries(lists))
        for (const double of doubles(rows, registers)) {
            const key = `${double.address}/${double.others.join('/')}`;
            if (!pairs.has(key)) pairs.set(key, {...double, models: new Set()});
            pairs.get(key).models.add(name.replace('.csv', ''));
        }
    for (const [key, pair] of pairs) {
        const note = reviewed.doubles[key];
        if (note && !note.startsWith('Open:')) continue;
        if (!note) open++;
        console.log(`  ${key}  ${pair.name}  "${pair.title}"  on ${[...pair.models].join(', ')}${note ? `\n      ${note}` : ''}`);
    }
    console.log(`  ${pairs.size} pair(s). Notes on them are in dev/nibe-reviewed.json; an "Open:" note is always shown`);

    console.log(`\n=== Release notes (revised ${notes.revised}) ===`);
    for (const entry of notesSince(notes.entries, reviewed.software)) {
        open++;
        console.log(`\nVersion ${entry.version}`);
        for (const line of entry.lines) console.log(`  ${line}`);
    }

    if (process.argv.includes('--accept')) {
        writeFileSync(REVIEWED, JSON.stringify({...reviewed, lists: current, software: notes.entries[0].version}, null, 2) + '\n');
        console.log('\nRecorded as gone through. A pair above still needs its own line under "doubles".');
        return;
    }
    console.log(open ? `\n${open} thing(s) to go through.` : '\nNothing new.');
    if (open) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
