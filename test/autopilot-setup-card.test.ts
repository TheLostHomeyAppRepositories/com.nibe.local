/** Autopilot Setup's card (device-widgets.ts `settleWidget`) in its states, through a stub device and the
 *  English locale: learning's day count, the start's curve, a thermostat change, Done. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {readFileSync} from 'node:fs';
import {learningDays, READY_DAYS, STABLE_FITS} from '../lib/autopilot/house';

const loader = Module as any;
const originalLoad = loader._load;
class HomeyBase {}
let DeviceClass: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        return id === 'homey' ? {Device: HomeyBase, Driver: HomeyBase} : originalLoad.call(this, id, ...args);
    };
    DeviceClass = require('../lib/device').NibePumpDevice;
} finally {
    loader._load = originalLoad;
}

const locale = JSON.parse(readFileSync('.homeycompose/locales/en.json', 'utf8'));
const NOW = Date.parse('2026-11-27T10:00:00Z');
const dayOf = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

function card(store: Record<string, unknown>, summary: unknown = {days: 15, needed: 5, day: 9, expect: 3, ready: true, missing: []}, target = 22.5,
    indoor: {date: string; mean: number}[] = []) {
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
        const d = Object.create(DeviceClass.prototype);
        Object.assign(d, {
            heatingMode: 'live',
            autopilot: {houseSummary: () => summary, indoorDays: () => indoor},
            getStoreValue: (key: string) => store[key],
            getAvailable: () => true,
            hasCapability: () => false,
            autopilotAway: () => false,
            getCapabilityValue: () => target,
            homey: {
                __: (key: string, tokens: Record<string, unknown> = {}) => {
                    const text = key.split('.').reduce((o: any, k) => o?.[k], locale);
                    assert.equal(typeof text, 'string', `missing locale key ${key}`);
                    return (text as string).replace(/__(\w+)__/g, (_, t) => String(tokens[t]));
                },
                clock: {getTimezone: () => 'Europe/Stockholm'},
                i18n: {getLanguage: () => 'en'},
            },
        });
        return d.settleWidget();
    } finally {
        Date.now = realNow;
    }
}

const learning = (day: number, expect: number) => ({days: 9, needed: 5, day, expect, ready: false, missing: ['accuracy']});

test('learning takes about three days on backfilled history, else the days readiness needs', () => {
    assert.equal(learningDays(READY_DAYS), STABLE_FITS);
    assert.equal(learningDays(0), READY_DAYS);
    assert.equal(card({}, learning(1, 3)).status.text, 'Day 1 of about 3');
    assert.equal(card({}, learning(2, 5)).status.text, 'Day 2 of about 5');
    assert.equal(card({}, learning(6, 5)).status.text, 'Checking what it learned');
});

test('learning after the start set the curve: what Autopilot did, and the day count in the why', () => {
    const day = dayOf('2026-11-27');
    const c = card({autopilotHeatCurve: {choice: 'auto', offset: 6, start: {day, from: 3, to: 6, applied: true},
        adjusted: {from: 3, to: 6, day, at: NOW}, wrote: day, changed: day}}, learning(1, 3));
    assert.deepEqual(c.status, {tone: 'good', text: 'Raised your heating curve +3 → +6'});
    assert.equal(c.why, 'Autopilot set the curve from your last two weeks and is now measuring how your home warms and cools. Day 1 of about 3.');
    const lowered = card({autopilotHeatCurve: {choice: 'auto', offset: 1, start: {day, from: 3, to: 1, applied: true},
        adjusted: {from: 3, to: 1, day, at: NOW}}}, learning(2, 3));
    assert.equal(lowered.status.text, 'Lowered your heating curve +3 → +1');
    // Undone: the card is learning's own again.
    const undone = card({autopilotHeatCurve: {choice: 'self', offset: 3, start: {day, from: 3, to: 6, applied: true}}}, learning(1, 3));
    assert.equal(undone.status.text, 'Day 1 of about 3');
});

test('learning with "self" and a recommendation names the value until the owner changes it', () => {
    const day = dayOf('2026-11-27');
    const told = {choice: 'self', offset: 3, start: {day, from: 3, to: 6, applied: false}};
    assert.match(card({autopilotHeatCurve: told}, learning(1, 3)).why, /Your heating curve looks low for 22\.5 °C: about offset \+6, now \+3\.$/);
    assert.doesNotMatch(card({autopilotHeatCurve: {...told, offset: 6}}, learning(1, 3)).why, /looks low/);
});

test('a thermostat change keeps step 2, with the new target and why', () => {
    const days = [{date: '2026-11-25', mean: 22.4, setpoint: 22.5}, {date: '2026-11-26', mean: 22.4, setpoint: 22.5}];
    const c = card({autopilotSettling: {start: '2026-11-20', days}}, undefined, 21.5);
    assert.equal(c.step, 'Step 2 of 3');
    assert.equal(c.big, 'Bringing your home to 21.5 °C');
    assert.equal(c.why, 'You lowered the thermostat. Autopilot is bringing your home to 21.5 °C.');
    assert.match(c.status.text, /^22\.4 °C yesterday, done /);
    assert.equal(card({autopilotSettling: {start: '2026-11-20', days}}, undefined, 23).why,
        'You raised the thermostat. Autopilot is bringing your home to 23.0 °C.');
});

test('settling below the range shows its own estimate when there is one', () => {
    const days = [21.2, 21.4, 21.6, 21.8].map((mean, k) => ({date: `2026-11-2${3 + k}`, mean, setpoint: 22.5}));
    const c = card({autopilotSettling: {start: '2026-11-21', days}});
    assert.match(c.status.text, /^21\.8 °C yesterday, done about \w+$/);
    assert.equal(c.why, 'Autopilot is adjusting your heating to reach 22.5 °C.');
});

test('Done says Autopilot is running and what it holds', () => {
    const c = card({autopilotSettling: {start: '2026-11-20', days: [], settled: '2026-11-26', live: '2026-11-26'}});
    assert.equal(c.big, 'Autopilot is running');
    assert.deepEqual(c.status, {tone: 'good', text: 'Holding 22.5 °C'});
});

test('no fixed durations anywhere on the card', () => {
    const widget = JSON.stringify(locale.autopilot.settle_widget);
    assert.doesNotMatch(widget, /one to two weeks|about a week/);
});

test('the graph shows only the days since Autopilot Setup started', () => {
    const indoor = ['2026-11-20', '2026-11-24', '2026-11-25', '2026-11-26'].map((date) => ({date, mean: 22}));
    const labels = (c: any) => c.chart?.days.map((d: any) => d.label);
    // Started the 24th: the 25th is the first day scored, and the first one drawn.
    assert.deepEqual(labels(card({autopilotSettling: {start: '2026-11-24', days: []}}, undefined, 22.5, indoor)), ['Wed', 'Thu']);
    // Started today: nothing to draw yet.
    assert.equal(card({autopilotSettling: {start: '2026-11-27', days: []}}, undefined, 22.5, indoor).chart, undefined);
});

test('a restart does not send the card back to Learning while the model loads', () => {
    const c = card({autopilotSettling: {start: '2026-11-27', days: []}}, null);
    assert.equal(c.empty, undefined);
    assert.equal(c.step, 'Step 2 of 3');
    assert.equal(c.status.text, 'First result Sunday morning');
});

test('the first result names its day: the start day is never scored', () => {
    const first = (start: string) => card({autopilotSettling: {start, days: []}}).status.text;
    // Started today (Friday): Saturday is the first full day, scored on Sunday morning.
    assert.equal(first('2026-11-27'), 'First result Sunday morning');
    assert.equal(first('2026-11-26'), 'First result tomorrow morning');
    // A day missed its score: the next is still tomorrow, never a day gone by.
    assert.equal(first('2026-11-20'), 'First result tomorrow morning');
});

test('while the history loads after a start, the card says it is loading', () => {
    assert.deepEqual(card({}, null), {title: 'Autopilot Setup', loading: true});
});

test('the steps: what learning waits for and how long is left, then what it learned', () => {
    const at = {...learning(2, 5), days: 1, missing: ['days', 'accuracy', 'stability'], steady: 1} as any;
    const c = card({}, at);
    assert.equal(c.left, 'About 3 days left');
    assert.deepEqual(c.stages.map((s: any) => s.state), ['on', 'next', 'next']);
    assert.deepEqual(c.stages[0].needs.map((n: any) => [n.label, n.value, n.part]),
        [['Days measured', '1 of 5', .2], ['Indoor forecast', 'Not ready', 0], ['Days with the same result', '1 of 3', 1 / 3]]);
    assert.equal(c.stages[0].text, undefined, 'no cheaper hours to speak of without prices');
    assert.equal(c.stages[1].when, 'at least 2 days');
    assert.equal(card({}, {...at, day: 4}).left, 'About 1 day left');
    const close = card({}, {...at, day: 6, offBy: .5, insights: {hoursPerDegree: 14}});
    assert.equal(close.left, 'Checking what it learned');
    assert.equal(close.stages[0].needs[1].part, .35 / .5, 'not full before it is good enough');
    assert.equal(close.stages[0].needs[3].value, 'about 14 h');
    const settling = card({autopilotSettling: {start: '2026-11-24', days: [{date: '2026-11-26', mean: 22.4, setpoint: 22.5}]}},
        {...at, ready: true, insights: {hoursPerDegree: 24}});
    assert.deepEqual(settling.stages.map((s: any) => s.state), ['done', 'on', 'next']);
    assert.match(settling.stages[0].when, /^Done .*24/);
    assert.equal(settling.stages[0].text, 'Your home cools 1 °C in more than 24 h.');
    assert.deepEqual(settling.stages[1].needs.map((n: any) => n.value), ['22.4 °C', '1 of 2']);
    assert.equal(settling.left, 'About 1 day left');
    const first = card({autopilotSettling: {start: '2026-11-26', days: []}}, {...at, ready: true});
    assert.deepEqual(first.stages[1].needs.map((n: any) => n.value), ['0 of 2'], 'before the first day is scored');
});
