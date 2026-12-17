#!/usr/bin/env -S gjs -m
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Measures system usage and writes one JSON line per second (the
// measurements themselves are in measure.js).
//
// The GNOME extension runs this as a separate process, only while its menu
// is open, and stops it when the menu closes. GNOME Shell never waits on it.
//
//   gjs -m helper.js          one line now, then one every second
//   gjs -m helper.js --gpus   only lists the GPUs and exits
//
// The first line comes at once (memory, disk usage, and GPUs whose usage can
// be read directly); CPU, disk activity and the remaining GPUs first arrive
// 0.25 seconds later.
//
// Output line:
//   {"cpu": 4.8, "mem": 30.4, "mem_used_gb": 4.8, "mem_total_gb": 15.8,
//    "disk_used": 12.0, "disk_busy": 0.0,
//    "gpus": {"0000:00:02.0": {"label": "Intel GPU", "state": "on", "usage": 2.4},
//             "0000:01:00.0": {"label": "NVIDIA GPU", "state": "off", "usage": null}}}
// A missing key (or a GPU without "usage") means: not measured yet, keep the
// old value.

import GLib from 'gi://GLib';
import System from 'system';

import * as M from './measure.js';

const FIRST_INTERVAL = 250; // ms before the first CPU/GPU/disk reading
const INTERVAL = 1000;      // ms between later updates

function emit(data) {
    print(JSON.stringify(data));
}

function sleep(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

// Parent process id, from /proc/self/stat (the field after the name).
function parentPid() {
    const stat = M.io.read('/proc/self/stat');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
}

async function main(args) {
    const gpus = M.findGpus();
    if (args.includes('--gpus')) {
        emit(gpus.map(g => ({id: g.id, label: g.label})));
        return;
    }

    const byFdinfo = gpus.filter(g => g.source === 'fdinfo' || g.source === 'xe-cycles');
    const pdevs = byFdinfo.map(g => g.id);
    const disks = await M.rootDisks();
    const parent = parentPid();

    let prevCpu = M.cpuTimes();
    let prevIo = M.diskTicks(disks);
    let prevDrm = M.drmClients(pdevs);
    let prevT = GLib.get_monotonic_time();

    // Memory, disk usage and directly readable GPUs are shown without
    // waiting; a short first interval is enough for the rest.
    emit(M.roundUsages(await M.instant(gpus)));
    await sleep(FIRST_INTERVAL);

    for (;;) {
        if (parentPid() !== parent)
            return; // the extension is gone
        const now = GLib.get_monotonic_time();
        const dt = (now - prevT) / 1e6;

        const [idle, total] = M.cpuTimes();
        const dTotal = total - prevCpu[1];
        const cpu = dTotal > 0 ? 100 * (1 - (idle - prevCpu[0]) / dTotal) : 0;
        prevCpu = [idle, total];

        const io = M.diskTicks(disks);
        const busy = M.diskActivity(prevIo, io, dt);
        prevIo = io;

        const drm = M.drmClients(pdevs);

        // eslint-disable-next-line no-await-in-loop
        const data = await M.instant(gpus);
        for (const g of byFdinfo) {
            const entry = data.gpus[g.id];
            if (entry.state !== 'on')
                continue;
            const prev = prevDrm[g.id], cur = drm[g.id];
            entry.usage = g.source === 'xe-cycles'
                ? M.xeBusy(prev, cur)
                : M.engineBusy(prev, cur, dt, M.ENGINE_KEYS[g.driver]);
        }
        M.roundUsages(data);
        prevDrm = drm;
        prevT = now;

        data.cpu = M.round1(cpu);
        data.disk_busy = M.round1(busy);
        emit(data);
        // eslint-disable-next-line no-await-in-loop
        await sleep(INTERVAL);
    }
}

const loop = new GLib.MainLoop(null, false);
let status = 0;
main(ARGV).catch(e => {
    printerr(`helper.js: ${e}\n${e.stack ?? ''}`);
    status = 1;
}).finally(() => loop.quit());
loop.run();
System.exit(status);
