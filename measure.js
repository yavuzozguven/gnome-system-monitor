// SPDX-License-Identifier: GPL-2.0-or-later
// Measurements for helper.js: CPU, memory, GPUs and the disk under '/'.
//
// Every value is calculated the same way as in Resources (net.nokyan.Resources):
//   CPU            /proc/stat, 10 fields; idle = idle + iowait
//   Memory         MemTotal - MemAvailable; GB = 10^9 bytes
//   GPU            found in /sys/class/drm/cardN; vendor from the PCI ID or
//                  driver. NVIDIA: nvidia-smi. AMD and others:
//                  gpu_busy_percent. Intel i915 (and amdgpu without that
//                  file): engine busy time in DRM fdinfo. Intel xe: cycles
//                  in DRM fdinfo.
//   Disk usage     statvfs('/'), the same as `df`
//   Disk activity  max(read, write) busy time from /sys/block/X/stat
//
// A GPU that is asleep (runtime-suspended) is never read, so it does not
// wake up.
//
// This module only reads files; it never runs in GNOME Shell itself.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

// Where /sys and /proc are; changed only by the tests.
export const paths = {sys: '/sys', proc: '/proc'};

const decoder = new TextDecoder();

// File reading and external commands; replaced only by the tests.
export const io = {
    // Whole file as text; throws if it cannot be read.
    read(path) {
        const [, bytes] = GLib.file_get_contents(path);
        return decoder.decode(bytes);
    },
    // Standard output of a command, or null if it is missing, fails or
    // takes longer than `timeout` seconds.
    async run(argv, timeout = 3) {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch {
            return null; // not installed
        }
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        try {
            const [out] = await proc.communicate_utf8_async(null, null);
            return proc.get_successful() ? out : null;
        } catch {
            return null;
        } finally {
            GLib.source_remove(timer);
        }
    },
};

// Same as Resources: these drivers are not real GPUs.
const BLOCKLISTED_DRIVERS = ['simple-framebuffer', 'evdi'];
const LABELS = {amd: 'AMD GPU', intel: 'Intel GPU', nvidia: 'NVIDIA GPU', other: 'GPU'};

// GPUs without a usage file in sysfs: busy time per client from DRM fdinfo
// (same keys as Resources), in nanoseconds.
export const ENGINE_KEYS = {
    i915: ['drm-engine-render'],
    amdgpu: ['drm-engine-gfx', 'drm-engine-compute'],
    v3d: ['drm-engine-render'],
};
// Intel xe reports GPU cycles instead: busy = cycles / total cycles.
const XE_ENGINES = ['rcs', 'ccs'];

const DRM_VALUE_RE = /^(drm-[\w-]+):\s+(\d+)(?:\s+ns)?$/gm;
const CLIENT_RE = /^drm-client-id:\s+(\d+)$/m;
const PDEV_RE = /^drm-pdev:\s+(\S+)$/m;

// ------------------------------------------------------------ files ---

function readOrNull(path) {
    try {
        return io.read(path);
    } catch {
        return null;
    }
}

function exists(path) {
    return GLib.file_test(path, GLib.FileTest.EXISTS);
}

function basename(path) {
    return path.slice(path.lastIndexOf('/') + 1);
}

function dirname(path) {
    return path.slice(0, path.lastIndexOf('/')) || '/';
}

// Names in a folder, sorted; empty if it cannot be read.
function listDir(path) {
    const names = [];
    try {
        const dir = GLib.Dir.open(path, 0);
        for (let name = dir.read_name(); name !== null; name = dir.read_name())
            names.push(name);
        dir.close();
    } catch {
        return [];
    }
    return names.sort();
}

// The path with every symbolic link resolved, like Python's
// os.path.realpath (a missing part is kept as it is).
export function realpath(path) {
    const todo = path.split('/').filter(p => p !== '' && p !== '.');
    let out = '';
    let links = 0;
    while (todo.length > 0) {
        const part = todo.shift();
        if (part === '..') {
            out = out.slice(0, out.lastIndexOf('/'));
            continue;
        }
        const next = `${out}/${part}`;
        if (links < 40 && GLib.file_test(next, GLib.FileTest.IS_SYMLINK)) {
            links++;
            const target = GLib.file_read_link(next);
            if (target.startsWith('/'))
                out = '';
            todo.unshift(...target.split('/').filter(p => p !== '' && p !== '.'));
        } else {
            out = next;
        }
    }
    return out || '/';
}

function round1(v) {
    return v === null || v === undefined ? null : Math.round(v * 10) / 10;
}

// A number from a text such as "42\n"; null if it is not one.
function number(text) {
    const t = text?.trim();
    if (!t)
        return null;
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
}

// ------------------------------------------------------------- GPUs ---

// Resources' order: AMD, then Intel, then NVIDIA; the first match wins.
function gpuVendor(vendorId, driver) {
    if (vendorId === 0x1002 || driver === 'amdgpu')
        return 'amd';
    if (vendorId === 0x8086 || driver === 'i915' || driver === 'xe')
        return 'intel';
    if (vendorId === 0x10de || driver === 'nvidia')
        return 'nvidia';
    return 'other';
}

// How this GPU's usage is measured.
function usageSource(device, driver) {
    if (driver === 'nvidia')
        return 'nvidia-smi';
    if (exists(`${device}/gpu_busy_percent`))
        return 'sysfs';
    if (driver === 'xe')
        return 'xe-cycles';
    if (driver in ENGINE_KEYS)
        return 'fdinfo';
    return null;
}

/**
 * All GPUs, the primary (boot) one first, then by PCI address.
 *
 * Each: {id, label, vendor, driver, device, source, boot}. `id` is the PCI
 * address (or platform device name), the same as drm-pdev in fdinfo.
 */
export function findGpus() {
    const found = new Map();
    const drm = `${paths.sys}/class/drm`;
    for (const card of listDir(drm)) {
        // cardN only; not connectors such as card1-eDP-1
        if (!/^card[0-9]/.test(card) || card.includes('-'))
            continue;
        const device = realpath(`${drm}/${card}/device`);
        const text = readOrNull(`${device}/uevent`);
        if (text === null)
            continue;
        const uevent = {};
        for (const line of text.split('\n')) {
            const i = line.indexOf('=');
            if (i > 0)
                uevent[line.slice(0, i)] = line.slice(i + 1);
        }
        const driver = uevent.DRIVER ?? '';
        if (BLOCKLISTED_DRIVERS.includes(driver))
            continue;
        const hex = (uevent.PCI_ID ?? '').split(':')[0];
        const vendorId = /^[0-9a-f]+$/i.test(hex) ? parseInt(hex, 16) : null;
        const id = basename(device);
        found.set(id, {
            id,
            vendor: gpuVendor(vendorId, driver),
            driver,
            device,
            source: usageSource(device, driver),
            boot: readOrNull(`${device}/boot_vga`)?.trim() === '1',
        });
    }

    const gpus = [...found.values()].sort((a, b) =>
        a.boot !== b.boot ? (a.boot ? -1 : 1) : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // "AMD GPU", or "AMD GPU 1" and "AMD GPU 2" when there are two
    for (const vendor of Object.keys(LABELS)) {
        const same = gpus.filter(g => g.vendor === vendor);
        same.forEach((g, i) => {
            g.label = LABELS[vendor] + (same.length > 1 ? ` ${i + 1}` : '');
        });
    }
    return gpus;
}

// True if the GPU is runtime-suspended (for example in D3cold). Without
// runtime power management it is always on.
function asleep(gpu) {
    return readOrNull(`${gpu.device}/power/runtime_status`)?.trim() === 'suspended';
}

// gpu_busy_percent, as Resources reads it for AMD and others.
function sysfsBusy(gpu) {
    return number(readOrNull(`${gpu.device}/gpu_busy_percent`));
}

// utilization.gpu from nvidia-smi (NVML, as in Resources).
export async function nvidiaUsage(pci) {
    const out = await io.run(['nvidia-smi', '--query-gpu=utilization.gpu',
        '--format=csv,noheader,nounits', '-i', pci]);
    return number(out?.split('\n')[0]);
}

/**
 * {pdev: {client id: {drm key: value}}} for the given GPUs.
 *
 * Read from /proc/PID/fdinfo; reading it never wakes a GPU. A client that has
 * the GPU open more than once is counted once (by drm-client-id).
 */
export function drmClients(pdevs) {
    const clients = {};
    for (const p of pdevs)
        clients[p] = {};
    if (pdevs.length === 0)
        return clients;
    for (const pid of listDir(paths.proc)) {
        if (!/^[0-9]+$/.test(pid))
            continue;
        const dir = `${paths.proc}/${pid}/fdinfo`;
        for (const fd of listDir(dir)) {
            const text = readOrNull(`${dir}/${fd}`);
            if (text === null || !text.includes('drm-client-id'))
                continue;
            const pdev = PDEV_RE.exec(text)?.[1];
            const cid = CLIENT_RE.exec(text)?.[1];
            if (!pdev || !cid || !(pdev in clients))
                continue;
            const values = {};
            for (const [, key, value] of text.matchAll(DRM_VALUE_RE))
                values[key] = Number(value);
            clients[pdev][cid] = values;
        }
    }
    return clients;
}

/**
 * Busy time of the given engines over all clients, as a percentage.
 *
 * Summed over clients and capped at 100%. Only clients present in both
 * readings are counted (Intel i915: drm-engine-render, as Resources shows).
 */
export function engineBusy(prev, cur, dt, keys) {
    let busy = 0;
    for (const [cid, vals] of Object.entries(cur)) {
        const old = prev[cid];
        if (!old)
            continue;
        for (const key of keys) {
            if (key in vals)
                busy += Math.max(0, vals[key] - (old[key] ?? vals[key]));
        }
    }
    return Math.min(100, busy / (dt * 1e9) * 100);
}

// Intel xe: per client the busier of render (rcs) and compute (ccs), each
// as cycles / total cycles; summed over clients, capped at 100%.
export function xeBusy(prev, cur) {
    let total = 0;
    for (const [cid, vals] of Object.entries(cur)) {
        const old = prev[cid];
        if (!old)
            continue;
        let best = 0;
        for (const eng of XE_ENGINES) {
            const c = `drm-cycles-${eng}`, t = `drm-total-cycles-${eng}`;
            if ([c, t].every(k => k in vals && k in old)) {
                const dTotal = vals[t] - old[t];
                if (dTotal > 0)
                    best = Math.max(best, (vals[c] - old[c]) / dTotal);
            }
        }
        total += Math.max(0, best);
    }
    return Math.min(100, total * 100);
}

// GPU entry with the values that need no second reading.
export async function gpuInstant(gpu) {
    const entry = {label: gpu.label};
    if (asleep(gpu))
        return {...entry, state: 'off', usage: null};
    entry.state = 'on';
    if (gpu.source === 'nvidia-smi')
        entry.usage = await nvidiaUsage(gpu.id);
    else if (gpu.source === 'sysfs')
        entry.usage = sysfsBusy(gpu);
    else if (gpu.source === null)
        entry.usage = null; // no known way to measure this GPU
    return entry;
}

// ------------------------------------------------------ CPU, memory ---

// [idle, total]; same as Resources: total = all 10 fields,
// idle = idle + iowait.
export function cpuTimes() {
    const fields = io.read(`${paths.proc}/stat`).split('\n')[0]
        .trim().split(/\s+/).slice(1, 11).map(Number);
    const total = fields.reduce((a, b) => a + b, 0);
    return [fields[3] + fields[4], total];
}

// [percent used, GB used, GB total]
export function memory() {
    const info = {};
    for (const line of io.read(`${paths.proc}/meminfo`).split('\n')) {
        const m = /^(\w+(?:\(\w+\))?):\s+(\d+)/.exec(line);
        if (m)
            info[m[1]] = Number(m[2]); // kB
    }
    const total = info.MemTotal;
    const used = total - info.MemAvailable;
    // GB = 10^9 bytes, as in Resources (kB * 1024 = bytes)
    return [used / total * 100, used * 1024 / 1e9, total * 1024 / 1e9];
}

// ------------------------------------------------------------- disk ---

/**
 * {devnum: 'MAJ:MIN', fstype, source} of '/', from mountinfo (the last
 * mount on '/' wins). devnum is the device number of files on it.
 */
export function rootMount() {
    let found = {devnum: null, fstype: null, source: null};
    for (const line of io.read(`${paths.proc}/self/mountinfo`).split('\n')) {
        const fields = line.split(' ');
        const sep = line.indexOf(' - ');
        if (fields.length > 4 && fields[4] === '/' && sep >= 0) {
            const after = line.slice(sep + 3).split(' ');
            if (after.length >= 2)
                found = {devnum: fields[2], fstype: after[0], source: after[1]};
        }
    }
    return found;
}

// Disks under a block device's /sys path: follows device-mapper (LUKS,
// LVM) and software RAID down to every disk, and partitions to their disk.
export function physicalDisks(path) {
    const below = listDir(`${path}/slaves`);
    if (below.length > 0) {
        const disks = [];
        for (const b of below) {
            for (const d of physicalDisks(realpath(`${path}/slaves/${b}`))) {
                if (!disks.includes(d))
                    disks.push(d);
            }
        }
        return disks;
    }
    if (exists(`${path}/partition`))
        path = dirname(path);
    return [basename(path)];
}

// /sys path of a block device such as sda2, dm-0 or nvme0n1p2, or null.
function blockPath(name) {
    const path = realpath(`${paths.sys}/class/block/${name}`);
    return exists(path) ? path : null;
}

// Block devices of a ZFS pool, from `zpool list -vHP` (if installed).
async function zfsDevices(pool) {
    const out = await io.run(['zpool', 'list', '-vHP', pool]);
    const devs = [];
    for (const line of (out ?? '').split('\n')) {
        const name = line.trim().split(/\s+/)[0]; // device lines start with a tab
        if (name.startsWith('/dev/'))
            devs.push(basename(realpath(name)));
    }
    return devs;
}

/**
 * Names of the disks holding the root file system (for example ['sda']).
 *
 * Works for plain partitions (SATA, NVMe, eMMC, virtual disks), LUKS, LVM,
 * software RAID, Btrfs and ZFS. Empty if the disk cannot be found.
 */
export async function rootDisks() {
    let mount;
    try {
        mount = rootMount();
    } catch {
        return [];
    }
    if (mount.devnum) {
        const path = realpath(`${paths.sys}/dev/block/${mount.devnum}`);
        if (exists(path))
            return physicalDisks(path);
    }
    // Btrfs, ZFS and others give '/' a device number that is not a disk
    let names = [];
    if (mount.fstype === 'zfs' && mount.source)
        names = await zfsDevices(mount.source.split('/')[0]);
    else if (mount.source?.startsWith('/dev/'))
        names = [basename(realpath(mount.source))];
    const disks = [];
    for (const name of names) {
        const path = blockPath(name);
        if (!path)
            continue;
        for (const d of physicalDisks(path)) {
            if (!disks.includes(d))
                disks.push(d);
        }
    }
    return disks;
}

// {disk: [read ms, write ms]}: same source as Resources' "Drive Activity".
export function diskTicks(disks) {
    const ticks = {};
    for (const disk of disks) {
        const parts = readOrNull(`${paths.sys}/block/${disk}/stat`)?.trim().split(/\s+/);
        if (parts && parts.length > 7)
            ticks[disk] = [Number(parts[3]), Number(parts[7])]; // read_ticks, write_ticks
    }
    return ticks;
}

// Busy ratio max(read, write), 0-100% (same as Resources). With more than
// one disk under '/', the busiest one counts.
export function diskActivity(prev, cur, dt) {
    const common = Object.keys(cur).filter(d => d in prev);
    if (common.length === 0 || dt <= 0)
        return null;
    let busiest = 0;
    for (const d of common) {
        const readRatio = (cur[d][0] - prev[d][0]) / (dt * 1000);
        const writeRatio = (cur[d][1] - prev[d][1]) / (dt * 1000);
        busiest = Math.max(busiest, readRatio, writeRatio);
    }
    return Math.min(1, busiest) * 100;
}

// Percent of '/' in use, the same as `df`: used / (used + available).
export function diskUsed() {
    const info = Gio.File.new_for_path('/').query_filesystem_info(
        'filesystem::used,filesystem::free', null);
    const used = info.get_attribute_uint64('filesystem::used');
    const free = info.get_attribute_uint64('filesystem::free'); // f_bavail
    return used / (used + free) * 100;
}

// ------------------------------------------------------------ lines ---

// Values that need no second reading: sent right away.
export async function instant(gpus) {
    const [memPct, memUsed, memTotal] = memory();
    const entries = await Promise.all(gpus.map(g => gpuInstant(g)));
    const data = {
        mem: round1(memPct),
        mem_used_gb: round1(memUsed),
        mem_total_gb: round1(memTotal),
        disk_used: round1(diskUsed()),
        gpus: {},
    };
    gpus.forEach((g, i) => {
        data.gpus[g.id] = entries[i];
    });
    return data;
}

// Rounds every GPU usage in a data line to one decimal.
export function roundUsages(data) {
    for (const entry of Object.values(data.gpus)) {
        if ('usage' in entry)
            entry.usage = round1(entry.usage);
    }
    return data;
}

export {round1};
