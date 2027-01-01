'use strict';

module.exports = {
  async getData({homey, query}) {
    return homey.app.widgetCard('hotwater_tank', query);
  },

  async more({homey, query}) {
    return homey.app.widgetMore(query);
  },

  async saveView({homey, body}) {
    return homey.app.saveWidgetView(body);
  },
};
