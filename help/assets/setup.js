// The picker on your-setup.html. Everything it shows comes from setup-data.js, which is
// generated from the app (dev/build-help-setup.ts): this file holds no names of its own.
(function () {
  var data = window.SETUP_DATA;
  if (!data) return;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (text) {
    return String(text).replace(/[&<>"]/g, function (c) { return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]; });
  };
  var model = data.models[0].id;
  var picked = {};
  // Devices that exist only with their accessory.
  var ownPart = {pool: 'pool', cooling: 'cooling', solar: 'solar'};

  function row(r) {
    var tags = (r.repair ? 'Add in Repair · ' : '') + (r.setting ? 'Setting' : 'Reading') + (r.flow ? ' · <b>Flow card</b>' : '');
    return '<li><span class="t">' + esc(r.title) + '</span><span class="k">' + tags + '</span></li>';
  }
  function list(rows) { return '<ul class="rows">' + rows.map(row).join('') + '</ul>'; }

  function render() {
    var m = data.models.filter(function (x) { return x.id === model; })[0];
    var notWith = m.notWith || [];
    notWith.forEach(function (id) { delete picked[id]; });

    $('models').innerHTML = data.models.map(function (x) {
      return '<button type="button" data-model="' + esc(x.id) + '" aria-pressed="' + (x.id === model) + '">' + esc(x.name) + '</button>';
    }).join('');
    $('accessories').innerHTML = data.accessories.map(function (a) {
      var off = notWith.indexOf(a.id) >= 0;
      return '<button type="button" data-accessory="' + esc(a.id) + '" aria-pressed="' + !!picked[a.id] + '"' + (off ? ' disabled' : '') + '>'
        + esc(a.name) + (a.hint ? '<small>' + esc(a.hint) + '</small>' : '') + '</button>';
    }).join('');

    var has = {};
    m.builtIn.forEach(function (p) { has[p] = true; });
    var sensors = [];
    data.accessories.forEach(function (a) {
      if (!picked[a.id]) return;
      a.parts.forEach(function (p) { has[p] = true; });
      if (a.roomSensor) sensors.push(a.name);
    });
    var without = {};
    (m.without || []).forEach(function (w) { without[w.capability] = w.note; });

    var html = '';
    var names = [];
    data.devices.forEach(function (d) {
      if (d.id === 'room') {
        if (!sensors.length) return;
        names.push(sensors.length > 1 ? sensors.length + ' Room sensors' : 'Room sensor');
        html += '<div class="tile s3 dev"><h3>' + esc(d.name) + '<small>' + esc(d.sub) + '</small></h3>'
          + '<div class="from">From ' + esc(sensors.join(', ')) + '</div>'
          + list(data.rows.filter(function (r) { return r.device === 'room'; }))
          + '<p class="add">Add device › Nibe Live › Room sensor</p></div>';
        return;
      }
      if (ownPart[d.id] && !has[ownPart[d.id]]) return;
      var notes = [];
      var rows = data.rows.filter(function (r) {
        if (r.device !== d.id || (r.part && !has[r.part])) return false;
        if (without[r.capability]) { notes.push(without[r.capability]); return false; }
        return true;
      });
      if (!rows.length) return;
      names.push(d.name);
      var own = !!ownPart[d.id];
      var base = rows.filter(function (r) { return own || !r.part; });
      var groups = [];
      if (!own) rows.forEach(function (r) {
        if (!r.part) return;
        var g = groups.filter(function (x) { return x.part === r.part; })[0];
        if (!g) groups.push(g = {part: r.part, rows: []});
        g.rows.push(r);
      });
      html += '<div class="tile s3 dev"><h3>' + esc(d.name) + '<small>' + esc(d.sub) + '</small></h3>';
      groups.forEach(function (g) {
        html += '<div class="from">From ' + esc(data.parts[g.part]) + (m.builtIn.indexOf(g.part) >= 0 ? ', built in' : '') + '</div>' + list(g.rows);
      });
      if (base.length) {
        html += '<details' + (groups.length ? '' : ' open') + '><summary>' + (groups.length ? 'Plus ' : '') + base.length + ' '
          + (own ? 'readings and settings' : 'from your heat pump itself') + '</summary>' + list(base) + '</details>';
      }
      notes.forEach(function (note) { html += '<p class="gap">' + esc(note) + '</p>'; });
      html += '</div>';
    });

    $('summary').innerHTML = 'Your setup becomes <em>' + names.length + ' devices</em>: ' + esc(names.join(', '));
    $('devices').innerHTML = html;
    $('version').textContent = data.version;
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest && event.target.closest('.pick button');
    if (!button || button.disabled) return;
    var focus = button.dataset.model ? '[data-model="' + button.dataset.model + '"]' : '[data-accessory="' + button.dataset.accessory + '"]';
    if (button.dataset.model) model = button.dataset.model;
    else if (picked[button.dataset.accessory]) delete picked[button.dataset.accessory];
    else picked[button.dataset.accessory] = true;
    render();
    // The buttons are redrawn, so hand keyboard focus back to the one that was pressed.
    var again = document.querySelector('.pick ' + focus);
    if (again) again.focus();
  });
  render();
  // Shown only once there is something in them: without this script the page says so instead.
  ['picker', 'summary', 'asof'].forEach(function (id) { $(id).hidden = false; });
})();
