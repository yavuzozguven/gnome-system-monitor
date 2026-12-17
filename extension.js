// System Monitor: click the top bar icon to see CPU, GPU, memory and disk
// usage as rings coloured by percentage (drawing: ring.js).
//
// helper.py does the measuring (once a second) and runs only while the menu
// is open; it is stopped when the menu closes. GNOME Shell never waits on it,
// and nothing is spent while the menu is closed.
//
// "Quit" in the menu turns the extension off (the same as
// `gnome-extensions disable`); it stays off after logging out. Turn it back
// on with `gnome-extensions enable system-monitor@local`.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {drawRing} from './ring.js';

const MONITOR_APP = 'net.nokyan.Resources.desktop';

// Rings in two rows of three.
const GAUGES = [
    [['cpu', 'CPU'], ['igpu', 'Intel GPU'], ['dgpu', 'NVIDIA GPU']],
    [['mem', 'Memory'], ['disk_used', 'Disk usage'], ['disk_busy', 'Disk activity']],
];

const RING_SIZE = 64; // px; grows with the display scale

const pctText = v => `${Math.round(v)}%`;

// Ring state for this data line: {percent, center, caption}, or null.
// null: the value is not in this line, leave the ring as it is. (The
// helper's first line only carries values that need no waiting.)
function gaugeState(key, d) {
    const source = key === 'dgpu' ? 'dgpu_state' : key;
    if (!(source in d))
        return null;
    if (key === 'dgpu') {
        if (d.dgpu_state === 'off')
            return {percent: null, center: '—', caption: 'Asleep'};
        if (d.dgpu_state === 'none')
            return {percent: null, center: '—', caption: 'Not found'};
    }
    const v = d[key];
    if (v === null || v === undefined)
        return {percent: null, center: '—', caption: ''};
    const caption = key === 'mem' ? `${d.mem_used_gb} / ${d.mem_total_gb} GB` : '';
    return {percent: v, center: pctText(v), caption};
}

// Opaque colour components scaled to 0-1 (Cogl/Clutter differ here).
function rgb01(color) {
    const c = [color.red, color.green, color.blue];
    return c.some(v => v > 1) ? c.map(v => v / 255) : c;
}

const RingGauge = GObject.registerClass(
class RingGauge extends St.BoxLayout {
    _init(title) {
        super._init({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 4px; min-width: 100px;',
        });
        this._percent = null;

        this._area = new St.DrawingArea({
            style: `width: ${RING_SIZE}px; height: ${RING_SIZE}px;`,
        });
        this._area.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const track = rgb01(area.get_theme_node().get_foreground_color());
            drawRing(cr, w, h, this._percent, track);
            cr.$dispose();
        });

        this._center = new St.Label({
            text: '…',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-weight: bold; font-size: 14px;',
        });

        const ring = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER,
        });
        ring.add_child(this._area);
        ring.add_child(this._center);
        this.add_child(ring);

        this.add_child(new St.Label({
            text: title,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 13px;',
        }));
        this._caption = new St.Label({
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 11px; color: #9a9996;',
        });
        this.add_child(this._caption);
    }

    setState({percent, center, caption}) {
        this._percent = percent;
        this._center.text = center;
        this._caption.text = caption;
        this._area.queue_repaint();
    }

    reset() {
        this.setState({percent: null, center: '…', caption: ''});
    }
});

const GaugeGrid = GObject.registerClass(
class GaugeGrid extends PopupMenu.PopupBaseMenuItem {
    _init() {
        super._init({reactive: false, can_focus: false});
        this.gauges = new Map();
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 14px; padding: 6px 0;',
        });
        for (const rowSpec of GAUGES) {
            const row = new St.BoxLayout({style: 'spacing: 8px;'});
            for (const [key, title] of rowSpec) {
                const g = new RingGauge(title);
                this.gauges.set(key, g);
                row.add_child(g);
            }
            box.add_child(row);
        }
        this.add_child(box);
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(helperPath, onQuit) {
        super._init(0.5, 'System Monitor');
        this._helperPath = helperPath;
        this._proc = null;
        this._cancellable = null;

        this.add_child(new St.Icon({
            icon_name: 'utilities-system-monitor-symbolic',
            style_class: 'system-status-icon',
        }));

        this._grid = new GaugeGrid();
        this.menu.addMenuItem(this._grid);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const open = new PopupMenu.PopupMenuItem('Open Resources');
        open.connect('activate', () => {
            Shell.AppSystem.get_default().lookup_app(MONITOR_APP)?.activate();
        });
        this.menu.addMenuItem(open);

        const quit = new PopupMenu.PopupMenuItem('Quit');
        quit.connect('activate', () => onQuit());
        this.menu.addMenuItem(quit);

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._start();
            else
                this._stop();
        });
    }

    _start() {
        this._stop();
        for (const g of this._grid.gauges.values())
            g.reset();
        try {
            this._cancellable = new Gio.Cancellable();
            this._proc = Gio.Subprocess.new(
                ['python3', '-I', this._helperPath],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const stream = new Gio.DataInputStream({
                base_stream: this._proc.get_stdout_pipe(),
                close_base_stream: true,
            });
            this._readLine(stream, this._proc, this._cancellable);
        } catch (e) {
            console.error(`System Monitor: could not start helper: ${e}`);
            this._stop();
        }
    }

    _readLine(stream, proc, cancellable) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch (e) {
                return; // cancelled, or the stream was closed
            }
            if (line === null || proc !== this._proc)
                return; // helper exited, or a new one was started
            try {
                const data = JSON.parse(line);
                for (const [key, gauge] of this._grid.gauges) {
                    const state = gaugeState(key, data);
                    if (state !== null)
                        gauge.setState(state);
                }
            } catch (e) {
                console.error(`System Monitor: invalid data: ${e}`);
            }
            this._readLine(stream, proc, cancellable);
        });
    }

    _stop() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._proc) {
            this._proc.force_exit();
            this._proc = null;
        }
    }

    destroy() {
        this._stop();
        super.destroy();
    }
});

export default class SystemMonitorExtension extends Extension {
    enable() {
        this._indicator = new Indicator(
            GLib.build_filenamev([this.path, 'helper.py']),
            // Turns the extension off and remembers it: GNOME Shell removes
            // it from the enabled list and then calls disable() below.
            () => Main.extensionManager.disableExtension(this.uuid));
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
