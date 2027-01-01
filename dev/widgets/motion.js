// Between two tabs a chart moves from one to the other in about half a second: its values glide, the
// now line slides, and a line that ends earlier lengthens or shortens. The words are the new tab's at once.
const ease = p => p < .5 ? 4*p*p*p : 1 - (2-2*p)**3/2;

/** Calls `frame` with 0 to 1 until it is done, off the page, or stopped. Returns the stop. */
function glide(node, frame, ms = 450) {
    let live = true;
    const start = performance.now();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { frame(1); return () => {}; }
    frame(0);
    requestAnimationFrame(function step(time) {
        if (!live || !node.isConnected) return;
        const p = Math.min(1, Math.max(0, (time-start) / ms));
        frame(p < 1 ? ease(p) : 1);
        if (p < 1) requestAnimationFrame(step);
    });
    return () => { live = false; };
}

/** The day `e` of the way from `a` to `b`. */
function between(a, b, e) {
    const bars = (from, to) => to.map((v, i) => (from[i] || 0) + ((v || 0) - (from[i] || 0)) * e);
    const line = (from, to) => {
        const end = list => list.reduce((last, v, i) => Number.isFinite(v) ? i : last, -1);
        const ends = [end(from), end(to)], last = ends[0] + (ends[1]-ends[0]) * e;
        if (ends[1] < 0) return to;
        // Past its own end, or in a gap, a line stays at its last known value.
        const at = (list, i) => { while (i > 0 && !Number.isFinite(list[i])) i--; return Number.isFinite(list[i]) ? list[i] : list.find(Number.isFinite); };
        return to.map((_, i) => i > last ? undefined : ends[0] < 0 ? at(to, i) : at(from, i) + (at(to, i) - at(from, i)) * e);
    };
    const day = {...b, past:false, cursor:a.cursor + (b.cursor-a.cursor) * e};
    for (const k of ['heating', 'hotwater', 'shift']) day[k] = b[k].length ? bars(a[k], b[k]) : b[k];
    for (const k of ['prices', 'indoor', 'target']) day[k] = line(a[k], b[k]);
    return day;
}

/** A day that has just arrived draws its graphs: the lines from the left, the bars from the ground
 *  or, hidden meanwhile, of the scene's pixels (burst.js). */
function drawOut(card, data, day, state) {
    const live = card.querySelector('.scrub'), final = live && [...live.childNodes];
    if (!live || !day.hasData) return;
    const nothing = {...day, prices:[], heating:[], hotwater:[], shift:[], indoor:[], target:[]};
    const frame = e => {
        if (e === 1) return live.replaceChildren(...final);
        const spare = element('div');
        plan(spare, data, {...between(nothing, day, e), past:day.past, whole:day}, {time:state.time});
        const drawn = spare.querySelector('.scrub svg');
        // The words are there from the start.
        drawn.querySelectorAll('text').forEach(text => text.remove());
        final[0].querySelectorAll('text').forEach(text => drawn.append(text.cloneNode(true)));
        live.replaceChildren(drawn, ...final.slice(1));
    };
    const stop = glide(card, frame, card.matches('.raining') ? 2100 : 1400);
    // As in `move`: a finger on the graph ends it first.
    for (const type of ['pointerdown', 'keydown']) live.addEventListener(type, () => { stop(); frame(1); }, {capture:true, once:true});
}

/** `text` with its number replaced by `amount`, written with as many decimals. */
function countText(text, amount, language) {
    return text.replace(/\d(?:[\d\s.,]*\d)?/, shown => {
        const digits = /[.,]\d\d$/.test(shown) ? 2 : 0;
        return amount.toLocaleString(language, {minimumFractionDigits:digits, maximumFractionDigits:digits});
    });
}

const counts = card => [...card.querySelectorAll('.lead,.sub,.row b,.row em')].filter(node => node.count);

/** Where a card's tab marker, bars and amounts are now, for the card that replaces it to start from. */
function place(card) {
    return {amounts:Object.fromEntries(counts(card).map(node => [node.count, node.amount])), pill:parseFloat(card.querySelector('.tabs i').style.left),
        bars:[...card.querySelectorAll('.track div')].map(bar => [parseFloat(bar.style.marginLeft) || 0, parseFloat(bar.style.width) || 0])};
}

function move(card, from, data, a, b, state) {
    const pill = card.querySelector('.tabs i'), left = parseFloat(pill.style.left);
    const bars = [...card.querySelectorAll('.track div')], ends = place(card).bars;
    const amounts = counts(card).map(node => ({node, text:node.textContent, to:node.amount, start:from.amounts[node.count]}));
    // A line that changes from words to an amount, or back, fades in.
    const line = card.querySelector('.sub'), fades = line && Number.isFinite(line.amount) !== Number.isFinite(from.amounts.saved);
    const live = card.querySelector('.scrub'), final = live && [...live.childNodes];
    let still = !live || !a.prices || a.prices.length !== b.prices.length || !a.hasData;
    const frame = e => {
        pill.style.left = from.pill + (left-from.pill) * e + '%';
        bars.forEach((bar, i) => {
            const [margin, width] = from.bars[i] || [ends[i][0], 0];
            bar.style.marginLeft = margin + (ends[i][0]-margin) * e + '%';
            bar.style.width = width + (ends[i][1]-width) * e + '%';
        });
        for (const {node, text, to, start} of amounts) {
            // One that changes sign says so in its words, so it is shown at once.
            if (Number.isFinite(start) && start * to >= 0) {
                node.amount = start + (to-start) * e;
                node.textContent = e === 1 ? text : countText(text, Math.abs(node.amount), data.language);
            }
        }
        if (fades) for (const node of [line, ...card.querySelectorAll('.row em')]) node.style.opacity = e;
        if (still) return;
        if (e === 1) return live.replaceChildren(...final);
        const spare = element('div');
        plan(spare, data, between(a, b, e), {time:state.time});
        const next = [...spare.querySelector('.scrub').childNodes];
        // Days with different rows have no common ground to move over.
        const size = node => node.tagName + (node.getAttribute('viewBox') || '');
        if (next.map(size).join() !== final.map(size).join()) { still = true; return; }
        next.forEach((node, i) => {
            node.querySelectorAll('text').forEach(text => text.remove());
            final[i].querySelectorAll('text').forEach(text => node.append(text.cloneNode(true)));
        });
        live.replaceChildren(...next);
    };
    const stop = glide(card, frame);
    // A finger on the chart ends the move first, so it picks an hour on the finished one.
    const finish = () => { stop(); frame(1); still = true; };
    for (const type of ['pointerdown', 'keydown']) live?.addEventListener(type, finish, {capture:true, once:true});
}

/** The tank's graph `e` of the way from the plan `a` to `b`, which has a run under way: the next planned run
 *  slides to it with its curve, or it grows from now when none was planned today. */
function tankBetween(a, b, e) {
    const run = b.heats.find(heat => heat.from <= b.now && heat.to > b.now);
    if (!run || e >= 1) return b;
    const old = a.heats.find(heat => heat.planned), from = old ? old.from + (run.from-old.from) * e : run.from;
    const width = old ? old.to - old.from + (run.to-run.from-old.to+old.from) * e : (run.to-run.from) * e;
    const at = (list, x) => {
        const i = Math.max(b.now, Math.min(list.length-1, x)), low = Math.floor(i), v = list[low], next = list[Math.min(low+1, list.length-1)];
        return Number.isFinite(next) ? v + (next-v) * (i-low) : v;
    };
    const series = b.series.map((v, k) => !Number.isFinite(v) || !Number.isFinite(a.series[k]) ? v
        : !old ? a.series[k] + (v-a.series[k]) * e
            : k < from ? a.series[k] : at(a.series, k - from + old.from) * (1-e) + at(b.series, k - from + run.from) * e);
    const others = b.heats.filter(heat => heat !== run);
    return {...b, series, heats:[...others, {...run, from, to:from+width, time:old && e < .5 ? old.time : run.time, near:e}]};
}

/** A run that starts, goes back or ends: the card that replaced `before` moves there from it. */
function moveTank(card, before, tall, a, b, state) {
    const on = run => run === 'heating' || run === 'starting';
    if (!before || card.tagName !== 'DETAILS' || on(a.run) && on(b.run) || !on(a.run) && !on(b.run)) return;
    const back = a.run === 'starting', live = card.querySelector('.scrub'), wide = card.offsetHeight;
    const words = node => [...node.querySelectorAll('.values>div,.detail>h3:first-of-type,.detail>h3:first-of-type+p')];
    const olds = words(before), swaps = words(card).map((node, i) => ({node, final:[...node.childNodes], old:olds[i] && [...olds[i].childNodes], was:olds[i]?.textContent}))
        .filter(({node, old, was}) => old && was !== node.textContent);
    let drawn = live;
    const frame = e => {
        for (const {node, final, old} of swaps) {
            node.replaceChildren(...e < .5 ? old : final);
            node.style.opacity = Math.abs(2*e - 1);
        }
        card.style.height = e < 1 ? tall + (wide-tall) * e + 'px' : '';
        if (!card.open || !live) return;
        if (on(a.run) && !back) { live.style.opacity = .4 + .6*e; return; }
        const next = e === 1 ? live : plot(back ? tankBetween(b.graph, a.graph, 1-e) : tankBetween(a.graph, b.graph, e), {hour:state.hour});
        drawn.replaceWith(next);
        drawn = next;
    };
    glide(card, frame, 1800);
}

/** New figures on a card that stays on screen: what changed moves there from where it was. A number counts,
 *  a level, dot or planned heating slides, and new words or hours fade in. */
function arrive(card, before, a, b, state) {
    const periods = b.days || b.periods, tab = state.tab || 0;
    if (periods) {
        const old = (a.days || a.periods)[tab], next = periods[tab];
        // Yesterday's card, or another day under the same tab, has nothing to move from.
        if (old?.label === next.label && before.querySelector('.tabs') && JSON.stringify(old) !== JSON.stringify(next)) move(card, place(before), b, old, next, state);
        return;
    }
    const all = (node, selector) => [...node.querySelectorAll(selector)], moves = [];
    // Same place, same number of them: otherwise the card has changed shape and is shown as it is.
    const pairs = (selector, each) => {
        const olds = all(before, selector), news = all(card, selector);
        if (olds.length === news.length) news.forEach((node, i) => each(olds[i], node));
    };
    const fade = nodes => {
        const ends = nodes.map(node => [node, parseFloat(getComputedStyle(node).opacity) || 1]);
        moves.push(e => ends.forEach(([node, end]) => { node.style.opacity = e < 1 ? end * e : ''; }));
    };
    const single = /^(\D*?)(\d+)(?:([.,])(\d+))?(\D*)$/;
    pairs('.metric,.values small,.detail h3,.detail>p,.row b,.big,.degrees,.spread,.cap .context,.fact b,.fact small,.lane span,.event b,.event em,.event small', (old, node) => {
        const was = old.textContent, is = node.textContent, text = node.firstChild;
        if (was === is || !text) return;
        const x = old.firstChild?.data?.match(single), y = text.data?.match(single);
        const same = x && y && x[1] === y[1] && x[5] === y[5] && old.childNodes.length === node.childNodes.length;
        if (!same) return fade([node]);
        const from = parseFloat(x[2] + '.' + (x[4] || 0)), to = parseFloat(y[2] + '.' + (y[4] || 0)), final = text.data, digits = y[4]?.length || 0;
        moves.push(e => { text.data = e === 1 ? final : y[1] + (from + (to-from) * e).toFixed(digits).replace('.', y[3] || '.') + y[5]; });
    });
    pairs('.tank i,.scale i,.scale small,.day .bar', (old, node) => {
        for (const side of ['left', 'width', 'height']) {
            const from = parseFloat(old.style[side]), to = parseFloat(node.style[side]), final = node.style[side];
            if (from !== to && Number.isFinite(from) && Number.isFinite(to)) moves.push(e => { node.style[side] = e === 1 ? final : from + (to-from) * e + '%'; });
        }
    });
    const hours = data => JSON.stringify([data.lanes?.map(lane => lane.bars), data.price?.bars]);
    if (b.lanes && hours(a) !== hours(b)) fade(all(card, '.dial path:not(.hand)'));
    const live = card.open && card.querySelector('.scrub'), from = a.graph, to = b.graph;
    if (live && from && to && from.series.length === to.series.length && JSON.stringify(from) !== JSON.stringify(to)) {
        const mix = (x, y, e) => y?.map((v, k) => Number.isFinite(v) && Number.isFinite(x?.[k]) ? x[k] + (v-x[k]) * e : v);
        const final = [...live.childNodes];
        moves.push(e => {
            if (e === 1) return live.replaceChildren(...final);
            if (!card.open) return;
            const graph = {...to};
            for (const k of ['series', 'recorded', 'used', 'expected', 'more']) graph[k] = mix(from[k], to[k], e);
            if (from.heats.length === to.heats.length) graph.heats = to.heats.map((heat, i) => {
                const old = from.heats[i];
                return {...heat, from:old.from + (heat.from-old.from) * e, to:old.to + (heat.to-old.to) * e};
            });
            live.replaceChildren(...plot(graph, {hour:state.hour}).childNodes);
        });
    }
    if (!moves.length) return;
    const frame = e => moves.forEach(move => move(e)), stop = glide(card, frame, 900);
    // As in `move`: a finger on the graph ends the move first.
    for (const type of ['pointerdown', 'keydown']) card.querySelector('.scrub')?.addEventListener(type, () => { stop(); frame(1); }, {capture:true, once:true});
}
