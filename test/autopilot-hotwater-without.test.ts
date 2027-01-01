import {test} from 'node:test';
import assert from 'node:assert/strict';
import {extraLoss, heatPerRun, reheated} from '../lib/autopilot/hotwater-without';

const tank = {litres: 175, inletC: 8}, medium = {startC: 48, stopC: 51}, loss = {base: 0, perKwh: 0.01, samples: 70};
const none = {base: 0, perKwh: 0, samples: 0};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test('a run is due after the heat measured for a 3 degree fall, and scales with the tank', () => {
    assert.ok(Math.abs(heatPerRun(tank, medium) - 1.2) < 0.1);
    assert.ok(Math.abs(heatPerRun({...tank, litres: 350}, medium) / heatPerRun(tank, medium) - 2) < 1e-9);
    assert.ok(heatPerRun(tank, {startC: 42, stopC: 50}) > heatPerRun(tank, medium));
});

test('hot water is heated again in the hour the start is reached, never before it was used', () => {
    const drawn = Array.from({length: 24}, (_, h) => (h === 19 ? 6 : 0));
    const heat = reheated(drawn, tank, medium, none);
    assert.ok(heat[19] > 5);
    assert.equal(sum(heat.slice(0, 19)), 0);
});

test('little use waits in a big tank, and a loss alone still heats now and then', () => {
    const drawn = Array.from({length: 24}, (_, h) => (h === 7 || h === 19 ? 1 : 0));
    const big = reheated(drawn, {...tank, litres: 500}, medium, none);
    assert.ok(big[7] > 0 && big[7] < 1.5 * heatPerRun({...tank, litres: 500}, medium));
    assert.ok(sum(reheated(new Array(24).fill(0), tank, medium, loss)) > 0);
});

test('a clock change day has 23 or 25 hours', () => {
    for (const n of [23, 25]) assert.equal(reheated(new Array(n).fill(0.3), tank, medium, loss).length, n);
});

test('a warmer tank than the one Autopilot kept loses more, a cooler one less', () => {
    assert.ok(extraLoss([80, 120], 24, tank, medium, loss) > 0);
    assert.ok(extraLoss([80, 120], 24, {...tank, litres: 350}, medium, loss) > extraLoss([80, 120], 24, tank, medium, loss));
    assert.ok(extraLoss([400, 400], 24, tank, medium, loss) < 0);
});
