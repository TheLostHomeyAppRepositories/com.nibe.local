import {HomeFacts, known} from './home-facts';
import type {HouseAnswers} from './house';

/** Heating setup's questions about the home, all optional. What heats it and when it was built give the
 *  house model its start (collector.ts); the rest only tells homes apart in analytics. Pure. */
export const HOME_CHOICES = {
    heat: ['radiators', 'underfloor', 'both'],
    built: ['before_1960', '1960_1979', '1980_1999', 'from_2000'],
    area: ['under_100', '100_149', '150_199', 'from_200'],
    type: ['detached', 'terraced', 'apartment'],
    fire: ['never', 'sometimes', 'often'],
} as const;
export type Home = {[Q in keyof typeof HOME_CHOICES]?: typeof HOME_CHOICES[Q][number]};

/** The answers setup or the store gave, without anything that is not one of the choices. Undefined
 *  when none is left. */
export function readHome(raw: any): Home | undefined {
    const home = Object.fromEntries(Object.entries(HOME_CHOICES)
        .filter(([q, choices]) => (choices as readonly unknown[]).includes(raw?.[q])).map(([q]) => [q, raw[q]]));
    return Object.keys(home).length ? home : undefined;
}

const ERA = {before_1960: 'pre1960', '1960_1979': '1960_1979', '1980_1999': '1980_1999', from_2000: '2000_or_later'} as const;

/** Where the house model starts. Underfloor heating counts as a concrete slab only in a home from 2000 on,
 *  else as a light floor: on one house's history (1 Jan 2027) a slab in an old house gave a 6 h error of
 *  0.49 K after a week against 0.31 K with no answers, a light floor 0.27–0.30 K whatever the age. */
export function houseAnswers(home: Home | undefined): HouseAnswers {
    const system = home?.heat === 'underfloor' ? (home.built === 'from_2000' ? 'slab' : 'wooden_floor') : home?.heat;
    return {system: system ?? 'unknown', era: home?.built ? ERA[home.built] : 'unknown'};
}

/** The answers as analytics has them (docs/analytics-taxonomy.md). */
export const homeAnswerFacts = (home: Home | undefined): HomeFacts => known({home_heating: home?.heat, home_built: home?.built,
    home_area: home?.area, home_type: home?.type, home_fireplace: home?.fire});
