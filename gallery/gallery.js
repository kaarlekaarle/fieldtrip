/**
 * FieldTrip - Gallery (desktop)
 *
 * A page that sits between the front page and the text page. It shows every
 * photo listed in /gallery/manifest.json (written by tools/gallery-sync) on one
 * screen. Nothing scrolls: the photos are laid out to fill the window, and a
 * click grows one photo while the others move around it.
 *
 * app.js owns navigation and the slide between pages (the page background stays the same everywhere).
 * This file builds the page, lays the photos out and handles clicks.
 *
 * Layout in short
 *  - grid:  a mosaic (no rows) grown from a random tree of cuts; random order,
 *           random group sizes, random cut directions, a random gap at every
 *           cut. It fills the window exactly, so the empty border is the same all
 *           the way round, and every photo is then made 0-10% smaller at a
 *           random spot in its cell so the gaps vary a little.
 *  - zoom:  the clicked photo is centred at up to 85% of the viewport (smaller
 *           when the other photos would otherwise become too small) and the
 *           others are packed into strips on all four sides of it.
 *
 * The random order and sizes are re-rolled every time the page is entered.
 *
 * On phones (window <= mobileMax wide) the grid is replaced by a swipeable carousel: one photo at a
 * time at slideWidth of the screen width, with a sliver of the previous and next photo at the edges
 * and an endless loop. Two landscape photos that come one after the other share a slide, stacked.
 */
(function () {
    'use strict';

    const CONFIG = {
        manifestUrl: '/gallery/manifest.json',
        maxImages: 30,            // photos beyond this (in Drive order) are ignored
        fetchTimeoutMs: 4000,
        preloadDelayMs: 2500,     // start loading the photos shortly after the site is up

        // --- grid ---------------------------------------------------------
        gapRatio: 0.024,          // base gap = this share of the shorter side of the area ...
        gapMin: 12,               // ... within these limits (px)
        gapMax: 30,
        gapJitter: 0.35,          // every cut of the mosaic gets its own gap: base gap +-35%
        gapFactorMin: 0.6,        // the base gap itself may be squeezed to 60% ...
        gapFactorMax: 1.6,        // ... or stretched to 160% so that the mosaic fills the window exactly
        gapWeight: 6,             // cost of a base gap different from the normal one
        cellStretch: 0.08,        // a photo's cell may be up to 8% wider or taller than the photo
        stretchWeight: 0.4,       // cost of using that
        splitSpread: 0.7,         // how unevenly a group of photos may be cut in two (0 = always in half)
        shrinkMax: 0.10,          // each photo is 0-10% smaller than its cell, at a random spot in it
        minPhotoRatio: 0.13,      // no photo may get a side shorter than this share of the area's shorter side
        slackWeight: 400,         // cost of extra white at the sides / top / bottom (filling the window comes first)
        rowCutWeight: 8,        // cost of each clean white line across the whole width (= a row) ...
        colCutWeight: 1,        // ... and of each full-height line beyond the first (= a column)
        alignTolerance: 0.06,     // cuts closer than this (share of the shorter side) to each other still count as aligned
        tinyWeight: 20,           // cost of a photo whose shorter side is below minPhotoRatio
        sizeSpreadWeight: 14,     // how strongly similar photo sizes are preferred ...
        sizeSpreadFree: 0.22,     // ... the biggest photo may be this much (ln, about x1.25) bigger than the smallest for free
        sizeSpreadHinge: 30,      // ... beyond that it costs this much
        attempts: 1500,           // random mosaics tried ...
        climbers: 6,              // ... the best of them are then improved ...
        climbSteps: 600,          // ... with this many small random changes each
        // --- zoom ---------------------------------------------------------
        openMax: 0.85,            // zoomed photo: at most this share of the viewport ...
        openMin: 0.42,            // ... and, if the surrounding photos need the room, as little as this share
        openStep: 0.0125,
        minStripPx: 44,           // every side of the zoomed photo needs a strip at least this thick ...
        minStripRatio: 0.055,     // ... or this share of the shorter viewport side, whichever is larger
        thumbTargetRatio: 0.115,  // surrounding photos are aimed at this visual size (sqrt of area), as a share of the shorter viewport side, for 12 of them ...
        thumbTargetCount: 12,     // ... and smaller the more there are (in proportion to 1/sqrt(count)) ...
        thumbTargetFloor: 0.045,  // ... but not below this share ...
        thumbTargetMax: 0.13,     // ... and (with few photos) not above this one, so the big photo stays big
        thumbVariety: 0.26,       // each surrounding photo is then drawn up to this much smaller than its slot (so some vary) ...
        thumbMinRatio: 0.07,      // ... but never to a visual size below this share of the shorter viewport side
        maxStripLines: 3,         // the photos of one side may be set in up to this many lines
        balanceSteps: 8,          // to even out how full the four sides are, the big photo may shrink by up to this many steps of openStep ...
        balanceCost: 0.05,        // ... each step costing this much against the unevenness it removes
        maxThumbRatio: 0.16,      // upper limit for the visual size of a surrounding photo (share of the shorter viewport side)
        hiResDelayMs: 900,        // after a photo stops being the big one, go back to the light copy

        // phone carousel
        mobileMax: 768,           // windows up to this wide get the carousel (same limit as the rest of the site)
        slideWidth: 0.8,          // the photo on screen is this share of the window width ...
        slideGap: 0.05,           // ... with this share of white between slides (so 5% slivers of the neighbours show)
        landscapeMin: 1.2,        // width/height from which a photo counts as landscape (and may share a slide)
        swipeShare: 0.12,         // the photo changes as soon as a drag is this share of a slide long ...
        swipeSpeed: 0.3,          // ... or when a shorter one is lifted faster than this many px per ms ...
        swipeMin: 24,             // ... but never for less than this many px (a twitch is not a swipe)
        fadeDrift: 0.15,          // sideways travel of the change, as a share of one slide's width (about 50 px on a phone)
        preloadAhead: 2           // load this many slides to either side of the one on screen
    };

    // ------------------------------------------------------------------ utils
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const sum = (a) => a.reduce((x, y) => x + y, 0);

    function mulberry32(seed) {
        let a = seed >>> 0;
        return function () {
            a = (a + 0x6D2B79F5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function shuffle(list, rand) {
        const a = list.slice();
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1));
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }

    function mod(n, m) {
        return ((n % m) + m) % m;
    }

    function fitInside(ratio, maxW, maxH) {
        let w = maxW;
        let h = w / ratio;
        if (h > maxH) {
            h = maxH;
            w = h * ratio;
        }
        return { w, h };
    }

    /**
     * Split `order` (photo indexes) into k consecutive rows whose summed aspect
     * ratios are as even as possible. The cut points are nudged by `rand` so that
     * every attempt gives a different arrangement. (Used by the zoom layout's strips.)
     */
    function splitRows(order, k, ratios, rand) {
        const total = sum(order.map((i) => ratios[i]));
        const avg = total / order.length;
        const rows = [];
        let cur = [];
        let acc = 0;
        for (let p = 0; p < order.length; p++) {
            const idx = order[p];
            const r = ratios[idx];
            const j = rows.length;
            const left = order.length - p;
            const boundary = (j + 1) * total / k + (rand() - 0.5) * avg;
            const mustClose = j < k - 1 && cur.length > 0 && left <= k - j - 1;
            const wantClose = j < k - 1 && cur.length > 0 && acc + r / 2 > boundary;
            if (mustClose || wantClose) {
                rows.push(cur);
                cur = [];
            }
            cur.push(idx);
            acc += r;
        }
        rows.push(cur);
        return rows;
    }

    // ------------------------------------------------------------- grid layout
    /*
     * The opening layout is a mosaic, not rows. It is grown from a random "slicing
     * tree": the photos (in random order) are split into two groups of random size,
     * the groups are put side by side or one above the other (random, leaning towards
     * cutting the longer side), and each group is split again the same way until one
     * photo is left. Every cut gets its own random gap.
     *
     * A node's width is always  a * height + b  (b collects the gaps), so the whole tree
     * can be solved exactly: the gap size is chosen so that the mosaic is exactly as wide
     * as the area when it is as tall as the area. Thousands of random trees are tried and
     * the one with the evenest margin, gaps and photo sizes wins. Finally every photo is
     * made 0-10% smaller inside its cell and moved to a random spot in it (photos on the
     * outer edge stay flush with the margin), which makes the gaps vary a little.
     */

    /** A random slicing tree over `items` (photo indexes). `T` = expected width/height of the cell it will fill. */
    function randomTree(items, T, ratios, rand) {
        if (items.length === 1) {
            // the cell may be a little wider or taller than the photo (e); the photo then sits inside it
            const e = (rand() * 2 - 1) * CONFIG.cellStretch * 0.6;
            return { leaf: items[0], e, r: ratios[items[0]] * (1 + e) };
        }
        const m = items.length;
        const share = clamp(0.5 + (rand() - 0.5) * CONFIG.splitSpread, 0.2, 0.8);
        const j = clamp(Math.round(m * share), 1, m - 1);
        const f = j / m;
        const sideBySide = rand() < clamp(0.5 + 0.4 * Math.log(T), 0.12, 0.88);
        return {
            sideBySide,
            gapJ: 1 + (rand() * 2 - 1) * CONFIG.gapJitter,
            A: randomTree(items.slice(0, j), sideBySide ? T * f : T / f, ratios, rand),
            B: randomTree(items.slice(j), sideBySide ? T * (1 - f) : T / (1 - f), ratios, rand)
        };
    }

    /** Fills in a and b of every node (width = a * height + b) and the gap of every cut, for base gap g. */
    function measureTree(node, g) {
        if (node.leaf !== undefined) {
            node.a = node.r;
            node.b = 0;
            return;
        }
        const A = node.A;
        const B = node.B;
        measureTree(A, g);
        measureTree(B, g);
        node.g = g * node.gapJ;
        if (node.sideBySide) {
            node.a = A.a + B.a;
            node.b = A.b + B.b + node.g;
        } else {
            const s = A.a + B.a;
            node.a = A.a * B.a / s;
            node.b = (A.a * B.b + B.a * A.b - A.a * B.a * node.g) / s;
        }
    }

    /** Puts a measured tree on the page; node is `h` tall with its top-left corner at x, y. */
    function placeTree(node, x, y, h, rects) {
        if (!(h > 0)) return false;
        if (node.leaf !== undefined) {
            rects[node.leaf] = { x, y, w: node.r * h, h };
            return true;
        }
        const A = node.A;
        const B = node.B;
        if (node.sideBySide) {
            const wA = A.a * h + A.b;
            return placeTree(A, x, y, h, rects) && placeTree(B, x + wA + node.g, y, h, rects);
        }
        const hA = (B.a * (h - node.g) + B.b - A.b) / (A.a + B.a);
        const hB = h - node.g - hA;
        return placeTree(A, x, y, hA, rects) && placeTree(B, x, y + hA + node.g, hB, rects);
    }

    function cloneTree(node) {
        if (node.leaf !== undefined) return { leaf: node.leaf, e: node.e, r: node.r, a: node.a };
        return { sideBySide: node.sideBySide, gapJ: node.gapJ, a: node.a, A: cloneTree(node.A), B: cloneTree(node.B) };
    }

    function collectNodes(node, leaves, inner) {
        if (node.leaf !== undefined) {
            leaves.push(node);
            return;
        }
        inner.push(node);
        collectNodes(node.A, leaves, inner);
        collectNodes(node.B, leaves, inner);
    }

    /** A slightly changed copy of `tree`: two photos swapped, a cut turned, a gap re-rolled or a group re-split. */
    function mutateTree(tree, ratios, rand) {
        const t = cloneTree(tree);
        const leaves = [];
        const inner = [];
        collectNodes(t, leaves, inner);
        const pick = (list) => list[Math.floor(rand() * list.length)];
        const roll = rand();
        if (roll < 0.35) {
            const p = pick(leaves);
            const q = pick(leaves);
            const leaf = p.leaf;
            p.leaf = q.leaf;
            q.leaf = leaf;
            p.r = ratios[p.leaf] * (1 + p.e);
            q.r = ratios[q.leaf] * (1 + q.e);
        } else if (roll < 0.5) {
            const node = pick(inner);
            node.sideBySide = !node.sideBySide;
        } else if (roll < 0.65) {
            pick(inner).gapJ = 1 + (rand() * 2 - 1) * CONFIG.gapJitter;
        } else if (roll < 0.85) {
            const leaf = pick(leaves);
            leaf.e = (rand() * 2 - 1) * CONFIG.cellStretch;
            leaf.r = ratios[leaf.leaf] * (1 + leaf.e);
        } else {
            const node = pick(inner);
            const own = [];
            const sub = [];
            collectNodes(node, own, sub);
            const fresh = randomTree(shuffle(own.map((l) => l.leaf), rand), node.a || 1.3, ratios, rand);
            Object.keys(node).forEach((k) => delete node[k]);
            Object.assign(node, fresh);
        }
        return t;
    }

    /**
     * How many clean white lines run all the way across the mosaic? `spans` are [start, end] pairs of
     * the photos along one axis. Every photo is trimmed by tol/2 at both ends first, which widens
     * every gap by tol: two stacks whose cuts are less than about tol apart still share a clean line
     * (they would read as one row), so that counts as one cut.
     */
    function countCuts(spans, tol) {
        const sorted = spans.map((p) => {
            const mid = (p[0] + p[1]) / 2;
            return [Math.min(p[0] + tol / 2, mid), Math.max(p[1] - tol / 2, mid)];
        }).sort((a, b) => a[0] - b[0]);
        let reach = sorted[0][1];
        let cuts = 0;
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i][0] > reach) cuts++;
            reach = Math.max(reach, sorted[i][1]);
        }
        return cuts;
    }

    /** Solve one tree for `area`; returns { score, rects } (lower score is better) or null when it is unusable. */
    function solveTree(tree, n, area, gap, ratios) {
        const W = area.w;
        const H = area.h;
        measureTree(tree, 0);
        const a = tree.a;
        const b0 = tree.b;
        measureTree(tree, 1);
        const b1 = tree.b - b0;

        // the base gap that makes the mosaic exactly as wide as the area when it is as tall as the area
        let g = Math.abs(b1) > 1e-6 ? (W - a * H - b0) / b1 : gap;
        g = clamp(g, gap * CONFIG.gapFactorMin, gap * CONFIG.gapFactorMax);
        measureTree(tree, g);

        let h = H;
        let width = a * h + tree.b;
        if (width > W) {          // gaps could not be squeezed enough: shrink the whole mosaic
            h = (W - tree.b) / a;
            width = W;
        }
        if (!(h > 0)) return null;

        const rects = new Array(n);
        if (!placeTree(tree, area.x + (W - width) / 2, area.y + (H - h) / 2, h, rects)) return null;

        const minShort = CONFIG.minPhotoRatio * Math.min(W, H);
        let meanLog = 0;
        let lo = Infinity;
        let hi = -Infinity;
        const fits = rects.map((r, i) => fitInside(ratios[i], r.w, r.h));   // the photos themselves
        const logs = fits.map((f) => Math.log(Math.sqrt(f.w * f.h)));
        let tiny = 0;   // photos with a side shorter than minShort cost something, so the search can grow them
        let stretch = 0;
        for (let i = 0; i < n; i++) {
            const side = Math.min(fits[i].w, fits[i].h);
            const e = rects[i].w / rects[i].h / ratios[i] - 1;
            stretch += e * e / (CONFIG.cellStretch * CONFIG.cellStretch) / n;
            if (side < minShort * 0.35) return null;
            if (side < minShort) tiny += Math.pow(1 - side / minShort, 2);
            meanLog += logs[i] / n;
            lo = Math.min(lo, logs[i]);
            hi = Math.max(hi, logs[i]);
        }
        let variance = 0;
        for (let i = 0; i < n; i++) variance += (logs[i] - meanLog) * (logs[i] - meanLog) / n;

        // Lower is better: an even margin all round first, then photos of similar size (the widest
        // difference is only tolerated up to sizeSpreadFree), then gaps close to the base gap.
        let slackSides = (W - width) / W;
        let slackTopBottom = (H - h) / H;
        // a cell that spans the whole mosaic cannot be flush with both edges if its photo is smaller than it
        for (let i = 0; i < n; i++) {
            if (rects[i].w >= width - 0.75) slackSides = Math.max(slackSides, (rects[i].w - fits[i].w) / W);
            if (rects[i].h >= h - 0.75) slackTopBottom = Math.max(slackTopBottom, (rects[i].h - fits[i].h) / H);
        }
        const tooWide = Math.max(0, hi - lo - CONFIG.sizeSpreadFree);
        // rows (clean lines across the whole width) are what we are avoiding; columns are tolerated a little
        const tol = CONFIG.alignTolerance * Math.min(W, H);
        const rowCuts = countCuts(rects.map((r) => [r.y, r.y + r.h]), tol);
        const colCuts = countCuts(rects.map((r) => [r.x, r.x + r.w]), tol);
        const cutCost = CONFIG.rowCutWeight * rowCuts + CONFIG.colCutWeight * Math.max(0, colCuts - 1);
        const score = CONFIG.slackWeight * (slackSides * slackSides + slackTopBottom * slackTopBottom)
            + CONFIG.gapWeight * Math.pow(Math.log(g / gap), 2)
            + CONFIG.stretchWeight * stretch
            + CONFIG.sizeSpreadWeight * variance
            + CONFIG.sizeSpreadHinge * tooWide * tooWide
            + CONFIG.tinyWeight * tiny;
        return { score: score + cutCost, rects, tree, slackSides, slackTopBottom, g };
    }

    /**
     * Make every photo 0-10% smaller than its cell and move it to a random spot inside it.
     * A photo on the outer edge of the mosaic stays flush with that edge, so the margin round the
     * whole stays steady while the gaps between photos vary.
     */
    function loosen(cells, ratios, rand) {
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        cells.forEach((c) => {
            x0 = Math.min(x0, c.x);
            y0 = Math.min(y0, c.y);
            x1 = Math.max(x1, c.x + c.w);
            y1 = Math.max(y1, c.y + c.h);
        });
        const eps = 0.75;
        return cells.map((cell, i) => {
            const fit = fitInside(ratios[i], cell.w, cell.h);
            // cell shrunk to the photo's own proportions, flush with whichever cell edges are on the outside
            const c = {
                x: cell.x + (cell.x < x0 + eps ? 0 : (cell.x + cell.w > x1 - eps ? cell.w - fit.w : (cell.w - fit.w) * rand())),
                y: cell.y + (cell.y < y0 + eps ? 0 : (cell.y + cell.h > y1 - eps ? cell.h - fit.h : (cell.h - fit.h) * rand())),
                w: fit.w,
                h: fit.h
            };
            const left = c.x < x0 + eps;
            const right = c.x + c.w > x1 - eps;
            const top = c.y < y0 + eps;
            const bottom = c.y + c.h > y1 - eps;
            const f = (left && right) || (top && bottom) ? 1 : 1 - rand() * CONFIG.shrinkMax;
            const w = c.w * f;
            const h = c.h * f;
            const spareX = c.w - w;
            const spareY = c.h - h;
            return {
                x: c.x + (left !== right ? (left ? 0 : spareX) : spareX * rand()),
                y: c.y + (top !== bottom ? (top ? 0 : spareY) : spareY * rand()),
                w,
                h
            };
        });
    }

    /** Plain equal cells; only used if no random tree could be solved at all. */
    function layoutPlain(ratios, area) {
        const n = ratios.length;
        const cols = Math.max(1, Math.ceil(Math.sqrt(n * area.w / area.h)));
        const rows = Math.ceil(n / cols);
        const cw = area.w / cols;
        const ch = area.h / rows;
        return ratios.map((r, i) => {
            const f = fitInside(r, cw * 0.9, ch * 0.9);
            return {
                x: area.x + (i % cols) * cw + (cw - f.w) / 2,
                y: area.y + Math.floor(i / cols) * ch + (ch - f.h) / 2,
                w: f.w,
                h: f.h
            };
        });
    }

    /**
     * Fill `area` with all photos. Returns { gap, rects } where rects[i] is the
     * rectangle of photo i. See the header comment for the rules.
     */
    function layoutGrid(ratios, area, rand) {
        const n = ratios.length;
        const W = area.w;
        const H = area.h;
        const gap = clamp(Math.round(Math.min(W, H) * CONFIG.gapRatio), CONFIG.gapMin, CONFIG.gapMax);

        if (n === 1) {
            const f = fitInside(ratios[0], W, H);
            return { gap, rects: [{ x: area.x + (W - f.w) / 2, y: area.y + (H - f.h) / 2, w: f.w, h: f.h }] };
        }

        const indexes = [];
        for (let i = 0; i < n; i++) indexes.push(i);
        // 1. many random mosaics, keep the best few
        const pool = [];
        for (let a = 0; a < CONFIG.attempts; a++) {
            const tree = randomTree(shuffle(indexes, rand), W / H, ratios, rand);
            const cand = solveTree(tree, n, area, gap, ratios);
            if (!cand) continue;
            pool.push(cand);
            if (pool.length > CONFIG.climbers * 4) {
                pool.sort((x, y) => x.score - y.score);
                pool.length = CONFIG.climbers;
            }
        }
        pool.sort((x, y) => x.score - y.score);
        pool.length = Math.min(pool.length, CONFIG.climbers);

        // 2. improve each of them with small random changes (swap two photos, turn a cut, ...)
        let best = null;
        pool.forEach((start) => {
            let cur = start;
            for (let s = 0; s < CONFIG.climbSteps; s++) {
                const cand = solveTree(mutateTree(cur.tree, ratios, rand), n, area, gap, ratios);
                if (cand && cand.score <= cur.score) cur = cand;
            }
            if (!best || cur.score < best.score) best = cur;
        });
        return { gap, rects: best ? loosen(best.rects, ratios, rand) : layoutPlain(ratios, area) };
    }

    // ------------------------------------------------------------- zoom layout
    /*
     * In the zoomed state every surrounding photo gets the same visual size (the same area), so a
     * landscape photo comes out wider and a portrait one taller. A photo of size `tau` is
     * tau * sqrt(ratio) wide and tau / sqrt(ratio) tall. The photos of one side are put in one,
     * two or three lines along the strip and each line is centred in the strip.
     */

    /**
     * The biggest `tau` at which `ratios` (in order) fit into a horizontal strip L long and T thick,
     * and how they are split into lines. Returns { tau, lines } (lines = arrays of indexes into
     * `ratios`), or null if they cannot fit at all. No photos: tau is Infinity.
     */
    function stripCapacity(ratios, L, T, gap) {
        const m = ratios.length;
        if (m === 0) return { tau: Infinity, lines: [] };
        if (!(L > 0 && T > 0)) return null;
        const root = ratios.map(Math.sqrt);
        const order = [];
        for (let i = 0; i < m; i++) order.push(i);
        let best = null;
        for (let k = 1; k <= Math.min(m, CONFIG.maxStripLines); k++) {
            const lines = splitRows(order, k, root, () => 0.5);
            let thickness = 0;   // thickness of all lines for tau = 1
            lines.forEach((ln) => {
                thickness += Math.max.apply(null, ln.map((i) => 1 / root[i]));
            });
            let tau = (T - gap * (k - 1)) / thickness;
            lines.forEach((ln) => {
                tau = Math.min(tau, (L - gap * (ln.length - 1)) / sum(ln.map((i) => root[i])));
            });
            if (tau > 0 && (!best || tau > best.tau)) best = { tau, lines };
        }
        return best;
    }

    /**
     * Positions (relative to the strip) of photos laid out by stripCapacity at size `tau`; lines centred.
     * Each photo owns a slot of that size; with `factors` it is drawn smaller (factor <= 1) and set at a
     * random spot inside its slot (`rand`), which gives the strip some life without changing what fits.
     */
    function placeStrip(ratios, lines, tau, L, T, gap, factors, rand) {
        const root = ratios.map(Math.sqrt);
        const lineH = lines.map((ln) => tau * Math.max.apply(null, ln.map((i) => 1 / root[i])));
        const total = sum(lineH) + gap * (lines.length - 1);
        const rects = new Array(ratios.length);
        let y = (T - total) / 2;
        lines.forEach((ln, li) => {
            const widths = ln.map((i) => tau * root[i]);
            let x = (L - (sum(widths) + gap * (ln.length - 1))) / 2;
            ln.forEach((i, c) => {
                const f = factors ? factors[i] : 1;
                const w = widths[c] * f;
                const h = (tau / root[i]) * f;
                const slackX = widths[c] - w;
                const slackY = lineH[li] - h;
                const ox = factors ? slackX * (0.15 + 0.7 * rand()) : slackX / 2;
                const oy = factors ? slackY * (0.15 + 0.7 * rand()) : slackY / 2;
                rects[i] = { x: x + ox, y: y + oy, w, h };
                x += widths[c] + gap;
            });
            y += lineH[li] + gap;
        });
        return rects;
    }

    /**
     * Lay out the zoomed state: photo `big` in the centre, the rest around it on all four
     * sides. `others` are the remaining photos in clockwise order starting top-left.
     *
     * The surrounding photos should all be the same size, and not too small. So:
     *  1. they are aimed at one target size (the more photos, the smaller it is);
     *  2. the big photo is made as large as possible while every side still has room to reach it,
     *     which can mean smaller than openMax, with a little white around it;
     *  3. the photos are shared out between the four sides so that the size they can all have is as
     *     big as possible; all of them then get exactly that size.
     */
    function layoutZoom(big, others, ratios, area, viewport, gap, rand) {
        rand = rand || mulberry32(1);
        const minSide = Math.min(viewport.w, viewport.h);
        const minStrip = Math.max(CONFIG.minStripPx, CONFIG.minStripRatio * minSide);
        const capTau = CONFIG.maxThumbRatio * minSide;
        const m = others.length;
        const target = clamp(CONFIG.thumbTargetRatio * Math.sqrt(CONFIG.thumbTargetCount / Math.max(m, 1)),
            CONFIG.thumbTargetFloor, CONFIG.thumbTargetMax) * minSide;

        // Which photo goes to which side. A thin strip along the top or bottom can only hold wide photos
        // and a thin one at the left or right only tall ones, so the photos are dealt out by shape
        // (landscape ones to the thin strips) and, within a shape, in the clockwise order they had.
        const place = new Map(others.map((id, i) => [id, i]));
        const shape = (id) => (ratios[id] >= 1.2 ? 0 : (ratios[id] >= 0.85 ? 1 : 2));
        const landscapeFirst = others.slice().sort((a, b) => shape(a) - shape(b) || place.get(a) - place.get(b));
        const portraitFirst = others.slice().sort((a, b) => shape(b) - shape(a) || place.get(a) - place.get(b));

        /** Capacity of strip `si` for photos `start .. start+count` of `seq`; remembered. */
        const makePacker = (strips, seq) => {
            const memo = new Map();
            return (si, start, count) => {
                const key = si + ':' + start + ':' + count;
                if (memo.has(key)) return memo.get(key);
                const st = strips[si];
                let ids = seq.slice(start, start + count);
                if (st.reverse) ids = ids.slice().reverse();
                let rs = ids.map((i) => ratios[i]);
                if (st.vertical) rs = rs.map((r) => 1 / r);   // a vertical strip is a horizontal one turned
                const cap = stripCapacity(rs, st.vertical ? st.h : st.w, st.vertical ? st.w : st.h, gap);
                const out = cap ? { tau: Math.min(cap.tau, capTau), lines: cap.lines, ids, rs } : null;
                memo.set(key, out);
                return out;
            };
        };

        /** The best arrangement with the big photo at share s of the viewport, or null if a side has no room. */
        const tryScale = (s) => {
            const f = fitInside(ratios[big], Math.min(s * viewport.w, area.w), Math.min(s * viewport.h, area.h));
            const bx = area.x + (area.w - f.w) / 2;
            const by = area.y + (area.h - f.h) / 2;
            const side = (area.w - f.w) / 2 - gap;
            const band = (area.h - f.h) / 2 - gap;

            // Clockwise: top, right, bottom, left. Photos keep that order inside a strip,
            // so the bottom and left strips are filled in reverse (right-to-left, bottom-to-top).
            const strips = [
                { x: area.x, y: area.y, w: area.w, h: band, vertical: false, reverse: false, thick: band },
                { x: bx + f.w + gap, y: by, w: side, h: f.h, vertical: true, reverse: false, thick: side },
                { x: area.x, y: by + f.h + gap, w: area.w, h: band, vertical: false, reverse: true, thick: band },
                { x: area.x, y: by, w: side, h: f.h, vertical: true, reverse: true, thick: side }
            ];
            const usable = strips.map((st, i) => (st.thick >= minStrip ? i : -1)).filter((i) => i >= 0);
            if (usable.length < Math.min(4, m)) return null; // no room on every side yet

            // The thinner pair of strips gets the photos that suit it: wide ones for a thin top and bottom,
            // tall ones for a thin left and right (the other pair then takes the rest).
            const horizontalThin = band <= side;
            const seq = horizontalThin ? landscapeFirst : portraitFirst;
            const order = (horizontalThin ? [0, 2, 1, 3] : [1, 3, 0, 2]).filter((i) => usable.indexOf(i) >= 0);
            const pack = makePacker(strips, seq);

            // Try every way of dividing the photos between the strips (at least one in each) and keep
            // the one that lets all of them be biggest.
            const minPer = m >= order.length ? 1 : 0;
            const comps = [];
            const counts = [];
            const taus = [];
            const recurse = (u, start) => {
                const si = order[u];
                const remaining = m - start;
                const last = u === order.length - 1;
                const from = last ? remaining : minPer;
                const to = last ? remaining : remaining - minPer * (order.length - 1 - u);
                for (let c = from; c <= to; c++) {
                    taus[u] = Infinity;
                    if (c > 0) {
                        const p = pack(si, start, c);
                        if (!p) break; // more photos will not fit either
                        taus[u] = p.tau;
                    }
                    counts[u] = c;
                    if (last) {
                        // tau = what all sides can manage; imbalance = how much more room some sides have
                        // than the tightest one (a side with room to spare looks half empty)
                        const tau = Math.min.apply(null, taus);
                        let imbalance = 0;
                        taus.forEach((t) => {
                            if (t !== Infinity) imbalance += Math.log(t / tau);
                        });
                        comps.push({ tau, imbalance, counts: counts.slice() });
                    } else {
                        recurse(u + 1, start + c);
                    }
                }
            };
            recurse(0, 0);
            if (!comps.length) return null;
            let top = 0;
            comps.forEach((c) => {
                if (c.tau > top) top = c.tau;
            });
            return { s, f, bx, by, strips, order, comps, tau: top, pack };
        };

        /** Of the arrangements that give the photos at least `minTau`, the one with the evenest fill. */
        const pickComp = (cand, minTau) => {
            let best = null;
            cand.comps.forEach((c) => {
                if (c.tau < minTau - 0.5) return;
                if (!best || c.imbalance < best.imbalance - 1e-9
                    || (Math.abs(c.imbalance - best.imbalance) <= 1e-9 && c.tau > best.tau)) best = c;
            });
            return best;
        };

        // Smaller big photo = thicker strips = bigger surrounding photos, so the biggest s that still
        // reaches the target size can be found by halving the interval.
        const steps = Math.max(0, Math.round((CONFIG.openMax - CONFIG.openMin) / CONFIG.openStep));
        const cache = new Map();
        const attempt = (i) => {
            if (!cache.has(i)) cache.set(i, tryScale(CONFIG.openMax - i * CONFIG.openStep));
            return cache.get(i);
        };
        const smallest = attempt(steps);
        if (!smallest) return null;
        // target out of reach (very many photos in a small window): settle for most of what is possible
        const goal = smallest.tau >= target ? target : smallest.tau * 0.9;
        let lo = 0;
        let hi = steps;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const cand = attempt(mid);
            if (cand && cand.tau >= goal - 0.5) hi = mid;
            else lo = mid + 1;
        }
        // At the biggest s only one arrangement works, which can leave one side nearly empty. Going a few
        // steps smaller gives more room to choose, so take the s whose arrangement is the evenest.
        let pick = null;
        for (let i = lo; i <= Math.min(steps, lo + CONFIG.balanceSteps); i++) {
            const cand = attempt(i);
            if (!cand) break;
            const c = pickComp(cand, goal);
            if (!c) continue;
            const score = c.imbalance + CONFIG.balanceCost * (i - lo);
            if (!pick || score < pick.score) pick = { cand, comp: c, score };
        }
        if (!pick) {
            const cand = attempt(lo);
            pick = { cand, comp: pickComp(cand, 0) };
        }
        const chosen = pick.cand;
        chosen.counts = pick.comp.counts;
        chosen.tau = pick.comp.tau;

        // Every surrounding photo gets a slot of exactly the size all four sides can manage; spare room stays
        // white. Within its slot each is then drawn a little smaller (evenly spread between 1 and the lower
        // limit, dealt out at random) so the sizes are not all the same, yet none gets small.
        const factors = new Array(ratios.length).fill(1);
        const lowest = clamp(CONFIG.thumbMinRatio * minSide / chosen.tau, 1 - CONFIG.thumbVariety, 1);
        const ids = shuffle(others.slice(), rand);
        ids.forEach((id, k) => {
            factors[id] = 1 - (1 - lowest) * ((k + rand()) / Math.max(ids.length, 1));
        });
        const rects = new Array(ratios.length);
        rects[big] = { x: chosen.bx, y: chosen.by, w: chosen.f.w, h: chosen.f.h };
        let start = 0;
        chosen.order.forEach((si, u) => {
            const count = chosen.counts[u];
            if (count > 0) {
                const p = chosen.pack(si, start, count);
                const st = chosen.strips[si];
                const fac = p.ids.map((id) => factors[id]);
                const rel = st.vertical
                    ? placeStrip(p.rs, p.lines, chosen.tau, st.h, st.w, gap, fac, rand).map((r) => ({ x: r.y, y: r.x, w: r.h, h: r.w }))
                    : placeStrip(p.rs, p.lines, chosen.tau, st.w, st.h, gap, fac, rand);
                p.ids.forEach((id, i) => {
                    rects[id] = { x: st.x + rel[i].x, y: st.y + rel[i].y, w: rel[i].w, h: rel[i].h };
                });
            }
            start += count;
        });
        return { rects, scale: chosen.s };
    }

    /** Photos other than `big`, ordered clockwise (from the top-left corner) by where they sit in the grid. */
    function ringOrder(big, gridRects, area) {
        const cx = area.x + area.w / 2;
        const cy = area.y + area.h / 2;
        const start = Math.atan2(-area.h / 2, -area.w / 2);
        const turn = Math.PI * 2;
        const list = [];
        gridRects.forEach((r, i) => {
            if (i === big) return;
            const a = Math.atan2(r.y + r.h / 2 - cy, r.x + r.w / 2 - cx);
            list.push({ i, a: ((a - start) % turn + turn) % turn });
        });
        list.sort((p, q) => p.a - q.a);
        return list.map((e) => e.i);
    }

    // ------------------------------------------------------------------- class
    class FieldTripGallery {
        constructor(section) {
            this.section = section;
            this.root = section.querySelector('.gallery');
            this.items = [];
            this.ready = false;
            this.active = false;
            this.bigIndex = -1;
            this.seed = 1;
            this.gridKey = '';
            this.grid = null;
            this.nextSeed = 0;      // layout for the next visit, worked out while the browser is idle
            this.nextGrid = null;
            this.nextKey = '';
            this.prepareTimer = null;
            this.started = false;
            this.resizeTimer = null;
            this.onResize = this.onResize.bind(this);
            this.onKey = this.onKey.bind(this);
            // phone carousel
            this.carouselOn = false;  // is the carousel (not the grid) what is showing?
            this.plan = null;         // { seed, slides: [[photo, ...], ...] } for this visit
            this.nextPlan = null;     // the same for the next visit (so its first photos can load early)
            this.vslides = [];        // slide elements, in loop order
            this.pos = 0;             // position in the loop, in slides (fractional while moving)
            this.index = 0;           // slide on screen
            this.pitch = 1;           // distance between neighbouring slides, in px
            this.strip = null;        // the element holding all slides (it is what fades)
            this.ghosts = [];         // frozen copies of the previous view, fading out
            this.hovered = null;      // desktop: the photo under the mouse
        }

        /** Fetch the manifest and build the tiles. Resolves true when there is something to show. Never throws. */
        async load() {
            if (!this.root) return false;
            try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), CONFIG.fetchTimeoutMs);
                const res = await fetch(CONFIG.manifestUrl, { cache: 'no-cache', signal: ctrl.signal });
                clearTimeout(timer);
                if (!res.ok) return false;
                const images = this.parse(await res.json());
                if (!images.length) return false;
                this.build(images);
                this.ready = true;
                return true;
            } catch (error) {
                return false;
            }
        }

        parse(manifest) {
            if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.images)) return [];
            const safe = (src) => typeof src === 'string' && /^\/[^/\\]/.test(src) && src.indexOf('..') === -1;
            const out = [];
            manifest.images.forEach((e) => {
                if (!e || !e.desk || !e.phone) return;
                const w = Number(e.desk.width);
                const h = Number(e.desk.height);
                if (!(w > 0 && h > 0) || !safe(e.desk.src) || !safe(e.phone.src)) return;
                out.push({ ratio: w / h, desk: e.desk.src, phone: e.phone.src });
            });
            return out.slice(0, CONFIG.maxImages);
        }

        build(images) {
            this.root.textContent = '';
            this.items = images.map((data, i) => {
                const el = document.createElement('button');
                el.type = 'button';
                el.className = 'gallery__item';
                el.setAttribute('aria-label', 'Photo ' + (i + 1) + ' of ' + images.length);
                el.setAttribute('aria-expanded', 'false');
                const img = document.createElement('img');
                img.alt = '';
                img.decoding = 'async';
                img.draggable = false;
                img.addEventListener('load', () => img.classList.add('is-loaded'));
                el.appendChild(img);
                el.addEventListener('click', (e) => {
                    if (e.detail > 0) el.blur(); // a mouse click should not leave a focus ring behind
                    this.onItemClick(i);
                });
                el.addEventListener('pointerenter', (e) => this.onHover(el, e));
                el.addEventListener('pointerleave', () => this.onHoverEnd(el));
                this.root.appendChild(el);
                return { data, el, img, hiRes: false, revertTimer: null };
            });
            this.ratios = images.map((d) => d.ratio);
            this.root.addEventListener('click', (e) => {
                if (e.target === this.root && this.isOpen()) this.close();
            });
            this.carouselEl = document.createElement('div');
            this.carouselEl.className = 'gallery__carousel';
            this.carouselEl.setAttribute('role', 'region');
            this.carouselEl.setAttribute('aria-roledescription', 'carousel');
            this.carouselEl.setAttribute('aria-label', 'Photos');
            this.root.appendChild(this.carouselEl);
            this.bindCarousel();
        }

        isCarouselMode() {
            return window.innerWidth <= CONFIG.mobileMax;
        }

        /** Begin loading the light copies (idempotent). */
        warmUp() {
            if (!this.ready) return;
            if (this.isCarouselMode()) {
                this.preloadNextCarousel();
                return;
            }
            if (this.started) return;
            this.started = true;
            this.items.forEach((it) => {
                it.img.src = it.data.phone;
            });
            this.prepareNext();
        }

        /**
         * Work out the layout for the next visit while the browser is idle. Finding a good mosaic takes
         * a few dozen milliseconds, which would otherwise be a stutter right as the page starts to slide in.
         */
        prepareNext() {
            if (!this.ready) return;
            clearTimeout(this.prepareTimer);
            const run = () => {
                if (this.active) return;
                if (this.isCarouselMode()) {
                    this.preloadNextCarousel();
                    return;
                }
                const { area } = this.measure();
                if (!(area.w >= 100 && area.h >= 100)) return;
                if (!this.nextSeed) this.nextSeed = ((Math.random() * 4294967296) >>> 0) || 1;
                const key = this.nextSeed + ':' + area.w + 'x' + area.h;
                if (this.nextKey === key) return;
                this.nextGrid = layoutGrid(this.ratios, area, mulberry32(this.nextSeed));
                this.nextKey = key;
            };
            this.prepareTimer = setTimeout(() => {
                if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 4000 });
                else run();
            }, 400);
        }

        isOpen() {
            return this.bigIndex >= 0;
        }

        /** Called when the page starts sliding in: new random order and sizes, laid out without animation. */
        enter() {
            if (!this.ready) return;
            this.active = true;
            clearTimeout(this.prepareTimer);
            this.seed = this.nextSeed || (((Math.random() * 4294967296) >>> 0) || 1);
            this.bigIndex = -1;
            this.gridKey = '';
            this.plan = (this.nextPlan && this.nextPlan.seed === this.seed) ? this.nextPlan : null;
            const { area } = this.measure();
            if (this.nextGrid && this.nextKey === this.seed + ':' + area.w + 'x' + area.h) {
                this.grid = this.nextGrid;          // prepared while idle
                this.gridKey = this.nextKey;
            }
            this.nextSeed = 0;
            this.nextGrid = null;
            this.nextKey = '';
            this.nextPlan = null;
            this.carouselOn = false;
            this.applyMode(false);
            window.addEventListener('resize', this.onResize);
            document.addEventListener('keydown', this.onKey);
        }

        /** Show the carousel on phones and the grid elsewhere, and lay out whichever is showing. */
        applyMode(animate) {
            const carousel = this.isCarouselMode();
            this.root.classList.toggle('gallery--carousel', carousel);
            if (carousel) {
                if (!this.carouselOn) {
                    this.carouselOn = true;
                    this.buildCarousel();
                }
                this.layoutCarousel();
            } else {
                this.carouselOn = false;
                this.warmUp();   // the grid's photos (does nothing after the first time)
                this.relayout(animate);
            }
        }

        /** Called once the page has slid out of view. */
        leave() {
            if (!this.ready) return;
            this.active = false;
            window.removeEventListener('resize', this.onResize);
            document.removeEventListener('keydown', this.onKey);
            this.ghosts.forEach((g) => g.remove());
            this.ghosts = [];
            this.clearHover();
            this.bigIndex = -1;
            this.items.forEach((it) => {
                it.el.setAttribute('aria-expanded', 'false');
                this.useLightCopy(it);
            });
            this.prepareNext();
        }

        onResize() {
            clearTimeout(this.resizeTimer);
            this.resizeTimer = setTimeout(() => {
                if (this.active) this.applyMode(true);
            }, 150);
        }

        measure() {
            const W = this.root.clientWidth;
            const H = this.root.clientHeight;
            const margin = parseFloat(getComputedStyle(this.root).getPropertyValue('--gallery-margin')) || 64;
            return {
                viewport: { w: W, h: H },
                area: { x: margin, y: margin, w: W - 2 * margin, h: H - 2 * margin }
            };
        }

        // ---------------------------------------------------------- phone carousel

        /** Random order for one visit, grouped into slides: two landscapes in a row share a slide. */
        makePlan(seed) {
            const order = shuffle(this.items.map((_, i) => i), mulberry32(seed + 17));
            const slides = [];
            for (let i = 0; i < order.length; i++) {
                const a = order[i];
                const b = order[i + 1];
                if (b !== undefined && this.ratios[a] >= CONFIG.landscapeMin && this.ratios[b] >= CONFIG.landscapeMin) {
                    slides.push([a, b]);
                    i++;
                } else {
                    slides.push([a]);
                }
            }
            return { seed, slides };
        }

        makePhotoImg(it) {
            const img = document.createElement('img');
            img.alt = '';
            img.decoding = 'async';
            img.draggable = false;
            img.addEventListener('load', () => img.classList.add('is-loaded'));
            return img;
        }

        /** Start loading a photo's light copy for the carousel (once). */
        loadPhoto(i) {
            const it = this.items[i];
            if (!it.cimg) it.cimg = this.makePhotoImg(it);
            if (!it.cimg.getAttribute('src')) it.cimg.src = it.data.phone;
            return it.cimg;
        }

        /** While the page is off screen: pick the next visit's order and fetch its first photos. */
        preloadNextCarousel() {
            if (!this.ready) return;
            if (!this.nextSeed) this.nextSeed = ((Math.random() * 4294967296) >>> 0) || 1;
            if (!this.nextPlan || this.nextPlan.seed !== this.nextSeed) this.nextPlan = this.makePlan(this.nextSeed);
            const slides = this.nextPlan.slides;
            [0, 1, 2, slides.length - 1].forEach((k) => {
                (slides[mod(k, slides.length)] || []).forEach((i) => this.loadPhoto(i));
            });
        }

        buildCarousel() {
            if (!this.plan || this.plan.seed !== this.seed) this.plan = this.makePlan(this.seed);
            const slides = this.plan.slides;
            // The loop needs at least three slides to have a neighbour on either side; with two, show each twice.
            const list = slides.length === 2 ? slides.concat(slides) : slides;
            this.carouselEl.textContent = '';
            this.strip = document.createElement('div');
            this.strip.className = 'gallery__strip';
            this.carouselEl.appendChild(this.strip);
            this.ghosts = [];
            this.vslides = list.map((photos, k) => {
                const el = document.createElement('div');
                el.className = 'gallery__slide';
                el.setAttribute('role', 'group');
                el.setAttribute('aria-roledescription', 'slide');
                el.setAttribute('aria-label', (mod(k, slides.length) + 1) + ' of ' + slides.length);
                const boxes = photos.map((i) => {
                    const box = document.createElement('div');
                    box.className = 'gallery__photo';
                    const img = k < slides.length ? this.items[i].cimg || this.makePhotoImg(this.items[i]) : this.makePhotoImg(this.items[i]);
                    if (k < slides.length) this.items[i].cimg = img;
                    box.appendChild(img);
                    el.appendChild(box);
                    return { box, img, i };
                });
                this.strip.appendChild(el);
                return { el, boxes };
            });
            this.pos = 0;
            this.index = 0;
        }

        /** Size every slide for the current window, then place them around the one on screen. */
        layoutCarousel() {
            const W = this.root.clientWidth;
            const H = this.root.clientHeight;
            if (!(W > 0 && H > 0)) return;
            const margin = parseFloat(getComputedStyle(this.root).getPropertyValue('--gallery-margin')) || 64;
            const slideW = CONFIG.slideWidth * W;
            const gap = CONFIG.slideGap * W;
            this.pitch = slideW + gap;
            this.vslides.forEach((vs) => {
                // stacked photos: heights add up; if that is taller than the room between the arrows, shrink a little
                let total = gap * (vs.boxes.length - 1);
                vs.boxes.forEach((b) => { total += slideW / this.ratios[b.i]; });
                const scale = Math.min(1, (H - 2 * margin) / total);
                const w = slideW * scale;
                const h = total * scale;
                vs.el.style.width = w.toFixed(1) + 'px';
                vs.el.style.height = h.toFixed(1) + 'px';
                vs.el.style.left = ((W - w) / 2).toFixed(1) + 'px';
                vs.el.style.top = ((H - h) / 2).toFixed(1) + 'px';
                let y = 0;
                vs.boxes.forEach((b) => {
                    const bh = (slideW / this.ratios[b.i]) * scale;
                    b.box.style.width = w.toFixed(1) + 'px';
                    b.box.style.height = bh.toFixed(1) + 'px';
                    b.box.style.top = y.toFixed(1) + 'px';
                    y += bh + gap * scale;
                });
            });
            this.render();
            this.loadAround();
        }

        /** Place every slide by how far it is from the one on screen (the loop wraps around). */
        render() {
            const V = this.vslides.length;
            this.vslides.forEach((vs, k) => {
                let d = V > 1 ? mod(k - this.index, V) : 0;
                if (d > V / 2) d -= V;
                vs.el.style.transform = 'translate3d(' + (d * this.pitch).toFixed(2) + 'px,0,0)';
                vs.el.style.visibility = Math.abs(d) < 1.6 ? 'visible' : 'hidden';
            });
        }

        /** Make sure the slide on screen and its neighbours have their photos loading. */
        loadAround() {
            const V = this.vslides.length;
            for (let off = -CONFIG.preloadAhead; off <= CONFIG.preloadAhead; off++) {
                const vs = this.vslides[mod(this.index + off, V)];
                if (!vs) continue;
                vs.boxes.forEach((b) => {
                    if (!b.img.getAttribute('src')) b.img.src = this.items[b.i].data.phone;
                });
            }
            this.vslides.forEach((vs, k) => vs.el.setAttribute('aria-hidden', k === this.index ? 'false' : 'true'));
        }

        /**
         * Show slide `index` with the site's fade (same 0.8 s and easing as the front page) but sideways: the
         * photo on screen fades out while drifting off in the direction of the swipe, and the next one fades
         * in from the opposite side. `dir` is 1 when moving on (old leaves to the left, new arrives from the
         * right) and -1 when going back. The outgoing view is a frozen copy of the strip, so quick swipes overlap.
         */
        goTo(index, dir) {
            const V = this.vslides.length;
            if (!this.carouselOn || V < 2) return;
            index = mod(index, V);
            if (index === this.index) return;
            if (!dir) dir = mod(index - this.index, V) <= V / 2 ? 1 : -1;
            const drift = Math.round(CONFIG.fadeDrift * this.pitch);
            const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const strip = this.strip;
            let ghost = null;
            if (!reduce) {
                const now = getComputedStyle(strip);
                ghost = strip.cloneNode(true);
                ghost.classList.add('gallery__strip--ghost');
                ghost.setAttribute('aria-hidden', 'true');
                ghost.style.transition = 'none';
                ghost.style.opacity = now.opacity;       // carry on from wherever the last fade had got to
                ghost.style.transform = now.transform;
                this.carouselEl.appendChild(ghost);
                this.ghosts.push(ghost);
                while (this.ghosts.length > 3) this.ghosts.shift().remove();
                strip.style.transition = 'none';
                strip.style.opacity = '0';
                strip.style.transform = 'translateX(' + (dir * drift) + 'px)';
            }
            this.index = index;
            this.pos = index;
            this.render();
            this.loadAround();
            if (!ghost) return;
            void strip.offsetWidth;                      // settle the starting states, then let the CSS transition run
            ghost.style.transition = '';
            strip.style.transition = '';
            ghost.style.opacity = '0';
            ghost.style.transform = 'translateX(' + (-dir * drift) + 'px)';
            strip.style.opacity = '1';
            strip.style.transform = 'translateX(0)';
            const done = () => {
                clearTimeout(timer);
                ghost.remove();
                this.ghosts = this.ghosts.filter((g) => g !== ghost);
            };
            ghost.addEventListener('transitionend', (e) => { if (e.target === ghost && e.propertyName === 'opacity') done(); });
            const timer = setTimeout(done, 2000);       // safety net, in case the browser never reports the end
        }

        /** One photo on (direction 1) or back (-1). */
        step(direction) {
            this.goTo(this.index + direction, direction);
        }

        onKey(e) {
            if (!this.active || !this.carouselOn) return;
            if (e.key === 'ArrowRight') {
                e.preventDefault();
                this.step(1);
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                this.step(-1);
            }
        }

        /** A swipe (finger or mouse) changes the photo once it is long enough, or short but quick. */
        bindCarousel() {
            const el = this.carouselEl;
            let drag = null;
            el.addEventListener('pointerdown', (e) => {
                if (!this.carouselOn || this.vslides.length < 2) return;
                if (e.pointerType === 'mouse' && e.button !== 0) return;
                drag = { id: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastT: e.timeStamp,
                    speed: 0, moving: false, done: false };
            });
            el.addEventListener('pointermove', (e) => {
                if (!drag || e.pointerId !== drag.id || drag.done) return;
                const dx = e.clientX - drag.x;
                const dy = e.clientY - drag.y;
                if (!drag.moving) {
                    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
                    if (Math.abs(dy) > Math.abs(dx)) {   // mostly vertical: not a swipe
                        drag = null;
                        return;
                    }
                    drag.moving = true;
                    try { el.setPointerCapture(e.pointerId); } catch (err) { /* not essential */ }
                }
                const dt = e.timeStamp - drag.lastT;
                if (dt > 0) drag.speed = 0.7 * drag.speed + 0.3 * ((e.clientX - drag.lastX) / dt);
                drag.lastX = e.clientX;
                drag.lastT = e.timeStamp;
                if (Math.abs(dx) >= CONFIG.swipeShare * this.pitch) {
                    drag.done = true;                    // long enough: change now, no need to wait for the finger to lift
                    this.step(dx < 0 ? 1 : -1);          // dragging left shows the next photo
                }
            });
            const end = (e) => {
                if (!drag || e.pointerId !== drag.id) return;
                const d = drag;
                drag = null;
                if (!d.moving || d.done || e.type === 'pointercancel') return;
                const dx = e.clientX - d.x;
                if (Math.abs(d.speed) >= CONFIG.swipeSpeed && Math.abs(dx) >= CONFIG.swipeMin) {
                    this.step(d.speed < 0 ? 1 : -1);
                }
            };
            el.addEventListener('pointerup', end);
            el.addEventListener('pointercancel', end);
        }

        /** Compute the grid (cached per size and seed) and, when a photo is zoomed, the zoom layout. */
        relayout(animate) {
            const { viewport, area } = this.measure();
            if (area.w < 100 || area.h < 100) return;

            const key = this.seed + ':' + area.w + 'x' + area.h;
            if (key !== this.gridKey) {
                this.grid = layoutGrid(this.ratios, area, mulberry32(this.seed));
                this.gridKey = key;
            }
            let rects = this.grid.rects;
            if (this.isOpen()) {
                const others = ringOrder(this.bigIndex, this.grid.rects, area);
                const zoom = layoutZoom(this.bigIndex, others, this.ratios, area, viewport, this.grid.gap,
                    mulberry32(this.seed * 31 + this.bigIndex * 7919 + 5));
                if (zoom) rects = zoom.rects;
            }

            if (!animate) this.root.classList.add('gallery--instant');
            this.items.forEach((it, i) => {
                const r = rects[i];
                const s = it.el.style;
                s.left = r.x.toFixed(1) + 'px';
                s.top = r.y.toFixed(1) + 'px';
                s.width = r.w.toFixed(1) + 'px';
                s.height = r.h.toFixed(1) + 'px';
                // hover lift: about 2.5 px of growth all round, whatever the photo's size (see styles.css)
                s.setProperty('--lift', clamp(1 + 5 / Math.max(r.w, r.h), 1.012, 1.04).toFixed(3));
                it.el.classList.toggle('gallery__item--big', i === this.bigIndex);
            });
            this.root.classList.toggle('gallery--open', this.isOpen());
            if (!animate) {
                void this.root.offsetWidth; // apply the positions before transitions come back
                this.root.classList.remove('gallery--instant');
            }
        }

        onItemClick(i) {
            if (this.bigIndex === i) this.close();
            else this.open(i);
        }

        /** Desktop hover on a small photo (CSS does the drawing): it grows very slightly, nothing else changes. */
        onHover(el, e) {
            if (e.pointerType !== 'mouse' || !this.active || el.classList.contains('gallery__item--big')) return;
            if (this.hovered && this.hovered !== el) this.hovered.classList.remove('is-hover');
            this.hovered = el;
            el.classList.add('is-hover');
        }

        onHoverEnd(el) {
            el.classList.remove('is-hover');
            if (this.hovered === el) this.hovered = null;
        }

        clearHover() {
            if (this.hovered) this.hovered.classList.remove('is-hover');
            this.hovered = null;
        }

        open(i) {
            this.clearHover();
            const previous = this.bigIndex;
            this.bigIndex = i;
            this.items.forEach((it, n) => it.el.setAttribute('aria-expanded', n === i ? 'true' : 'false'));
            this.useHiResCopy(this.items[i]);
            if (previous >= 0 && previous !== i) this.scheduleLightCopy(this.items[previous]);
            this.relayout(true);
        }

        close() {
            if (!this.isOpen()) return;
            this.clearHover();
            const previous = this.items[this.bigIndex];
            this.bigIndex = -1;
            this.items.forEach((it) => it.el.setAttribute('aria-expanded', 'false'));
            this.scheduleLightCopy(previous);
            this.relayout(true);
        }

        // The grid uses the light (1200 px) copies; the zoomed photo swaps to the large one once it is decoded.
        useHiResCopy(item) {
            clearTimeout(item.revertTimer);
            if (item.hiRes) return;
            const pre = new Image();
            pre.src = item.data.desk;
            const swap = () => {
                if (this.items[this.bigIndex] === item) {
                    item.img.src = item.data.desk;
                    item.hiRes = true;
                }
            };
            if (pre.decode) pre.decode().then(swap, () => {});
            else pre.onload = swap;
        }

        scheduleLightCopy(item) {
            clearTimeout(item.revertTimer);
            item.revertTimer = setTimeout(() => {
                if (this.items[this.bigIndex] !== item) this.useLightCopy(item);
            }, CONFIG.hiResDelayMs);
        }

        useLightCopy(item) {
            clearTimeout(item.revertTimer);
            if (!item.hiRes) return;
            item.img.src = item.data.phone;
            item.hiRes = false;
        }
    }

    FieldTripGallery.CONFIG = CONFIG;
    // exposed for app.js and for layout tests
    FieldTripGallery._layoutGrid = layoutGrid;
    FieldTripGallery._layoutZoom = layoutZoom;
    FieldTripGallery._ringOrder = ringOrder;
    FieldTripGallery._mulberry32 = mulberry32;
    FieldTripGallery._mosaic = { randomTree, solveTree, mutateTree, shuffle };
    window.FieldTripGallery = FieldTripGallery;
})();
