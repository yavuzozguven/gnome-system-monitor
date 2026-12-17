// SPDX-License-Identifier: GPL-2.0-or-later
// Tests for measure.js on hardware this computer does not have.
//
// Fake /sys and /proc trees stand in for AMD, Intel xe, NVIDIA (sleeping),
// nouveau and other GPUs, and for disks under LUKS, LVM, RAID, Btrfs and ZFS.
//
// Run: gjs -m tests/test_measure.js

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import * as M from '../measure.js';

// ---------------------------------------------------------- harness ---

const tests = [];
function test(name, fn) {
    tests.push({name, fn});
}

class Failure extends Error {}

function show(v) {
    return JSON.stringify(v);
}

function deepEqual(a, b) {
    return show(a) === show(b);
}

function equal(actual, expected) {
    if (!deepEqual(actual, expected))
        throw new Failure(`expected ${show(expected)}, got ${show(actual)}`);
}

function almostEqual(actual, expected) {
    if (typeof actual !== 'number' || Math.abs(actual - expected) > 1e-7)
        throw new Failure(`expected about ${expected}, got ${show(actual)}`);
}

// ------------------------------------------------------- fake trees ---

let root, sys, proc;

function mkdirs(path) {
    GLib.mkdir_with_parents(path, 0o755);
}

function write(path, text = '') {
    mkdirs(path.slice(0, path.lastIndexOf('/')));
    GLib.file_set_contents(path, text);
}

function symlink(target, link) {
    Gio.File.new_for_path(link).make_symbolic_link(target, null);
}

function removeTree(path) {
    const file = Gio.File.new_for_path(path);
    const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (type === Gio.FileType.DIRECTORY) {
        const children = file.enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        for (let info = children.next_file(null); info; info = children.next_file(null))
            removeTree(`${path}/${info.get_name()}`);
    }
    file.delete(null);
}

const realIo = {...M.io};

// Each test gets empty fake /sys and /proc folders.
function setUp() {
    root = GLib.dir_make_tmp('measure-test-XXXXXX');
    sys = `${root}/sys`;
    proc = `${root}/proc`;
    mkdirs(sys);
    mkdirs(proc);
    M.paths.sys = sys;
    M.paths.proc = proc;
    Object.assign(M.io, realIo);
}

function tearDown() {
    removeTree(root);
}

// A GPU at /sys/devices/.../<slot>, linked from /sys/class/drm/<card>.
function addGpu(card, slot, driver, pciId, {boot = false, busy = null, runtime = 'active'} = {}) {
    const dev = `${sys}/devices/pci0000:00/${slot}`;
    let uevent = `DRIVER=${driver}\nPCI_CLASS=30000\n`;
    if (pciId)
        uevent += `PCI_ID=${pciId}\nPCI_SLOT_NAME=${slot}\n`;
    write(`${dev}/uevent`, uevent);
    write(`${dev}/boot_vga`, boot ? '1\n' : '0\n');
    if (runtime)
        write(`${dev}/power/runtime_status`, `${runtime}\n`);
    if (busy !== null)
        write(`${dev}/gpu_busy_percent`, `${busy}\n`);
    const cardDir = `${sys}/class/drm/${card}`;
    mkdirs(cardDir);
    symlink(dev, `${cardDir}/device`);
    // a display connector next to it, which is not a GPU
    mkdirs(`${sys}/class/drm/${card}-DP-1`);
    return dev;
}

function addFdinfo(pid, fd, pdev, client, values, driver = 'xe') {
    const lines = [`drm-driver:\t${driver}`, `drm-pdev:\t${pdev}`, `drm-client-id:\t${client}`];
    for (const [k, v] of Object.entries(values))
        lines.push(`${k}:\t${v}`);
    write(`${proc}/${pid}/fdinfo/${fd}`, `${lines.join('\n')}\n`);
}

// A block device under /sys/devices, with its /sys/class/block link.
function block(rel, partition = false) {
    const path = `${sys}/devices/${rel}`;
    mkdirs(path);
    if (partition)
        write(`${path}/partition`, '1\n');
    mkdirs(`${sys}/class/block`);
    const link = `${sys}/class/block/${rel.slice(rel.lastIndexOf('/') + 1)}`;
    if (!GLib.file_test(link, GLib.FileTest.IS_SYMLINK))
        symlink(path, link);
    return path;
}

function stack(upper, ...lower) {
    for (const low of lower) {
        mkdirs(`${upper}/slaves`);
        symlink(low, `${upper}/slaves/${low.slice(low.lastIndexOf('/') + 1)}`);
    }
}

function mountinfo(fstype, source) {
    write(`${proc}/self/mountinfo`,
        '25 1 0:29 / /run rw - tmpfs tmpfs rw\n' +
        `42 1 0:33 /@ / rw,relatime shared:1 - ${fstype} ${source} rw\n` +
        '43 42 0:34 / /home rw - ext4 /dev/sdz1 rw\n');
}

function byId(gpus) {
    return Object.fromEntries(gpus.map(g => [g.id, g]));
}

// ------------------------------------------------------------- GPUs ---

function fourGpus() {
    addGpu('card0', '0000:01:00.0', 'nvidia', '10DE:2D59', {runtime: 'suspended'});
    addGpu('card1', '0000:00:02.0', 'xe', '8086:56A0', {boot: true});
    addGpu('card2', '0000:03:00.0', 'amdgpu', '1002:73BF', {busy: 42});
    const amd2 = addGpu('card3', '0000:04:00.0', 'amdgpu', '1002:744C',
        {busy: 77, runtime: 'suspended'});
    addGpu('card4', '0000:05:00.0', 'simple-framebuffer', null);
    return amd2;
}

test('GPU order, labels and sources', () => {
    fourGpus();
    equal(M.findGpus().map(g => [g.id, g.label, g.source]), [
        ['0000:00:02.0', 'Intel GPU', 'xe-cycles'], // boot GPU first
        ['0000:01:00.0', 'NVIDIA GPU', 'nvidia-smi'],
        ['0000:03:00.0', 'AMD GPU 1', 'sysfs'],
        ['0000:04:00.0', 'AMD GPU 2', 'sysfs'], // simple-framebuffer skipped
    ]);
});

test('sleeping GPUs are not touched', async () => {
    const amd2 = fourGpus();
    const gpus = byId(M.findGpus());
    const opened = [];
    M.io.read = path => {
        opened.push(path);
        return realIo.read(path);
    };
    M.io.run = () => {
        throw new Failure('woke NVIDIA');
    };
    equal(await M.gpuInstant(gpus['0000:01:00.0']),
        {label: 'NVIDIA GPU', state: 'off', usage: null});
    equal(await M.gpuInstant(gpus['0000:04:00.0']),
        {label: 'AMD GPU 2', state: 'off', usage: null});
    equal(opened.includes(`${amd2}/gpu_busy_percent`), false);
});

test('awake GPUs', async () => {
    fourGpus();
    const gpus = byId(M.findGpus());
    equal((await M.gpuInstant(gpus['0000:03:00.0'])).usage, 42);
    // xe needs two readings: no usage in the first line
    equal(await M.gpuInstant(gpus['0000:00:02.0']), {label: 'Intel GPU', state: 'on'});
});

test('awake NVIDIA is read with nvidia-smi for its PCI address', async () => {
    addGpu('card0', '0000:01:00.0', 'nvidia', '10DE:2D59');
    const calls = [];
    M.io.run = argv => {
        calls.push(argv);
        return Promise.resolve('37\n');
    };
    equal(await M.gpuInstant(M.findGpus()[0]), {label: 'NVIDIA GPU', state: 'on', usage: 37});
    equal(calls[0].slice(-2), ['-i', '0000:01:00.0']);
    M.io.run = () => Promise.resolve('[N/A]\n');
    equal((await M.gpuInstant(M.findGpus()[0])).usage, null);
});

test('nouveau and unknown GPUs show No data', async () => {
    addGpu('card0', '0000:01:00.0', 'nouveau', '10DE:1C8D');
    addGpu('card1', '0000:00:01.0', 'virtio-pci', '1AF4:1050', {boot: true});
    const gpus = M.findGpus();
    equal(gpus.map(g => [g.label, g.source]), [['GPU', null], ['NVIDIA GPU', null]]);
    equal(await M.gpuInstant(gpus[1]), {label: 'NVIDIA GPU', state: 'on', usage: null});
});

test('no runtime power management means awake', async () => {
    addGpu('card0', '0000:03:00.0', 'amdgpu', '1002:1638', {busy: 5, runtime: null});
    equal((await M.gpuInstant(M.findGpus()[0])).state, 'on');
});

test('no GPUs', () => {
    equal(M.findGpus(), []);
});

// ----------------------------------------------------- fdinfo usage ---

test('Intel xe cycles', () => {
    const pdev = '0000:00:02.0';
    addFdinfo(100, 5, pdev, 7, {'drm-cycles-rcs': 1000, 'drm-total-cycles-rcs': 10000,
        'drm-cycles-ccs': 0, 'drm-total-cycles-ccs': 10000});
    addFdinfo(200, 3, pdev, 8, {'drm-cycles-rcs': 100, 'drm-total-cycles-rcs': 10000});
    addFdinfo(300, 4, '0000:03:00.0', 9, {'drm-cycles-rcs': 5}); // other GPU
    const prev = M.drmClients([pdev])[pdev];
    // client 7: render 500/1000 = 50%, compute 100/1000 = 10% -> 50%
    addFdinfo(100, 5, pdev, 7, {'drm-cycles-rcs': 1500, 'drm-total-cycles-rcs': 11000,
        'drm-cycles-ccs': 100, 'drm-total-cycles-ccs': 11000});
    // client 8: 100/1000 = 10%; open twice, counted once
    addFdinfo(200, 3, pdev, 8, {'drm-cycles-rcs': 200, 'drm-total-cycles-rcs': 11000});
    addFdinfo(200, 6, pdev, 8, {'drm-cycles-rcs': 200, 'drm-total-cycles-rcs': 11000});
    const cur = M.drmClients([pdev])[pdev];
    equal(Object.keys(cur).sort(), ['7', '8']);
    almostEqual(M.xeBusy(prev, cur), 60);
});

test('Intel i915 render time', () => {
    const pdev = '0000:00:02.0';
    const prev = {1: {'drm-engine-render': 0}, 2: {'drm-engine-render': 10}};
    const cur = {
        1: {'drm-engine-render': 250_000_000}, // 0.25 s busy
        2: {'drm-engine-render': 10},
        3: {'drm-engine-render': 900_000_000}, // new client: not counted
    };
    almostEqual(M.engineBusy(prev, cur, 1.0, M.ENGINE_KEYS.i915), 25);
    addFdinfo(1, 1, pdev, 4, {'drm-engine-render': '123 ns'}, 'i915');
    equal(M.drmClients([pdev])[pdev], {4: {'drm-client-id': 4, 'drm-engine-render': 123}});
});

test('amdgpu without busy file sums gfx and compute', () => {
    addGpu('card0', '0000:03:00.0', 'amdgpu', '1002:73BF');
    equal(M.findGpus()[0].source, 'fdinfo');
    const prev = {1: {'drm-engine-gfx': 0, 'drm-engine-compute': 0}};
    const cur = {1: {'drm-engine-gfx': 300_000_000, 'drm-engine-compute': 200_000_000}};
    almostEqual(M.engineBusy(prev, cur, 1.0, M.ENGINE_KEYS.amdgpu), 50);
});

test('usage is capped at 100', () => {
    const prev = {1: {'drm-engine-render': 0}, 2: {'drm-engine-render': 0}};
    const cur = {1: {'drm-engine-render': 900_000_000}, 2: {'drm-engine-render': 900_000_000}};
    equal(M.engineBusy(prev, cur, 1.0, ['drm-engine-render']), 100);
});

// ------------------------------------------------------------ disks ---

test('plain partitions', () => {
    for (const [rel, disk] of [['pci/nvme0n1/nvme0n1p2', 'nvme0n1'],
        ['pci/mmcblk0/mmcblk0p2', 'mmcblk0'], ['pci/vda/vda1', 'vda']])
        equal(M.physicalDisks(block(rel, true)), [disk]);
    equal(M.physicalDisks(block('pci/sdx')), ['sdx']); // whole disk
});

test('root disk found from its device number', async () => {
    const part = block('pci/sda/sda2', true);
    mkdirs(`${sys}/dev/block`);
    symlink(part, `${sys}/dev/block/8:2`);
    write(`${proc}/self/mountinfo`, '29 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw\n');
    equal(await M.rootDisks(), ['sda']);
});

test('LVM on LUKS', () => {
    const part = block('pci/nvme0n1/nvme0n1p3', true);
    const luks = block('virtual/block/dm-0');
    const lvm = block('virtual/block/dm-1');
    stack(luks, part);
    stack(lvm, luks);
    equal(M.physicalDisks(lvm), ['nvme0n1']);
});

test('RAID lists every disk', () => {
    const md = block('virtual/block/md0');
    stack(md, block('pci/sda/sda1', true), block('pci/sdb/sdb1', true));
    equal(M.physicalDisks(md), ['sda', 'sdb']);
});

test('busiest disk counts', () => {
    const prev = {sda: [0, 0], sdb: [0, 0]};
    const cur = {sda: [100, 50], sdb: [0, 400]};
    almostEqual(M.diskActivity(prev, cur, 1.0), 40);
    equal(M.diskActivity({}, cur, 1.0), null);
});

test('Btrfs root', async () => {
    block('pci/nvme0n1/nvme0n1p2', true);
    mountinfo('btrfs', '/dev/nvme0n1p2');
    // the fake /sys has no /sys/dev/block entry for 0:33, as with Btrfs
    equal(M.rootMount(), {devnum: '0:33', fstype: 'btrfs', source: '/dev/nvme0n1p2'});
    equal(await M.rootDisks(), ['nvme0n1']);
});

test('ZFS root', async () => {
    block('pci/sdb/sdb1', true);
    block('pci/sdc/sdc1', true);
    mountinfo('zfs', 'rpool/ROOT/ubuntu_abc123');
    // zpool prints real /dev paths; point them at the fake devices
    const out = 'rpool\t1.8T\t1G\t1.8T\t-\t-\t0%\t0%\t1.00x\tONLINE\t-\n' +
        '\tmirror-0\t1.8T\t1G\t1.8T\t-\t-\t0%\t0%\t-\tONLINE\n' +
        '\t/dev/sdb1\t1.8T\t-\t-\t-\t-\t-\t-\t-\tONLINE\n' +
        '\t/dev/sdc1\t1.8T\t-\t-\t-\t-\t-\t-\t-\tONLINE\n';
    const calls = [];
    M.io.run = argv => {
        calls.push(argv);
        return Promise.resolve(out);
    };
    equal(await M.rootDisks(), ['sdb', 'sdc']);
    equal(calls[0], ['zpool', 'list', '-vHP', 'rpool']);
});

test('unknown root gives no disk', async () => {
    mountinfo('overlay', 'overlay');
    equal(await M.rootDisks(), []);
    equal(M.diskTicks([]), {});
});

// ------------------------------------------------------ CPU, memory ---

test('CPU idle includes iowait; memory uses MemAvailable', () => {
    write(`${proc}/stat`, 'cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3 4 5 6 7 8 9 10\n');
    equal(M.cpuTimes(), [850, 1000]);
    write(`${proc}/meminfo`,
        'MemTotal:       16000000 kB\nMemFree:  1000000 kB\nMemAvailable:   12000000 kB\n' +
        'Active(anon):     500 kB\n');
    const [pct, used, total] = M.memory();
    almostEqual(pct, 25);
    almostEqual(used, 4000000 * 1024 / 1e9);
    almostEqual(total, 16000000 * 1024 / 1e9);
});

// --------------------------------------------------------------- run ---

async function runAll() {
    let failed = 0;
    for (const {name, fn} of tests) {
        setUp();
        try {
            // eslint-disable-next-line no-await-in-loop
            await fn();
            print(`ok    ${name}`);
        } catch (e) {
            failed++;
            print(`FAIL  ${name}\n      ${e instanceof Failure ? e.message : `${e}\n${e.stack}`}`);
        } finally {
            tearDown();
        }
    }
    print(`\n${tests.length - failed} passed, ${failed} failed`);
    return failed === 0 ? 0 : 1;
}

const loop = new GLib.MainLoop(null, false);
let status = 1;
runAll().then(s => {
    status = s;
}).catch(e => printerr(e)).finally(() => loop.quit());
loop.run();
System.exit(status);
