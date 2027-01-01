/* The screen's main button sits at the bottom of the view, however short the screen.
 *
 * The leftover height goes into the button's top margin. A flex column would do the same in CSS,
 * but it stops sibling margins collapsing, which moved every setup screen's spacing (measured:
 * 7-12 px per gap). Only the first visible full-width button moves; anything after it follows it.
 * The manual IP field's OK button stays with its field.
 *
 * Homey keeps the earlier pairing views in the document, hidden, so only the visible one counts.
 * Every view loads this file into that same document: the first copy serves them all. */
(function () {
    if (window.nibePinButton) { window.nibePinButton(); return; }
    var pinned = null;
    var base = 0;   // the button's own top margin
    var added = 0;  // what this adds to it
    var queued = false;
    /** The pairing view on screen, which scrolls by itself. */
    function shown() { return document.querySelector('.hy-view.visible'); }
    function target() {
        var all = (shown() || document).querySelectorAll('.homey-button-primary-full');
        for (var i = 0; i < all.length; i++) if (all[i].offsetParent && !all[i].closest('details')) return all[i];
        return null;
    }
    function pin() {
        queued = false;
        var button = target();
        if (button !== pinned) {
            if (pinned) pinned.style.marginTop = '';
            pinned = button; added = 0;
            if (button) base = parseFloat(getComputedStyle(button).marginTop) || 0;
        }
        if (!button) return;
        // The bottom of the button and of whatever follows it, up to the body. Not the body's
        // height, nor its children's: Homey wraps the page in a container that fills the screen
        // (#hy-views on the phone), so either reads as full. Paddings on the way up count.
        var bottom = button.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(button).marginBottom) || 0);
        for (var n = button; n && n !== document.body; n = n.parentElement) {
            for (var s = n.nextElementSibling; s; s = s.nextElementSibling) {
                var cs = getComputedStyle(s);
                if (s.tagName === 'SCRIPT' || !s.getClientRects().length || cs.position === 'fixed' || cs.position === 'absolute') continue;
                bottom = Math.max(bottom, s.getBoundingClientRect().bottom + (parseFloat(cs.marginBottom) || 0));
            }
            var ps = n.parentElement && getComputedStyle(n.parentElement);
            if (ps) bottom += (parseFloat(ps.paddingBottom) || 0) + (parseFloat(ps.borderBottomWidth) || 0);
        }
        var body = getComputedStyle(document.body);
        var scrolled = (document.scrollingElement || document.documentElement).scrollTop + (shown() ? shown().scrollTop : 0);
        var used = bottom + scrolled + parseFloat(body.marginBottom);
        var want = Math.max(0, Math.floor(added + window.innerHeight - used));
        // Writes only on a change: the observers below see this write too.
        if (want === added) return;
        added = want;
        button.style.marginTop = want ? (base + want) + 'px' : '';
    }
    function later() { if (!queued) { queued = true; (window.requestAnimationFrame || window.setTimeout)(pin); } }
    // A new screen replaces the content; a draw, an opened section, a font or an image changes its height.
    new MutationObserver(later).observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style', 'class', 'open']});
    if (window.ResizeObserver) new ResizeObserver(later).observe(document.body);
    window.addEventListener('resize', later);
    window.nibePinButton = later;
    later();
}());
