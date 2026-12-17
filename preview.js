// PNG preview of the menu: draws the rings with ring.js, using the same sizes
// as the extension. Lets you try the look without logging out and back in.
//
// Usage: gjs -m preview.js [output.png] [scale]
//   scale: 1 = on-screen size, 2 = twice as large (default 2)

import Cairo from 'cairo';
import GLib from 'gi://GLib';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const {drawRing} = await import(`file://${here}/ring.js`);

const out = ARGV[0] ?? 'preview.png';
const S = Number(ARGV[1] ?? 2);

// Same sizes as extension.js
const RING = 64, COL_W = 100, COL_GAP = 8, ROW_GAP = 14, INNER_GAP = 4, PAD = 18;
const CENTER_PX = 14, TITLE_PX = 13, CAPTION_PX = 11;
const FONT = 'Ubuntu Sans';
const BG = [0x35 / 255, 0x35 / 255, 0x35 / 255];
const FG = [1, 1, 1];
const DIM = [0x9a / 255, 0x99 / 255, 0x96 / 255];

// Sample values, chosen so that the whole colour range shows
const GAUGES = [
    [['CPU', 12, '12%', ''], ['Intel GPU', 48, '48%', ''], ['NVIDIA GPU', null, '—', 'Asleep']],
    [['Memory', 72, '72%', '11.4 / 15.8 GB'], ['Disk usage', 88, '88%', ''], ['Disk activity', 100, '100%', '']],
];

const rowH = RING + INNER_GAP + TITLE_PX + 4 + INNER_GAP + CAPTION_PX + 3;
const W = PAD * 2 + COL_W * 3 + COL_GAP * 2;
const H = PAD * 2 + rowH * GAUGES.length + ROW_GAP * (GAUGES.length - 1);

const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, W * S, H * S);
const cr = new Cairo.Context(surf);
cr.scale(S, S);

// Menu background (rounded corners)
const r = 12;
cr.newPath();
cr.arc(r, r, r, Math.PI, 1.5 * Math.PI);
cr.arc(W - r, r, r, 1.5 * Math.PI, 2 * Math.PI);
cr.arc(W - r, H - r, r, 0, 0.5 * Math.PI);
cr.arc(r, H - r, r, 0.5 * Math.PI, Math.PI);
cr.closePath();
cr.setSourceRGB(...BG);
cr.fill();

function text(str, cx, top, size, bold, color) {
    cr.selectFontFace(FONT, Cairo.FontSlant.NORMAL,
        bold ? Cairo.FontWeight.BOLD : Cairo.FontWeight.NORMAL);
    cr.setFontSize(size);
    const e = cr.textExtents(str);
    cr.setSourceRGB(...color);
    cr.moveTo(cx - e.width / 2 - e.xBearing, top + size);
    cr.showText(str);
}

GAUGES.forEach((row, ri) => {
    const top = PAD + ri * (rowH + ROW_GAP);
    row.forEach(([title, pct, center, caption], ci) => {
        const cx = PAD + ci * (COL_W + COL_GAP) + COL_W / 2;
        cr.save();
        cr.translate(cx - RING / 2, top);
        drawRing(cr, RING, RING, pct, FG);
        cr.restore();
        text(center, cx, top + RING / 2 - CENTER_PX * 0.7, CENTER_PX, true, FG);
        text(title, cx, top + RING + INNER_GAP, TITLE_PX, false, FG);
        if (caption)
            text(caption, cx, top + RING + INNER_GAP + TITLE_PX + 4 + INNER_GAP, CAPTION_PX, false, DIM);
    });
});

surf.writeToPNG(out);
print(`${out} (${W * S}×${H * S})`);
