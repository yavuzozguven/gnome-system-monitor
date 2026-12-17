# SPDX-License-Identifier: GPL-2.0-or-later
"""Tests for helper.py on hardware this computer does not have.

Fake /sys and /proc trees stand in for AMD, Intel xe, NVIDIA (sleeping),
nouveau and other GPUs, and for disks under LUKS, LVM, RAID, Btrfs and ZFS.

Run: python3 -m unittest discover -s tests
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import helper as h  # noqa: E402


def write(path, text=''):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)


class FakeTree(unittest.TestCase):
    """Each test gets empty fake /sys and /proc folders."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        self.sys = os.path.join(self.root, 'sys')
        self.proc = os.path.join(self.root, 'proc')
        os.makedirs(self.sys)
        os.makedirs(self.proc)
        patcher = mock.patch.multiple(h, SYS=self.sys, PROC=self.proc)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._tmp.cleanup)

    def add_gpu(self, card, slot, driver, pci_id, boot=False, busy=None,
                runtime='active'):
        """A GPU at /sys/devices/.../<slot>, linked from /sys/class/drm/<card>."""
        dev = os.path.join(self.sys, 'devices/pci0000:00', slot)
        uevent = f'DRIVER={driver}\nPCI_CLASS=30000\n'
        if pci_id:
            uevent += f'PCI_ID={pci_id}\nPCI_SLOT_NAME={slot}\n'
        write(f'{dev}/uevent', uevent)
        write(f'{dev}/boot_vga', '1\n' if boot else '0\n')
        if runtime:
            write(f'{dev}/power/runtime_status', runtime + '\n')
        if busy is not None:
            write(f'{dev}/gpu_busy_percent', f'{busy}\n')
        card_dir = os.path.join(self.sys, 'class/drm', card)
        os.makedirs(card_dir)
        os.symlink(dev, os.path.join(card_dir, 'device'))
        # a display connector next to it, which is not a GPU
        os.makedirs(os.path.join(self.sys, 'class/drm', f'{card}-DP-1'))
        return dev

    def add_fdinfo(self, pid, fd, pdev, client, values, driver='xe'):
        lines = [f'drm-driver:\t{driver}', f'drm-pdev:\t{pdev}',
                 f'drm-client-id:\t{client}']
        lines += [f'{k}:\t{v}' for k, v in values.items()]
        write(os.path.join(self.proc, str(pid), 'fdinfo', str(fd)), '\n'.join(lines) + '\n')


class GpuDetection(FakeTree):
    def setUp(self):
        super().setUp()
        self.add_gpu('card0', '0000:01:00.0', 'nvidia', '10DE:2D59', runtime='suspended')
        self.add_gpu('card1', '0000:00:02.0', 'xe', '8086:56A0', boot=True)
        self.add_gpu('card2', '0000:03:00.0', 'amdgpu', '1002:73BF', busy=42)
        self.amd2 = self.add_gpu('card3', '0000:04:00.0', 'amdgpu', '1002:744C',
                                 busy=77, runtime='suspended')
        self.add_gpu('card4', '0000:05:00.0', 'simple-framebuffer', None)

    def test_order_labels_and_sources(self):
        gpus = h.find_gpus()
        self.assertEqual(
            [(g['id'], g['label'], g['source']) for g in gpus],
            [('0000:00:02.0', 'Intel GPU', 'xe-cycles'),   # boot GPU first
             ('0000:01:00.0', 'NVIDIA GPU', 'nvidia-smi'),
             ('0000:03:00.0', 'AMD GPU 1', 'sysfs'),
             ('0000:04:00.0', 'AMD GPU 2', 'sysfs')])     # simple-framebuffer skipped

    def test_sleeping_gpus_are_not_touched(self):
        gpus = {g['id']: g for g in h.find_gpus()}
        real_read = h.read
        opened = []

        def spy(path):
            opened.append(path)
            return real_read(path)

        with mock.patch.object(h, 'read', spy), \
                mock.patch.object(h, 'nvidia_usage', side_effect=AssertionError('woke NVIDIA')):
            self.assertEqual(h.gpu_instant(gpus['0000:01:00.0']),
                             {'label': 'NVIDIA GPU', 'state': 'off', 'usage': None})
            self.assertEqual(h.gpu_instant(gpus['0000:04:00.0']),
                             {'label': 'AMD GPU 2', 'state': 'off', 'usage': None})
        self.assertNotIn(self.amd2 + '/gpu_busy_percent', opened)

    def test_awake_gpus(self):
        gpus = {g['id']: g for g in h.find_gpus()}
        self.assertEqual(h.gpu_instant(gpus['0000:03:00.0'])['usage'], 42.0)
        # xe needs two readings: no usage in the first line
        self.assertEqual(h.gpu_instant(gpus['0000:00:02.0']),
                         {'label': 'Intel GPU', 'state': 'on'})


class OtherGpus(FakeTree):
    def test_nouveau_and_unknown_gpus_show_no_data(self):
        self.add_gpu('card0', '0000:01:00.0', 'nouveau', '10DE:1C8D')
        self.add_gpu('card1', '0000:00:01.0', 'virtio-pci', '1AF4:1050', boot=True)
        gpus = h.find_gpus()
        self.assertEqual([(g['label'], g['source']) for g in gpus],
                         [('GPU', None), ('NVIDIA GPU', None)])
        self.assertEqual(h.gpu_instant(gpus[1]),
                         {'label': 'NVIDIA GPU', 'state': 'on', 'usage': None})

    def test_no_runtime_pm_means_awake(self):
        self.add_gpu('card0', '0000:03:00.0', 'amdgpu', '1002:1638', busy=5, runtime=None)
        self.assertEqual(h.gpu_instant(h.find_gpus()[0])['state'], 'on')

    def test_no_gpus(self):
        self.assertEqual(h.find_gpus(), [])


class FdinfoUsage(FakeTree):
    def test_xe_cycles(self):
        pdev = '0000:00:02.0'
        self.add_fdinfo(100, 5, pdev, 7, {'drm-cycles-rcs': 1000, 'drm-total-cycles-rcs': 10000,
                                          'drm-cycles-ccs': 0, 'drm-total-cycles-ccs': 10000})
        self.add_fdinfo(200, 3, pdev, 8, {'drm-cycles-rcs': 100, 'drm-total-cycles-rcs': 10000})
        self.add_fdinfo(300, 4, '0000:03:00.0', 9, {'drm-cycles-rcs': 5})  # other GPU
        prev = h.drm_clients([pdev])[pdev]
        # client 7: render 500/1000 = 50%, compute 100/1000 = 10% -> 50%
        self.add_fdinfo(100, 5, pdev, 7, {'drm-cycles-rcs': 1500, 'drm-total-cycles-rcs': 11000,
                                          'drm-cycles-ccs': 100, 'drm-total-cycles-ccs': 11000})
        # client 8: 100/1000 = 10%; open twice, counted once
        self.add_fdinfo(200, 3, pdev, 8, {'drm-cycles-rcs': 200, 'drm-total-cycles-rcs': 11000})
        self.add_fdinfo(200, 6, pdev, 8, {'drm-cycles-rcs': 200, 'drm-total-cycles-rcs': 11000})
        cur = h.drm_clients([pdev])[pdev]
        self.assertEqual(sorted(cur), ['7', '8'])
        self.assertAlmostEqual(h.xe_busy(prev, cur), 60.0)

    def test_i915_render_time(self):
        pdev = '0000:00:02.0'
        prev = {'1': {'drm-engine-render': 0}, '2': {'drm-engine-render': 10}}
        cur = {'1': {'drm-engine-render': 250_000_000},   # 0.25 s busy
               '2': {'drm-engine-render': 10},
               '3': {'drm-engine-render': 900_000_000}}   # new client: not counted
        self.assertAlmostEqual(h.engine_busy(prev, cur, 1.0, h.ENGINE_KEYS['i915']), 25.0)
        self.add_fdinfo(1, 1, pdev, 4, {'drm-engine-render': '123 ns'}, driver='i915')
        self.assertEqual(h.drm_clients([pdev])[pdev], {'4': {'drm-client-id': 4,
                                                             'drm-engine-render': 123}})

    def test_amdgpu_without_busy_file_sums_gfx_and_compute(self):
        self.add_gpu('card0', '0000:03:00.0', 'amdgpu', '1002:73BF')
        self.assertEqual(h.find_gpus()[0]['source'], 'fdinfo')
        prev = {'1': {'drm-engine-gfx': 0, 'drm-engine-compute': 0}}
        cur = {'1': {'drm-engine-gfx': 300_000_000, 'drm-engine-compute': 200_000_000}}
        self.assertAlmostEqual(h.engine_busy(prev, cur, 1.0, h.ENGINE_KEYS['amdgpu']), 50.0)

    def test_capped_at_100(self):
        prev = {'1': {'drm-engine-render': 0}, '2': {'drm-engine-render': 0}}
        cur = {'1': {'drm-engine-render': 900_000_000}, '2': {'drm-engine-render': 900_000_000}}
        self.assertEqual(h.engine_busy(prev, cur, 1.0, ('drm-engine-render',)), 100.0)


class Disks(FakeTree):
    def block(self, rel, partition=False):
        """A block device under /sys/devices, with its /sys/class/block link."""
        path = os.path.join(self.sys, 'devices', rel)
        os.makedirs(path, exist_ok=True)
        if partition:
            write(path + '/partition', '1\n')
        os.makedirs(os.path.join(self.sys, 'class/block'), exist_ok=True)
        link = os.path.join(self.sys, 'class/block', os.path.basename(rel))
        if not os.path.lexists(link):
            os.symlink(path, link)
        return path

    def stack(self, upper, *lower):
        for low in lower:
            os.makedirs(upper + '/slaves', exist_ok=True)
            os.symlink(low, os.path.join(upper, 'slaves', os.path.basename(low)))

    def test_plain_partitions(self):
        for rel, disk in [('pci/nvme0n1/nvme0n1p2', 'nvme0n1'),
                          ('pci/mmcblk0/mmcblk0p2', 'mmcblk0'),
                          ('pci/vda/vda1', 'vda')]:
            self.assertEqual(h.physical_disks(self.block(rel, partition=True)), [disk])
        self.assertEqual(h.physical_disks(self.block('pci/sdx')), ['sdx'])  # whole disk

    def test_lvm_on_luks(self):
        part = self.block('pci/nvme0n1/nvme0n1p3', partition=True)
        luks = self.block('virtual/block/dm-0')
        lvm = self.block('virtual/block/dm-1')
        self.stack(luks, part)
        self.stack(lvm, luks)
        self.assertEqual(h.physical_disks(lvm), ['nvme0n1'])

    def test_raid_lists_every_disk(self):
        md = self.block('virtual/block/md0')
        self.stack(md, self.block('pci/sda/sda1', partition=True),
                   self.block('pci/sdb/sdb1', partition=True))
        self.assertEqual(h.physical_disks(md), ['sda', 'sdb'])

    def test_busiest_disk_counts(self):
        prev = {'sda': (0, 0), 'sdb': (0, 0)}
        cur = {'sda': (100, 50), 'sdb': (0, 400)}
        self.assertAlmostEqual(h.disk_activity(prev, cur, 1.0), 40.0)
        self.assertIsNone(h.disk_activity({}, cur, 1.0))

    def mountinfo(self, fstype, source):
        write(os.path.join(self.proc, 'self/mountinfo'),
              '25 1 0:29 / /run rw - tmpfs tmpfs rw\n'
              f'42 1 0:33 /@ / rw,relatime shared:1 - {fstype} {source} rw\n'
              '43 42 0:34 / /home rw - ext4 /dev/sdz1 rw\n')

    def test_btrfs_root(self):
        self.block('pci/nvme0n1/nvme0n1p2', partition=True)
        self.mountinfo('btrfs', '/dev/nvme0n1p2')
        # the fake /sys has no /sys/dev/block entry for '/', as with Btrfs
        self.assertEqual(h.root_mount(), ('btrfs', '/dev/nvme0n1p2'))
        self.assertEqual(h.root_disks(), ['nvme0n1'])

    def test_zfs_root(self):
        self.block('pci/sdb/sdb1', partition=True)
        self.block('pci/sdc/sdc1', partition=True)
        self.mountinfo('zfs', 'rpool/ROOT/ubuntu_abc123')
        out = ('rpool\t1.8T\t1G\t1.8T\t-\t-\t0%\t0%\t1.00x\tONLINE\t-\n'
               '\tmirror-0\t1.8T\t1G\t1.8T\t-\t-\t0%\t0%\t-\tONLINE\n'
               '\t/dev/sdb1\t1.8T\t-\t-\t-\t-\t-\t-\t-\tONLINE\n'
               '\t/dev/sdc1\t1.8T\t-\t-\t-\t-\t-\t-\t-\tONLINE\n')
        with mock.patch.object(h.subprocess, 'run',
                               return_value=mock.Mock(stdout=out)) as run:
            self.assertEqual(h.root_disks(), ['sdb', 'sdc'])
        self.assertEqual(run.call_args[0][0], ['zpool', 'list', '-vHP', 'rpool'])

    def test_unknown_root_gives_no_disk(self):
        self.mountinfo('overlay', 'overlay')
        self.assertEqual(h.root_disks(), [])
        self.assertEqual(h.disk_ticks([]), {})


if __name__ == '__main__':
    unittest.main()
