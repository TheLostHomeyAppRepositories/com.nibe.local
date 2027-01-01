import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {HOME_CHOICES, homeAnswerFacts, houseAnswers, readHome} from '../lib/autopilot/home';
import {AutopilotCollector} from '../lib/autopilot/collector';
import {pairingAnswers} from '../lib/autopilot/pairing-answers';

test('only known answers are kept, and none at all is no home', () => {
    assert.deepEqual(readHome({heat: 'radiators', built: 1975, area: 'from_200', other: 'x'}), {heat: 'radiators', area: 'from_200'});
    for (const raw of [undefined, null, {}, {heat: 'coal'}]) assert.equal(readHome(raw), undefined);
});

test('the house model starts from what heats the home and when it was built', () => {
    assert.deepEqual(houseAnswers(undefined), {system: 'unknown', era: 'unknown'});
    assert.deepEqual(houseAnswers({area: '100_149', fire: 'often'}), {system: 'unknown', era: 'unknown'});
    assert.deepEqual(houseAnswers({heat: 'radiators', built: 'before_1960'}), {system: 'radiators', era: 'pre1960'});
    assert.deepEqual(houseAnswers({heat: 'underfloor', built: 'from_2000'}), {system: 'slab', era: '2000_or_later'});
    // A slab in an old house is a start far off: underfloor heating there counts as a light floor.
    assert.deepEqual(houseAnswers({heat: 'underfloor', built: '1960_1979'}), {system: 'wooden_floor', era: '1960_1979'});
    assert.deepEqual(houseAnswers({heat: 'underfloor'}), {system: 'wooden_floor', era: 'unknown'});
});

test('analytics gets the answers given and nothing for the others', () => {
    assert.deepEqual(homeAnswerFacts(undefined), {});
    assert.deepEqual(homeAnswerFacts({heat: 'both', fire: 'never'}), {home_heating: 'both', home_fireplace: 'never'});
});

test('answers count until the model has learned, and a learned model keeps the ones it learned from', async () => {
    let answers = houseAnswers(undefined);
    const collector: any = new AutopilotCollector({clock: {getTimezone: () => 'UTC'}}, '/nonexistent/home-test', () => {}, () => answers);
    const fit = () => collector.fitModel().catch(() => undefined);
    await fit();
    assert.deepEqual(collector.answers, {system: 'unknown', era: 'unknown'});
    answers = houseAnswers({heat: 'radiators', built: '1980_1999'});
    await fit();
    assert.deepEqual(collector.answers, answers);
    collector.readyAt = 1;
    const learnedFrom = answers;
    answers = houseAnswers({heat: 'underfloor', built: 'from_2000'});
    await fit();
    assert.deepEqual(collector.answers, learnedFrom);
});

test('pairing stores the answers on Heating only, and never an unknown one', () => {
    const home = {heat: 'radiators', built: 'nonsense'};
    assert.deepEqual(pairingAnswers('heating', {mode: 'off', home}, false).autopilotHome, {heat: 'radiators'});
    assert.equal('autopilotHome' in pairingAnswers('heating', {mode: 'off'}, false), false);
    assert.equal('autopilotHome' in pairingAnswers('hotwater', {mode: 'off', home}, false), false);
});

test('setup offers the same choices, named in every language', () => {
    const js = readFileSync('assets/pair/setup.js', 'utf8'), from = js.indexOf('var HOME = ');
    const offered = new Function(`${js.slice(from, js.indexOf('};', from) + 2)} return HOME;`)();
    assert.deepEqual(offered, HOME_CHOICES);
    for (const lang of ['en', 'sv', 'nl', 'de', 'no', 'da']) for (const file of [`locales/${lang}.json`, `.homeycompose/locales/${lang}.json`]) {
        const smart = JSON.parse(readFileSync(file, 'utf8')).pair.setup.smart;
        for (const key of ['title', 'learns', ...Object.entries(HOME_CHOICES).flatMap(([q, ids]) => [q, ...ids.map((id) => `${q}_${id}`)])])
            assert.ok(smart[`home_${key}`], `${file} home_${key}`);
    }
});
