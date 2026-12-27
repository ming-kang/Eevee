# Eevee

**English** | [简体中文](README.zh-CN.md)

Eevee is a personal agent for ongoing projects, which is built on [Pi Durable](https://github.com/earendil-works/pi).

## Getting Started

The [standalone installer](https://github.com/ming-kang/Eevee/releases/latest) includes Node.js. You don’t need npm or administrator access.

> **Coming from npm?** Stop the old Engine with `ev stop`, then run `npm uninstall -g @astralyn/eevee`. Back up your data before starting the new version. Use a fresh `EEVEE_HOME` and fresh browser site data; [early builds are incompatible](CHANGELOG.md).

**Windows x64 · PowerShell**

```powershell
iex ([Net.WebClient]::new().DownloadString('https://github.com/ming-kang/Eevee/releases/latest/download/install.ps1'))
```

**macOS or Linux (glibc) · x64 / arm64**

```sh
curl -fsSL https://github.com/ming-kang/Eevee/releases/latest/download/install.sh | sh
```

Open a new terminal and run `ev`. Before installation, you can set `EEVEE_INSTALL_DIR` to choose a dedicated installation directory or `EEVEE_NO_MODIFY_PATH=1` to manage PATH yourself.

Eevee checks for compatible releases on startup and every six hours. Only changed packages are downloaded. A running Engine keeps working until you restart it. Set `EEVEE_NO_AUTO_UPDATE=1` before starting the Engine to disable background updates.

### Common Commands

| Command | Purpose |
| --- | --- |
| `ev` or `ev start` | Start Eevee and open it in your browser |
| `ev open` | Open the web interface |
| `ev status` | Show the current status; add `--json` for JSON output |
| `ev logs -f` | Follow the logs |
| `ev restart` | Restart Eevee; add `--open` to open it in your browser |
| `ev doctor` | Diagnose local setup issues |
| `ev update` | Install an update for the next start; `ev update --check` only checks |
| `ev stop` | Stop Eevee |

### Uninstall

Run `ev stop` for each data directory. Delete the installation directory (`%LOCALAPPDATA%\Eevee` on Windows, `~/.local/share/eevee` on macOS and Linux, or your custom location) and remove its `bin` entry from PATH or your shell profile. Keep `EEVEE_HOME` (default `~/.eevee`) to preserve your data.

## Development

Requires Node.js 26 or later.

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build          # Build Eevee
npm run check          # Run checks and tests
npm run dev -- status  # Run the CLI from source
npm run dev:web        # Start the web development server
```

For debugging, run the Engine in the foreground with `ev start --foreground`. Eevee uses `~/.eevee` by default. Set `EEVEE_HOME` to use another directory.

## Documentation

- [Releases](docs/releases.md): Automatic update policy, release signing and troubleshooting
- [Design](DESIGN.md): Vision, principles, and core concepts
- [Architecture](docs/architecture.md): Project structure, dependency boundaries, and builds

## License

[MIT](LICENSE)
