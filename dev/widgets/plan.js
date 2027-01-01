/** The closed card's look at the day: what price moves heating, and now. Open, the graphs say it. */
function strip({labels}, {shift, times, cursor, past}) {
    if (!shift.some(v => v)) return [];
    const {svg, draw} = chart(78, labels.shift), wide = 306 / shift.length, now = 4*cursor;
    const most = Math.max(8, ...shift.filter(Number.isFinite).map(Math.abs)), tall = v => 28 * Math.abs(v) / most;
    svg.classList.add('strip');
    draw('path', {d:'M0 34H306', stroke:'var(--line)'});
    shift.forEach((v, i) => v && draw('rect', {class:v > 0 ? 'shift' : 'shift down', x:i*wide+.3, y:v > 0 ? 34-tall(v) : 34, width:wide-.6, height:tall(v),
        fill:v > 0 ? 'var(--blue)' : 'var(--warm)', opacity:past || i < now ? .75 : .45}));
    if (!past) draw('path', {d:'M' + now*wide + ' 2V66', stroke:'var(--muted)', 'stroke-dasharray':'2 3'});
    // By the day's own hours: one with a clock change has 23 or 25.
    for (const name of ['00', '06', '12', '18']) {
        const h = times.findIndex(time => time.startsWith(name));
        if (h >= 0) draw('text', {x:4*h*wide, y:77, 'text-anchor':h ? 'middle' : 'start'}, name);
    }
    draw('text', {x:306, y:77, 'text-anchor':'end'}, '24');
    return [svg];
}

function plan(detail, data, day, state) {
    const l = data.labels;
    const {prices, heating, hotwater, indoor, shift, target, times, cursor, past} = day;
    const n = prices.length, W = 306;
    const format = (v, digits) => v.toLocaleString(data.language, {minimumFractionDigits:digits, maximumFractionDigits:digits});
    const money = v => format(v, 2) + (data.currency ? ' ' + data.currency : '');
    if (!day.hasData) {
        detail.append(element('p', '', l.unavailable));
        return;
    }
    const plot = element('div', 'scrub');
    detail.append(plot);

    const some = list => list.some(Number.isFinite);
    // While a day draws itself its scales are already the whole day's.
    const all = day.whole || day;
    const extent = list => {
        const known = list.filter(Number.isFinite);
        return [Math.min(...known), Math.max(...known)];
    };
    const now = value => value && value + ' ' + l.now.toLowerCase();
    // "1.02–3.28 kr": what a past day ranged over.
    const range = (list, digits, unit) => {
        const [low, high] = extent(list);
        return format(low, digits) + (low === high ? '' : '–' + format(high, digits)) + unit;
    };
    const mean = list => {
        const known = list.filter(Number.isFinite);
        return known.length ? known.reduce((a,b) => a+b, 0) / known.length : undefined;
    };
    const legend = element('div', 'legend');
    if (some(shift)) legend.append(key('more', l.more), key('less', l.less));
    if (heating.some(v => v > 0)) legend.append(key('heats', l.heating));
    if (hotwater.some(v => v > 0)) legend.append(key('water', l.water));

    // Match the wall-clock hour across days, even if a clock change shifted the indices.
    const same = length => times.slice(0,n).findIndex(time => time.slice(0,length) === state.time?.slice(0,length));
    let hour = same() >= 0 ? same() : same(5);
    // The plot, between a scale on each side.
    const L = 33, R = W - 27, x = h => L + (R-L) * h / n, wide = x(1) - L;

    // A level per step, a gap where it is not known. `round` softens the corners where the level holds long enough.
    const stairs = (list, y, step, round = 0) => {
        let d = '', last;
        for (let from = 0, to; from < list.length; from = to) {
            for (to = from + 1; to < list.length && list[to] === list[from];) to++;
            if (!Number.isFinite(list[from])) { last = undefined; continue; }
            const left = x(from*step), width = x(to*step) - left, level = y(list[from]);
            if (last) {
                const r = Math.min(round, width/2, last.width/2, Math.abs(level-last.level)/2), down = level > last.level ? r : -r;
                d += 'H' + (left-r) + 'Q' + left + ' ' + last.level + ' ' + left + ' ' + (last.level+down)
                    + 'V' + (level-down) + 'Q' + left + ' ' + level + ' ' + (left+r) + ' ' + level;
            } else d += 'M' + left + ' ' + level;
            if (!Number.isFinite(list[to])) d += 'H' + (left+width);
            last = {width, level};
        }
        return d;
    };
    /** Two to five round levels within `low` to `high`. */
    const levels = (low, high) => {
        const least = (high-low) / 4, size = 10 ** Math.floor(Math.log10(least));
        const step = size * [1, 2, 5, 10].find(unit => unit * size >= least * (1 - 1e-9)), at = [];
        for (let i = Math.ceil(low/step - 1e-6); i * step <= high + step * 1e-6; i++) at.push(i * step || 0);
        return {at, digits:Math.max(0, -Math.floor(Math.log10(step) + 1e-9))};
    };
    const signed = (v, unit) => (v > 0 ? '+' : v < 0 ? '−' : '') + format(Math.abs(v), 0) + unit;
    // The hour's outdoor temperature shift against price, when it goes the way the hour is named: "Coasting −11°".
    const shifted = h => {
        const v = Math.round(mean(shift.slice(4*h, 4*h+4)) || 0), way = {[l.more]:1, [l.less]:-1}[day.doing[h]];
        return v * way > 0 ? signed(v, '°') : undefined;
    };
    const uses = [heating, hotwater].filter(list => list.length);
    const stack = (h, of = day) => (of.heating[h] || 0) + (of.hotwater[h] || 0);
    const celsius = v => v === undefined ? undefined : format(v, 1) + ' °C';
    const join = (list, by = ' · ') => list.filter(Boolean).join(by);

    /** Price over the electricity it was used at. */
    const costs = (some(prices) || day.used) && {height:150, left:some(prices) && l.priceShort, leftUnit:data.currency,
        right:day.used && l.use, rightUnit:'kWh', note:day.used && !day.complete && day.used,
        value:join([some(prices) && l.priceShort + ' ' + (past ? range(prices, 2, data.currency ? ' ' + data.currency : '') : now(Number.isFinite(prices[Math.floor(cursor)]) && money(prices[Math.floor(cursor)])) || ''), day.used && l.use + ' ' + day.used], ', '),
        at:h => join([Number.isFinite(prices[h]) && money(prices[h]), uses.length && uses.every(list => Number.isFinite(list[h])) && format(stack(h), 1) + ' kWh']),
        paint(draw, top, bottom, {scale, halo}) {
            if (day.used) {
                const most = 2 * Math.max(1, Math.ceil(Math.max(...prices.map((_, h) => stack(h, all))) / 2)), y = v => bottom - 75 * v / most;
                const bar = (h, from, v, fill, solid) => v > 0 && draw('rect', {class:'bar', x:x(h)+1, width:wide-2, y:y(from+v), height:y(from)-y(from+v),
                    fill, opacity:h < Math.floor(cursor) ? solid : solid * .55});
                prices.forEach((_, h) => {
                    const heat = heating[h] || 0;
                    bar(h, 0, heat, 'var(--muted)', .7);
                    bar(h, heat, hotwater[h] || 0, 'var(--water)', .9);
                });
                for (const v of [0, most/2, most]) scale(y(v), undefined, format(v, 0));
            }
            draw('path', {d:'M' + L + ' ' + bottom + 'H' + R, stroke:'var(--line)'});
            if (!some(prices)) return;
            // The prices fill the height, so a small difference shows. Near-equal ones stay near level.
            const [low, high] = extent(all.prices), span = Math.max(high-low, Math.abs(high) * .1, .01), middle = (low+high) / 2;
            const y = v => top + 61 - 90 * (v-middle) / span, {at, digits} = levels(middle - span/2, middle + span/2);
            for (const v of at) scale(y(v), format(v, digits));
            halo({d:stairs(prices, y, 1), 'stroke-width':2});
        }};

    /** Indoor over Autopilot's shift of the outdoor temperature: no shift lies on the target. */
    const home = (some(indoor) || some(shift)) && {height:212, get left() { return some(indoor) && (!past && (hour < 0 ? cursor <= 0 : hour >= cursor) ? l.forecast : l.indoor); }, leftUnit:'°C',
        right:some(shift) && l.shift, rightUnit:'°C',
        value:join([some(indoor) && l.indoor + ' ' + (past ? range(indoor, 1, ' °C') : now(celsius(day.reading)) || ''), some(shift) && join(['Autopilot', now(day.doingNow)], ' ')], ', '),
        at:h => join([celsius(mean(indoor.slice(4*h, 4*h+4))), some(shift) && join([day.doing[h], shifted(h)], ' ')]),
        paint(draw, top, bottom, {scale, halo}) {
            const middle = (top+bottom) / 2, half = 94;
            const far = 10 * Math.max(1, Math.ceil(Math.max(0, ...all.shift.filter(Number.isFinite).map(Math.abs)) / 10));
            const [low, high] = some(all.indoor) ? extent([...all.indoor, ...all.target]) : [0, 0], [least, most] = some(all.target) ? extent(all.target) : [];
            // A target that moves has no one line to lie on: the scale then centres on what is drawn.
            const centre = least !== undefined && least === most ? least : Math.round(low+high) / 2, span = Math.max(1, Math.ceil(Math.max(high-centre, centre-low) - 1e-6));
            const y = v => middle - half * (v-centre) / span, px = i => x((i+.5) / 4), tip = v => middle - half * v / far;
            for (const f of [1, .5, 0, -.5, -1]) {
                draw('path', {d:'M' + L + ' ' + (middle - half*f) + 'H' + R, stroke:'var(--line)', opacity:f ? .7 : 1});
                scale(middle - half*f, some(indoor) && format(centre + span*f, 1), some(shift) && signed(far*f, ''));
            }
            shift.forEach((v, i) => v && draw('rect', {class:v > 0 ? 'shift' : 'shift down', x:x(i/4)+.2, y:Math.min(middle, tip(v)), width:wide/4-.4, height:Math.abs(tip(v)-middle),
                fill:v > 0 ? 'var(--blue)' : 'var(--warm)', opacity:i/4 < cursor ? .75 : .45}));
            if (!some(indoor)) return;
            if (some(target)) draw('path', {d:stairs(target, y, .25, 8), fill:'none', stroke:'var(--mint)', 'stroke-width':1.4});
            const cut = past ? 4*n : Math.floor(4*cursor);
            // The last reading stays where it is: the dot sits on it.
            const soft = soften(indoor, i => i === cut-1);
            const trace = (from, to) => {
                const runs = [];
                for (let i = from; i < to; i++) if (Number.isFinite(soft[i])) {
                    if (i === from || !Number.isFinite(soft[i-1])) runs.push([]);
                    runs[runs.length-1].push([px(i), y(soft[i])]);
                }
                return {d:runs.map(smooth).join(''), 'stroke-width':2.2, 'stroke-linecap':'round'};
            };
            halo(trace(0, cut));
            // From the last reading, so the plan carries on from the line.
            draw('path', {...trace(Math.max(0, cut-1), 4*n), fill:'none', stroke:'var(--fg)', 'stroke-linejoin':'round', 'stroke-dasharray':'.5 5'});
            if (cut > 0 && !past && Number.isFinite(indoor[cut-1]))
                draw('circle', {cx:px(cut-1), cy:y(indoor[cut-1]), r:3.8, fill:'var(--fg)', stroke:'var(--tile)', 'stroke-width':1.6});
            if (!some(target)) return;
            // The target is named where it holds longest.
            let best = {from:0, to:0};
            for (let from = 0, to; from < target.length; from = to) {
                for (to = from + 1; to < target.length && target[to] === target[from];) to++;
                if (Number.isFinite(target[from]) && to - from > best.to - best.from) best = {from, to};
            }
            const v = target[best.from], holds = !past && 4*cursor > best.from && 4*cursor < best.to;
            const name = (holds ? l.targetNow : l.target).replace('__c__', v.toLocaleString(data.language));
            const line = list => list.flatMap((t, i) => Number.isFinite(t) ? [[px(i), y(t)]] : []);
            const bars = shift.flatMap((s, i) => s ? [[px(i), middle], [px(i), tip(s)]] : []);
            const spot = beside(name, y(v), x(best.from/4), x(best.to/4), bottom, [line(soft), line(target), bars]);
            draw('text', {x:spot.x, y:spot.y, class:'aim'}, name);
        }};
    const graphs = [costs, home].filter(Boolean);

    /** The graphs on one time axis, each under the names of its scales. */
    function scales() {
        const height = graphs.reduce((sum, graph) => sum + 26 + graph.height, 0) + 20 * (graphs.length-1), picked = hour >= 0;
        // The picked hour is named once, on the first graph.
        const values = graphs.map((graph, i) => picked ? join([!i && times[hour], graph.at(hour)]) : graph.value);
        const {svg, draw} = chart(height + 18, values.filter(Boolean).join(', '));
        const say = (at, y, text, anchor, style = '') => text && draw('text', {x:at, y, class:style, 'text-anchor':anchor}, text);
        const scale = (y, left, right) => {
            say(0, y+4, left, 'start');
            say(W, y+4, right, 'end');
        };
        // A line over bars, with an edge in the card's own colour.
        const halo = attrs => {
            for (const [stroke, more] of [['var(--tile)', 3], ['var(--fg)', 0]])
                draw('path', {...attrs, fill:'none', stroke, 'stroke-width':attrs['stroke-width'] + more, 'stroke-linejoin':'round'});
        };
        let top = 0;
        graphs.forEach((graph, i) => {
            const from = top + 26, to = from + graph.height, named = (name, unit) => name && name + (unit ? ' (' + unit + ')' : '');
            if (picked) draw('rect', {x:x(hour), y:from, width:wide, height:graph.height, rx:2, fill:'var(--fg)', opacity:.1});
            say(0, top+11, picked ? graph.left : named(graph.left, graph.leftUnit), 'start');
            if (picked) say(W, top+11, values[i], 'end', 'value');
            else say(W, top+11, join([named(graph.right, graph.rightUnit), graph.note]), 'end');
            if (!past) draw('path', {d:'M' + x(cursor) + ' ' + from + 'V' + to, stroke:'var(--muted)', 'stroke-dasharray':'2 3'});
            graph.paint(draw, from, to, {scale, halo});
            top = to + 20;
        });
        for (let i=0; i<=4; i++) {
            const h = Math.round(i*n/4);
            say(x(h), height+16, i===4 ? '24' : times[h].slice(0,2), i===0 ? 'start' : i===4 ? 'end' : 'middle');
        }
        return svg;
    }
    function paint() {
        state.time = hour < 0 ? undefined : times[hour];
        const parts = graphs.length ? [scales()] : [];
        if (legend.childElementCount) parts.push(legend);
        plot.replaceChildren(...parts);
    }
    picker(plot, n, hour, Math.floor(past ? n/2 : cursor), h => { hour = h; paint(); }, [L/W, R/W]);
}
