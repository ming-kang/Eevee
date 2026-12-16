# Eevee

**English** | [简体中文](README.zh-CN.md)

Eevee is a proactive agent. Talk through your goals with the Router while Workers handle time-consuming tasks in the background. Eevee checks in when it needs a decision from you.

Eevee is built on [Pi Durable](https://github.com/earendil-works/pi).

## Features

- **Collaboration**: The Router can assign independent parts of one Ticket to several Workers in parallel. Each Worker has one conversation for one assignment. It can wait for the Router to answer questions along the way. Submitting a report ends that conversation. For follow-up work, the Router starts a new Worker on the same Ticket.
- **Board**: See what needs your input, what's in progress and what was delivered recently. Open a Ticket for the Router's checklist and each active Worker's progress.
- **Messages**: Tell the Router about changes to the whole Ticket, or select a Worker to send instructions, screenshots or files. Each recipient keeps a separate draft and attachments.
- **Reports**: Find a report by ID or description and open the original to see changed files and the conversation, tool calls and output behind it. Read the record alongside the Ticket on desktop or return to your place on mobile. Workers can also look up those records. For an independent check, the Router can limit a new Worker to its own history and progress.
- **Acceptance**: The Router reviews each report. You or the Router can choose approved reports as evidence when accepting a Ticket. Eevee flags reports based on earlier requirements for rechecking. Reopen a completed or stopped Ticket to revise the requirements before assigning more work. Past decisions and reports stay available. Accepting the work again requires a new delivery.
- **Background services**: A preview server can keep running after its Worker reports. Check its output or stop it separately. Before stopping a Worker or the entire Ticket, review which Workers, tasks and services will be affected.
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
