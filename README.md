# System Monitor

A GNOME Shell extension (GNOME 50). Click the top bar icon to see CPU, GPU,
memory, disk usage and disk activity as rings that change colour with the
percentage.

Measurements run only while the menu is open. The numbers are calculated the
same way as in Resources (net.nokyan.Resources).

## Works with any hardware

The rings follow the computer they run on:

| Ring | How it is measured |
|---|---|
| CPU | `/proc/stat`; idle = idle + iowait |
| GPU (one ring per card) | Found in `/sys/class/drm/cardN`, vendor from the PCI ID or driver. NVIDIA: `nvidia-smi`. AMD and others: `gpu_busy_percent`. Intel i915: render time in DRM fdinfo. Intel xe: render/compute cycles in DRM fdinfo. A sleeping card is never touched, so it does not wake up. A card that cannot be measured (for example nouveau) shows "No data". |
| Memory | `/proc/meminfo`: MemTotal − MemAvailable |
| Disk usage | Root file system (`statvfs`), the same as `df` |
| Disk activity | The disk under `/`, found through partitions, LUKS, LVM, RAID, Btrfs and ZFS. With several disks the busiest one counts. |

Rings are in rows of three; a shorter last row is centred. "Open …" opens
Resources, Mission Center or GNOME System Monitor, whichever is installed, and
is hidden if none is. If `python3` is missing, the menu says so.

## Turning it off and on

Click **Quit** in the menu to turn the extension off. It stays off after
logging out. To turn it back on:

```bash
gnome-extensions enable system-monitor@local
```

## Files

| File | Purpose |
|---|---|
| `extension.js` | Top bar icon and menu |
| `ring.js` | Ring drawing and percentage colour |
| `helper.py` | Measurements; writes one JSON line per second while the menu is open |
| `preview.js` | PNG preview of the menu |
| `tests/test_helper.py` | Tests for `helper.py` on fake hardware (AMD, Intel xe, RAID, ZFS, …) |
| `metadata.json` | Extension name, version and GNOME version |

## After a change

- `helper.py`: close and reopen the menu.
- `extension.js`, `ring.js`: log out and back in (Wayland).

Checks:

```bash
python3 -I helper.py                      # stop with Ctrl+C
python3 -I helper.py --gpus               # GPUs found on this computer
python3 -m unittest discover -s tests     # tests on fake hardware
gjs -m preview.js preview.png             # preview image
gjs -m preview.js amd.png 2 amd           # preview for other hardware (amd, three-gpus)
gnome-extensions info system-monitor@local
journalctl --user -b -o cat | grep -i -A5 system-monitor
```

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
