# Eevee

**English** | [简体中文](README.zh-CN.md)

Eevee is a proactive agent. Talk through your goals with the Router while Workers handle time-consuming tasks in the background. Eevee checks in when it needs a decision from you.

Eevee is built on [Pi Durable](https://github.com/earendil-works/pi).

## Features

- **Collaboration**: The Router can assign independent parts of one Ticket to several Workers in parallel. Each Worker has one conversation for one assignment. It can wait for the Router to answer questions along the way. Submitting a report ends that conversation. For follow-up work, the Router starts a new Worker on the same Ticket.
- **Progress**: The Router maintains the checklist. The Board shows each active Worker’s assignment title and progress. Select an active Worker to see its logs or send it instructions, screenshots or files. You can stop one Worker or the entire Ticket, including its background services.
- **Reports**: Find a report by ID or description, then open the original and see which files changed. The Router reviews each report and writes a description. Later edits to the description leave both the verdict and the original report intact. Eevee flags reports based on earlier requirements. A Worker can follow a report back to the messages, tool calls and output from that run. For an independent check, the Router can limit a new Worker to its own history and progress.
- **Acceptance**: You or the Router can mark the whole Ticket done and choose which approved reports support that decision. If you reopen it, the timeline keeps each previous decision and its original reports.
- **Today**: Jot down ideas and to-dos in a daily outline. Pick any line to discuss with the Router.
- **Projects**: Group related directories, conversations, and daily outlines. Write project memory in project settings to share guidance with the Router and Workers.
- **Recall**: The Router can search past exchanges and read original messages. Choose a Dreamer model in Settings to organize history into topics and let less important details fade from context.
- **Models**: Choose separate models for the Router and Workers. Pick a model profile for each new assignment.
- **Extensions**: Connect your tools and services through MCP and turn recurring workflows into reusable Skills.

## Getting Started

Requires Node.js 26 or later.

```bash
npm install -g @astralyn/eevee --ignore-scripts
ev
```

In your browser, create a project, select a working directory, and configure your models in Settings. Try asking the Router:

> I want to understand how this project starts up. Which files should I read first?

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
