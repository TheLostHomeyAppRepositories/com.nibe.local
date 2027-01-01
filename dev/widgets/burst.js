/** The bars a card shows, each as a stack of small places that fills from its ground. */
function places(card, box, px, size) {
    const bars = [...card.querySelectorAll('rect.bar,rect.shift')].map(bar => {
        const {left, top, width, height} = bar.getBoundingClientRect(), {fill, opacity} = getComputedStyle(bar);
        return {x:(left-box.left)/px, y:(top-box.top)/px, w:width/px, h:height/px, fill, opacity:+opacity, shift:bar.matches('.shift'), down:bar.matches('.down')};
    }).filter(bar => bar.w && bar.h);
    // Heating and hot water share one ground. A shift starts at its own zero line.
    const ground = Math.max(...bars.filter(bar => !bar.shift).map(bar => bar.y + bar.h));
    return bars.flatMap(bar => {
        const across = bar.shift ? 1 : Math.max(1, Math.round(bar.w/size)), up = Math.max(1, Math.round(bar.h/size)), w = bar.w/across, h = bar.h/up;
        return Array.from({length:across*up}, (_, k) => {
            const y = bar.y + Math.floor(k/across)*h, middle = y + h/2;
            return {x:bar.x + k%across*w, y, w, h, fill:bar.fill, opacity:bar.opacity,
                far:bar.down ? middle-bar.y : (bar.shift ? bar.y+bar.h : ground) - middle};
        });
    });
}

/** The scene breaks into its own pixels. They rain over the card, and its bars are built of them.
 *  `at` is where the scene was on the card. Returns the seconds it takes, or nothing when it can't be drawn. */
function burst(card, scene, at) {
    const source = scene.getContext('2d'), over = element('canvas'), g = source && over.getContext('2d'), summary = card.querySelector('summary');
    if (!g || !summary || !at.width || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const {width, height} = scene, pixels = source.getImageData(0, 0, width, height).data;
    // All in the scene's pixels, drawn three times finer so a finished bar has the graph's own edges.
    const px = at.width/width, size = 2, fine = 3, gravity = 260, ends = 2.2, box = card.getBoundingClientRect(), floor = card.scrollHeight/px;
    Object.assign(over, {width:Math.ceil(box.width/px)*fine, height:Math.ceil(floor)*fine, className:'rain'});
    Object.assign(over.style, {width:over.width*px/fine + 'px', height:over.height*px/fine + 'px'});
    over.setAttribute('aria-hidden', 'true');
    const parts = [];
    for (let y=0; y<height; y+=size) for (let x=0; x<width; x+=size) {
        const k = 4*(y*width+x), dx = x-width/2, dy = y-height/2, far = Math.hypot(dx, dy)+1, force = 50 + 110*Math.random();
        parts.push({x:at.left/px+x, y:at.top/px+y, fill:`rgb(${pixels[k]},${pixels[k+1]},${pixels[k+2]})`, order:Math.random(),
            vx:dx/far*force, vy:dy/far*force*.8 - 55*Math.random(), dark:pixels[k]+pixels[k+1]+pixels[k+2] < 260});
    }
    // The light ones are thrown to the bars first. Of the rest most burn off at once.
    parts.sort((a, b) => a.dark - b.dark || a.order - b.order);
    const stacks = places(card, box, px, size), tallest = Math.max(...stacks.map(place => place.far));
    stacks.forEach((place, k) => { if (parts[k]) Object.assign(parts[k], {place, end:.95 + .85*place.far/tallest + Math.random()*.2}); });
    for (const part of parts) if (!part.place && Math.random() < (part.dark ? .85 : .35)) part.gone = .12 + Math.random()*.35;
    card.classList.add('raining');
    summary.append(over);
    const stop = () => { over.remove(); card.classList.remove('raining'); };
    const start = performance.now(), block = (x, y, w, h) => {
        const left = Math.round(x*fine), top = Math.round(y*fine);
        g.fillRect(left, top, Math.round((x+w)*fine)-left, Math.round((y+h)*fine)-top);
    };
    (function step() {
        if (!over.isConnected) return;
        const t = (performance.now()-start) / 1000;
        if (t > ends) return stop();
        g.clearRect(0, 0, over.width, over.height);
        for (const part of parts) {
            const {place, end} = part;
            if (t > part.gone) continue;
            if (place && t >= end) {
                g.globalAlpha = place.opacity;
                g.fillStyle = place.fill;
                block(place.x, place.y, place.w, place.h);
                continue;
            }
            const free = part.x + part.vx*t*Math.exp(-t/2);
            let x = free, y = part.y + part.vy*t + gravity/2*t*t;
            g.globalAlpha = place || t < 1.6 ? 1 : (ends-t) / (ends-1.6);
            g.fillStyle = part.fill;
            if (place) {
                // Over its bar first, then down in it: thrown so that it lands when its turn comes.
                const side = Math.min(1, t/end/.75);
                x = free + (place.x-free) * side*side*(3-2*side);
                y = part.y + ((place.y-part.y)/end - gravity/2*end)*t + gravity/2*t*t;
                if (t > end*.8) g.fillStyle = place.fill;
            } else if (y > floor) continue;
            block(Math.round(x), Math.round(y), place || t < .9 ? size : 1, size);
        }
        requestAnimationFrame(step);
    })();
    // A finger on the card ends it first.
    for (const type of ['pointerdown', 'keydown']) card.addEventListener(type, stop, {capture:true, once:true});
    return ends;
}
