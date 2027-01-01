/* First pairing step (S-series): what the app adds to Homey, one page per part. Every figure is an
   example: nothing has been read from the heat pump yet. S-series only, because Autopilot and the
   litres of hot water left don't exist on the F-series. */
/* global Homey, nibeIcon */

(function () {
    Homey.emit('setup_screen', {screen: 'intro'}, function () {});
    var t = function (key) { return Homey.__('pair.intro.' + key); };
    var shared = function (key) { return Homey.__('dashboard.' + key); };
    var language = document.documentElement.lang;
    var visual = document.querySelector('.intro-visual');
    var title = document.querySelector('.intro-text h2');
    var line = document.querySelector('.intro-text p');
    var dots = document.querySelector('.intro-dots');
    var next = document.getElementById('intro-next');
    var skip = document.getElementById('intro-skip');

    function number(value, decimals) {
        return value.toLocaleString(language, {minimumFractionDigits: decimals, maximumFractionDigits: decimals});
    }
    function price() {
        var currency = {sv: 'SEK', no: 'NOK', da: 'DKK'}[language];
        return (currency ? 17.56 : 1.64).toLocaleString(language, {style: 'currency', currency: currency || 'EUR'});
    }
    function el(tag, className, content) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        [].concat(content === undefined ? [] : content).forEach(function (part) { node.append(part); });
        return node;
    }
    function roleIcon(role) {
        var icon = nibeIcon(role);
        icon.classList.add('is-' + role);
        return icon;
    }
    function svg(height, shapes) {
        var ns = 'http://www.w3.org/2000/svg';
        var node = document.createElementNS(ns, 'svg');
        node.setAttribute('viewBox', '0 0 288 ' + height);
        shapes.forEach(function (shape) {
            var rect = document.createElementNS(ns, 'rect');
            rect.setAttribute('class', shape[0]);
            rect.setAttribute('rx', 2);
            ['x', 'y', 'width', 'height'].forEach(function (name, i) { rect.setAttribute(name, shape[i + 1]); });
            node.appendChild(rect);
        });
        return node;
    }

    // ---- Devices: tiles as in Homey
    function devices() {
        return el('div', 'intro-tiles', [
            ['heating', number(22.6, 1) + ' °C'],
            ['hotwater', '103 L'],
            ['main', Homey.__('autopilot.overview.now_heating')],
            ['pool', number(28, 1) + ' °C'],
            ['cooling', Homey.__('Off')],
            ['solar', number(1.4, 1) + ' kW']
        ].map(function (tile) {
            return el('div', 'intro-tile', [roleIcon(tile[0]), el('strong', '', t('device_' + tile[0])), el('span', '', tile[1])]);
        }));
    }

    // ---- Widgets: the collapsed cards of Heat pump, Hot water and Energy costs
    // The widgets' own icons (dev/widgets/card.js, pump.js).
    var ICONS = {
        pump: '<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M9.5 6.5h5M6 12h12"/>',
        tank: '<path d="M12 2C10 6 5 10 5 14.5a7 7 0 0 0 14 0C19 10 14 6 12 2Z"/><path d="M8.8 14.3c0 1.8 1.1 3.2 2.9 3.5"/>',
        cost: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18M8 16v1m4-4v4m4-2v2"/>'
    };
    function head(icon, name, state) {
        var mark = el('i', 'intro-icon is-' + icon);
        mark.innerHTML = '<svg viewBox="0 0 24 24">' + ICONS[icon] + '</svg>';
        return el('div', 'intro-head', [mark, el('strong', '', name), el('span', '', state || '')]);
    }
    function figure(value, unit, label) {
        return el('div', 'intro-figure', [el('strong', '', value), unit ? ' ' + unit : '', el('small', '', label)]);
    }
    function widgets() {
        return el('div', '', [
            el('div', 'intro-card', [
                head('pump', shared('pump'), [el('i', 'intro-on'), number(2.1, 1) + ' kW']),
                el('div', 'intro-figures', [
                    figure(number(22.6, 1), '°C', Homey.__('pair.setup.thermostat_zone_target').replace('__value__', number(22.5, 1))),
                    figure('103', 'L', shared('water'))
                ])
            ]),
            el('div', 'intro-card', [
                head('tank', shared('waterCard')),
                el('div', 'intro-figures', [
                    figure('103', 'L', shared('available')),
                    figure('15:30', '', shared('plannedHeating')),
                    figure('85', 'L', shared('expectedUse'))
                ])
            ]),
            el('div', 'intro-card', [
                head('cost', shared('cost'), shared('today')),
                figure(price(), '', t('device_heating') + ' + ' + t('device_hotwater') + ' · ' + number(16.2, 2) + '\u00a0kWh')
            ])
        ]);
    }

    // ---- Energy: one row per device
    function energy() {
        return el('div', 'intro-card intro-energy', [
            ['heating', t('device_heating'), 11.9, 4.1],
            ['hotwater', t('device_hotwater'), 4.3, 2.9],
            ['main', Homey.__('autopilot.energy.idle'), 0.7]
        ].map(function (row) {
            var fill = el('i');
            fill.className = 'is-' + row[0];
            fill.style.width = Math.round(row[2] / 14 * 100) + '%';
            var amount = el('span', 'intro-amount', number(row[2], 1) + ' kWh');
            if (row[3]) amount.appendChild(el('small', '', 'COP ' + number(row[3], 1)));
            return el('div', 'intro-row', [roleIcon(row[0]), el('div', '', [el('strong', '', row[1]), el('span', 'intro-bar', fill)]), amount]);
        }));
    }

    // ---- Flows: two of the app's own cards
    function flows() {
        return el('div', 'intro-card intro-flow', [
            el('small', '', t('flow_when')),
            el('div', '', [roleIcon('hotwater'), el('span', '', t('flow_low').replace('__litres__ L', '60\u00a0L'))]),
            el('small', '', t('flow_then')),
            el('div', '', [roleIcon('hotwater'), el('span', '', t('flow_more'))])
        ]);
    }

    // ---- Autopilot: an example day, heating raised in cheap hours and lowered in expensive ones
    var PRICES = [62, 58, 55, 54, 56, 64, 88, 120, 128, 112, 92, 80, 70, 64, 60, 68, 92, 124, 134, 118, 96, 82, 72, 66];
    function autopilot() {
        var hours = el('div', 'intro-hours', ['00', '06', '12', '18', '24'].map(function (h) { return el('span', '', h); }));
        return el('div', 'intro-card', [
            el('strong', '', shared('today')),
            el('small', '', shared('price')),
            svg(62, PRICES.map(function (p, i) { return ['is-price', i * 12 + 1, 62 - p * 0.44, 10, p * 0.44]; })),
            el('small', '', t('device_heating')),
            svg(50, PRICES.map(function (p, i) {
                var shift = Math.max(-22, Math.min(22, (84 - p) * 0.7));
                return [shift > 0 ? 'is-more' : 'is-less', i * 12 + 1, shift > 0 ? 25 - shift : 25, 10, Math.abs(shift)];
            })),
            hours
        ]);
    }

    var pages = [['devices', devices], ['widgets', widgets], ['energy', energy], ['flows', flows], ['autopilot', autopilot]];
    var page = 0;
    function show(index) {
        page = Math.max(0, Math.min(pages.length - 1, index));
        var last = page === pages.length - 1;
        visual.dataset.page = pages[page][0];
        visual.replaceChildren(pages[page][1]());
        title.textContent = t(pages[page][0]);
        line.textContent = t(pages[page][0] + '_line');
        dots.replaceChildren.apply(dots, pages.map(function (_, i) { return el('i', i === page ? 'is-on' : ''); }));
        next.textContent = last ? t('continue') : t('next');
        // Keeps its place on the last page, so the main button doesn't move under the finger.
        skip.style.visibility = last ? 'hidden' : '';
    }
    function leave() { Homey.showView('firmware'); }

    next.onclick = function () { if (page === pages.length - 1) leave(); else show(page + 1); };
    skip.onclick = leave;
    var start = null;
    var area = document.getElementById('intro');
    area.addEventListener('touchstart', function (e) {
        start = e.touches.length === 1 ? [e.touches[0].clientX, e.touches[0].clientY] : null;
    }, {passive: true});
    area.addEventListener('touchend', function (e) {
        if (!start) return;
        var x = e.changedTouches[0].clientX - start[0];
        var y = e.changedTouches[0].clientY - start[1];
        start = null;
        if (Math.abs(x) > 50 && Math.abs(x) > 2 * Math.abs(y)) show(page + (x < 0 ? 1 : -1));
    }, {passive: true});

    Homey.setTitle('Nibe Live');
    show(0);
}());
