# Eevee

**English** | [简体中文](README.zh-CN.md)

A proactive agent that delegates long-running work to background Workers you can watch and steer, and only interrupts you when it matters.

You talk to a single Router, which shapes work into Tickets (with Markdown specifications and structured TODO checklists) and delegates each Ticket to a dedicated Worker running in parallel in the background. You can open any Worker at any time to read its full transcript and task logs, send it guidance, or stop it. Eevee is built on [Pi Durable](https://github.com/earendil-works/pi).

> **Status:** early development (v0.0.1). The local Engine, CLI, and Web UI work end to end, but APIs and data formats may change.

## Features

- **Router, Tickets, and Workers**: a read-only Router co-creates Tickets and coordinates work while dedicated Workers run in parallel in the background, each bound to its Ticket.
- **Observable and steerable**: draft or edit Tickets, and inspect, guide, or stop any Worker or background task in real time.
- **Long-term memory**: a silent Dreamer organizes Router conversations into a binary forest that can be expanded one level at a time.
- **Projects**: each project can bind multiple working directories and has its own memory and durable session store.
- **Models and MCP**: configure named model profiles (`Quick`, `Balanced`, `Precise`), providers, models, MCP servers, and skills from the Web UI.
- **Local Engine**: one background process serving the same-origin Web UI on `127.0.0.1`, with no sign-in required.

## Getting Started

Requires Node.js 26 or later.

```bash
npm install -g @astralyn/eevee --ignore-scripts
```

Then start the Engine and open the Web UI:

```bash
ev                      # start the local Engine and open the Web UI (also: ev start)
ev open                 # open the Web UI in your browser
ev status               # show the local Engine address, PID, and version (supports --json)
ev logs -f              # view or follow the Engine daemon log
ev restart              # restart the Engine without reopening the browser (use --open to open)
ev doctor               # check Node, data directory, crashes, and Engine readiness
ev update               # update @astralyn/eevee from npm (use --check to inspect only)
ev stop                 # stop the Engine gracefully
```

Use `ev start --foreground` while developing or debugging to run the Engine in the foreground. Engine data lives in `~/.eevee` by default; override it with `EEVEE_HOME`. Create projects and manage settings in the Web UI.

## Development

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build          # full build of TypeScript project references, Web UI, and npm bundle
npm run check          # dependency and boundary checks, typecheck, lint, and tests
npm run dev -- status  # run the CLI directly from source
npm run dev:web        # start the Web UI Vite dev server (proxies to the local Engine)
```

## Documentation

- [Design](DESIGN.md): vision, principles, and core concepts
- [Architecture](docs/architecture.md): packages, dependency boundaries, role extension assembly, and builds

## License

[MIT](LICENSE)
