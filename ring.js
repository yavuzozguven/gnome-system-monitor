// SPDX-License-Identifier: GPL-2.0-or-later
// Percentage ring: drawing and colour. Used by both the extension and the
// preview script; depends only on cairo.

import Cairo from 'cairo';

// Colour stops by usage percent (GNOME palette):
// green → yellow → orange → red. Values in between are blended smoothly.
const STOPS = [
    [0, [0x33, 0xd1, 0x7a]],   // green
    [60, [0xf6, 0xd3, 0x2d]],  // yellow
    [85, [0xff, 0x78, 0x00]],  // orange
    [100, [0xe0, 0x1b, 0x24]], // red
];

/** [r, g, b] for a percentage (0-100), each component 0-1. */
export function usageColor(percent) {
    const p = Math.min(100, Math.max(0, percent));
    for (let i = 1; i < STOPS.length; i++) {
        const [p1, c1] = STOPS[i];
        if (p <= p1) {
            const [p0, c0] = STOPS[i - 1];
            const t = (p - p0) / (p1 - p0);
            return c0.map((v, k) => (v + (c1[k] - v) * t) / 255);
        }
    }
    return STOPS[STOPS.length - 1][1].map(v => v / 255);
}

/**
 * Draws a ring in a w×h area.
 * percent: 0-100, or null (no value: only the empty track is drawn).
 * track: [r, g, b] - colour of the empty track (drawn semi-transparent).
 */
export function drawRing(cr, w, h, percent, track) {
    const size = Math.min(w, h);
    const lineWidth = Math.max(2, size * 0.1);
    const radius = (size - lineWidth) / 2;
    const cx = w / 2, cy = h / 2;
    const start = -Math.PI / 2; // start at 12 o'clock

    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineWidth(lineWidth);

    // Empty track (newPath: no line from the previous drawing's end point)
    cr.setSourceRGBA(track[0], track[1], track[2], 0.15);
    cr.newPath();
    cr.arc(cx, cy, radius, 0, 2 * Math.PI);
    cr.stroke();

    if (percent === null || percent === undefined)
        return;
    const p = Math.min(100, Math.max(0, percent));
    if (p <= 0)
        return;

    // Filled part; very small values still show as a dot
    const [r, g, b] = usageColor(p);
    cr.setSourceRGBA(r, g, b, 1);
    const sweep = Math.max(0.02, p / 100) * 2 * Math.PI;
    cr.newPath();
    cr.arc(cx, cy, radius, start, start + sweep);
    cr.stroke();
}
