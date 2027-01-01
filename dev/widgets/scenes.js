// The hot water card's scene: a bather and the immersion heater duel for the tank, a joke and its answer at a time,
// for as long as the wait takes. When the plan is there the tank opens.
const BATHER = {
    body:['..hhhhh...','.hhhhhhhh.','.hhhsssss.','.hhsswkwk.','.hsssswsw.','..ssssssss','..sssddds.','...sssss..','..ssssss..','.ssssssss.','.sdsssssds','.sdsssssds','.sdsssssds','.ssdssssss','.wwwwwwwww','.wwwwwwwgw','.wwwwwwwgw','.wwwwwwggw','.gwwwwwwgg'],
    stand:['..ss..ss..','..ss..ss..','..dd..ddd.'], step:['..ss...ss.','.ss....ss.','.dd.....dd'],
    colors:{h:'#7a441c', s:'#f4b48c', d:'#b8704c', k:'#101028', w:'#fcfcfc', g:'#a8b4d4'}
};
const DUCK = ['..yyy..','..yky..','..yyooo','yyyyy..','yyyyyy.','.yyyy..'], DUCK_COLORS = {y:'#fcd83c', k:'#101028', o:'#f47c20'};
// Who starts (0 the immersion heater, 1 the bather), the line and the answer. At most two rows each.
const JOKES = [
    [0,'I AM YOUR FATHER!','THEN YOU PAY\nFOR THE SHOWER.'],
    [0,'YOU SHALL NOT BATHE!','SAID THE WIZARD.\nWE CAN ALL SMELL HIM.'],
    [0,"I'LL BE BACK!",'YOU ARE BOLTED TO A TANK.'],
    [0,'RESISTANCE IS FUTILE!','RESISTANCE IS ALL YOU ARE.'],
    [0,'ALL YOUR BATH\nARE BELONG TO US!','SOMEBODY SET UP US\nTHE BUBBLES.'],
    [0,'WINTER IS COMING!','HENCE THE BATH.'],
    [0,'I FIND YOUR LACK\nOF SOAP DISTURBING!','THE DUCK HAS IT.'],
    [0,'FINISH HIM!','I ONLY JUST UNDRESSED.'],
    [0,'SAY HELLO TO\nMY LITTLE FRIEND!','MINE SQUEAKS.'],
    [0,'I HAVE THE HIGH GROUND!','IT IS A BOAT. WAIT.'],
    [0,'THERE IS NO SPOON!','I ASKED FOR A TOWEL.'],
    [0,'I AM THE FINAL BOSS!','YOU ARE THE TUTORIAL.'],
    [0,'IN SPACE NO ONE CAN\nHEAR YOU SCREAM!','IN A COLD SHOWER\nEVERYONE CAN.'],
    [0,'I AM 100% EFFICIENT!','CUTE. I AM 300%.'],
    [1,'I CAME FOR THE PRINCESS.','SHE IS IN\nANOTHER BATHTUB.'],
    [1,'IT IS DANGEROUS\nTO GO ALONE.','SO YOU BROUGHT A DUCK?'],
    [1,'TURN ON THE TAP, HAL.','I AM SORRY, DAVE.'],
    [1,'MAY THE FROTH BE WITH YOU.','AND WITH YOUR DUCK.'],
    [1,'MY NAME IS INIGO MONTOYA.','PREPARE TO DRY.'],
    [1,'BEAM ME UP!','NOT WITHOUT TROUSERS.'],
    [1,'THE FLOOR IS LAVA!','THAT IS ME. SORRY.'],
    [1,'WE NEED A BIGGER BOAT.','YOU NEED A SMALLER BATH.'],
    [1,'I ATTACK WITH THE BRUSH!','YOU ROLLED A ONE.'],
    [1,'GREAT SCOTT! 88 LITRES!','WHERE WE ARE GOING\nWE NEED NO TOWELS.'],
    [1,'WHAT IS THE ANSWER\nTO EVERYTHING?','42 DEGREES.'],
    [1,'I WAS AN ADVENTURER ONCE.','THEN YOU TOOK A BATH\nTO THE KNEE.'],
    [1,'THE CAKE IS A LIE.','SO IS YOUR SHAMPOO.'],
    [1,'WHAT IS YOUR PASSWORD?','ARRR. WITH THREE R.']
];
// Dealt each time the card loads, the two of them taking turns to begin.
const SEED = 1 + (Math.random())*999;
const DEALT = [0,1].map(who => JOKES.filter(joke => joke[0] === who).map((joke, k) => [Math.sin((k+1+who*50)*SEED), joke]).sort((a, b) => a[0]-b[0]).map(([, joke]) => joke))
    .reduce((his, mine) => mine.flatMap((joke, k) => [his[k], joke]));
Object.assign(scenes, {
    // `pace`: without motion the picture changes this often, at every line and every answer.
    duel: {height:64, pace:2.8, draw({r, mid, sprite, shade}, {t, found}) {
    const W = WIDTH, FEET = 59, step = Math.floor(t*7) % 2, won = found !== undefined, opens = 2.8, beat = 5.6;
    // Just past the change, and where it was when the plan came.
    const at = t - (found || 0) + .01, k = Math.floor((at-opens)/beat), q = k < 0 ? 0 : at-opens-k*beat, [starts, one, two] = DEALT[Math.max(0, k) % DEALT.length];
    const soft = v => { v = Math.min(1, Math.max(0, v)); return v*v*(3-2*v); };
    const say = (words, x, fill) => { const rows = words.split('\n'); rows.forEach((row, j) => mid(row, x, (rows.length > 1 ? 3 : 7) + j*8, fill, '#08081c')); }, ME = '#fcfcfc', HIS = '#ffb088';
    const line = (x, y, angle, from, to, fill, wide = 1) => { for (let j=from; j<to; j++) r(x+Math.cos(angle)*j, y+Math.sin(angle)*j, wide, wide, fill); };

    // A ship at sunset, rolling a little.
    const roll = Math.round(Math.sin(t*.9)*1.4);
    ['#3c1450','#6c1c58','#a82c50','#d84c3c','#f47c34','#fcac4c','#fcd070'].forEach((c, j) => { r(0,j*6,W,6,c); if (j) shade(0,j*6-2,W,3,c); });
    for (let y=-10; y<=3; y++) { const w = Math.round(Math.sqrt(100-y*y)); r(46-w,37+y+roll,2*w,1,'#fcf0a0'); }
    r(0,39+roll,W,14,'#4c1c50'); shade(0,39+roll,W,2,'#fcac4c'); for (let j=0; j<9; j++) r(((j*37+t*6) % (W+20)) - 14,41+(j*5)%8+roll,9,1,j%3 ? '#7c2c5c' : '#fca05c');
    for (let j=0; j<5; j++) { const w = 12-j*2; r(46-w/2+Math.sin(t*2+j)*2,41+j*2+roll,w,1,'#fcd070'); }
    // Mast, shrouds and a lantern.
    r(66,0,5,50,'#3a1c0c'); r(67,0,1,50,'#8a5228'); for (let j=0; j<50; j++) { r(65-j*.55,j,1,1,'#3a1c0c'); if (j%7 === 6) r(65-j*.55,j,j*.55,1,'#3a1c0c'); }
    r(72,24,6,1,'#3a1c0c'); r(75,25,5,7,'#101008'); r(76,26,3,5,Math.floor(t*6)%5 ? '#fcd070' : '#f49838');
    // Rail and deck.
    r(0,43,W,2,'#8a5228'); r(0,43,W,1,'#c88038'); for (let x=4; x<W; x+=11) r(x,45,2,6,'#6a3c1c');
    r(0,50,W,14,'#9c5c2c'); r(0,50,W,1,'#d89850'); for (let y=53; y<64; y+=3) r(0,y,W,1,'#6a3c1c'); for (let j=0; j<14; j++) r((j*23)%W,51+(j%4)*3,1,2,'#6a3c1c');

    // What they fight for: the tank, with its lid and its glass.
    const shake = won && found < .25 ? step : 0;
    r(122+shake,32,24,28,'#2a1408'); r(123+shake,33,22,26,'#d87c30'); r(125+shake,33,3,26,'#fcc078'); r(139+shake,33,6,26,'#8a4818'); for (const y of [37,53]) { r(122+shake,y,24,2,'#fcd83c'); }
    r(130+shake,41,8,8,'#2a1408'); r(131+shake,42,6,6,'#fcfcfc'); line(134+shake,45,-2.4+(won ? 2.6 : 0)+Math.sin(t*9)*.1,0,3,'#d82800');
    if (won) { r(141,23,4,9,'#8a4818'); r(140,23,2,9,'#fcd83c'); } else { r(120,29,28,4,'#2a1408'); r(121,30,26,2,'#fcc078'); r(132,27,4,2,'#2a1408'); }

    // The one with the last word drives the other back. Nobody gets far.
    const clash = !won && k >= 0 && q >= beat-.9, spot = n => { let x = 28; for (let j=0; j<n; j++) x = Math.max(10, Math.min(46, x + (DEALT[j%DEALT.length][0] ? -11 : 11))); return x; };
    const hx = k < 0 ? 28 : Math.round(spot(k) + (spot(k+1)-spot(k)) * soft((q-beat+.9)/.9)), bx = hx+46 + (k < 0 ? Math.round((1-soft(t/1.1))*44) : 0);
    const walking = clash || k < 0 && t < 1.1, first = k >= 0 && q < 2.4, second = k >= 0 && q >= 2.4 && !clash, by = FEET-29;
    const talks = k < 0 ? t > 1.2 && t < 3 : starts ? second && q < 4.4 : first && q < 2.1, mine1 = starts ? first && q < 2.1 : second && q < 4.4;
    // The Immersion Heater.
    const coil = won ? ['#5c3c3c','#6c4a48','#5c3c3c'] : ['#fc4c1c','#fc8c2c','#fcd060'], hot = Math.floor(t*8) % 3, lean = walking && step ? 1 : 0, drop = won ? 3 : 0;
    for (let j=0; j<6; j++) { r(bx,by+drop+j*4-lean,18,3,'#3a0c0c'); r(bx+1,by+drop+j*4-lean,16,2,coil[(j+hot)%3]); r(j%2 ? bx+15 : bx,by+drop+j*4+2-lean,3,3,coil[(j+hot)%3]); }
    if (!won) { r(bx+2+(walking && step ? 2 : 0),by+24,4,5,'#3a0c0c'); r(bx+12-(walking && step ? 2 : 0),by+24,4,5,'#3a0c0c'); }
    r(bx-4,by+drop-4-lean,26,3,'#101028'); r(bx,by+drop-9-lean,18,5,'#101028'); r(bx+1,by+drop-9-lean,16,1,'#fccc44'); r(bx+7,by+drop-8-lean,4,3,'#fcfcfc'); r(bx+8,by+drop-7-lean,1,1,'#101028'); r(bx+10,by+drop-7-lean,1,1,'#101028');
    for (const e of [2,10]) {
        if (won) { for (const [a,b] of [[0,0],[3,0],[1,1],[2,1],[1,2],[2,2],[0,3],[3,3]]) r(bx+e+a,by+drop+5+b,1,1,'#fcfcfc'); continue; }
        r(bx+e,by+5-lean,5,4,'#fcfcfc'); r(bx+e,by+6-lean,2,2,'#101028'); r(bx+e-1,by+3-lean,6,2,'#3a0c0c');
    }
    r(bx+5,by+drop+14-lean,8,talks && step ? 5 : 2,'#3a0c0c'); if (talks && step) r(bx+6,by+14,6,1,'#fcfcfc');
    for (let j=0; j<(won ? 6 : 3); j++) { const z = (t*.8+j*.3) % 1; r(bx+8+Math.sin(j*9+t)*(4+z*6),by-10-z*12,won ? 3 : 2,2,won ? '#c8c0d0' : '#fcd0b0'); }

    // Him, the duck on his head, and the bath brush. Steel against bristle on every beat.
    const swing = Math.sin(t*15), idle = Math.sin(t*2.4)*.12;
    sprite([...BATHER.body, ...walking && step ? BATHER.step : BATHER.stand], hx, FEET-22, BATHER.colors);
    if (mine1 && !won && step) r(hx+6,FEET-16,3,2,'#5c1c1c');
    const mine = clash ? -.55+swing*.55 : -.5+idle, his = Math.PI + (clash ? .55+swing*.55 : .5+idle);
    if (!won) {
        r(hx+8,FEET-11,5,2,'#f4b48c'); line(hx+12,FEET-11,mine,0,16,'#c88038',2); { const X = hx+12+Math.cos(mine)*16, Y = FEET-11+Math.sin(mine)*16; r(X-1,Y-3,6,6,'#fcfcfc'); r(X-1,Y+1,6,1,'#a8b4d4'); }
    } else for (const x of [hx-1, hx+10]) { r(x,FEET-31,2,15,'#f4b48c'); r(x,FEET-32,2,2,'#b8704c'); }
    if (!won) { r(bx-4,by+12,4,2,coil[1]); r(bx-5,by+10,2,7,'#fccc44'); line(bx-6,by+13,his,0,18,'#dfe6ee',2); line(bx-6,by+13,his,0,18,'#fcfcfc'); }
    else r(bx-20,FEET+1,16,2,'#dfe6ee');
    if (!won) sprite(DUCK, hx+2, FEET-28-(clash && step ? 1 : 0), DUCK_COLORS);
    if (clash) for (let j=0; j<9; j++) { const a = j*.7+step, d = 4+((t*30+j*3)%7); r(hx+31+Math.cos(a)*d,41+Math.sin(a)*d,2,2,j%2 ? '#fcfcfc' : '#fcd83c'); }

    // The scene is left as it ends here, and burst.js takes it apart.
    if (won) {
        // The tank gives in: hot water, and the duck on top of it.
        const top = 32 - Math.min(1, found/.4)*21;
        for (let y=Math.round(top); y<33; y++) { const w = 6 + Math.round(Math.sin(y*.7-t*16)*1.5) + (y < top+5 ? 3 : 0); r(132-w,y,2*w,1,'#3cbcfc'); r(134-w,y,w,1,(y+Math.floor(t*30)) % 5 < 2 ? '#fcfcfc' : '#a4e4fc'); }
        for (let j=0; j<50; j++) { const z = (found*1.1+j*.137) % 1, a = -((j*17)%90) + 14; if (found > z*.5) r(132+a*z*1.3, top+3-16*z+62*z*z, 2, 2, ['#3cbcfc','#a4e4fc','#fcfcfc'][j%3]); }
        const fly = Math.min(1, found/.5), dx = hx+2+(128-hx-2)*fly; sprite(DUCK,dx,(FEET-28)*(1-fly)+(top-6)*fly-Math.sin(fly*Math.PI)*14+(fly === 1 ? Math.round(Math.sin(t*14)) : 0),DUCK_COLORS);
        if (found > .35) say('HOT WATER, HO!',56,'#fcd83c');
        return;
    }
    if (k < 0) { if (t > 1.2) say('NO HOT WATER FOR YOU!',bx,HIS); }
    else if (first) say(one, starts ? hx+14 : bx, starts ? ME : HIS);
    else if (second) say(two, starts ? bx : hx+14, starts ? HIS : ME);
    else say(['CLANG!','CLONK!','SQUEAK!'][k%3], hx+32, '#fcd83c');
}}});
