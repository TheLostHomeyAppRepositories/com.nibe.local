(function () {
  // Everything is visible at rest. Only what starts below the first screen fades in as it arrives.
  if (!('IntersectionObserver' in window) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var below = Array.prototype.filter.call(document.querySelectorAll('.reveal'), function (el) {
    return el.getBoundingClientRect().top > window.innerHeight;
  });
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.remove('pre'); io.unobserve(e.target); } });
  }, {rootMargin: '0px 0px -8% 0px'});
  below.forEach(function (el) { el.classList.add('pre'); io.observe(el); });
})();

// Pills. data-pills="A|B" on a container makes a row of pills above it and shows the children of one at a
// time. A child belongs to the pill at its own place, or to data-pill="1" (from 0) when several share
// one, or to data-pill="all" to always show.
// data-pills-start is the pill to open on, 0 unless given. data-pills-on="phone" keeps the page as it is on a wider screen.
(function () {
  var phone = matchMedia('(max-width: 820px)'), sets = [];
  Array.prototype.forEach.call(document.querySelectorAll('[data-pills]'), function (box, n) {
    var names = box.getAttribute('data-pills').split('|'), only = box.getAttribute('data-pills-on') === 'phone';
    var panes = Array.prototype.map.call(box.children, function (el, i) {
      var own = el.getAttribute('data-pill');
      if (!el.id) el.id = 'pane-' + n + '-' + i;
      return {el: el, i: own === null ? i : own === 'all' ? -1 : +own};
    });
    var seg = document.createElement('div'), now = +(box.getAttribute('data-pills-start') || 0);
    seg.className = 'seg';
    seg.setAttribute('role', 'tablist');
    seg.setAttribute('aria-label', box.getAttribute('data-pills-label') || '');
    var tabs = names.map(function (name, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.id = 'pill-' + n + '-' + i;
      b.textContent = name;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-controls', panes.filter(function (p) { return p.i === i; }).map(function (p) { return p.el.id; }).join(' '));
      b.addEventListener('click', function () { show(i); });
      b.addEventListener('keydown', function (e) {
        var step = {ArrowRight: 1, ArrowLeft: -1}[e.key];
        if (!step) return;
        e.preventDefault();
        show((i + step + names.length) % names.length);
        tabs[now].focus();
      });
      seg.appendChild(b);
      return b;
    });
    function show(i) {
      now = i;
      draw();
      var b = tabs[i];
      seg.scrollLeft = b.offsetLeft - seg.offsetLeft - (seg.clientWidth - b.offsetWidth) / 2;
    }
    function draw() {
      var on = !only || phone.matches;
      seg.hidden = !on;
      seg.style.display = on ? '' : 'none';
      tabs.forEach(function (b, i) { b.setAttribute('aria-selected', String(i === now)); b.tabIndex = i === now ? 0 : -1; });
      panes.forEach(function (p) {
        if (p.i < 0) return;
        p.el.classList.toggle('pill-off', on && p.i !== now);
        if (on) { p.el.classList.remove('pre'); p.el.setAttribute('role', 'tabpanel'); p.el.setAttribute('aria-labelledby', 'pill-' + n + '-' + p.i); }
        else { p.el.removeAttribute('role'); p.el.removeAttribute('aria-labelledby'); }
      });
    }
    box.parentNode.insertBefore(seg, box);
    draw();
    phone.addEventListener('change', draw);
    sets.push({panes: panes, show: show});
  });
  // A link to something inside a hidden pane opens that pane.
  function openHash() {
    var target = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
    if (!target) return;
    sets.forEach(function (s) {
      s.panes.forEach(function (p) { if (p.i >= 0 && p.el.contains(target)) { s.show(p.i); target.scrollIntoView(); } });
    });
  }
  addEventListener('hashchange', openHash);
  openHash();
})();
