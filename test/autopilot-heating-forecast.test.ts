import {test} from 'node:test';
import assert from 'node:assert/strict';
import {curveViewOf, heatingForecast, wiredOf} from '../lib/autopilot/heating-forecast';
import {FIELDS, History, roomControlOff} from '../lib/autopilot/history';

test('the forecast runs as far as the weather does, with the outdoor correction and the last price carried', () => {
    const weather = new Map([10, 11, 12].map((s) => [s, {te: 1, gtiS: 100, gtiE: 50, gtiW: 0}]));
    const prices = new Map([[8, {price: 3}], [11, {price: 5}]]);
    const out = heatingForecast(10, weather, prices, () => -0.5);
    assert.deepEqual(out.map((s) => s.price), [3, 5, 5]);
    assert.ok(out.every((s) => s.te === 0.5 && s.sun === 100 && s.sunE === 50));
    assert.equal(heatingForecast(10, weather, new Map(), () => 0)[0].price, 1);
    assert.equal(heatingForecast(9, weather, prices, () => 0).length, 0);
});

test('the wired BT1 model and the curve\'s view come from the history', () => {
    const history = new History(200);
    for (let k = 0; k < 100; k++)
        history.put(1000 + k, {...Object.fromEntries(FIELDS.map((f) => [f, NaN])), te: 3, bt1: 5.3, flags: 0} as any);
    const wired = wiredOf(history)!;
    assert.ok(Math.abs(wired.lag - 3) < 1e-9);
    assert.ok(Math.abs(wired.offset - 2.3) < 1e-6);
    assert.ok(Math.abs(curveViewOf(history)! - 5.3) < 1e-6);
});

test('room control counts as off when 202 says so or the offset answers', () => {
    const v = (roomctl: number, hoffset: number) => ({...Object.fromEntries(FIELDS.map((f) => [f, NaN])), roomctl, hoffset}) as any;
    assert.equal(roomControlOff(v(0, NaN)), true);
    assert.equal(roomControlOff(v(1, 2)), true); // zone firmware: 202 stuck on, 30 answers with the loop off
    assert.equal(roomControlOff(v(1, NaN)), false);
    assert.equal(roomControlOff(undefined), false);
});
