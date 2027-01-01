/* What a card shows while its data arrives after a start: a small game scene, and a line with what comes next
 * and how long that took at this Homey's last start. The scene ends when the card is complete.
 * A scene is drawn from `t` the seconds since the app started, `left` the seconds left and `p`
 * the share done. Both stop at the end, and a scene waits there when this start takes longer.
 * The words in the scenes are jokes, in English everywhere. The line under them is the real one. */
const GLYPHS = {'%':'101001010100101',A:'010101111101101',B:'110101110101110',C:'011100100100011',D:'110101101101110',E:'111100110100111',F:'111100110100100',G:'011100101101011',H:'101101111101101',I:'111010010010111',J:'001001001101010',K:'101101110101101',L:'100100100100111',O:'010101101101010',P:'110101110100100',Q:'010101101111011',R:'110101110101101',S:'011100010001110',T:'111010010010010',U:'101101101101111',V:'101101101101010',X:'101101010101101',Y:'101101010010010',Z:'111001010100111',0:'111101101101111',1:'010110010010111',2:'111001111100111',3:'111001011001111',4:'101101111001001',5:'111100111001111',6:'111100111101111',7:'111001001010010',8:'111101111101111',9:'111101111001111','!':'010010010000010','.':'000000000000010',',':'000000000010100','?':'110001010000010','-':'000000111000000',':':'000010000010000','>':'100010001010100',"'":'010010000000000','+':'000010111010000','(':'010100100100010',')':'010001001001010'};
const WIDE = {M:[5,'1000111011101011000110001'], W:[5,'1000110001101011101110001'], N:[4,'10011101101110011001'], ' ':[2,'']};
const WIDTH = 149;
const turnOf = (list, t, every) => list[Math.floor(t / every) % list.length];
const wrap = (v, n) => (v % n + n) % n;

/** Pixels on a canvas: a block, pixel text, a picture from rows of letters, and every other pixel as a shade. */
function brush(canvas) {
    const g = canvas.getContext('2d');
    const r = (x, y, w, h, fill) => { if (!g) return; g.fillStyle = fill; g.fillRect(Math.round(x), Math.round(y), w, h); };
    const wide = text => [...text].reduce((n, c) => n + (WIDE[c]?.[0] ?? 3) + 1, -1);
    const text = (words, x, y, fill, edge) => {
        if (edge) for (const [dx, dy] of [[-1,0],[1,0],[0,-1],[0,1]]) text(words, x+dx, y+dy, edge);
        x = Math.round(x);
        for (const c of words) {
            const [w, bits] = WIDE[c] || [3, GLYPHS[c] || ''];
            for (let k=0; k<bits.length; k++) if (bits[k] === '1') r(x + k%w, y + Math.floor(k/w), 1, 1, fill);
            x += w + 1;
        }
    };
    const mid = (words, x, y, fill, edge) => text(words, Math.min(WIDTH-2-wide(words), Math.max(2, x - wide(words)/2)), y, fill, edge);
    const sprite = (rows, x, y, colors) => rows.forEach((row, j) => [...row].forEach((c, k) => { if (colors[c]) r(Math.round(x)+k, Math.round(y)+j, 1, 1, colors[c]); }));
    const shade = (x, y, w, h, fill, odd = 0) => { for (let j=0; j<h; j++) for (let k=(j+odd)%2; k<w; k+=2) r(x+k, y+j, 1, 1, fill); };
    return {r, text, mid, sprite, shade};
}

// The drop in a headband, in the platformer and with the coins.
const HERO = ['.....K.....','....KBK....','...KBBBK...','..KBLBBBK..','RRRRRRRRRR.','R.KBBwKBwK.','.KBBBwKBwK.','.KBBBBBBBK.','..KBBBBBK..','...KKKKK...'];
const HERO_COLORS = {K:'#0c1f4a', B:'#3cbcfc', L:'#e0f8ff', R:'#d82800', w:'#fff'};

const scenes = {
    /** Heat pump: Homey says hello, and the heat pump wakes when it answers. */
    pump: {height:52, draw({r, text, shade}, {t, awake}) {
        r(0,0,WIDTH,52,'#18184e'); shade(0,0,WIDTH,18,'#10103c'); shade(0,18,WIDTH,26,'#1e1e5c');
        r(0,44,WIDTH,8,'#343476'); r(0,44,WIDTH,1,'#5c54a0'); for (let x=5; x<WIDTH; x+=16) r(x,48,8,1,'#28285e');
        // Homey, a round face on the floor.
        for (let y=-10; y<=10; y++) { const w = Math.round(Math.sqrt(110 - y*y)); r(19-w,33+y,2*w+1,1,'#0b0b1c'); }
        for (let y=-9; y<=9; y++) { const w = Math.round(Math.sqrt(90 - y*y)); r(19-w,33+y,2*w+1,1,y > 5 ? '#a8a8c8' : '#e8e8f4'); }
        const hush = t % 3.7 < .15; for (const x of [14,22]) r(x,hush ? 33 : 31,3,hush ? 1 : 4,'#0b0b1c'); r(17,38,5,1,'#0b0b1c'); r(16,37,1,1,'#0b0b1c'); r(22,37,1,1,'#0b0b1c');
        // Its waves, one more at a time until it is answered.
        const waves = awake ? 2 : Math.floor(t*3) % 3;
        for (let k=0; k<waves; k++) { r(16-k*2,18-k*4,7+k*4,1,'#70d3e2'); r(15-k*2,19-k*4,1,1,'#70d3e2'); r(23+k*2,19-k*4,1,1,'#70d3e2'); }
        for (let k=0; k<8; k++) {
            const q = (t*.45 + k/8) % 1, out = !awake || k%2 === 0;
            text(k%3 ? '1' : '0', out ? 34 + q*65 : 99 - q*65, out ? 27 : 35, out ? '#70d3e2' : '#ffcc55');
        }
        // The heat pump: a cabinet with its display.
        r(107,3,34,42,'#0b0b1c'); r(108,4,32,39,'#fcfcfc'); r(135,4,5,39,'#c0c4d8'); r(108,29,32,1,'#a8acc4'); r(108,40,32,3,'#a8acc4'); r(111,43,5,2,'#0b0b1c'); r(132,43,5,2,'#0b0b1c');
        for (let y=32; y<39; y+=2) r(113,y,17,1,'#d4d8e8');
        r(112,8,20,15,'#0b0b1c'); r(113,9,18,13,awake ? '#58d8a0' : '#24443c'); r(118,25,8,1,awake ? '#58d8a0' : '#a8acc4');
        if (awake) { for (const x of [117,125]) r(x,12,2,4,'#0b0b1c'); r(119,18,6,1,'#0b0b1c'); r(118,17,1,1,'#0b0b1c'); r(125,17,1,1,'#0b0b1c'); text('OH. HELLO.',58,10,'#58d8a0'); return; }
        r(116,15,4,1,'#58d8a0'); r(124,15,4,1,'#58d8a0'); r(121,18,2,1,'#58d8a0');
        for (const k of [0,.5]) { const z = (t*.5 + k) % 1; text('Z', 142 + z*4, 12 - z*12, z < .7 ? '#cfd0ff' : '#6c6cb0'); }
        if (t % 2.4 < 1.5) text(turnOf(['HELLO?','HELLO?','ANYONE HOME?'], t, 2.4), 36, 12, '#fff');
    }},
    /** Heating Autopilot: a cave with a hermit who keeps the plan. Found, it is held up high (`found`: seconds since). */
    plan: {height:64, draw({r, mid, sprite, shade}, {t, p, found}) {
        const W = WIDTH, gold = '#fccc44';
        // The plan: a golden scroll with the day's prices on it.
        const scroll = (x, y, k) => { const q = (a,b,w,h,c) => r(x+a*k,y+b*k,w*k,h*k,c);
            q(0,0,11,1,'#a86c00'); q(0,1,11,1,'#fff0a0'); q(1,2,9,7,gold); q(0,9,11,1,'#fff0a0'); q(0,10,11,1,'#a86c00');
            [2,1,1,3,5,4,2].forEach((h, n) => q(2+n,8-h,1,h,h > 3 ? '#d82800' : '#0c5c9c')); };
        if (found !== undefined) {
            if (found < .12) { r(0,0,W,64,'#fff'); return; }
            r(0,0,W,64,'#1c0c44');
            // Light turns behind it, and grows as it is lifted.
            const cx = 74, cy = 17, far = Math.min(1, found/.6) * 92;
            for (let y=0; y<64; y++) for (let x=0; x<W; x++) {
                const dx = x-cx, dy = y-cy, d = Math.hypot(dx, dy); if (d > far) continue;
                const ray = Math.floor((Math.atan2(dy, dx)/Math.PI*8 + found*1.3 + 32) % 2);
                if (ray) r(x,y,1,1,d < 24 ? '#fff0a0' : d < 46 ? '#e89830' : (x+y)%2 ? '#8c3c6c' : '#5c2468'); else if (d < 15) r(x,y,1,1,gold);
            }
            const lift = Math.min(1, found/.5), y = 33;
            for (let j=0; j<5; j++) r(46-j*3,59+j,57+j*6,1,j ? '#5c3820' : '#a06c3c');
            // The hero at twice the size, both hands up.
            HERO.forEach((row, b) => [...row].forEach((c, a) => { if (HERO_COLORS[c]) r(64+a*2,y+4+b*2,2,2,HERO_COLORS[c]); }));
            r(66,57,6,3,'#ac7c00'); r(76,57,6,3,'#ac7c00');
            for (const x of [62,83]) { r(x,y+10-13*lift,4,15,'#0c1f4a'); r(x+1,y+11-13*lift,2,13,'#3cbcfc'); }
            r(62,y-10-15*lift,24,24,'#3c1408'); scroll(63,y-9-15*lift,2);
            for (let k=0; k<9; k++) { const q = (found*.9 + k*.37) % 1, a = k*2.4, x = cx + Math.cos(a)*(16+q*50), yy = cy + Math.sin(a)*(12+q*30); if (q < .8) { r(x-1,yy,3,1,'#fff'); r(x,yy-1,1,3,'#fff'); } }
            if (found > .55) { for (const x of [6,105]) { r(x-1,21,40,13,gold); r(x,22,38,11,'#1c0c44'); } mid('YOU FOUND',25,25,'#fff'); mid('THE PLAN!',124,25,gold); }
            return;
        }
        r(0,0,W,64,'#000');
        const rock = (x, y) => { r(x,y,12,8,'#8a3c10'); r(x+1,y+1,9,5,'#c86428'); r(x+2,y+1,4,1,'#f0a060'); r(x+7,y+4,3,1,'#8a3c10'); r(x+3,y+5,2,1,'#8a3c10'); };
        for (let x=-4; x<W; x+=12) { rock(x,0); if (x < 56 || x > 80) rock(x,56); }
        for (let y=8; y<56; y+=8) { rock(-4,y); rock(141,y); }
        for (const x of [40,98]) { const f = Math.floor(t*6+x) % 2; r(x,42,9,3,'#8a3c10'); r(x+1+f,33,7-f,9,'#d82800'); r(x+2,35-f,5,7,'#fc9838'); r(x+3+f,38,3,4,'#fcfc9c'); r(x+2+f*3,30+f,2,4,'#d82800'); }
        sprite(['...WWWW...','..WWWWWW..','..SSSSSS..','..SKSSKS..','..SSSSSS..','.WWWWWWWW.','.RWWWWWWR.','RRRWWWWRRR','RRRRWWRRRR','SRRRRRRRRS','.RRRRRRRR.','.RRRRRRRR.'],69,26,{W:'#f0f0f0',S:'#fcbc94',K:'#000',R:'#b83010'});
        // The hero is at the scroll when the plan is ready.
        scroll(69,39,1); sprite(HERO,69,64-13*p,HERO_COLORS);
        const say = turnOf([["IT'S DANGEROUS TO HEAT",'AT PEAK PRICE! TAKE THIS.'],['SEEK THE CHEAP HOUR.','IT COMES AT NIGHT.'],['THE EASTMOST ROOM','IS ALWAYS COLDER.'],['GRUMBLE, GRUMBLE...','SAID THE COMPRESSOR.']], t, 6), n = Math.floor(t%6*18);
        mid(say[0].slice(0,n),74,11,'#fff'); mid(say[1].slice(0,Math.max(0,n-say[0].length)),74,18,'#fff');
    }},
    /** Energy costs: coins, one jump at a time. */
    costs: {height:52, draw({r, text, sprite}, {t, p}) {
        ['#0c1c34','#12284a','#183460','#1e4074'].forEach((c, k) => r(0,k*11,WIDTH,12,c));
        for (const [x, y, k] of [[46,13,0],[75,4,1],[140,8,2],[6,9,3]]) if (Math.sin(t*1.6 + k*2) > -.6) r(x,y,1,1,'#cfe4ff');
        // Hills, and the ground with its blocks.
        for (const [x, w] of [[46,26],[104,40]]) for (let y=0; y<w/4; y++) r(x+y*2,43-y,w-y*4,1,'#16304c');
        r(0,44,WIDTH,8,'#a85c20'); r(0,44,WIDTH,2,'#58b848'); for (let x=0; x<WIDTH; x+=12) { r(x,46,1,6,'#6c3810'); r(x+1,49,11,1,'#6c3810'); }
        const beat = t*.9, n = Math.floor(beat), q = beat - n, up = 9 * (q < .5 ? 16*q*(.5-q) : 0), hit = q > .25 && q < .4 ? 2 : 0;
        r(15,7-hit,15,13,'#000'); r(16,8-hit,13,11,'#e0a030'); r(16,8-hit,13,1,'#fcd878'); for (const [x,y] of [[17,9],[27,9],[17,17],[27,17]]) r(x,y-hit,1,1,'#704800');
        r(20,10-hit,5,1,'#704800'); r(23,11-hit,2,2,'#704800'); r(21,13-hit,2,1,'#704800'); r(21,16-hit,2,1,'#704800');
        sprite(HERO, 17, 32-up, HERO_COLORS); r(18,42-up,3,2,'#ac7c00'); r(24,42-up,3,2,'#ac7c00');
        // The pile grows with the share done, so it is full when the costs are here.
        const total = Math.round(p*48), at = k => [56 + (k%8)*11, 40 - Math.floor(k/8)*4];
        for (let k=0; k<total; k++) { const [x, y] = at(k); r(x,y,10,4,'#704800'); r(x,y,10,3,'#fccc44'); r(x+1,y,4,1,'#fff0a0'); r(x+7,y+1,2,1,'#e0a030'); }
        if (q > .3) {
            const f = (q-.3)/.7, [ex, ey] = at(Math.min(47, total)), x = 31 + (ex-29)*f, y = 9 + (ey-17)*f*f, w = [7,5,1,5][Math.floor(t*12)%4];
            r(x+(7-w)/2, y, w, 8, '#a86000'); if (w > 1) { r(x+(7-w)/2+1, y+1, w-2, 6, '#fccc44'); r(x+3,y+2,1,4,'#a86000'); }
        }
        text(n%4 < 2 ? 'ONE FOR YOU.' : 'ONE FOR THE GRID.', 62, 3, n%4 < 2 ? '#fff' : '#fccc44');
    }}
};

/** The scene and the line under it, for the card's summary. */
function boot(data, state) {
    // Without a scene, only the line.
    const scene = scenes[data.scene], words = state.words, line = element('small', 'loads'), left = element('span');
    line.append(element('span', 'dots', data.text), left);
    const canvas = scene && element('canvas', 'scene');
    if (scene) {
        Object.assign(canvas, {width:WIDTH, height:scene.height});
        canvas.setAttribute('aria-hidden', 'true');
        canvas.style.aspectRatio = WIDTH + '/' + scene.height;
    }
    // Kept with the data: drawn again, the scene goes on where it was.
    data.since ??= performance.now() - data.at * 1000;
    const {since} = data, draw = scene && brush(canvas);
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches, pace = scene?.pace ?? 4;
    let drawn = -1;
    const frame = () => {
        const now = performance.now(), t = (now - since) / 1000, rest = data.of ? Math.max(0, data.of - t) : 0;
        if (state.found) { if (left.isConnected) line.replaceChildren(element('span', '', state.lead)); }
        else if (data.next) {
            const wait = data.next - t;
            const say = wait <= 0 ? words.almost : data.next > 120 ? words.minutes.replace('__n__', Math.max(1, Math.round(wait / 60))) : words.seconds.replace('__n__', Math.ceil(wait));
            if (left.textContent !== say) left.textContent = say;
        }
        if (!scene) return;
        // Held up, it trembles more and more until it bursts.
        const found = state.found && (now-state.found) / 1000, shake = found > 1.6 ? 1 + 9*(found-1.6) : 0;
        canvas.style.transform = shake ? `translate(${(Math.random()-.5) * 2*shake}px,${(Math.random()-.5) * shake}px) rotate(${(Math.random()-.5) * shake/4}deg)` : '';
        // Without motion the picture moves on every few seconds, and nothing in it runs.
        scene.draw(draw, {t:still ? Math.floor(t / pace) * pace : t, left:rest, of:data.of, p:data.of ? 1 - rest / data.of : 0, awake:state.awake, found});
    };
    frame();
    // Twelve pictures a second, as the games had. Off the page or behind another tab it stops.
    requestAnimationFrame(function step(time) {
        if (!line.isConnected) return;
        if (time - drawn >= (still ? 1000 : state.found ? 30 : 80)) { drawn = time; frame(); }
        requestAnimationFrame(step);
    });
    return scene ? [canvas, line] : [line];
}

/** More of the card's data after its scene, or beside it: what is new fades in while the card takes its own height. */
function land(card, before, tall) {
    const wide = card.offsetHeight, parts = card.querySelectorAll('summary>:not(.cap),.wait>:not(.cap),.detail');
    const had = new Set([...before?.querySelectorAll('.lead,.values,.scene,.loads,.detail') || []].map(node => node.className));
    const all = (parts.length ? [...parts] : [...card.children].filter(node => !node.matches('.cap'))).filter(node => !had.has(node.className));
    glide(card, e => {
        card.style.height = e < 1 ? tall + (wide-tall) * e + 'px' : '';
        card.style.overflow = e < 1 ? 'hidden' : '';
        for (const node of all) node.style.opacity = e < 1 ? e : '';
    }, 500);
}
