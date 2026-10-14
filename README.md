# HashcatWeb

Minimal LAN web UI to run [hashcat](https://github.com/hashcat/hashcat) on this
box's GPUs (built and tested on an RTX 5080 + RTX 2080).

![HashcatWeb cracking three NTLM hashes against rockyou.txt — all recovered](docs/screenshot.png)

*A sample NTLM run (mode 1000, dictionary attack with `rockyou.txt`): three
hashes submitted, all three passwords recovered.*

> ⚠️ **Security:** there is **no authentication**. The server binds to all
> interfaces and anyone who can reach the port can submit jobs, upload hashes,
> and read recovered passwords. Run it **only on a trusted LAN** (or behind a
> reverse proxy / firewall you control). This is an offensive password-cracking
> tool — use it only against hashes you are authorized to test.

## Setup

hashcat itself is **not** included in this repo. Clone and build it, then point
HashcatWeb at the binary:

```bash
git clone https://github.com/hashcat/hashcat
cd hashcat && make -j && cd ..
# the binary is ./hashcat/hashcat by default; override with HASHCAT_BIN
```

Requires Node (no npm dependencies).

## Run

    ./run.sh            # http://<this-host>:8899  (PORT=8899 default)

Useful env overrides (see `app/config.js`):

| Var | Purpose |
|---|---|
| `PORT` / `HOST` | listen address (default `0.0.0.0:8899`) |
| `HASHCAT_BIN` | path to the hashcat binary (default `./hashcat/hashcat`) |
| `HASHCAT_LD_LIBRARY_PATH` | extra `LD_LIBRARY_PATH` for the hashcat process (see GPU note) |
| `HASHCAT_MODE_DEVICE_OVERRIDES` | JSON map of `{ "<mode>": "<device list>" }` to pin devices per mode |

## Wordlists & rules

HashcatWeb lists whatever files you drop into `data/wordlists/` and `data/rules/`
— no restart needed, just reload the page (both lists are read live from disk on
each load).

**Wordlists** — plain-text files, one candidate password per line. Drop them in
`data/wordlists/` and each appears in the **Wordlist** dropdown; `rockyou.txt` is
auto-selected if present. Symlinks work, so a large list can live elsewhere:

```bash
cp /path/to/rockyou.txt data/wordlists/
ln -s /mnt/big/weakpass_4.txt data/wordlists/      # symlink instead of copying
```

**Rules** — hashcat `.rule` files, applied with the Dictionary attack to mutate
each word. Drop them in `data/rules/` and each appears in the **Rules** dropdown
with its rule count; "— none —" runs the wordlist unmodified:

```bash
cp hashcat/rules/best64.rule data/rules/           # hashcat ships many under rules/
```

Where to get them: `rockyou.txt` comes with Kali and
[SecLists](https://github.com/danielmiessler/SecLists); rule files ship inside
the hashcat repo under `rules/`. The `data/wordlists/` and `data/rules/` folders
are gitignored, so your lists stay local and never get committed.

## How it works

- Pure Node (no npm deps). `app/server.js` = HTTP API + Server-Sent Events.
- Each job spawns the `hashcat` binary with `--status-json`; per-device speed,
  progress and recovered counts stream live to the browser.
- One job runs at a time (each wants the whole GPU); others queue.

## Critical GPU note

The RTX 5080 (Blackwell, sm_120) needs a modern nvrtc. `app/config.js` injects a
CUDA 12.9 `LD_LIBRARY_PATH` (on the author's box, the `cryptocuda` conda env).
Without it, the 5080 fails kernel compilation. Set `HASHCAT_LD_LIBRARY_PATH` to
wherever your modern CUDA libs live, or edit `ldLibraryPath` in `app/config.js`.

## Layout

    app/server.js       HTTP + SSE server
    app/jobs.js         queue + hashcat subprocess manager
    app/config.js       paths, port, LD_LIBRARY_PATH
    app/modes.json      complete hash-mode list w/ example hash per mode
    app/public/         single-page UI
    scripts/gen-modes.sh  regenerate modes.json after a hashcat upgrade
    docs/screenshot.png   the screenshot shown above
    data/wordlists/     drop wordlists here (rockyou etc.) — gitignored
    data/rules/         drop rule files here — gitignored
    data/uploads/       uploaded hash files — gitignored
    data/jobs/<id>/     per-job hash file, potfile, cracked.txt, log — gitignored

`hashcat/` (your local clone) and everything under `data/` are gitignored; the
data folders ship empty so the app has somewhere to write.
