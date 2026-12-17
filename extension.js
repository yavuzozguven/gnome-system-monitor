// SPDX-License-Identifier: GPL-2.0-or-later
// System Monitor: click the top bar icon to see CPU, GPU, memory and disk
// usage as rings coloured by percentage (drawing: ring.js).
//
// helper.js does the measuring (once a second, with measure.js) as a
// separate gjs process that runs only while the menu is open; it is stopped
// when the menu closes. GNOME Shell never waits on it, and nothing is spent
// while the menu is closed.
//
// The rings follow the hardware: one ring per GPU that helper.js finds
// (AMD, Intel, NVIDIA, any number of them), in rows of three.
//
// "Quit" in the menu turns the extension off (the same as
// `gnome-extensions disable`); it stays off after logging out. Turn it back
// on with `gnome-extensions enable gnome-system-monitor@yavuzozguven.github.io`.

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

// "Open …" opens the first of these that is installed; hidden if none is.
const MONITOR_APPS = [
    'net.nokyan.Resources.desktop',
    'io.missioncenter.MissionCenter.desktop',
    'org.gnome.SystemMonitor.desktop',
    'gnome-system-monitor.desktop',
    'gnome-system-monitor_gnome-system-monitor.desktop', // snap
];

const PER_ROW = 3;
const RING_SIZE = 64;   // px; grows with the display scale
const COLUMN_WIDTH = 100;
const GPU_PREFIX = 'gpu:';

const pctText = v => `${Math.round(v)}%`;

// Rings in order: CPU, every GPU, then memory and disks.
function gaugeList(gpus) {
    return [
        ['cpu', 'CPU'],
        ...gpus.map(g => [GPU_PREFIX + g.id, g.label]),
        ['mem', 'Memory'],
        ['disk_used', 'Disk usage'],
        ['disk_busy', 'Disk activity'],
    ];
}

function valueState(v, caption = '') {
    if (v === null || v === undefined)
        return {percent: null, center: '—', caption};
    return {percent: v, center: pctText(v), caption};
}

// Ring state for this data line: {percent, center, caption}, or null.
// null: the value is not in this line, leave the ring as it is. (The
// helper's first line only carries values that need no waiting.)
function gaugeState(key, d) {
    if (key.startsWith(GPU_PREFIX)) {
        const g = d.gpus?.[key.slice(GPU_PREFIX.length)];
        if (!g)
            return null;
        if (g.state === 'off')
            return {percent: null, center: '—', caption: 'Asleep'};
        if (!('usage' in g))
            return null;
        return valueState(g.usage, g.usage === null ? 'No data' : '');
    }
    if (!(key in d))
        return null;
    if (key === 'mem')
        return valueState(d.mem, `${d.mem_used_gb} / ${d.mem_total_gb} GB`);
    return valueState(d[key]);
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
            style: `spacing: 4px; width: ${COLUMN_WIDTH}px;`,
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
        this._gpuIds = [];

        const outer = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._rows = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 14px; padding: 6px 0;',
        });
        outer.add_child(this._rows);

        // Shown only when measuring is not possible
        this._message = new St.Label({
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 12px; color: #9a9996; padding-top: 4px;',
            visible: false,
        });
        outer.add_child(this._message);
        this.add_child(outer);

        this.setGpus([]);
    }

    // Rebuilds the rings for these GPUs ([{id, label}]) if they changed.
    setGpus(gpus) {
        const ids = gpus.map(g => g.id);
        if (this.gauges.size && ids.join() === this._gpuIds.join())
            return;
        this._gpuIds = ids;
        this._rows.destroy_all_children();
        this.gauges.clear();

        const list = gaugeList(gpus);
        for (let i = 0; i < list.length; i += PER_ROW) {
            // Centred, so a shorter last row sits in the middle
            const row = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 8px;',
            });
            for (const [key, title] of list.slice(i, i + PER_ROW)) {
                const g = new RingGauge(title);
                this.gauges.set(key, g);
                row.add_child(g);
            }
            this._rows.add_child(row);
        }
    }

    showMessage(text) {
        this._message.text = text ?? '';
        this._message.visible = Boolean(text);
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(helperPath, onQuit) {
        super._init(0.5, 'System Monitor');
        // gjs comes with GNOME Shell; null only on a broken install
        this._gjs = GLib.find_program_in_path('gjs') ?? GLib.find_program_in_path('gjs-console');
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
        this._openItem = new PopupMenu.PopupMenuItem('');
        this._openItem.connect('activate', () => this._monitorApp()?.activate());
        this.menu.addMenuItem(this._openItem);

        const quit = new PopupMenu.PopupMenuItem('Quit');
        quit.connect('activate', () => onQuit());
        this.menu.addMenuItem(quit);

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._syncOpenItem();
                this._start();
            } else {
                this._stop();
            }
        });

        this._syncOpenItem();
        this._findGpus();
    }

    // First installed system monitor app, or null.
    _monitorApp() {
        const apps = Shell.AppSystem.get_default();
        for (const id of MONITOR_APPS) {
            const app = apps.lookup_app(id);
            if (app)
                return app;
        }
        return null;
    }

    _syncOpenItem() {
        const app = this._monitorApp();
        this._openItem.visible = app !== null;
        if (app)
            this._openItem.label.text = `Open ${app.get_name()}`;
    }

    // Builds the GPU rings in the background, before the menu is first
    // opened, so the menu does not change size when it opens.
    _findGpus() {
        try {
            const proc = Gio.Subprocess.new(
                [this._gjs, '-m', this._helperPath, '--gpus'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            this._gpuCancellable = new Gio.Cancellable();
            proc.communicate_utf8_async(null, this._gpuCancellable, (p, res) => {
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    this._grid.setGpus(JSON.parse(out));
                } catch (e) {
                    // cancelled, or no output: the first data line sets the GPUs
                }
            });
        } catch (e) {
            // gjs missing: reported when the menu opens
        }
    }

    _start() {
        this._stop();
        this._grid.showMessage(null);
        for (const g of this._grid.gauges.values())
            g.reset();
        try {
            this._cancellable = new Gio.Cancellable();
            this._proc = Gio.Subprocess.new(
                [this._gjs, '-m', this._helperPath],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const stream = new Gio.DataInputStream({
                base_stream: this._proc.get_stdout_pipe(),
                close_base_stream: true,
            });
            this._readLine(stream, this._proc, this._cancellable);
        } catch (e) {
            console.error(`System Monitor: could not start helper: ${e}`);
            this._stop();
            this._failed('Measuring needs gjs, which was not found.');
        }
    }

    // Measuring stopped: rings show "—" and the reason is shown below them.
    _failed(message) {
        for (const g of this._grid.gauges.values())
            g.setState({percent: null, center: '—', caption: ''});
        this._grid.showMessage(message);
    }

    _readLine(stream, proc, cancellable) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch (e) {
                return; // cancelled, or the stream was closed
            }
            if (proc !== this._proc)
                return; // a new helper was started
            if (line === null) {
                // The helper ended while the menu is open: something is wrong
                this._failed('Measuring stopped unexpectedly.');
                return;
            }
            try {
                const data = JSON.parse(line);
                if (data.gpus) {
                    this._grid.setGpus(Object.entries(data.gpus)
                        .map(([id, g]) => ({id, label: g.label})));
                }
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
        this._gpuCancellable?.cancel();
        this._stop();
        super.destroy();
    }
});

export default class SystemMonitorExtension extends Extension {
    enable() {
        this._indicator = new Indicator(
            GLib.build_filenamev([this.path, 'helper.js']),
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
