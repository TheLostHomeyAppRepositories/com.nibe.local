// The Heat pump card (lib/autopilot/pump-card.ts): the indoor temperature on a scale, a line per
// function over the price, and rows that open. Every position arrives as a share of the line.
Object.assign(icons, {
unit:'<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M9.5 6.5h5M6 12h12"/>',
pool:'<path d="M3 16c1.5 1.4 3 1.4 4.5 0s3-1.4 4.5 0 3 1.4 4.5 0 3-1.4 4.5 0M3 20c1.5 1.4 3 1.4 4.5 0s3-1.4 4.5 0 3 1.4 4.5 0 3-1.4 4.5 0M8 13V5.5a2 2 0 0 1 4 0M16 13V5.5a2 2 0 0 0-4 0M8 9h8"/>',
cooling:'<path d="M12 2v20M3.5 7l17 10M20.5 7l-17 10M9.5 3.5 12 6l2.5-2.5M9.5 20.5 12 18l2.5 2.5"/>'
});
const functionIcon = {heating:'pump', hotwater:'tank', pool:'pool', cooling:'cooling'};
const share = v => (100 * v).toFixed(2) + '%';

function placed(style, left, width) {
    const node = element('i', style);
    node.style.left = share(left);
    if (width != null) node.style.width = share(width);
    return node;
}

function indoor(hero) {
    const box = element('div', 'hero');
    const [number, unit] = hero.value.split(/\s+(?=°C$)/);
    const big = element('div', 'big', number);
    if (unit) big.append(element('span', 'unit', ' ' + unit));
    box.append(big);
    if (!hero.scale) return box;
    const {low, high, now, target} = hero.scale;
    const scale = element('div', 'scale');
    scale.setAttribute('role', 'img');
    scale.setAttribute('aria-label', hero.label);
    if (low) {
        scale.append(placed('span', low.at, high.at - low.at));
        for (const end of [low, high]) {
            const text = element('small', '', end.text);
            text.style.left = share(end.label);
            scale.append(text);
        }
    }
    if (target != null) scale.append(placed('aim', target));
    scale.append(placed('dot', now));
    box.append(scale);
    return box;
}

function strip(data) {
    const grid = element('div', data.now ? 'strip' : 'strip plain');
    if (data.now) grid.style.setProperty('--now', share(data.now.at));
    const add = (style, iconName, label, name) => {
        const head = element('div', 'lane on-' + style);
        head.append(icon(iconName), element('span', '', label));
        if (name && name !== label) head.setAttribute('aria-label', name + ': ' + label);
        const line = element('div', 'line on-' + style);
        grid.append(head);
        if (!data.now) return line;
        grid.append(line);
        const track = element('div', 'day');
        line.append(track);
        return track;
    };
    for (const lane of data.lanes) {
        const line = add(lane.kind, functionIcon[lane.kind], lane.label, lane.name);
        if (!lane.bars) continue;
        if (lane.kind === 'hotwater' || !lane.bars.length) line.append(element('i', 'base'));
        for (const bar of lane.bars) line.append(placed(lane.kind === 'heating' ? 'bar l' + bar.level : 'bar', bar.from, bar.to - bar.from));
    }
    if (data.price) {
        const line = add('price', 'cost', data.price.label);
        const n = data.price.bars.length;
        data.price.bars.forEach((bar, i) => {
            if (!bar) return;
            const node = placed(bar.high ? 'bar high' : 'bar', i / n, 1 / n);
            node.style.height = Math.max(6, 100 * bar.height).toFixed(1) + '%';
            line.append(node);
        });
    }
    if (data.now) {
        const ticks = element('div', 'ticks');
        for (const tick of data.ticks) {
            const text = element('small', tick.at ? tick.at < 1 ? '' : 'last' : 'first', tick.text);
            text.style.left = share(tick.at);
            ticks.append(text);
        }
        ticks.append(element('small', 'now', data.now.text));
        grid.append(ticks, element('i', 'cursor'));
    }
    return grid;
}

/** The Dial view: today as a clock with 24 hours, midnight at the top. Heating is the ring, thicker the more it
 *  heats, hot water its blue parts, and the lines outside the hours with the highest prices. */
function dial(data) {
    const NS = 'http://www.w3.org/2000/svg', turn = 2 * Math.PI, gap = .005;
    const svg = document.createElementNS(NS, 'svg');
    const draw = (tag, style, attributes, text) => {
        const node = document.createElementNS(NS, tag);
        node.setAttribute('class', style);
        for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
        if (text != null) node.textContent = text;
        svg.append(node);
    };
    const point = (r, at) => (93 + r * Math.sin(turn * at)).toFixed(2) + ' ' + (93 - r * Math.cos(turn * at)).toFixed(2);
    const piece = (style, r, from, to) => {
        if (to - from < .001) return;
        const middle = (from + to) / 2;
        draw('path', style, {d: `M${point(r, from)}A${r} ${r} 0 0 1 ${point(r, middle)}A${r} ${r} 0 0 1 ${point(r, to)}`});
    };
    // What has been is faded, so a step under way is drawn in two.
    const arc = (style, r, from, to) => {
        const now = Math.min(to, Math.max(from, data.now.at));
        piece(style + ' past', r, from, now);
        piece(style, r, now, to);
    };
    svg.setAttribute('viewBox', '0 0 186 186');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', [data.hero.label, data.now.text].join(', '));
    const heating = data.lanes.find(l => l.kind === 'heating')?.bars || [];
    const water = data.lanes.find(l => l.kind === 'hotwater')?.bars || [];
    // Hours nothing is known of keep a thin ring.
    let known = 0;
    for (const bar of [...heating, {from:1}]) {
        if (bar.from - known > .02) piece('base', 66, known, bar.from);
        known = bar.to;
    }
    for (const bar of heating) arc('heat l' + bar.level, 66, bar.from + gap, bar.to - gap);
    for (const bar of water) {
        piece('cut', 66, bar.from - gap, bar.to + gap);
        arc('water', 66, bar.from, bar.to);
    }
    const bars = data.price?.bars || [], n = bars.length;
    for (let i = 0; i < n; i++) {
        if (!bars[i]?.high) continue;
        const from = i;
        while (bars[i + 1]?.high) i++;
        arc('price', 79, from / n, (i + 1) / n);
    }
    for (const mark of data.marks) {
        // A little further out to the sides, clear of the price lines.
        const x = 93 + 93 * Math.sin(turn * mark.at), y = 97 - 89 * Math.cos(turn * mark.at);
        draw('text', 'hour', {x: x.toFixed(2), y: y.toFixed(2)}, mark.text);
    }
    draw('path', 'hand gap', {d: `M${point(56, data.now.at)}L${point(76, data.now.at)}`});
    draw('path', 'hand', {d: `M${point(56, data.now.at)}L${point(76, data.now.at)}`});
    const {low, high} = data.hero.scale || {};
    draw('text', 'degrees', {x: 93, y: low ? 98 : 104}, data.hero.value.replace(' °C', '°'));
    if (low) draw('text', 'spread', {x: 93, y: 117}, low.text + '–' + high.text);
    const box = element('div', 'dial'), side = element('div', 'side');
    for (const lane of data.lanes) {
        const row = element('div', 'fact on-' + lane.kind), words = element('div');
        if (lane.fill == null) row.append(icon(functionIcon[lane.kind]));
        else {
            const tank = element('span', 'tank'), level = element('i');
            level.style.height = share(lane.fill);
            tank.append(level);
            row.append(tank);
        }
        words.append(element('b', '', lane.label));
        if (lane.name !== lane.label) row.setAttribute('aria-label', lane.name + ': ' + lane.label);
        if (lane.sub) words.append(element('small', '', lane.sub));
        row.append(words);
        side.append(row);
    }
    box.append(svg, side);
    return box;
}

function pumpCard(data, state) {
    const card = element('div', data.stale ? 'stale' : '');
    card.id = 'pump';
    const cap = element('div', 'cap');
    const label = element('div', 'label', data.title);
    label.prepend(icon('unit'));
    cap.append(label);
    if (data.power || data.doing) {
        const now = element('span', data.doing?.active ? 'context on' : 'context', data.power || data.doing.text);
        if (data.doing && data.power) now.setAttribute('aria-label', data.doing.text + ', ' + data.power);
        cap.append(now);
    }
    card.append(cap);
    if (data.empty) {
        card.append(element('div', 'sub', data.empty));
        return card;
    }
    if (data.alert) card.append(alertBand(data.alert));
    if (data.away) card.append(awayBox(data.away));
    // Only that it is on. Nothing the heat pump tells says whether the limit is what stopped it.
    if (data.limit) card.append(awayBox({title: data.limit, icon: 'bolt'}));
    // Without a plan there is no day to put on a dial.
    if (state.look === 'dial' && data.now && data.hero) card.append(dial(data));
    else {
        if (data.hero) card.append(indoor(data.hero));
        card.append(strip(data));
    }
    if (data.soon) card.append(...boot(data.soon, state));
    for (const row of data.rows) {
        const block = disclosure(state, row.id, row.title);
        const body = element('div', 'body');
        for (const e of row.events || []) {
            const item = element('div', 'event on-' + e.kind);
            item.append(icon(functionIcon[e.kind]), element('b', '', e.title), element('em', '', e.time));
            if (e.text) item.append(element('small', '', e.text));
            body.append(item);
        }
        if (!row.events) sections(body, [{...row, title:undefined}]);
        block.append(body);
        card.append(block);
    }
    return card;
}
