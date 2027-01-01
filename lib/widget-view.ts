/** How a dashboard card was left: open or closed, and which of the Heat pump card's rows. Homey reloads the cards after an app restart, so
 *  the app keeps this per card, under Homey's id for it. */
export const VIEWS_SETTING = 'widgetViews';
/** Cards remembered: a removed card never says so, so the ones changed longest ago go. */
const KEEP = 40;
const KEYS = ['open', 'next', 'control', 'setup'] as const;
export type WidgetView = Partial<Record<typeof KEYS[number], boolean>>;
type Views = Record<string, WidgetView>;

const viewsIn = (stored: unknown): Views => stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Views : {};

export function widgetView(stored: unknown, instance: unknown): WidgetView | undefined {
    const views = viewsIn(stored);
    return typeof instance === 'string' && Object.prototype.hasOwnProperty.call(views, instance) ? views[instance] : undefined;
}

/** The stored cards with this one's view set; undefined when the request names no card. */
export function withWidgetView(stored: unknown, instance: unknown, view: unknown): Views | undefined {
    if (typeof instance !== 'string' || !instance || instance.length > 200 || !view || typeof view !== 'object') return undefined;
    const kept = Object.fromEntries(KEYS.flatMap(key => {
        const value = (view as Record<string, unknown>)[key];
        return typeof value === 'boolean' ? [[key, value]] : [];
    }));
    const others = Object.entries(viewsIn(stored)).filter(([id]) => id !== instance);
    return Object.fromEntries([...others.slice(1 - KEEP), [instance, kept]]);
}
