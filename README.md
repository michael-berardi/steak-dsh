# Steak DSH

31% lower cost than stock [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) on small coding tasks. Both solved all 40 benchmark runs.

**Run tests after every edit and limit which folders editing tools can change. Shell commands have full machine access by default.**

[Website](https://paretocybernetics.com/projects/steak-dsh/) · [Benchmarks](docs/guide.md#recorded-benchmarks) · [Guide](docs/guide.md) · [Releases](https://github.com/michael-berardi/steak-dsh/releases) · [Changelog](CHANGELOG.md)

## Measured against DeepSeek Harness

20 small coding tasks, twice each, on DeepSeek V4.1 Flash, December 23, 2026.

| Agent | Solved | Cost per task | Median time |
|---|---:|---:|---:|
| DeepSeek Harness 0.3.0-rc.4, stock | 40/40 | $0.00099 | 10.8 s |
| Steak DSH 0.25.0 | 40/40 | $0.00069 | 9.9 s |
| Steak DSH paired ratio vs. stock | same | 0.69× | 0.87× (paired median) |

Steak DSH was cheaper in 37 of 40 paired runs. It ran on DeepSeek Harness 0.2.2-rc.1, inside its supported range. Three earlier runs against stock 0.2.2-rc.1 came out 33%, 24% and 12% lower, so expect the saving to vary. [Method and all results](docs/guide.md#recorded-benchmarks)

## Why Steak DSH

Steak DSH also pushes DeepSeek's coding agent to finish its list and switches models with one option.

> **Permissions:** By default, the agent runs commands with full access to your machine and never stops to ask. Add `--permission workspace-write` or `--permission read-only` to limit it. With an Antigravity model, [Antigravity's own permissions](docs/guide.md#use) can apply instead.

## Install

On macOS and Linux:

```sh
curl -fsSL https://github.com/michael-berardi/steak-dsh/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://github.com/michael-berardi/steak-dsh/releases/latest/download/install.ps1 | iex
```

The installer adds Node.js and DeepSeek Harness if you do not have them, and adds Steak DSH to the profile that DeepSeek Harness uses without a window. [Other ways to install and remove it](docs/guide.md#install)

## First use

Set up a model in DeepSeek Harness first. Then open a project, check that everything is ready and give it a task:

```sh
steak-dsh doctor
steak-dsh run --permission workspace-write --verify "npm test" "fix the failing parser test"
```

Replace `npm test` with the command that tests your project; the agent edits, the test runs, and failures go back to the agent. The test command runs with your full permissions, even when the agent is limited. On Windows, leave out `--verify "npm test"`; it needs macOS or Linux.

## What you can do

- **Check every edit.** Your test command runs after a change and the agent sees what failed. [Checks](docs/guide.md#checks-and-profiles)
- **Limit edits to folders.** Name the folders the editing tools may change. Shell commands can still reach other files unless you also add `--no-shell`.
- **Pick the model.** Use an API, your Claude Code or Codex login, Gemini through Google's Antigravity, or a [model on your own computer](docs/guide.md#local-models). [Models](docs/guide.md#use)
- **Finish the list.** An agent that stops with open tasks is told to carry on, up to three times.
- **Work your way.** Run one task, hold a conversation with `steak-dsh chat`, or open the full-screen view with `steak-dsh tui`.

## Compatibility and limitations

- Runs on macOS, Linux and Windows with Node.js 22 or newer.
- Supports DeepSeek Harness from 0.2.2-rc.1 up to, but not including, 0.3.0.
- The `--verify` option needs macOS or Linux.
- The benchmark tasks are short and do not show results on a large project. Costs are list token prices.

## Privacy

- No telemetry. It is also turned off in the tools Steak DSH starts.
- Your prompts go only to the model provider you choose.
- Chat and full-screen sessions look for a new version at most once a day, anonymously. Set `STEAK_DSH_NO_UPDATE_CHECK=1` to turn it off.
- [PRIVACY.md](PRIVACY.md) lists what is stored and how to delete it.

## License

[MIT](LICENSE). See [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md). Steak DSH is part of [Pareto Cybernetics](https://paretocybernetics.com/projects/steak-dsh/).
