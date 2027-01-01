import Homey from 'homey';
import {destroyAllConnections} from './lib/connection';
import {announceRelease} from './lib/release-announcements';
import {errorEntry, readJournal, record} from './lib/crash-journal';
import {VIEWS_SETTING, widgetView, withWidgetView} from './lib/widget-view';
import {CONSENT_SETTING, SHOWN_SETTING, analyticsConsent, appVersion, initAnalytics, noteShown, refreshConsent, track} from './lib/analytics';
import {keepCrash, refreshErrorReports, reportRejection, startErrorReports} from './lib/error-reports';
import {API_VERSIONS, CompanionError, fresh, priceSummary, readAwayRequest, readBoostRequest, readDateQuery, readSettingsPatch} from './lib/companion';
import {DAY_TYPE_SETTING, awayOn, readDayType} from './lib/autopilot/day-type';
import {AWAY_DEFAULT_C, AWAY_UNTIL_SETTING, readAwayUntil} from './lib/autopilot/away';
import {rangeFacts} from './lib/autopilot/live';
import {readInsightsWindow} from './lib/companion-insights';
import {devSyslogActive, startDevSyslog} from './lib/dev-syslog';
import {StartPart, startUp} from './lib/autopilot/start-up';
import {startMemProbe} from './lib/mem-probe';

/** Each range's band (°C each side of the thermostat), from the live limits. */
function rangeBands() {
  const f = rangeFacts();
  return {comfort: f.comfort.band, balanced: f.balanced.band, save: f.save.band};
}

const STARTING_S = 120;

/** What each card waits for after a start: its kind, its title and its scene. */
const CARDS: Record<string, [string, string, StartPart]> = {overview: ['pump', 'pump', 'pump'], day_plan: ['plan', 'plan', 'plan'],
  hotwater_tank: ['tank', 'waterCard', 'water'], savings: ['cost', 'cost', 'costs']};

class NibeApp extends Homey.App {

  /** One reference each, so onUninit() removes the listeners onInit() added. */
  private readonly onUnhandledRejection = (reason: any) => {
    reportRejection(reason); // before the line below, which would count it as caught
    this.error('Unhandled promise rejection:', reason?.stack ?? reason?.message ?? reason);
    record(errorEntry('rejection', reason));
  };

  private readonly onUncaught = (error: any) => {
    record(errorEntry('uncaught', error));
    keepCrash(error);
  };

  async onUninit() {
    destroyAllConnections();
    process.off('unhandledRejection', this.onUnhandledRejection);
    process.off('uncaughtExceptionMonitor', this.onUncaught);
  }

  async onInit() {
    startDevSyslog(this.homey); // first, so every line after it reaches dev logging
    if (devSyslogActive()) startMemProbe(this.homey);
    // A rejected promise nobody awaited is otherwise invisible here: Homey's app host doesn't
    // print one, so the only symptom is a device that quietly stopped updating. Everything that
    // can reject on a poll now has its own .catch, and this is the net under them — it names the
    // app in the log rather than letting the reason disappear.
    process.on('unhandledRejection', this.onUnhandledRejection);
    // Best effort only. An abrupt exit can preempt UDP delivery.
    process.on('uncaughtExceptionMonitor', this.onUncaught);
    record({kind: 'start'});

    // The single init for the whole app lifecycle. Without stored consent this touches nothing.
    initAnalytics(this.homey, (...args) => this.log(...args), (...args) => this.error(...args));
    startErrorReports(this.homey, (...args) => this.log(...args));
    track('Started App', {app_version: appVersion()});

    // The settings page toggles consent by writing the setting directly (the same way it already
    // reads the alarm history). Listening here is what makes that a real switch rather than a
    // stored preference nothing acts on — withdrawal takes effect on the next event, not next boot.
    this.homey.settings.on('set', (key: string) => {
      if (key !== CONSENT_SETTING) return;
      refreshConsent(this.homey);
      refreshErrorReports();
    });

    void announceRelease(this.homey).catch(error => this.error('Release announcement failed:', error));

    this.registerDashboard();

    this.log('Nibe Live app has been initialized');
    // Cards left open through a restart ask again now, not at their next try.
    this.cardsChanged();
  }

  /** Every Heating and Hot water device, the ones Autopilot runs first. */
  private autopilotDevices(): any[] {
    const devices = Object.values(this.homey.drivers.getDrivers()).flatMap((driver: any) => driver.getDevices() as any[]);
    return devices.filter((d) => d.role === 'heating' || d.role === 'hotwater')
      .sort((a, b) => Number(b.smartMode?.() === 'autopilot' || b.smartMode?.() === 'test')
        - Number(a.smartMode?.() === 'autopilot' || a.smartMode?.() === 'test'));
  }

  private mainDevices(): any[] {
    return Object.values(this.homey.drivers.getDrivers()).flatMap((driver: any) => driver.getDevices() as any[])
      .filter((d) => d.role === 'main');
  }

  /** Current process start for older clients. Crash history lives on the syslog receiver. */
  crashJournal() {
    return readJournal();
  }

  /** A widget's endpoint was asked (widgets/<id>/api.js): it is on a dashboard. Feeds the
   *  `widgets` install property, only with consent. Never throws: the widget's data comes first. */
  widgetShown(id: string) {
    try {
      if (!analyticsConsent(this.homey)) return;
      const {save, changed} = noteShown(this.homey.settings.get(SHOWN_SETTING), id, Date.now());
      if (save) this.homey.settings.set(SHOWN_SETTING, save);
      if (changed)
        for (const driver of Object.values(this.homey.drivers.getDrivers()) as any[]) driver.syncInstallProfile?.();
    } catch (error) {
      this.error('Noting a shown widget failed:', error);
    }
  }

  /** What a card on a dashboard is sent: its data, and how this card was left. */
  widgetCard(id: string, query: {device?: string; instance?: string}) {
    this.widgetShown(id);
    return {...this.dashboardWidget(id, query.device), view: widgetView(this.homey.settings.get(VIEWS_SETTING), query.instance)};
  }

  /** More hot water, pressed on the hot water card. Answers with the card as it is then: starting, or why not. */
  async widgetMore(query: {device?: string; instance?: string}) {
    let failed = false;
    try {
      const device = this.widgetDevice('hotwater_tank', query.device);
      if (!device) throw new Error('No hot water device');
      await device.boostHotwater(true);
      device.hotwaterAutopilot?.pressed();
    } catch (error) {
      this.error('More hot water from the card failed:', error);
      failed = true;
    }
    return {...this.widgetCard('hotwater_tank', query), ...failed ? {warning: this.homey.__('autopilot.tank.failed')} : {}};
  }

  private cardsTimer?: any;
  private cardsWhat?: 'litres' | null;
  /** Something the cards show changed now: they ask again at once, not at their next minute. Waits for
   *  the rest of the poll it came in, and sends several changes as one. `litres`: only the hot water left. */
  cardsChanged(what: 'litres' | null = null) {
    this.cardsWhat = this.cardsTimer && this.cardsWhat !== what ? null : what;
    this.cardsTimer ??= this.homey.setTimeout(() => {
      this.cardsTimer = undefined;
      Promise.resolve().then(() => this.homey.api.realtime('cards', this.cardsWhat ?? null)).catch((error) => this.error('Cards not told:', error));
    }, 1000);
  }

  saveWidgetView(body: {instance?: unknown; view?: unknown}) {
    const views = withWidgetView(this.homey.settings.get(VIEWS_SETTING), body?.instance, body?.view);
    if (!views) throw new Error('Invalid widget view');
    this.homey.settings.set(VIEWS_SETTING, views);
  }

  // The composed manifest is the allowlist. Only a staged developer build includes cost_check.
  private registerDashboard() {
    for (const id of Object.keys(this.homey.manifest.widgets ?? {})) {
      const widget = (this.homey as any).dashboards?.getWidget?.(id);
      widget?.registerSettingAutocompleteListener('device', async (query: string) => this.widgetDevices(id)
        .map(d => ({id: String(d.getData().id), name: d.getName()}))
        .filter(d => !query || d.name.toLowerCase().includes(query.toLowerCase())));
    }
  }

  private widgetDevices(id: string) {
    if (id === 'hotwater_tank')
      return this.autopilotDevices().filter(d => d.role === 'hotwater');
    return this.mainDevices();
  }

  private widgetDevice(id: string, selected: unknown): any {
    const devices = this.widgetDevices(id);
    const matches = (d: any) => String(d.getData().id) === String(selected);
    let device = selected ? devices.find(matches) : devices[0];
    // A savings card may name a function's device. Resolve only its own pump.
    if (id === 'savings' && selected && !device) {
      const child = this.autopilotDevices().find(matches);
      const address = child?.getSettings().address;
      device = address && this.mainDevices().find(d => d.getSettings().address === address);
    }
    return device;
  }

  dashboardWidget(id: string, selected: unknown) {
    if (!Object.prototype.hasOwnProperty.call(this.homey.manifest.widgets ?? {}, id)) throw new Error('Unknown widget');
    const device = this.widgetDevice(id, selected);
    if (!device) {
      if (process.uptime() < STARTING_S) {
        const [kind, title, part] = CARDS[id] ?? [];
        return part ? {kind, title: this.homey.__('dashboard.' + title), boot: startUp(this.homey, part)} : {loading: true};
      }
      const key = id === 'hotwater_tank' ? 'savings.pick_hotwater' : 'energy.pick';
      return {empty: this.homey.__('autopilot.' + key)};
    }
    try {
      switch (id) {
        case 'overview': return device.overviewWidget();
        case 'day_plan': return device.dayPlanWidget();
        case 'hotwater_tank': return device.hotwaterTankWidget();
        case 'savings': return device.savingsWidget();
        case 'cost_check': return device.costCheckWidget();
        default: throw new Error('Unknown widget');
      }
    } catch (error) {
      this.error('Dashboard widget', id, error);
      return {empty: this.homey.__('autopilot.widget.error')};
    }
  }

  // ---- Companion API v1 (api.ts, lib/companion.ts): the companion web app's own routes ----

  /** Every device of every pump, by pump host (the address setting). */
  private pumps(): Map<string, any[]> {
    const out = new Map<string, any[]>();
    for (const d of Object.values(this.homey.drivers.getDrivers()).flatMap((driver: any) => driver.getDevices() as any[])) {
      const host = String(d.getSettings?.().address ?? '');
      if (!host) continue;
      out.set(host, [...out.get(host) ?? [], d]);
    }
    return out;
  }

  /** One pump's devices by role: `pump` names its host, the first pump when left out. */
  private companionPump(pump: unknown): {host: string; by: (role: string) => any} {
    const pumps = this.pumps();
    if (!pumps.size && process.uptime() < STARTING_S) throw new CompanionError('starting', 'the app is starting, try again shortly');
    const host = pump === undefined || pump === '' ? [...pumps.keys()][0] : String(pump);
    const devices = host === undefined ? undefined : pumps.get(host);
    if (!devices) throw new CompanionError('not_found', 'no such heat pump', 'pump');
    return {host, by: (role) => devices.find((d) => d.role === role)};
  }

  private companionNeed(device: any, what: string): any {
    if (!device) throw new CompanionError('unavailable', `${what} is not paired on this heat pump`);
    return device;
  }

  /** The home's Away, as Main's switch and the Flow cards hold it. */
  private companionAway(heating: any) {
    const on = awayOn(readDayType(this.homey.settings.get(DAY_TYPE_SETTING)));
    const until = on ? readAwayUntil(this.homey.settings.get(AWAY_UNTIL_SETTING)) : undefined;
    return {on, until: until ?? null, temperature: heating ? heating.awayTemperature() : AWAY_DEFAULT_C};
  }

  private companionSettings(heating: any, hotwater: any) {
    return {
      // `ranges`: how far indoor may move under each range (°C), the live limits themselves, so
      // The companion app never carries its own copy of them.
      heating: heating ? {range: heating.heatingRange(), ranges: rangeBands(), setpoint: heating.homeThermostat(), sensors: []} : null,
      hotwater: hotwater ? {reserve: hotwater.minimumLitres(), maxC: null} : null,
      away: {defaultTemperature: heating ? heating.awayTemperature() : AWAY_DEFAULT_C},
    };
  }

  /** One companion route. Throws `CompanionError` (code first in the message) for Homey to answer 500. */
  async companion(route: string, query: Record<string, unknown> = {}, body?: unknown) {
    const now = Date.now();
    // Writes reach the pump, and the pump or a device can refuse for a reason the owner can act on
    // ("Room-sensor control is off"): that reason goes back as `unavailable`, not a bare failure.
    if (route === 'settings/write' || route === 'away' || route === 'hotwater/boost') {
      try { return await this.companionRoute(route, query, body, now); } catch (e) {
        if (e instanceof CompanionError) throw e;
        throw new CompanionError('unavailable', e instanceof Error ? e.message : String(e));
      }
    }
    return this.companionRoute(route, query, body, now);
  }

  private async companionRoute(route: string, query: Record<string, unknown>, body: unknown, now: number) {
    if (route === 'meta') {
      // Before the devices are up, an answer would say "no heat pump" and the companion app would keep it.
      if (!this.pumps().size && process.uptime() < STARTING_S) throw new CompanionError('starting', 'the app is starting, try again shortly');
      const timezone = this.homey.clock.getTimezone();
      const pumps = [...this.pumps()].map(([host, devices]) => {
        const by = (role: string) => devices.find((d) => d.role === role);
        return {pump: host, model: String(devices[0]?.getSettings?.().heatpump_type ?? ''),
          functions: devices.map((d) => d.role),
          autopilot: {...by('heating') ? {heating: by('heating').smartMode()} : {}, ...by('hotwater') ? {hotwater: by('hotwater').smartMode()} : {}}};
      });
      const ledger = [...this.pumps().values()].flat().find((d) => d.role === 'heating' || d.role === 'hotwater');
      return {api: API_VERSIONS, app: {version: appVersion()},
        homey: {name: '', language: this.homey.i18n.getLanguage(), timezone, currency: ledger?.priceCurrency() ?? ''}, pumps};
    }
    const {by} = this.companionPump(query.pump);
    const heating = by('heating'), hotwater = by('hotwater');
    switch (route) {
      case 'status': {
        const prices = heating?.heatingPriceSlots() ?? [];
        return fresh({
          heating: heating ? heating.heatingNow(now) : null,
          hotwater: hotwater ? hotwater.hotwaterNow(now) : null,
          away: this.companionAway(heating),
          price: priceSummary(prices.length ? prices : hotwater?.hotwaterPriceSlots(now) ?? [], now),
        }, now);
      }
      case 'plan': {
        const h = this.companionNeed(heating, 'Heating');
        const water = hotwater?.hotwaterCharges(now) ?? {charges: []};
        const plan = h.heatingPlan(now, water.charges, water.pricesUntil);
        if (!plan) throw new CompanionError('unavailable', 'Autopilot heating has no plan yet');
        return fresh(plan, now);
      }
      case 'history/month':
        // Combined report for the selected pump.
      {
        const month = readDateQuery(query.month, 'month');
        const payload = this.companionNeed(heating ?? hotwater, 'Heating or Hot water').monthSavings(month);
        // The findings need Heating's history and sensors; a pump without Heating has none.
        const findings = heating ? await heating.monthFindings(month, now)
          : {hotwater: null, coolestRoom: null, coolestRoomStatus: 'unavailable'};
        return fresh({...payload, ...findings}, now);
      }
      case 'insights':
      {
        const h = this.companionNeed(heating, 'Heating');
        return fresh(await h.insightsHistory(readInsightsWindow(query, now, h.heatingSeasonStart(now)), now, by('main')?.getData?.().id), now);
      }
      case 'history/day':
        return fresh(await this.companionNeed(heating, 'Heating').dayHistory(readDateQuery(query.date, 'date'),
          query.timeline === '1' ? now : undefined), now);
      case 'settings':
        return this.companionSettings(heating, hotwater);
      case 'settings/write': {
        const patch = readSettingsPatch(body, {setpoint: heating?.setpointLimits() ?? {min: 5, max: 30}});
        // Every device a field needs, before anything is written.
        if (patch.heating || patch.away) this.companionNeed(heating, 'Heating');
        if (patch.away?.defaultTemperature !== undefined && !heating.hasAwayTemperature())
          throw new CompanionError('unavailable', 'the Away temperature needs Autopilot heating');
        if (patch.heating?.range !== undefined) await heating.setAutopilotProfile(patch.heating.range);
        if (patch.heating?.setpoint !== undefined) await heating.setSetpoint(patch.heating.setpoint);
        if (patch.away?.defaultTemperature !== undefined) await heating.setAwayTemperature(patch.away.defaultTemperature);
        return this.companionSettings(heating, hotwater);
      }
      case 'away': {
        const request = readAwayRequest(body, now);
        const main = by('main') ?? heating ?? hotwater;
        const driver = this.companionNeed(main, 'Main')?.driver;
        if (!request.on) {
          await driver.setAway(false, undefined, 'device');
          return this.companionAway(heating);
        }
        // The trip's temperature first, so heating plans straight for it. Without Autopilot
        // heating there is no Away temperature: Away is hot water's alone, and the temperature moot.
        if (request.temperature !== undefined && heating?.hasAwayTemperature()) await heating.setAwayTemperature(request.temperature);
        const kept = this.companionAway(heating);
        const until = request.until === undefined ? (kept.on ? kept.until : null) : request.until;
        await driver.setAway(true, until ?? undefined, 'device');
        return this.companionAway(heating);
      }
      case 'hotwater/boost': {
        const request = readBoostRequest(body);
        const water = this.companionNeed(hotwater, 'Hot water');
        await water.boostHotwater(request.on);
        return water.hotwaterNow(Date.now());
      }
      default:
        throw new CompanionError('not_found', `no route ${route}`);
    }
  }

}

module.exports = NibeApp;
