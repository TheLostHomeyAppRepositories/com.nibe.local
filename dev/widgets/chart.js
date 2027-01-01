// Shared SVG coordinates keep every series aligned as Homey resizes the card.
function chart(height, title) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'plot');
    svg.setAttribute('viewBox', '0 0 306 ' + height);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', title);
    function draw(tag, attrs, text) {
        const node = document.createElementNS(svg.namespaceURI, tag);
        for (const [k,v] of Object.entries(attrs)) node.setAttribute(k, v);
        if (text != null) node.textContent = text;
        svg.append(node);
        return node;
    }
    return {svg, draw};
}

// A soft path through points: monotone cubic, so it never passes a value that was not there.
function smooth(points) {
    const rise = points.slice(1).map(([x, y], i) => (y - points[i][1]) / (x - points[i][0]));
    const slope = points.map((_, i) => {
        const a = rise[i-1] ?? rise[i], b = rise[i] ?? a;
        return a * b > 0 ? 2 * a * b / (a + b) : 0;
    });
    return points.map(([x, y], i) => {
        if (!i) return 'M' + x.toFixed(1) + ' ' + y.toFixed(1);
        const [px, py] = points[i-1], third = (x - px) / 3;
        return 'C' + [px + third, py + slope[i-1] * third, x - third, y - slope[i] * third, x, y].map(v => v.toFixed(1)).join(' ');
    }).join('');
}

// Each point leans a little on its neighbours, so a jittery reading draws calmly. `keep` names the points that must not move.
function soften(values, keep) {
    return values.map((v, i) => keep(i) || ![values[i-1], v, values[i+1]].every(Number.isFinite) ? v
        : (values[i-1] + 2*v + values[i+1]) / 4);
}

// A tap picks an hour, a drag follows the finger, and a tap on the picked hour lets it go.
// A finger that turns out to scroll the dashboard picks nothing. `paint` draws the hour, -1 for none.
// `sides` is where the hours start and end, as shares of the drawing's width.
function picker(plot, n, hour, first, paint, sides = [0, 1]) {
    const select = i => {
        if (i === hour) return;
        hour = i;
        paint(i);
    };
    const clamp = i => Math.max(0, Math.min(n-1, i));
    plot.tabIndex = 0;
    plot.onkeydown = e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            select(hour < 0 ? clamp(first) : clamp(hour + (e.key === 'ArrowLeft' ? -1 : 1)));
        } else if (e.key === 'Escape') select(-1);
    };
    const hit = e => {
        const box = plot.querySelector('svg').getBoundingClientRect();
        return clamp(Math.floor(((e.clientX-box.left) / box.width - sides[0]) * n / (sides[1]-sides[0])));
    };
    let started, before;
    plot.onpointerdown = e => {
        if (!plot.querySelector('svg')) return;
        plot.setPointerCapture(e.pointerId);
        started = before = hour;
        select(hit(e));
    };
    plot.onpointermove = e => { if (plot.hasPointerCapture(e.pointerId) && hit(e) !== hour) { started = undefined; select(hit(e)); } };
    plot.onpointerup = () => { if (started === hour) select(-1); };
    plot.onpointercancel = () => select(before);
    paint(hour);
}

// Where a level's name goes, between `from` and `to` along it: the nearest place, above or below,
// that no line runs through. `lines` holds each line's points; below, the name stays above `bottom`.
function beside(name, level, from, to, bottom, lines) {
    const width = 6.6 * name.length;
    let best;
    for (let x = from; x === from || x + width <= to; x += 6) {
        const left = Math.min(x, 306-width);
        const near = lines.map(line => line.filter(p => p[0] > left-8 && p[0] < left+width+8).map(p => p[1]));
        for (const up of [true, false]) {
            let y = level + (up ? -5 : 14);
            // A line with points on both sides of the name crosses it, even with none inside.
            const crosses = ys => ys.some(v => v < y+3) && ys.some(v => v > y-11);
            for (let ys, i = 0; i <= lines.length && (ys = near.find(crosses)); i++) y = up ? Math.min(...ys) - 6 : Math.max(...ys) + 15;
            const away = Math.abs(y - 4 - level);
            if ((up || y <= bottom) && (!best || away < best.away - 1)) best = {x:left, y, away};
        }
    }
    return best;
}

function key(style, name) {
    const item = element('span', 'key ' + style, name);
    item.prepend(element('i'));
    return item;
}
