# Terminal UI

`steak-dsh tui --model <provider>/<model-id>` keeps one `dsh --profile sdk` process. Finished output goes to the normal scrollback; a status line (model, permission, state, turns, tokens, cost) and the input line stay at the bottom.

| Key or command | Effect |
|---|---|
| Enter | send |
| Up, Down | input history |
| Left, Right, Ctrl-A, Ctrl-E, Ctrl-U | edit the line |
| Esc, or Ctrl-C while working | interrupt the turn and resume the session |
| Ctrl-C, Ctrl-D on an empty line, `/exit` | quit |
| `/new` | new session |
| `/model <provider>/<model-id>` | switch model, same session |
| `/<command>` | sent to the harness, for example `/permission read-only` |

Approval requests (with `--approval-policy ask`) take `y` (once), `a` (for this session) or `n`. Questions take an option number or a typed answer.

Without a terminal, each input line is one prompt.
