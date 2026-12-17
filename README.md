# System Monitor

A GNOME Shell extension (GNOME 50). Click the top bar icon to see CPU,
Intel GPU, NVIDIA GPU, memory, disk usage and disk activity as rings that
change colour with the percentage.

Measurements run only while the menu is open. If the NVIDIA card is asleep it
is never touched, so it does not wake up. The numbers are calculated the same
way as in Resources (net.nokyan.Resources).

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
| `metadata.json` | Extension name, version and GNOME version |

## After a change

- `helper.py`: close and reopen the menu.
- `extension.js`, `ring.js`: log out and back in (Wayland).

Checks:

```bash
python3 -I helper.py                      # stop with Ctrl+C
gjs -m preview.js preview.png             # preview image
gnome-extensions info system-monitor@local
journalctl --user -b -o cat | grep -i -A5 system-monitor
```
