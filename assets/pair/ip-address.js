/* Shared pump discovery and gateway connection form. */

(function () {
    var statusEl = document.getElementById('discovery-status');
    var gateway = statusEl.dataset.series === 'f';
    Homey.setTitle(gateway ? 'NIBE F-Series' : 'NIBE S-Series');
    Homey.emit('setup_screen', {screen: 'ip_address'}, function () {});
    if (gateway) {
        var heading = document.querySelector('#discovery-status').parentElement.querySelector('.pair-hero-title');
        heading.removeAttribute('data-i18n');
        heading.textContent = Homey.__('pair.gateway.title');
    }
    var version = 0;
    var connecting = false;
    var listEl = document.getElementById('pump-list');
    var refreshEl = document.getElementById('refresh');
    var manualEl = document.getElementById('manual');
    var progressEl = document.getElementById('progress');
    var barEl = document.getElementById('discovery-bar');
    var settings = document.getElementById('gateway-settings');
    var select = document.getElementById('gateway-type');
    var port = document.getElementById('gateway-port');
    var unit = document.getElementById('gateway-unit');

    function validGateway() {
        if (!gateway) return true;
        if (settings.hidden) return false;
        var invalid = settings.querySelector('input:invalid');
        if (invalid) {
            statusEl.textContent = Homey.__('pair.gateway.invalid');
            invalid.reportValidity();
        }
        return !invalid;
    }
    function gatewayOptions() {
        return gateway ? {addressMode: select.value, port: Number(port.value), unitId: Number(unit.value)} : {};
    }
    function proceedWith(ipaddress) {
        if (connecting || !validGateway()) return;
        connecting = true;
        invalidate();
        Homey.showLoadingOverlay();
        Homey.emit('ip_address_entered', Object.assign({ipaddress: ipaddress}, gatewayOptions()), function (err, result) {
            connecting = false;
            Homey.hideLoadingOverlay();
            if (err) {
                statusEl.textContent = err.message || String(err);
                manualEl.open = true;
                document.getElementById('ipaddress').value = ipaddress;
            } else if (result) Homey.showView('detect');
        });
    }

    Homey.on('discovery_progress', function (progress) {
        if (progress.request !== version || !progress.total) return;
        barEl.style.width = Math.round((progress.done / progress.total) * 100) + '%';
    });

    function renderPumps(pumps) {
        listEl.innerHTML = '';
        pumps.forEach(function (pump) {
            var item = document.createElement('button');
            item.type = 'button';
            item.className = 'pump-item';

            var glyph = document.createElement('span');
            glyph.className = 'pump-glyph';
            glyph.setAttribute('aria-hidden', 'true');
            glyph.innerHTML = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">'
                + '<path d="M10 8V4a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 22 4v16a1.5 1.5 0 0 1-1.5 1.5H16M14 6.5h4"/>'
                + '<rect x="1.7" y="10.9" width="11.6" height="10.6" rx="1.5"/>'
                + '<circle cx="7.5" cy="16.2" r="2.5" stroke-width="1.65"/></svg>';
            item.appendChild(glyph);

            var body = document.createElement('span');
            body.className = 'pump-body';
            var name = document.createElement('strong');
            name.textContent = Homey.__('pair.discover.pump');
            body.appendChild(name);
            var addr = document.createElement('div');
            addr.className = 'pump-detail';
            addr.textContent = pump.address
                + (typeof pump.outdoorTemperature === 'number'
                    ? '  ·  ' + Homey.__('pair.discover.outdoor') + ' ' + pump.outdoorTemperature + ' °C'
                    : '');
            body.appendChild(addr);
            item.appendChild(body);

            var chev = document.createElement('span');
            chev.className = 'pump-chevron';
            chev.setAttribute('aria-hidden', 'true');
            item.appendChild(chev);

            item.onclick = function (e) {
                e.preventDefault();
                proceedWith(pump.address);
            };
            listEl.appendChild(item);
        });
    }


    var diagnostics = document.createElement('details');
    diagnostics.className = 'discovery-details';
    diagnostics.hidden = true;
    statusEl.after(diagnostics);
    function scanFailed(err, manual) {
        statusEl.textContent = Homey.__(manual ? 'pair.setup.scan_failed' : 'pair.setup.options_failed');
        if (!err) return;
        var title = document.createElement('summary');
        title.textContent = Homey.__('pair.setup.details');
        diagnostics.replaceChildren(title, document.createTextNode(err.message || String(err)));
        diagnostics.open = false;
        diagnostics.hidden = false;
    }
    function invalidate() {
        version++;
        diagnostics.hidden = true;
        listEl.replaceChildren();
        statusEl.textContent = Homey.__('pair.discover.refresh');
        progressEl.style.display = 'none';
        refreshEl.style.display = 'inline-block';
    }
    function discover() {
        invalidate();
        if (!validGateway()) return;
        var request = version;
        refreshEl.style.display = 'none';
        manualEl.style.display = 'block';
        progressEl.style.display = 'block';
        barEl.style.width = '3%';
        statusEl.textContent = Homey.__('pair.discover.searching');
        Homey.emit('discover', Object.assign({request: request}, gatewayOptions()), function (err, pumps) {
            if (request !== version) return;
            progressEl.style.display = 'none';
            refreshEl.style.display = 'inline-block';
            if (err || !pumps || !pumps.length) {
                if (err) scanFailed(err, true);
                else statusEl.textContent = Homey.__(gateway ? 'pair.setup.gateway_check' : 'pair.discover.none_found');
                manualEl.open = true;
                return;
            }
            statusEl.textContent = Homey.__(pumps.length === 1 ? 'pair.discover.confirm' : 'pair.discover.found');
            renderPumps(pumps);
        });
    }
    manualEl.querySelector('form').onsubmit = function (e) {
        e.preventDefault();
        proceedWith(document.getElementById('ipaddress').value.trim());
    };
    function loadOptions() {
        diagnostics.hidden = true;
        manualEl.style.display = 'none';
        refreshEl.style.display = 'none';
        Homey.emit('get_connection_options', {}, function (err, options) {
            var modes = options && options.addressModes || {};
            if (err || (gateway && !Object.keys(modes).length)) {
                scanFailed(err, false);
                refreshEl.style.display = 'inline-block';
                refreshEl.onclick = loadOptions;
                return;
            }
            refreshEl.onclick = discover;
            Object.keys(modes).forEach(function (id) {
                var option = document.createElement('option');
                option.value = id; option.textContent = modes[id].label; select.appendChild(option);
            });
            settings.hidden = !gateway;
            select.onchange = discover;
            port.oninput = unit.oninput = invalidate;
            discover();
        });
    }
    loadOptions();
})();
