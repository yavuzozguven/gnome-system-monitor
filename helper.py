#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Measures system usage and writes one JSON line per second.

The first line comes at once (memory, disk usage, and GPUs whose usage can be
read directly); CPU, disk activity and the remaining GPUs first arrive 0.25
seconds later.

GPUs are found at start-up, the same way Resources does it: every
/sys/class/drm/cardN, its vendor from the PCI ID or the driver name. A GPU
that is asleep (runtime-suspended) is never touched, so it does not wake up.

The GNOME extension runs this program only while its menu is open and stops
it when the menu closes. `helper.py --gpus` only lists the GPUs and exits.

Output line:
  {"cpu": 4.8, "mem": 30.4, "mem_used_gb": 4.8, "mem_total_gb": 15.8,
   "disk_used": 12.0, "disk_busy": 0.0,
   "gpus": {"0000:00:02.0": {"label": "Intel GPU", "state": "on", "usage": 2.4},
            "0000:01:00.0": {"label": "NVIDIA GPU", "state": "off", "usage": null}}}
A missing key (or a GPU without "usage") means: not measured yet, keep the
old value.
"""
import glob
import json
import os
import re
import subprocess
import sys
import time

SYS = '/sys'    # changed only by the tests
PROC = '/proc'

FIRST_INTERVAL = 0.25  # wait before the first CPU/GPU/disk reading (s)
INTERVAL = 1.0         # later updates (s)

DRM_VALUE_RE = re.compile(r'^(drm-[\w-]+):\s+(\d+)(?:\s+ns)?$', re.M)
CLIENT_RE = re.compile(r'^drm-client-id:\s+(\d+)$', re.M)
PDEV_RE = re.compile(r'^drm-pdev:\s+(\S+)$', re.M)

# Same as Resources: these drivers are not real GPUs.
BLOCKLISTED_DRIVERS = ('simple-framebuffer', 'evdi')
LABELS = {'amd': 'AMD GPU', 'intel': 'Intel GPU', 'nvidia': 'NVIDIA GPU', 'other': 'GPU'}

# GPUs without a usage file in sysfs: busy time per client from DRM fdinfo
# (same keys as Resources), in nanoseconds.
ENGINE_KEYS = {
    'i915': ('drm-engine-render',),
    'amdgpu': ('drm-engine-gfx', 'drm-engine-compute'),
    'v3d': ('drm-engine-render',),
}
# Intel xe reports GPU cycles instead: busy = cycles / total cycles.
XE_ENGINES = ('rcs', 'ccs')


def read(path):
    with open(path) as f:
        return f.read()


# ---------------------------------------------------------------- GPUs ---

def gpu_vendor(vendor_id, driver):
    """Resources' order: AMD, then Intel, then NVIDIA; the first match wins."""
    if vendor_id == 0x1002 or driver == 'amdgpu':
        return 'amd'
    if vendor_id == 0x8086 or driver in ('i915', 'xe'):
        return 'intel'
    if vendor_id == 0x10de or driver == 'nvidia':
        return 'nvidia'
    return 'other'


def usage_source(device, driver):
    """How this GPU's usage is measured."""
    if driver == 'nvidia':
        return 'nvidia-smi'
    if os.path.exists(device + '/gpu_busy_percent'):
        return 'sysfs'
    if driver == 'xe':
        return 'xe-cycles'
    if driver in ENGINE_KEYS:
        return 'fdinfo'
    return None


def find_gpus():
    """All GPUs, the primary (boot) one first, then by PCI address.

    Each: {'id', 'label', 'vendor', 'driver', 'device', 'source'}. 'id' is the
    PCI address (or platform device name), the same as drm-pdev in fdinfo.
    """
    found = {}
    for card in glob.glob(f'{SYS}/class/drm/card[0-9]*'):
        if '-' in os.path.basename(card):  # connectors, e.g. card1-eDP-1
            continue
        device = os.path.realpath(card + '/device')
        try:
            uevent = dict(line.split('=', 1)
                          for line in read(device + '/uevent').splitlines()
                          if '=' in line)
        except OSError:
            continue
        driver = uevent.get('DRIVER', '')
        if driver in BLOCKLISTED_DRIVERS:
            continue
        try:
            vendor_id = int(uevent.get('PCI_ID', '').split(':')[0], 16)
        except ValueError:
            vendor_id = None
        try:
            boot = read(device + '/boot_vga').strip() == '1'
        except OSError:
            boot = False
        gpu_id = os.path.basename(device)
        found[gpu_id] = {
            'id': gpu_id,
            'vendor': gpu_vendor(vendor_id, driver),
            'driver': driver,
            'device': device,
            'source': usage_source(device, driver),
            'boot': boot,
        }

    gpus = sorted(found.values(), key=lambda g: (not g['boot'], g['id']))
    # "AMD GPU", or "AMD GPU 1" and "AMD GPU 2" when there are two
    for vendor in LABELS:
        same = [g for g in gpus if g['vendor'] == vendor]
        for i, g in enumerate(same, 1):
            g['label'] = LABELS[vendor] + (f' {i}' if len(same) > 1 else '')
    return gpus


def asleep(gpu):
    """True if the GPU is runtime-suspended (for example in D3cold)."""
    try:
        return read(gpu['device'] + '/power/runtime_status').strip() == 'suspended'
    except OSError:
        return False  # no runtime power management: always on


def sysfs_busy(gpu):
    """gpu_busy_percent, as Resources reads it for AMD and others."""
    try:
        return float(read(gpu['device'] + '/gpu_busy_percent').strip())
    except (OSError, ValueError):
        return None


def nvidia_usage(pci):
    """utilization.gpu from nvidia-smi (NVML, as in Resources)."""
    try:
        out = subprocess.run(
            ['nvidia-smi', '--query-gpu=utilization.gpu',
             '--format=csv,noheader,nounits', '-i', pci],
            capture_output=True, text=True, timeout=3)
        return float(out.stdout.strip().splitlines()[0])
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return None


def drm_clients(pdevs):
    """{pdev: {client id: {drm key: value}}} for the given GPUs.

    Read from /proc/*/fdinfo; reading it never wakes a GPU. A client that has
    the GPU open more than once is counted once (by drm-client-id).
    """
    clients = {p: {} for p in pdevs}
    if not clients:
        return clients
    for fd in glob.glob(f'{PROC}/[0-9]*/fdinfo/*'):
        try:
            txt = read(fd)
        except OSError:
            continue
        if 'drm-client-id' not in txt:
            continue
        pdev = PDEV_RE.search(txt)
        cid = CLIENT_RE.search(txt)
        if not pdev or not cid or pdev.group(1) not in clients:
            continue
        clients[pdev.group(1)][cid.group(1)] = {
            k: int(v) for k, v in DRM_VALUE_RE.findall(txt)}
    return clients


def engine_busy(prev, cur, dt, keys):
    """Busy time of the given engines over all clients, as a percentage.

    Summed over clients and capped at 100%. Only clients present in both
    readings are counted (Intel i915: drm-engine-render, as Resources shows).
    """
    busy = 0
    for cid, vals in cur.items():
        old = prev.get(cid)
        if old is None:
            continue
        for key in keys:
            if key in vals:
                busy += max(0, vals[key] - old.get(key, vals[key]))
    return min(100.0, busy / (dt * 1e9) * 100)


def xe_busy(prev, cur):
    """Intel xe: per client the busier of render (rcs) and compute (ccs),
    each as cycles / total cycles; summed over clients, capped at 100%."""
    total = 0.0
    for cid, vals in cur.items():
        old = prev.get(cid)
        if old is None:
            continue
        best = 0.0
        for eng in XE_ENGINES:
            c, t = f'drm-cycles-{eng}', f'drm-total-cycles-{eng}'
            if all(k in vals and k in old for k in (c, t)):
                d_total = vals[t] - old[t]
                if d_total > 0:
                    best = max(best, (vals[c] - old[c]) / d_total)
        total += max(0.0, best)
    return min(100.0, total * 100)


def gpu_instant(gpu):
    """GPU entry with the values that need no second reading."""
    entry = {'label': gpu['label']}
    if asleep(gpu):
        entry.update(state='off', usage=None)
        return entry
    entry['state'] = 'on'
    if gpu['source'] == 'nvidia-smi':
        entry['usage'] = nvidia_usage(gpu['id'])
    elif gpu['source'] == 'sysfs':
        entry['usage'] = sysfs_busy(gpu)
    elif gpu['source'] is None:
        entry['usage'] = None  # no known way to measure this GPU
    return entry


def round1(v):
    return None if v is None else round(v, 1)


# --------------------------------------------------------- CPU, memory ---

def cpu_times():
    # Same as Resources: total = all 10 fields, idle = idle + iowait.
    fields = read(f'{PROC}/stat').splitlines()[0].split()[1:11]
    vals = [int(x) for x in fields]
    idle = vals[3] + vals[4]
    return idle, sum(vals)


def memory():
    info = {}
    for line in read(f'{PROC}/meminfo').splitlines():
        key, rest = line.split(':', 1)
        info[key] = int(rest.split()[0])  # kB
    total = info['MemTotal']
    used = total - info['MemAvailable']
    # GB = 10^9 bytes, as in Resources (kB * 1024 = bytes)
    return used / total * 100, used * 1024 / 1e9, total * 1024 / 1e9


# ---------------------------------------------------------------- disk ---

def root_mount():
    """(file system type, source) of '/', from mountinfo (the last one wins)."""
    found = (None, None)
    for line in read(f'{PROC}/self/mountinfo').splitlines():
        fields = line.split()
        if len(fields) > 4 and fields[4] == '/' and ' - ' in line:
            after = line.split(' - ', 1)[1].split()
            if len(after) >= 2:
                found = (after[0], after[1])
    return found


def physical_disks(path):
    """Disks under a block device's /sys path: follows device-mapper (LUKS,
    LVM) and software RAID down to every disk, and partitions to their disk."""
    below = sorted(glob.glob(path + '/slaves/*'))
    if below:
        disks = []
        for b in below:
            disks += [d for d in physical_disks(os.path.realpath(b)) if d not in disks]
        return disks
    if os.path.exists(path + '/partition'):
        path = os.path.dirname(path)
    return [os.path.basename(path)]


def block_path(dev_name):
    """/sys path of a block device such as sda2, dm-0 or nvme0n1p2."""
    path = os.path.realpath(f'{SYS}/class/block/{dev_name}')
    return path if os.path.exists(path) else None


def zfs_devices(pool):
    """Block devices of a ZFS pool, from `zpool list -vHP` (if installed)."""
    try:
        out = subprocess.run(['zpool', 'list', '-vHP', pool],
                             capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    devs = []
    for line in out.splitlines():
        fields = line.split()  # device lines are indented with a tab
        name = fields[0] if fields else ''
        if name.startswith('/dev/'):
            devs.append(os.path.basename(os.path.realpath(name)))
    return devs


def root_disks():
    """Names of the disks holding the root file system (for example ['sda']).

    Works for plain partitions (SATA, NVMe, eMMC, virtual disks), LUKS, LVM,
    software RAID, Btrfs and ZFS. Empty if the disk cannot be found.
    """
    st = os.stat('/')
    path = os.path.realpath(f'{SYS}/dev/block/{os.major(st.st_dev)}:{os.minor(st.st_dev)}')
    if os.path.exists(path):
        return physical_disks(path)
    # Btrfs, ZFS and others give '/' a device number that is not a disk
    fstype, src = root_mount()
    if fstype == 'zfs' and src:
        names = zfs_devices(src.split('/')[0])
    elif src and src.startswith('/dev/'):
        names = [os.path.basename(os.path.realpath(src))]
    else:
        names = []
    disks = []
    for name in names:
        path = block_path(name)
        if path:
            disks += [d for d in physical_disks(path) if d not in disks]
    return disks


def disk_ticks(disks):
    """{disk: (read ms, write ms)} - same source as Resources' "Drive Activity"."""
    ticks = {}
    for disk in disks:
        try:
            parts = read(f'{SYS}/block/{disk}/stat').split()
            ticks[disk] = (int(parts[3]), int(parts[7]))  # read_ticks, write_ticks
        except (OSError, IndexError, ValueError):
            pass
    return ticks


def disk_activity(prev, cur, dt):
    """Busy ratio max(read, write), 0-100% (same as Resources). With more
    than one disk under '/', the busiest one counts."""
    common = [d for d in cur if d in prev]
    if not common or dt <= 0:
        return None
    busiest = 0.0
    for d in common:
        read_ratio = (cur[d][0] - prev[d][0]) / (dt * 1000)
        write_ratio = (cur[d][1] - prev[d][1]) / (dt * 1000)
        busiest = max(busiest, read_ratio, write_ratio)
    return min(1.0, busiest) * 100


def disk_used():
    s = os.statvfs('/')
    used = s.f_blocks - s.f_bfree
    return used / (used + s.f_bavail) * 100


# ---------------------------------------------------------------- main ---

def emit(data):
    print(json.dumps(data), flush=True)


def instant(gpus):
    """Values that need no second reading: sent right away."""
    mem_pct, mem_used, mem_total = memory()
    return {
        'mem': round(mem_pct, 1),
        'mem_used_gb': round(mem_used, 1),
        'mem_total_gb': round(mem_total, 1),
        'disk_used': round(disk_used(), 1),
        'gpus': {g['id']: gpu_instant(g) for g in gpus},
    }


def main():
    gpus = find_gpus()
    if '--gpus' in sys.argv[1:]:
        emit([{'id': g['id'], 'label': g['label']} for g in gpus])
        return

    by_fdinfo = [g for g in gpus if g['source'] in ('fdinfo', 'xe-cycles')]
    disks = root_disks()
    parent = os.getppid()

    prev_cpu = cpu_times()
    prev_io = disk_ticks(disks)
    prev_drm = drm_clients(g['id'] for g in by_fdinfo)
    prev_t = time.monotonic()

    # Memory, disk usage and directly readable GPUs are shown without
    # waiting; a short first interval is enough for the rest.
    emit(instant(gpus))
    time.sleep(FIRST_INTERVAL)

    while True:
        if os.getppid() != parent:  # quit if the extension is gone
            return
        now = time.monotonic()
        dt = now - prev_t

        idle, total = cpu_times()
        d_total = total - prev_cpu[1]
        cpu = 100 * (1 - (idle - prev_cpu[0]) / d_total) if d_total > 0 else 0.0
        prev_cpu = (idle, total)

        io = disk_ticks(disks)
        busy = disk_activity(prev_io, io, dt)
        prev_io = io

        drm = drm_clients(g['id'] for g in by_fdinfo)

        data = instant(gpus)
        for g in by_fdinfo:
            entry = data['gpus'][g['id']]
            if entry['state'] != 'on':
                continue
            prev, cur = prev_drm[g['id']], drm[g['id']]
            if g['source'] == 'xe-cycles':
                entry['usage'] = xe_busy(prev, cur)
            else:
                entry['usage'] = engine_busy(prev, cur, dt, ENGINE_KEYS[g['driver']])
        for entry in data['gpus'].values():
            if 'usage' in entry:
                entry['usage'] = round1(entry['usage'])
        prev_drm = drm
        prev_t = now

        data.update({
            'cpu': round(cpu, 1),
            'disk_busy': round1(busy),
        })
        emit(data)
        time.sleep(INTERVAL)


if __name__ == '__main__':
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        sys.exit(0)
