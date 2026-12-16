# Eevee

**English** | [简体中文](README.zh-CN.md)

Eevee is a proactive agent. Talk through your goals with the Router while Workers handle time-consuming tasks in the background. Eevee checks in when it needs a decision from you.

Eevee is built on [Pi Durable](https://github.com/earendil-works/pi).

## Getting Started

Requires Node.js 26 or later:

```bash
npm install -g @astralyn/eevee --ignore-scripts
ev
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
| `ev update` | Update Eevee, or use `ev update --check` to check for updates |
| `ev stop` | Stop Eevee |

## Development

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build          # Build Eevee
npm run check          # Run checks and tests
npm run dev -- status  # Run the CLI from source
npm run dev:web        # Start the web development server
```

For debugging, run the Engine in the foreground with `ev start --foreground`. Eevee stores data in `~/.eevee` by default. Set `EEVEE_HOME` to use another directory.

## Documentation

- [Design](DESIGN.md): Vision, principles, and core concepts
- [Architecture](docs/architecture.md): Project structure, dependency boundaries, and builds

## License

[MIT](LICENSE)
