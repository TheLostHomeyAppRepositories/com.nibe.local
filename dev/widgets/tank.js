// Slanted lines across a run somebody asked for, cut at its edges.
function stripes({x, y, width, height}) {
    const lines = [];
    for (let c = 5; c < width + height; c += 5) {
        const a = Math.max(0, c - height), b = Math.min(width, c);
        lines.push('M' + (x+a) + ' ' + (y+c-a) + 'L' + (x+b) + ' ' + (y+c-b));
    }
    return lines;
}

// Today from midnight: the litres left, the heating, and the use by hour: so far, expected, and what a busy day adds.
function plot(graph, state) {
    const {recorded, series, now, times, used, expected, more, extra, heats, labels} = graph;
    const W = 306, floor = 114, base = 214, n = times.length, x = h => W * h / n, slot = k => x(k/4);
    const held = recorded.map((v, k) => k <= now ? v : series[k]);
    const most = Math.max(40, ...held.filter(Number.isFinite)), y = v => floor - 74 * v / most;
    const current = Math.floor(now/4);
    // An hour's use from the axis up; the hour under way has some of each.
    const parts = times.map((_, h) => [[used[h], 1], [expected[h], 'var(--usual)'], [more?.[h], 'var(--busy)']]);
    const busiest = Math.max(1, ...parts.map(p => p.reduce((sum, [v]) => sum + (v || 0), 0))), tall = v => 62 * v / busiest;
    const litres = v => Number.isFinite(v) ? Math.round(v) + ' L' : '—';
    // Peaks, lows, an empty tank and the reading now keep their figure.
    const soft = soften(held, k => k === now || held[k] === 0 || (held[k-1] - held[k]) * (held[k+1] - held[k]) > 0);
    // One line through the readings there are, so a missing one leaves no hole.
    const points = (from, to) => soft.flatMap((v, k) => k >= from && k <= to && Number.isFinite(v) ? [[slot(k), y(v)]] : []);
    const past = points(0, now), ahead = points(now, soft.length-1);
    // The line fades from the next planned heating on.
    const next = slot(heats.find(heat => heat.planned)?.from ?? soft.length);
    const use = h => h < current ? used[h] : (used[h] || 0) + expected[h];
    const useText = h => litres(use(h)) + (more?.[h] >= 1 ? ' · ' + labels.busy + ' ' + litres(use(h) + more[h]) : '');
    const box = element('div', 'scrub');
    const paint = hour => {
        state.hour = hour < 0 ? undefined : times[hour];
        const level = hour < 0 ? undefined : litres(held[Math.min(4*hour + 2, held.length-1)]);
        const words = [labels.available, level, labels.use, hour < 0 ? extra && labels.busy + ' ' + extra : useText(hour)];
        const {svg, draw} = chart(232, words.filter(Boolean).join(', '));
        const text = (tx, ty, value, anchor, style) => draw('text', {x:tx, y:ty, 'text-anchor':anchor || 'start', class:style || ''}, value);
        if (hour >= 0) draw('rect', {x:x(hour), y:18, width:x(1), height:base-18, rx:2, fill:'var(--fg)', opacity:.1});
        let free = 0;
        for (const {from, to, time, planned, manual, near = 1} of heats) {
            const area = {x:slot(from), y:34, width:slot(to-from), height:floor-34, fill:'var(--warm)'};
            // On its way from planned to running (motion.js), `near` of it.
            if (near < 1) draw('rect', {...area, rx:2, 'fill-opacity':.07 + .23*near, stroke:'var(--warm)', 'stroke-opacity':1-near, 'stroke-dasharray':'3 3'});
            else draw('rect', planned ? {...area, rx:2, 'fill-opacity':.07, stroke:'var(--warm)', 'stroke-dasharray':'3 3'} : {...area, opacity:.3});
            if (manual) for (const d of stripes(area)) draw('path', {d, stroke:'var(--warm)', 'stroke-width':1, opacity:.4*near});
            // Its time above it, unless the one before is too close.
            const middle = Math.max(18, Math.min(W-18, slot((from+to)/2)));
            if (middle-18 < free) continue;
            text(middle, 30, time, 'middle', 'heat');
            free = middle + 20;
        }
        const dots = {'stroke-dasharray':'.5 5', 'stroke-linecap':'round'};
        for (const [line, style] of [[past, {}], [ahead.filter(p => p[0] <= next), dots], [ahead.filter(p => p[0] >= next), {...dots, opacity:.5}]]) {
            if (line.length < 2) continue;
            const d = smooth(line);
            if (line === past) draw('path', {d:d + 'V' + floor + 'H' + line[0][0] + 'Z', fill:'var(--water)', opacity:.3});
            draw('path', {d, fill:'none', stroke:'var(--water)', 'stroke-width':2.2, 'stroke-linejoin':'round', ...style});
        }
        for (const at of [floor, base]) draw('path', {d:'M0 ' + at + 'H' + W, stroke:'var(--line)'});
        draw('path', {d:'M' + slot(now) + ' 34V' + base, stroke:'var(--muted)', 'stroke-dasharray':'2 3'});
        if (Number.isFinite(held[now])) draw('circle', {cx:slot(now), cy:y(held[now]), r:3.8, fill:'var(--water)', stroke:'var(--tile)', 'stroke-width':1.6});
        text(0, 11, labels.available);
        if (level) text(W, 11, times[hour] + ' · ' + level, 'end', 'value');
        text(0, 137, labels.use);
        if (hour >= 0) text(W, 137, words[3], 'end', 'value');
        parts.forEach((hourly, h) => {
            let y = base;
            for (const [v, opacity] of hourly) {
                if (!(v >= 1)) continue;
                y -= tall(v);
                draw('rect', {class:'bar', x:x(h)+1.1, width:x(1)-2.2, y, height:tall(v), fill:'var(--water)', style:'opacity:' + opacity});
            }
        });
        for (let i=0; i<=4; i++) {
            const h = Math.round(i*n/4);
            text(x(h), 230, i === 4 ? '24' : times[h].slice(0,2), i === 0 ? 'start' : i === 4 ? 'end' : 'middle');
        }
        box.replaceChildren(svg);
        // The same every day, whatever today has to show. A pair stays together where they do not fit one row.
        const legend = element('div', 'legend');
        for (const pair of [['ran', 'manual'], ['usual', 'busy']]) {
            const part = element('div');
            part.append(...pair.map(name => key(name, labels[name])));
            legend.append(part);
        }
        box.append(legend);
    };
    picker(box, n, times.indexOf(state.hour), current, paint);
    return box;
}
