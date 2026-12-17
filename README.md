# System Monitor

A GNOME Shell extension (GNOME 50). Click the top bar icon to see CPU, GPU,
memory, disk usage and disk activity as rings that change colour with the
percentage.

Measurements run only while the menu is open. The numbers are calculated the
same way as in Resources (net.nokyan.Resources).

## Install

Needs GNOME 50 (for example Ubuntu 26.04) and `python3`.

### With apt (Debian, Ubuntu)

Download the package from the
[latest release](https://github.com/yavuzozguven/gnome-system-monitor/releases/latest)
and install it:

```bash
wget https://github.com/yavuzozguven/gnome-system-monitor/releases/download/v1.0/gnome-shell-extension-gnome-system-monitor_1.0_all.deb
```

```bash
sudo apt install ./gnome-shell-extension-gnome-system-monitor_1.0_all.deb
```

Log out and back in, then turn the extension on:

```bash
gnome-extensions enable gnome-system-monitor@yavuzozguven.github.io
```

To remove it: `sudo apt remove gnome-shell-extension-gnome-system-monitor`

### From source

```bash
git clone https://github.com/yavuzozguven/gnome-system-monitor.git ~/.local/share/gnome-shell/extensions/gnome-system-monitor@yavuzozguven.github.io
```

Log out and back in, then turn it on with the same `gnome-extensions enable`
command as above.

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
gnome-extensions enable gnome-system-monitor@yavuzozguven.github.io
```

## Files

| File | Purpose |
|---|---|
| `extension.js` | Top bar icon and menu |
| `ring.js` | Ring drawing and percentage colour |
| `helper.py` | Measurements; writes one JSON line per second while the menu is open |
| `preview.js` | PNG preview of the menu |
| `packaging/build-deb.sh` | Builds the `.deb` package into `dist/` |
| `tests/test_helper.py` | Tests for `helper.py` on fake hardware (AMD, Intel xe, RAID, ZFS, …) |
| `metadata.json` | Extension name, version and GNOME version |

## After a change

- `helper.py`: close and reopen the menu.
- `extension.js`, `ring.js`: log out and back in (Wayland).
- New release: raise `version` and `version-name` in `metadata.json`, then
  run `packaging/build-deb.sh`.

Checks:

```bash
python3 -I helper.py                      # stop with Ctrl+C
python3 -I helper.py --gpus               # GPUs found on this computer
python3 -m unittest discover -s tests     # tests on fake hardware
gjs -m preview.js preview.png             # preview image
gjs -m preview.js amd.png 2 amd           # preview for other hardware (amd, three-gpus)
gnome-extensions info gnome-system-monitor@yavuzozguven.github.io
journalctl --user -b -o cat | grep -i -A5 system-monitor
```

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
