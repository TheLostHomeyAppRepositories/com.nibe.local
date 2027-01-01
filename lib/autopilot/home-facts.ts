/** What kind of home Autopilot runs in, for analytics: broad groups only, never the figure itself
 *  (docs/analytics-taxonomy.md), so a weak result can be told from a hard house. Pure. */
export type HomeFacts = Record<string, string | number | boolean>;

/** The facts that are known. */
export const known = (facts: Record<string, string | number | boolean | undefined>): HomeFacts =>
    Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined)) as HomeFacts;

/** How long the house holds heat, h (model.ts `envelopeTau`). */
export const holdsHeatGroup = (hours: number | undefined) => hours === undefined || !(hours > 0) ? undefined
    : hours < 24 ? '<24h' : hours < 48 ? '24-48h' : hours <= 96 ? '48-96h' : '>96h';

/** The hot water tank, L. */
export const tankGroup = (litres: number | null | undefined) => !litres || !(litres > 0) ? undefined
    : litres < 150 ? '<150' : litres <= 200 ? '150-200' : litres <= 300 ? '201-300' : '>300';

/** People in the home, as answered in setup. */
export const householdGroup = (people: number | undefined) => people === undefined || !(people > 0) ? undefined
    : people <= 2 ? '1-2' : people <= 4 ? '3-4' : '5+';
