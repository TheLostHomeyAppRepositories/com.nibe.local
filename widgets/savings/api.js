'use strict';

module.exports = {
  async getData({homey, query}) {
    return homey.app.widgetCard('savings', query);
  },

  async saveView({homey, body}) {
    return homey.app.saveWidgetView(body);
  },
};
