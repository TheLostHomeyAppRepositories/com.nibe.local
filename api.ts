/** The app's Web API: the companion app's routes (below), and one read-only endpoint that returns exactly what a dashboard widget is sent,
 *  to check a widget against live data without a phone:
 *  GET /api/app/com.nibe.local/widget/<savings|hotwater_tank|day_plan|overview|cost_check|crashes>?device=<data id>.
 *  It needs an owner's token like any app endpoint, and writes nothing. */
module.exports = {
  async getWidgetData({homey, params, query}: {homey: any; params: {id: string}; query: {device?: string}}) {
    const app = homey.app;
    return params.id === 'crashes' ? app.crashJournal() : app.dashboardWidget(params.id, query.device);
  },

  // Companion API v1 (lib/companion.ts, app.ts `companion`): the companion web app's routes. Not public:
  // Homey checks the owner's session, which needs `homey.app.control`.
  async companionGet({homey, params, query}: {homey: any; params: {route: string}; query: Record<string, unknown>}) {
    if (!['meta', 'status', 'plan', 'settings', 'insights'].includes(params.route)) throw new Error(`not_found: no route ${params.route}`);
    return homey.app.companion(params.route, query);
  },
  async companionHistory({homey, params, query}: {homey: any; params: {kind: string}; query: Record<string, unknown>}) {
    if (params.kind !== 'month' && params.kind !== 'day') throw new Error(`not_found: no route history/${params.kind}`);
    return homey.app.companion(`history/${params.kind}`, query);
  },
  async companionSettings({homey, query, body}: {homey: any; query: Record<string, unknown>; body: unknown}) {
    return homey.app.companion('settings/write', query, body);
  },
  async companionAway({homey, query, body}: {homey: any; query: Record<string, unknown>; body: unknown}) {
    return homey.app.companion('away', query, body);
  },
  async companionBoost({homey, query, body}: {homey: any; query: Record<string, unknown>; body: unknown}) {
    return homey.app.companion('hotwater/boost', query, body);
  },
};
