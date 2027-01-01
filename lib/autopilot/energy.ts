/** What a day's electricity cost, as text. */
import {moneyText} from './savings';

/** Currencies whose unit is worth about a quarter of a euro or less: a day's cost is written in whole
 *  units ("149 kr"). The rest round to 10 cents ("€5.30"), about the same step in money. */
const SMALL_UNIT = new Set(['SEK', 'NOK', 'DKK', 'ISK', 'CZK', 'PLN', 'HUF', 'RON', 'JPY', 'ZAR']);

/** A day's cost as an owner reads a bill, not to the öre. */
export function dayCostText(v: number, language: string, currency: string): string {
    const code = currency.toUpperCase();
    if (SMALL_UNIT.has(code) || !/^[A-Z]{3}$/.test(code)) return moneyText(Math.round(v), 0, language, currency);
    return moneyText(Math.round(v * 10) / 10, 2, language, currency);
}
