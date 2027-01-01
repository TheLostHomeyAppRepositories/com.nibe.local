import {test} from 'node:test';
import assert from 'node:assert/strict';
import {overviewAlert, splitWarning} from '../lib/autopilot/overview';

const t = (key: string, tokens?: Record<string, string | number>) => key + (tokens ? JSON.stringify(tokens) : '');

test('one band, the most serious first: offline, then an alarm, then a problem, then advice', () => {
    const all = {offline: 'No answer', alarm: 'Alarm 153',
        warnings: [{text: 'Curve offset 0 → +2.', advice: true}, {text: 'Autopilot is waiting. Turn off Smart Price Adaption.', advice: false}]};
    assert.deepEqual(overviewAlert(all, t), {tone: 'bad', title: 'offline_title', text: 'No answer'});
    assert.deepEqual(overviewAlert({...all, offline: undefined}, t), {tone: 'bad', title: 'alarm_title', text: 'Alarm 153'});
    assert.deepEqual(overviewAlert({warnings: all.warnings}, t),
        {tone: 'warn', title: 'Autopilot is waiting', text: 'Turn off Smart Price Adaption.'}, 'a problem before advice');
    assert.deepEqual(overviewAlert({warnings: [all.warnings[0]]}, t), {tone: 'warn', title: 'Curve offset 0 → +2'});
    assert.equal(overviewAlert({warnings: []}, t), undefined);
});

test('a warning splits at its first sentence', () => {
    assert.deepEqual(splitWarning('Autopilot is waiting. Turn off Smart Price Adaption for hot water on your heat pump.'),
        {title: 'Autopilot is waiting', text: 'Turn off Smart Price Adaption for hot water on your heat pump.'});
    assert.deepEqual(splitWarning('Sensor lost.'), {title: 'Sensor lost'});
    assert.deepEqual(splitWarning('Sensor lost'), {title: 'Sensor lost'});
});
