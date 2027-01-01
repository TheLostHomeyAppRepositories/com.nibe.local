/** Hot water modes on the same input: the waits they log. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ShadowStepInput, comfortInputs, hotwaterShadowStep, rescueWait} from '../lib/autopilot/hotwater-plan';
import {HotwaterModel, KWH_PER_LITRE, chargeMinutes, localClock} from '../lib/autopilot/hotwater-learner';
import {SLOT_MS, slotOf} from '../lib/autopilot/prices';
import {heatAt} from '../lib/autopilot/hotwater-planner';

const clock = localClock('UTC');
const tank = {litres: 176, inletC: 10};
const hours = Array.from({length: 24}, (_, h) => h === 6 ? 1.6 : h >= 18 && h <= 21 ? 1.5 : 0);
const model: HotwaterModel = {
    loss: {base: 0.03, perKwh: 0.01, samples: 50},
    charge: {heatPerHour: 6, cop: 2.9, copPerK: -0.02, atTop: 48, samples: 50, kw: 2},
    profiles: {any: {days: 30, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10},
        working: {days: 20, hours, p80: hours.map((v) => v * 1.3), daily: 7.6, dailyP80: 10}},
    away: [], days: 30,
} as HotwaterModel;

// 18:00, a cheap night and an expensive evening.
const T0 = Date.UTC(2026, 11, 2);
const S0 = slotOf(T0);
const prices = new Map(Array.from({length: 144}, (_, k) => {
    const h = (k / 4) % 24;
    return [S0 + k, {price: h >= 2 && h < 4 ? 0.5 : h >= 17 && h < 20 ? 3 : 1.5}];
}));
const slotInput = (litres: number, mode: 'comfort' | 'balanced' | 'save'): ShadowStepInput =>
    ({slot: S0 + 72, prices, model, tank, clock, now: {litres, top: 42, powerW: 0}, ...comfortInputs(mode, 40)});

test('Balanced waiting under the minimum logs the run it waits for, not one now', () => {
    let waited = 0;
    for (const slot of [S0 + 8, S0 + 40, S0 + 72]) for (const litres of [5, 15, 25, 35]) {
        const input = {...slotInput(litres, 'balanced'), slot};
        if (!rescueWait(input)) continue;
        const step = hotwaterShadowStep(input);
        assert.ok(!('skip' in step));
        if ('skip' in step) continue;
        waited++;
        assert.equal(step.entry.action, 'wait');
        assert.ok(step.entry.next && Date.parse(step.entry.next.at) > Date.parse(step.entry.at), JSON.stringify(step.entry.next));
    }
    assert.ok(waited > 0, 'some input waits');
});

test('the charge time matches the pump\'s measured runs to 56 °C', () => {
    const line = {...model.charge!, heatPerHour: 5.57, perKwh: -1.42, atStored: 6.23, producedPerHour: 5.9};
    const to = heatAt(tank, 56);
    const now = chargeMinutes(line, 177 * KWH_PER_LITRE, to), dec4 = chargeMinutes(line, 57 * KWH_PER_LITRE, to);
    assert.ok(now >= 45 && now <= 120, `6 Dec from 177 L: ${now} min, measured 90`);
    assert.ok(dec4 >= 75 && dec4 <= 150, `4 Dec from 57 L: ${dec4} min, measured 105`);
});
