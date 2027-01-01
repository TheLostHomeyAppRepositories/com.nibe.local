/** The Heat pump card's one band: what needs the owner, the most serious first. The rest of the card
 *  is pump-card.ts. Pure: the device gathers the figures, already worded. */

export type OverviewKind = 'heating' | 'hotwater' | 'pool' | 'cooling';
export const OVERVIEW_KINDS: OverviewKind[] = ['heating', 'hotwater', 'pool', 'cooling'];

export interface OverviewAlert {
    tone: 'bad' | 'warn';
    title: string;
    text?: string;
}

export interface AlertInput {
    /** The heat pump is not answering: the reason, worded. */
    offline?: string;
    /** The pump's alarm, worded; undefined with none standing. */
    alarm?: string;
    /** The function devices' warnings: problems before advice. */
    warnings: {text: string; advice: boolean}[];
}

export type Translate = (key: string, tokens?: Record<string, string | number>) => string;

/** A warning's first sentence as the band's title, the rest under it. */
export function splitWarning(text: string): {title: string; text?: string} {
    const at = text.search(/[.!?]\s/);
    if (at < 0) return {title: text.replace(/[.]$/, '')};
    return {title: text.slice(0, at), text: text.slice(at + 2).trim() || undefined};
}

/** No answer, then an alarm, then a problem, then advice. */
export function overviewAlert(i: AlertInput, t: Translate): OverviewAlert | undefined {
    const warning = i.warnings.find((w) => !w.advice) ?? i.warnings[0];
    return i.offline ? {tone: 'bad', title: t('offline_title'), text: i.offline}
        : i.alarm ? {tone: 'bad', title: t('alarm_title'), text: i.alarm}
            // A device warning is something to do, not a fault: amber, as the design has it.
            : warning ? {tone: 'warn', ...splitWarning(warning.text)} : undefined;
}
