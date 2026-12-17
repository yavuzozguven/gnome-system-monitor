#!/usr/bin/env python3
"""Measures system usage and writes one JSON line per second.

The first line comes at once (memory, disk usage, NVIDIA); CPU, Intel GPU
and disk activity first arrive 0.25 seconds later.

The GNOME extension runs this program only while its menu is open and stops
it when the menu closes. If the NVIDIA card is asleep it is never touched.
"""
import glob
import json
import os
import re
import subprocess
import sys
import time

FIRST_INTERVAL = 0.25  # wait before the first CPU/GPU/disk reading (s)
INTERVAL = 1.0         # later updates (s)
ENGINE_RE = re.compile(r'^drm-engine-([\w-]+):\s+(\d+)\s+ns$', re.M)
CLIENT_RE = re.compile(r'^drm-client-id:\s+(\d+)$', re.M)
PDEV_RE = re.compile(r'^drm-pdev:\s+(\S+)$', re.M)


def read(path):
    with open(path) as f:
        return f.read()


def gpu_devices():
    """{'intel': pci, 'nvidia': pci} - which card is at which PCI address."""
    found = {}
    for card in glob.glob('/sys/class/drm/card[0-9]*'):
        if '-' in os.path.basename(card):
            continue
        try:
            driver = os.path.basename(os.path.realpath(card + '/device/driver'))
            pci = os.path.basename(os.path.realpath(card + '/device'))
        except OSError:
            continue
        if driver in ('i915', 'xe'):
            found['intel'] = pci
        elif driver == 'nvidia':
            found['nvidia'] = pci
    return found


def cpu_times():
    # Same as Resources: total = all 10 fields, idle = idle + iowait.
    fields = read('/proc/stat').splitlines()[0].split()[1:11]
    vals = [int(x) for x in fields]
    idle = vals[3] + vals[4]
    return idle, sum(vals)


def memory():
    info = {}
    for line in read('/proc/meminfo').splitlines():
        key, rest = line.split(':', 1)
        info[key] = int(rest.split()[0])  # kB
    total = info['MemTotal']
    used = total - info['MemAvailable']
    # GB = 10^9 bytes, as in Resources (kB * 1024 = bytes)
    return used / total * 100, used * 1024 / 1e9, total * 1024 / 1e9


def root_disk():
    """Name of the disk holding the root file system (for example sda)."""
    st = os.stat('/')
    dev = f'{os.major(st.st_dev)}:{os.minor(st.st_dev)}'
    path = os.path.realpath(f'/sys/dev/block/{dev}')
    if os.path.exists(path + '/partition'):
        path = os.path.dirname(path)
    return os.path.basename(path)


def disk_ticks(disk):
    """(read ms, write ms) - same source as Resources' "Drive Activity"."""
    try:
        parts = read(f'/sys/block/{disk}/stat').split()
        return int(parts[3]), int(parts[7])  # read_ticks, write_ticks
    except (OSError, IndexError, ValueError):
        return None


def disk_activity(prev, cur, dt):
    """Busy ratio max(read, write), 0-100% (same as Resources)."""
    if prev is None or cur is None or dt <= 0:
        return None
    read_ratio = (cur[0] - prev[0]) / (dt * 1000)
    write_ratio = (cur[1] - prev[1]) / (dt * 1000)
    return min(1.0, max(0.0, read_ratio, write_ratio)) * 100


def disk_used():
    s = os.statvfs('/')
    used = s.f_blocks - s.f_bfree
    return used / (used + s.f_bavail) * 100


def drm_engine_ns(pci):
    """Busy time per engine (ns) for every client using this card."""
    clients = {}
    for fd in glob.glob('/proc/[0-9]*/fdinfo/*'):
        try:
            txt = read(fd)
        except OSError:
            continue
        if 'drm-client-id' not in txt:
            continue
        pdev = PDEV_RE.search(txt)
        cid = CLIENT_RE.search(txt)
        if not pdev or not cid or pdev.group(1) != pci:
            continue
        clients[cid.group(1)] = {e: int(v) for e, v in ENGINE_RE.findall(txt)}
    return clients


def gpu_busy(prev, cur, dt):
    """Render engine usage in percent, measured the same way as Resources.

    The render time of all clients is summed and capped at 100%. Only clients
    present in both readings are counted.
    """
    busy = 0
    for cid, engines in cur.items():
        old = prev.get(cid)
        if old is None or 'render' not in engines:
            continue
        busy += max(0, engines['render'] - old.get('render', engines['render']))
    return min(100.0, busy / (dt * 1e9) * 100)


def nvidia(pci):
    """(state, percent). nvidia-smi is not run while the card is asleep."""
    try:
        status = read(f'/sys/bus/pci/devices/{pci}/power/runtime_status').strip()
    except OSError:
        status = 'unknown'
    if status == 'suspended':
        return 'off', None
    try:
        out = subprocess.run(
            ['nvidia-smi', '--query-gpu=utilization.gpu',
             '--format=csv,noheader,nounits', '-i', pci],
            capture_output=True, text=True, timeout=3)
        return 'on', float(out.stdout.strip().splitlines()[0])
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return 'on', None


def emit(data):
    print(json.dumps(data), flush=True)


def instant(gpus):
    """Values that need no second reading: sent right away."""
    mem_pct, mem_used, mem_total = memory()
    dgpu_state, dgpu = nvidia(gpus['nvidia']) if 'nvidia' in gpus else ('none', None)
    return {
        'mem': round(mem_pct, 1),
        'mem_used_gb': round(mem_used, 1),
        'mem_total_gb': round(mem_total, 1),
        'dgpu': dgpu,
        'dgpu_state': dgpu_state,
        'disk_used': round(disk_used(), 1),
    }


def main():
    gpus = gpu_devices()
    disk = root_disk()
    parent = os.getppid()

    prev_cpu = cpu_times()
    prev_io = disk_ticks(disk)
    prev_gpu = drm_engine_ns(gpus['intel']) if 'intel' in gpus else {}
    prev_t = time.monotonic()

    # Show memory, disk usage and NVIDIA state without waiting; a short first
    # interval is enough for CPU, Intel GPU and disk activity.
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

        io = disk_ticks(disk)
        busy = disk_activity(prev_io, io, dt)
        prev_io = io

        igpu = None
        if 'intel' in gpus:
            cur = drm_engine_ns(gpus['intel'])
            igpu = gpu_busy(prev_gpu, cur, dt)
            prev_gpu = cur

        prev_t = now

        data = instant(gpus)
        data.update({
            'cpu': round(cpu, 1),
            'igpu': None if igpu is None else round(igpu, 1),
            'disk_busy': None if busy is None else round(busy, 1),
        })
        emit(data)
        time.sleep(INTERVAL)


if __name__ == '__main__':
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        sys.exit(0)
