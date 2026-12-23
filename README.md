# Steak DSH

Steak DSH makes [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), DeepSeek's coding agent, cheaper to run and easier to control.

[Website](https://paretocybernetics.com/projects/steak-dsh/) · [Guide](docs/guide.md) · [Releases](https://github.com/michael-berardi/steak-dsh/releases) · [Changelog](CHANGELOG.md)

On 20 small coding tasks, it cost 31% less than DeepSeek Harness on its own, and both solved every task. [See the numbers](#what-it-costs)

It can also run your tests after each edit, limit which folders the agent may edit, and switch models with one option.

> **Permissions:** By default, the agent runs commands with full access to your machine and never stops to ask, so long coding sessions can finish while you are away. Add `--permission workspace-write` or `--permission read-only` to limit it. With an Antigravity model, [Antigravity's own permissions](docs/guide.md#use) can apply instead.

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

Replace `npm test` with the command that tests your project. It runs with your full permissions, even when the agent is limited. On Windows, leave out `--verify "npm test"`; it needs macOS or Linux.

Use `steak-dsh chat` for a conversation, or `steak-dsh tui` for a full-screen view.

## What it does

- **Checks its work.** Your test command runs after an edit, and the agent sees what failed. [Checks](docs/guide.md#checks-and-profiles)
- **Stays in its folder.** Name the folders it may edit. Its shell commands can still reach other files unless you also add `--no-shell`.
- **Uses the model you choose.** That can be an API, your Claude Code or Codex login, Gemini through Google's Antigravity, or a [model on your own computer](docs/guide.md#local-models). [Models](docs/guide.md#use)
- **Finishes the list.** If the agent stops with open tasks, it is told to carry on, up to three times.

## What it costs

We ran 20 small coding tasks twice each with DeepSeek V4.1 Flash. Both agents solved every task.

| | Cost per task | Typical time |
|---|---:|---:|
| DeepSeek Harness 0.3.0-rc.4 | $0.00099 | 10.8 s |
| Steak DSH 0.25.0 | $0.00069 | 9.9 s |

That is 31% less. Three earlier runs, against the version before, came out 33%, 24% and 12% lower, so expect the saving to vary. The tasks are short and do not show how it does on a large project. Measured on December 23, 2026. [All results](docs/guide.md#recorded-benchmarks)

## Privacy

- No telemetry. It is also turned off in the tools Steak DSH starts.
- Your prompts go only to the model provider you choose.
- Chat and full-screen sessions look for a new version at most once a day, anonymously. Set `STEAK_DSH_NO_UPDATE_CHECK=1` to turn it off.
- [PRIVACY.md](PRIVACY.md) lists what is stored and how to delete it.

## License

[MIT](LICENSE). See [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md). Steak DSH is part of [Pareto Cybernetics](https://paretocybernetics.com/projects/steak-dsh/).
