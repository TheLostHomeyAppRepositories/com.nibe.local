const icons = {
info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8.5v.1"/>',
away:'<rect x="3" y="7" width="18" height="13" rx="3"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M8 7v13m8-13v13"/>',
down:'<path d="m6 9 6 6 6-6"/>',
pump:'<path d="m2 10 10-8 10 8M4 9v12h16V9"/><path d="M9 17c-2-2 2-3 0-5m5 5c-2-2 2-3 0-5"/>',
plan:'<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
tank:'<path d="M12 2C10 6 5 10 5 14.5a7 7 0 0 0 14 0C19 10 14 6 12 2Z"/><path d="M8.8 14.3c0 1.8 1.1 3.2 2.9 3.5"/>',
cost:'<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18M8 16v1m4-4v4m4-2v2"/>',
more:'<path d="M10 3.5C7 7 4.5 10.2 4.5 13.6a5.9 5.9 0 0 0 9.3 4.8M10 3.5c1.5 1.7 2.9 3.4 3.9 5M18 11v7M14.5 14.5h7"/>',
bolt:'<path d="M13 2.5 5 13.5h6l-1 8 8-11h-6z"/>',
dev:'<path d="M3 4v16h18M6 15l4-5 5 3 6-8M6 8h1m4 0h1m4 0h1"/>'
};

function element(tag, style, text) {
    const node = document.createElement(tag);
    if (style) node.className = style;
    if (text != null) node.textContent = text;
    return node;
}

function icon(name) {
    const box = element('span');
    box.innerHTML = '<svg aria-hidden="true" class="icon ' + (name === 'down' ? 'arrow' : '') +
        '" viewBox="0 0 24 24">' + icons[name] + '</svg>';
    return box.firstChild;
}

function sections(parent, list) {
    for (const section of list || []) {
        if (parent.childElementCount) parent.append(element('hr'));
        if (section.title) parent.append(element('h3', '', section.title));
        if (section.intro) parent.append(element('p', '', section.intro));
        needs(parent, section.needs);
        for (const [label, value] of section.rows || []) {
            const row = element('div', 'row');
            row.append(element('span', '', label), element('b', '', value));
            parent.append(row);
        }
        for (const line of section.text?.split('\n') || []) parent.append(element('p', '', line));
        if (section.link && /^https:\/\//.test(section.link.url)) {
            const a = element('a', '', section.link.text);
            a.href = section.link.url;
            a.target = '_blank';
            a.rel = 'noopener';
            parent.append(a);
        }
    }
}

/** What a step waits for: a name and how far it is, with a bar where there is something to fill. */
function needs(parent, list) {
    for (const {label, value, part} of list || []) {
        const need = element('div', 'need');
        need.append(element('span', '', label), element('b', '', value));
        if (part !== undefined) {
            const bar = element('i'), fill = element('b');
            fill.style.width = 100 * part + '%';
            bar.append(fill);
            need.append(bar);
        }
        parent.append(need);
    }
}

function stages(list) {
    const box = element('ol', 'stages');
    for (const stage of list) {
        const item = element('li', stage.state), head = element('div', 'row');
        head.append(element('b', '', stage.name), element('small', '', stage.when));
        item.append(head);
        if (stage.text) item.append(element('p', '', stage.text));
        needs(item, stage.needs);
        box.append(item);
    }
    return box;
}

function disclosure(state, id, label) {
    const block = element('details');
    block.open = !!state[id];
    block.ontoggle = () => { if (block.isConnected) state[id] = block.open; };
    const title = element('summary', '', label);
    title.append(icon('down'));
    block.append(title);
    return block;
}

/** What the card's device does now, beside the title; with a spinner while it is being asked for. */
function context(text, style) {
    const node = element('span', ('context ' + (style || '')).trim(), text);
    if (style === 'busy') node.setAttribute('role', 'status');
    return node;
}

/** An amount the card counts to when another period is chosen (motion.js). */
function counted(node, key, amount) {
    if (Number.isFinite(amount)) Object.assign(node, {count:key, amount});
    return node;
}

function alertBand(alert) {
    const banner = element('div', 'banner');
    banner.append(element('strong', '', alert.title), alert.text || '');
    return banner;
}

function awayBox(away) {
    const box = element('div', 'away'), words = element('div');
    words.append(element('b', '', away.title));
    if (away.text) words.append(element('small', '', away.text));
    box.append(icon(away.icon || 'away'), words);
    return box;
}

function render(original, state) {
    if (original.kind === 'pump' && !original.boot) return pumpCard(original, state);
    const options = original.days || original.periods;
    const selected = options?.[state.tab || 0];
    let data = original;
    if (original.periods) {
        data = {...original, ...selected};
    } else if (original.days && selected.past) {
        const {labels} = original;
        const full = original.hasHeat && selected.heating.every(Number.isFinite);
        const total = full && selected.heating.reduce((a,b) => a+b, 0)
            .toLocaleString(original.language, {minimumFractionDigits:2, maximumFractionDigits:2});
        const water = selected.water.length ? labels.water + ' ' + selected.water.map(r => r.time).join(', ') : undefined;
        const heat = full ? labels.heat + ' · ' + total + ' kWh' : undefined;
        data = {...original, context:selected.label, lead:heat || water || labels.recordedLabel,
            sub:heat ? water : undefined, steps:undefined, warning:undefined};
    }
    const detail = element('div', 'detail');
    const summary = element('summary');
    const cap = element('div', 'cap');
    const label = element('div', 'label', data.title);
    const sign = data.kind === 'pump' ? 'unit' : data.kind;
    if (icons[sign]) label.prepend(icon(sign));
    cap.append(label);
    if (data.context) cap.append(context(data.context, data.on ? 'on' : data.run === 'starting' ? 'busy' : ''));
    if (data.ask) {
        const ask = element('button', 'ask');
        ask.setAttribute('aria-label', data.ask.label);
        ask.append(icon('more'));
        // On the card's title, which opens the card on a tap.
        ask.onclick = event => { event.preventDefault(); event.stopPropagation(); ask.replaceWith(context(data.ask.busy, 'busy')); state.press?.(); };
        cap.append(ask);
    }
    summary.append(cap);
    if (data.warning) summary.append(element('div', 'banner', data.warning));
    if (data.metrics?.length) {
        const values = element('div', 'values');
        for (const m of data.metrics) {
            const column = element('div');
            const [number, unit] = m.value.split(/\s+(?=°C$|L$|kW$)/);
            const metric = element('div', 'metric', number);
            if (unit) metric.append(element('span', 'unit', ' ' + unit));
            column.append(metric, element('small', '', m.label));
            values.append(column);
        }
        summary.append(values);
    }
    if (data.lead) {
        const lead = counted(element('div', 'lead', data.lead), 'total', data.total);
        if (data.kind === 'tank' && /^\d+ L$/.test(data.lead)) lead.replaceChildren(element('span', 'metric', data.lead));
        summary.append(lead);
    }
    if (data.sub || data.empty) summary.append(counted(element('div', data.good && !data.empty ? 'sub good' : 'sub', data.empty || data.sub), 'saved', data.saved));
    if (data.steps) {
        const steps = element('div', 'steps');
        for (const done of data.steps) {
            const step = element('i'), fill = element('b');
            fill.style.width = 100 * done + '%';
            step.append(fill);
            steps.append(step);
        }
        summary.append(steps);
    }
    if (data.boot) summary.append(...boot(data.boot, state));
    if (data.days && !data.boot) summary.append(...strip(data, selected));
    // While it learns the steps are the whole card; later the plan is, with the steps under it.
    if (data.stages && data.learns && !data.boot) detail.append(stages(data.stages));
    // The graphs come with the plan, whole.
    if (options && !data.boot) {
        const tabs = element('div', 'tabs');
        const pill = element('i');
        pill.style.width = 100 / options.length + '%';
        pill.style.left = 100 * options.indexOf(selected) / options.length + '%';
        const lane = element('span');
        lane.append(pill);
        tabs.append(lane);
        options.forEach((item, i) => {
            const button = element('button', '', item.label);
            button.setAttribute('aria-pressed', String(item === selected));
            button.onclick = () => {
                if (item === selected) return;
                state.open = true;
                state.tab = i;
                const from = place(card), replacement = render(original, state);
                card.replaceWith(replacement);
                replacement.querySelector('.tabs [aria-pressed=true]').focus({preventScroll:true});
                move(replacement, from, data, selected, item, state);
            };
            tabs.append(button);
        });
        detail.append(tabs);
        if (data.days) plan(detail, data, selected, state);
        else costs(detail, original, selected);
    }
    if (data.stages && !data.learns && !data.boot) detail.append(element('hr'), stages(data.stages));
    if (data.graph) detail.append(plot(data.graph, state));
    sections(detail, data.sections);
    const expandable = detail.childElementCount > 0;
    const card = element(expandable ? 'details' : 'div', data.stale ? 'stale' : '');
    card.id = data.kind;
    if (expandable) {
        cap.append(icon('down'));
        card.open = state.open;
        card.ontoggle = () => { if (card.isConnected) state.open = card.open; };
        card.append(summary, detail);
    } else {
        const single = element('div', 'wait');
        single.append(...summary.childNodes);
        card.append(single);
    }
    return card;
}

function onHomeyReady(Homey) {
    const root = document.getElementById('card');
    const language = navigator.language.slice(0,2).replace(/^n[bn]$/, 'no');
    const words = dictionary[language] || dictionary.en;
    const settings = Homey.getSettings() || {};
    const id = typeof settings.device === 'string' ? settings.device : settings.device?.id;
    const instance = Homey.getWidgetInstanceId?.();
    const query = new URLSearchParams({...id && {device:id}, ...instance && {instance}}).toString();
    const url = query ? '/?' + query : '/';
    const state = {look:settings.look, words};
    // What is open survives a reload, kept by the app. The chosen day and hour do not.
    const view = () => JSON.stringify({open:state.open, next:state.next, control:state.control, setup:state.setup});
    let saved;
    function remember() {
        if (!instance || saved === undefined || saved === view()) return;
        const previous = saved;
        saved = view();
        Homey.api('PUT', '/view', {instance, view:JSON.parse(saved)}).catch(() => { saved = previous; });
    }
    // After the card's own handlers. A toggle event doesn't bubble, so it is caught on its way down.
    for (const type of ['toggle', 'click']) root.addEventListener(type, () => setTimeout(remember), true);
    let raining, waking, last, signature, timer, shown, busy = false, again = false, pressing = false, turn = 0;
    const height = () => {
        const style = getComputedStyle(document.body);
        return Math.ceil(root.getBoundingClientRect().height + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom));
    };
    function theme() {
        const rgb = getComputedStyle(document.body).color.match(/\d+/g)?.map(Number);
        if (rgb) document.documentElement.dataset.theme = rgb[0]*.299 + rgb[1]*.587 + rgb[2]*.114 > 128 ? 'dark' : 'light';
    }
    function show(data) {
        // Until the last pixel has landed, what is newer waits.
        if (raining) { raining.next = data; return; }
        // Without the time it was asked, so a scene runs on.
        const key = JSON.stringify(data, function (name, value) { return name === 'at' && 'scene' in this ? undefined : value; });
        if (key === signature) return;
        // The heat pump answers in its scene before its card is drawn.
        if (shown?.boot?.scene === 'pump' && data.kind === 'pump' && !data.boot && !data.alert && !data.stale) {
            waking = data;
            if (!state.awake) {
                state.awake = true;
                setTimeout(() => {
                    const next = waking;
                    if (!next) return; // an error came first, and shows
                    shown = {kind:'pump', booted:true};
                    show(next);
                }, 1300);
            }
            return;
        }
        // The plan is shown in its scene before the card opens with it. Without one there is nothing to show.
        const plans = data.events?.length || data.graph && data.metrics[1];
        if (['plan', 'duel'].includes(shown?.boot?.scene) && data.kind === shown.kind && !data.boot && plans && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
            waking = data;
            state.lead = data.lead ?? data.metrics[1].label + ' ' + data.metrics[1].value;
            if (!state.found) {
                state.found = performance.now();
                setTimeout(() => {
                    const next = waking;
                    if (!next) return;
                    shown = {kind:next.kind, booted:true};
                    show(next);
                }, 2300);
            }
            return;
        }
        waking = undefined;
        if (data.boot) state.awake = state.found = undefined;
        const focus = [...root.querySelectorAll('summary, button, a')].indexOf(document.activeElement);
        const before = root.firstElementChild, tall = before?.offsetHeight;
        const scene = state.found && shown?.booted && before?.querySelector('.scene'), from = scene && before.getBoundingClientRect(), at = scene && scene.getBoundingClientRect();
        const node = data.loading || !data.kind ? element('div', 'wait', data.empty || words.loading) : render(data, state);
        root.replaceChildren(node);
        if (shown && (shown.boot || shown.booted) && data.kind) {
            land(node, before, tall);
            const ends = scene && burst(node, scene, {left:at.left-from.left, top:at.top-from.top, width:at.width});
            if (ends) {
                raining = {};
                setTimeout(() => { const {next} = raining; raining = undefined; if (next) show(next); }, ends * 1000);
            }
            if (data.days && !data.boot && node.open) drawOut(node, data, data.days[state.tab || 0], state);
        }
        else if (shown?.graph && data.graph && data.kind === 'tank' && shown.run !== data.run) moveTank(node, before, tall, shown, data, state);
        else if (!data.boot && shown?.kind && shown.kind === data.kind && !shown.empty && !data.empty && !shown.stale && !data.stale && typeof arrive === 'function') arrive(node, before, shown, data, state);
        signature = key;
        shown = data;
        if (focus >= 0) root.querySelectorAll('summary, button, a')[focus]?.focus({preventScroll:true});
    }
    async function refresh() {
        if (busy || pressing) {
            again = true;
            return;
        }
        busy = true;
        again = false;
        clearTimeout(timer);
        const mine = turn;
        let timeout, delay = 60000;
        try {
            theme();
            const failure = new Promise((_, reject) => { timeout = setTimeout(reject, 12000); });
            const {view:left, ...data} = await Promise.race([Homey.api('GET', url, {}), failure]);
            if (mine !== turn) return; // asked before a press: its answer is older
            if (saved === undefined) {
                Object.assign(state, left);
                saved = view();
            }
            show(data);
            remember(); // a save that failed, e.g. while the app restarted
            if (data.loading || data.boot || data.soon) delay = 6000;
            else if (!data.empty) last = new Date();
        } catch {
            if (mine !== turn) return;
            // Clear time-sensitive claims immediately. Never restore an old dashboard from disk.
            show({empty: last ? words.offline + ' · ' + words.last.replace('__time__',
                last.toLocaleTimeString(undefined, {hour:'2-digit',minute:'2-digit'})) : words.error});
            delay = 15000;
        } finally {
            clearTimeout(timeout);
            busy = false;
            clearTimeout(timer);
            if (!pressing) timer = setTimeout(refresh, again ? 0 : delay);
        }
    }
    /** More hot water: the app answers with the plan as it is with the run in it. */
    state.press = async () => {
        if (pressing) return;
        pressing = true;
        turn++;
        signature = undefined; // drawn again whatever the answer, so the button works again
        clearTimeout(timer);
        // Long enough to follow. A heat pump that refuses says so sooner.
        const pause = ms => new Promise(done => setTimeout(done, ms)), from = performance.now();
        let timeout, answer, hold = 500;
        try {
            const late = new Promise((_, reject) => { timeout = setTimeout(reject, 12000); });
            const {view:_, ...data} = await Promise.race([Homey.api('POST', query ? '/more?' + query : '/more', {}), late]);
            answer = data;
            if (!data.warning) hold = 4800;
        } catch {
            answer = {...shown, warning:shown.ask?.failed};
        }
        clearTimeout(timeout);
        await pause(from + hold - performance.now());
        show(answer);
        // Nothing newer until the card has moved there and its state has been read.
        if (hold > 500) await pause(3600);
        pressing = false;
        timer = setTimeout(refresh, again ? 0 : 20000);
    };
    theme();
    show({loading:true});
    Homey.ready({height:height()});
    const observer = new ResizeObserver(() => Homey.setHeight(height()));
    observer.observe(root);
    // The app says when something changed, such as a hot water run that started (app.ts `cardsChanged`).
    Homey.on?.('cards', what => {
        if (!document.hidden && (what !== 'litres' || shown?.kind === 'tank' || shown?.kind === 'pump')) refresh();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    // Homey's way out of a widget: a plain link does nothing in the app.
    root.addEventListener('click', event => {
        const link = event.target.closest('a[href]');
        if (!link || !Homey.popup) return;
        event.preventDefault();
        Homey.popup(link.href)?.catch?.(() => {});
    });
    refresh();
}
