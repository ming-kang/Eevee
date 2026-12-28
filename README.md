# Eevee

**English** | [简体中文](README.zh-CN.md)

Eevee is a personal agent for ongoing projects, which is built on [Pi Durable](https://github.com/earendil-works/pi).

## Getting Started

**Windows**

```powershell
iex ([Net.WebClient]::new().DownloadString('https://github.com/ming-kang/Eevee/releases/latest/download/install.ps1'))
```

**macOS / Linux**

```sh
curl -fsSL https://github.com/ming-kang/Eevee/releases/latest/download/install.sh | sh
```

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

## License

[MIT](LICENSE)
