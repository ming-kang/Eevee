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
- **Models and MCP**: configure named model profiles (`Balanced`, `Precise`, `Fast`), providers, models, MCP servers, and skills from the CLI or the Web UI.
- **Local daemon**: a supervised background Engine with crash recovery, serving a same-origin browser workbench.

## Getting Started

Requires Node.js 26 or later.

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build
cd apps/cli && npm link     # puts the `ev` command on your PATH
```

Then start the Engine and open the Web UI:

```bash
ev start                # start the Supervisor and Engine in the background
ev web --open           # issue a one-time login link and open the Web UI
ev status               # show process, address, and restart count
ev project create       # create a project
ev stop                 # stop gracefully and clean up runtime state
```

Use `ev start --foreground` while developing or debugging to run only the Engine in the foreground, without the Supervisor. Engine data lives in `~/.eevee` by default; override it with `EEVEE_HOME`.

## Development

```bash
npm run check          # dependency and boundary checks, typecheck, lint, and tests
npm run build          # full build of TypeScript project references and the Web UI
npm run dev -- info    # run the CLI directly from source
npm run dev:web        # start the Web UI Vite dev server (proxies to the local Engine)
```

## Documentation

- [Design](DESIGN.md): vision, principles, and core concepts
- [Architecture](docs/architecture.md): packages, dependency boundaries, role extension assembly, and builds

## License

[MIT](LICENSE)
