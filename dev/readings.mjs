// Maintainer tool (not shipped). Writes docs/readings.md: every reading and setting on the S-series, and
// where it shows. The maintainer gives two answers for each new capability: standard or advanced, and R or
// R/W. They are recorded in dev/readings-answers.json, and test/readings.test.ts fails for one without them.
// rowProblem() works out the rest, and EXCEPTIONS lists what differs from it and why.
//
//   npm run docs:readings
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {sProfile} from '../drivers/nibe_s/profile.ts';
import {ADVANCED_EXTRAS} from '../lib/roles.ts';
import {groupIds, hiddenOnDevice, isAdjustable, isSelectableRegister} from '../lib/registers.ts';

export const ANSWERS_PATH = 'dev/readings-answers.json';
export const READINGS_PATH = 'docs/readings.md';

export const EXCEPTIONS = {
    'alarm_text_NIBE': 'Text, which Insights cannot chart',
    'fuse_NIBE.h103_fuse': 'Never changes, so a log would show nothing',
    'button.h22_reset_alarm': 'An action run once, with no value to show',
    'boolean_NIBE.h844_spa_heating_activated': 'Replaced by the price level, kept for existing Flows',
    'spa_heating_influence_NIBE.h845_spa_heating_influence': 'Replaced by the price level, kept for existing Flows',
    'spa_influence_NIBE.h850_spa_cooling_influence': 'Replaced by the price level, kept for existing Flows',
};

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

const access = (register) => register.writeOnly ? 'W' : isAdjustable(register) ? 'R/W' : 'R';

// What each capability is in the code today, in the form the answers are recorded: "standard R/W". A
// calculated one, such as the COP, has no register: its definition says whether it can be set.
export function current() {
    const types = read('app.json').capabilities;
    const setable = (name) => sProfile.compose.capabilitiesOptions[name]?.setable
        ?? types[name.split('.')[0]]?.setable ?? name.startsWith('target_');
    return Object.fromEntries(sProfile.compose.capabilities.map((name) => {
        const register = sProfile.registerByName[name];
        return [name, `${register?.advanced || ADVANCED_EXTRAS.includes(name) ? 'advanced' : 'standard'} ${register ? access(register) : setable(name) ? 'R/W' : 'R'}`];
    }));
}

// Capabilities whose answers are missing or no longer match, each with what to do about it.
export function unanswered(now = current(), answers = read(ANSWERS_PATH)) {
    return [
        ...Object.entries(now).filter(([name, value]) => answers[name] !== value).map(([name, value]) =>
            `${name}: ask the maintainer whether it is standard or advanced, and R or R/W, then record it in ${ANSWERS_PATH}. `
            + `The code says "${value}", the recorded answer is ${answers[name] ? `"${answers[name]}"` : 'missing'}.`),
        ...Object.keys(answers).filter((name) => !(name in now)).map((name) => `${name}: removed, so take it out of ${ANSWERS_PATH}.`),
    ];
}

export function readings() {
    const app = read('app.json');
    const options = app.drivers.find((driver) => driver.id === 'nibe_s').capabilitiesOptions;
    // A Flow card for one setting is named after its capability: <capability>.set, .enum, .onoff or .reset.
    // Homey has its own cards for an official capability under its plain name, such as target_temperature.
    const cards = new Set(app.flow.actions.filter((card) => !card.deprecated).map((card) => card.id.slice(0, card.id.lastIndexOf('.'))));
    // Homey's own number and on/off types log unless told otherwise. A custom type says so itself.
    const logs = (name) => {
        const type = app.capabilities[name.split('.')[0]];
        return options[name]?.insights ?? (type ? type.insights === true : !name.startsWith('button'));
    };
    return sProfile.registers
        .filter((register) => !register.internal && !register.retired
            && (register.writeOnly || isSelectableRegister(register, sProfile.pickerPrimary)))
        .map((register) => {
            const {name, advanced = false} = register;
            // Some settings are two capabilities on one address, such as a switch and a choice of hours.
            const same = sProfile.registers.filter((other) => other.address === register.address
                && other.direction === register.direction && !other.internal);
            return {
                name, advanced, group: register.group, since: register.since,
                title: options[name]?.title?.en ?? name,
                access: access(register),
                setting: access(register) !== 'R',
                device: !hiddenOnDevice(register, options[name]) && options[name]?.uiComponent !== null,
                insights: same.some((other) => logs(other.name)),
                flow: same.some((other) => cards.has(other.name) || (isAdjustable(other) && !/[._]NIBE|\./.test(other.name))),
            };
        });
}

// What is wrong with where a row shows, or undefined.
export function rowProblem(row) {
    if (row.setting) {
        if (!row.flow) return 'a setting needs a Flow card';
        if (row.device === row.advanced) return row.advanced ? 'an advanced setting has only its Flow card' : 'a standard setting has a control on the device';
    } else {
        if (!row.insights) return 'a reading needs an Insights log';
        if (row.device === row.advanced) return row.advanced ? 'an advanced reading shows only in Insights' : 'a standard reading shows on the device';
    }
    return undefined;
}

export function render(rows) {
    const names = read('.homeycompose/locales/en.json').groups;
    const count = (advanced, setting) => rows.filter((row) => row.advanced === advanced && row.setting === setting).length;
    const yes = (value) => value ? 'Yes' : '';
    const lines = [
        '# Readings and settings',
        '',
        'Where each reading and setting on the S-series shows. Generated by `npm run docs:readings`, so edit the register',
        'table instead of this file.',
        '',
        '| | Standard | Advanced |',
        '|---|---|---|',
        `| Reading | On the device and in Insights (${count(false, false)}) | Insights only (${count(true, false)}) |`,
        `| Setting | Control on the device and a Flow card (${count(false, true)}) | Flow card only (${count(true, true)}) |`,
        '',
        'Pairing adds the standard ones the heat pump has. Advanced ones are added in Repair, under Show advanced. A device',
        'that had one before it became advanced keeps it in view. On/off settings, modes and target temperatures are logged',
        'in Insights too. "Since" is empty for what the app has had since 1.0.',
    ];
    for (const group of ['core', ...groupIds.filter((id) => id !== 'core')]) {
        const mine = rows.filter((row) => row.group === group);
        if (!mine.length) continue;
        lines.push('', `## ${names[group]}`, '', '| Name | Access | Level | Device | Insights | Flow card | Since | Exception |', '|---|---|---|---|---|---|---|---|');
        for (const advanced of [false, true])
            for (const row of mine.filter((one) => one.advanced === advanced))
                lines.push(`| ${row.title} | ${row.access} | ${advanced ? 'Advanced' : 'Standard'} | ${yes(row.device)} | ${yes(row.insights)} | ${yes(row.flow)} | ${row.since ?? ''} | ${EXCEPTIONS[row.name] ?? ''} |`
                    .replace(/ {2,}/g, ' '));
    }
    return `${lines.join('\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const questions = unanswered();
    questions.forEach((line) => console.error(line));
    const rows = readings();
    writeFileSync(new URL(`../${READINGS_PATH}`, import.meta.url), render(rows));
    const wrong = rows.filter((row) => rowProblem(row) && !(row.name in EXCEPTIONS));
    for (const row of wrong) console.error(`${row.name}: ${rowProblem(row)}`);
    console.log(`${READINGS_PATH}: ${rows.length} readings and settings, ${Object.keys(EXCEPTIONS).length} exceptions`);
    process.exitCode = wrong.length || questions.length ? 1 : 0;
}
