// `steak-dsh tui`: one long-lived "dsh --profile sdk" child over NDJSON JSON-RPC, a line editor and a status line.
// Finished output goes to the normal scrollback; only the last two lines (status, input) are redrawn.
use std::process:: {
    pipe_spawn, pipe_write, pipe_read_line, pipe_wait, pipe_kill, pipe_close_stdin
};
use std::io:: {
    IsTerminal, Write
};
use crate::args:: {
    validate_model_switch, Options
};
use crate::commands:: {
    resolve_price, Price
};
use crate::dsh:: {
    launch_env, Overlay
};
use crate::model_spec::parse_model_spec;
use crate::render:: {
    short_args, render_event, Totals
};
use crate::sys:: {
    self, Fail
};

pub struct Editor {
    pub chars: Vec<char>,
    pub cursor: usize,
    pub history: Vec<String>,
    pub at: usize,
}

impl Editor {
    pub fn new() -> Editor {
        Editor {
            chars: Vec::new(), cursor: 0, history: Vec::new(), at: 0
        }
    }
    pub fn text(&self) -> String {
        self.chars.iter().collect::<String>()
    }
    pub fn set(&mut self, text: &str) {
        self.chars = text.chars().collect::<Vec<char>>();
        self.cursor = self.chars.len();
    }
    pub fn insert(&mut self, text: &str) {
        for c in text.chars() {
            if c.is_control() {
                continue;
            }
            self.chars.insert(self.cursor, c);
            self.cursor += 1;
        }
    }
    // Editing keys; returns the submitted line on Enter.
    pub fn key(&mut self, key: &str) -> Option<String> {
        match key {
            "\r" | "\n" => {
                let line = self.text();
                if !line.trim().is_empty() {
                    self.history.push(line.clone());
                    self.at = self.history.len();
                    self.set("");
                    return Some(line);
                }
            }
            "\x7f" | "\x08" => {
                if self.cursor > 0 {
                    self.cursor -= 1;
                    self.chars.remove(self.cursor);
                }
            }
            "\x1b[3~" => {
                if self.cursor < self.chars.len() {
                    self.chars.remove(self.cursor);
                }
            }
            "\x1b[D" => {
                if self.cursor > 0 {
                    self.cursor -= 1;
                }
            }
            "\x1b[C" => {
                if self.cursor < self.chars.len() {
                    self.cursor += 1;
                }
            }
            "\x01" | "\x1b[H" => self.cursor = 0,
            "\x05" | "\x1b[F" => self.cursor = self.chars.len(),
            "\x15" => self.set(""),
            "\x1b[A" => {
                if self.at > 0 {
                    self.at -= 1;
                    let h = self.history[self.at].clone();
                    self.set(&h);
                }
            }
            "\x1b[B" => {
                if self.at + 1 < self.history.len() {
                    self.at += 1;
                    let h = self.history[self.at].clone();
                    self.set(&h);
                }
                else {
                    self.at = self.history.len();
                    self.set("");
                }
            }
            _ => {
                if !key.starts_with("\x1b") {
                    self.insert(key);
                }
            }
        }
        None
    }
}

// A request from the harness that needs a human answer.
pub struct Prompt {
    pub id: serde_json::Value,
    pub approval: bool,
    pub rule: String,
    pub params: serde_json::Value,
    pub at: usize,
    pub answers: Vec<serde_json::Value>,
}

struct Tui {
    handle: i64,
    pid: i32,
    next_id: i64,
    session: String,
    busy: bool,
    used: bool,
    quit: bool,
    color: bool,
    drawn: bool,
    totals: Totals,
    cost: f64,
    price: Option<Price>,
    status: String,
    editor: Editor,
    prompts: Vec<Prompt>,
    rules: Vec<String>,
}

pub fn session_event(wire: &serde_json::Value) -> serde_json::Value {
    let mut e = wire.clone();
    if wire["data"].is_object() {
        e = wire["data"].clone();
        e["type"] = wire["type"].clone();
    }
    e
}

// The lines one session event adds to the transcript (rendered with the chat renderer's rules).
pub fn event_lines(e: &serde_json::Value, color: bool) -> Vec<String> {
    let kind = sys::jstr(e, "type");
    let mut out: Vec<String> = Vec::new();
    if kind == "assistant/message" {
        if let Some(blocks) = e["message"]["content"].as_array() {
            for b in blocks {
                let text = sys::jstr(b, "text");
                if sys::jstr(b, "type") == "text" && !text.trim().is_empty() {
                    out.push(text);
                }
            }
        }
    } else if kind == "tool/call" {
        let args: serde_json::Value = serde_json::from_str(&sys::jstr(e, "arguments")).unwrap_or(e["arguments"].clone());
        let line = format!("> {}: {}", sys::jstr(e, "name"), short_args(&args));
        out.push(if color {
            format!("\x1b[2m{}\x1b[0m", line)
        } else {
            line
        });
    } else if kind == "tool/result" {
        if e["message"]["isError"].as_bool() == Some(true) || !e["error"].is_null() {
            let event = serde_json::json!( {
                "type": "tool_result", "status": "error", "result": e["message"]["content"].clone()
            });
            for l in render_event(&event, color) {
                out.push(l);
            }
        }
    } else if kind == "turn/end" {
        let reason = e["reason"].clone();
        if sys::jstr(&reason, "kind") == "error" {
            let event = serde_json::json!( {
                "type": "error", "message": reason["error"]["message"].clone()
            });
            for l in render_event(&event, color) {
                out.push(l);
            }
        }
    }
    out
}

// The reply to one prompt for a typed answer: None keeps the prompt open.
pub fn approval_outcome(key: &str) -> Option<(&'static str, bool)> {
    match key {
        "y" | "1" => Some(("allowed-once", false)),
        "a" | "2" => Some(("allowed-once", true)),
        "n" | "3" | "\x1b" | "\x03" => Some(("rejected", false)),
        _ => None,
    }
}

// A question's answer from the typed line: an option number (several with commas) or free text.
pub fn answer_for(question: &serde_json::Value, line: &str) -> serde_json::Value {
    let mut picked: Vec<String> = Vec::new();
    if let Some(options) = question["options"].as_array() {
        for part in line.split(",") {
            if let Ok(n) = part.trim().parse::<usize>() {
                if n >= 1 && n <= options.len() {
                    picked.push(sys::jstr(&options[n - 1], "label"));
                }
            }
        }
    }
    let id = question["id"].clone();
    if picked.is_empty() {
        serde_json::json!( {
            "id": id, "selected": [], "custom": line.trim()
        })
    } else {
        serde_json::json!( {
            "id": id, "selected": picked
        })
    }
}

impl Tui {
    fn clear(&mut self) {
        if self.drawn {
            print!("\r\x1b[1A\x1b[J");
            self.drawn = false;
        }
    }
    fn draw(&mut self, o: &Options) {
        self.clear();
        let width = std::term::cols().max(20) as usize;
        let mut status = format!("{}/{} · {} · {} · {} turns · {} tok", o.provider.clone().unwrap_or_default(), o.model.clone().unwrap_or_default(), o.permission, self.status, self.totals.turns, self.totals.tokens);
        if self.price.is_some() {
            status = format!("{} · ${:.4}", status, self.cost);
        }
        let status: String = status.chars().take(width - 1).collect::<String>();
        // The input line shows the tail that fits, so it never wraps.
        let room = width - 4;
        let start = if self.editor.cursor > room {
            self.editor.cursor - room
        } else {
            0
        };
        let shown: String = self.editor.chars.iter().skip(start).take(room).collect::<String>();
        let column = 2 + self.editor.cursor - start;
        if self.color {
            print!("\x1b[2m{}\x1b[0m\r\n> {}\r\x1b[{}C", status, shown, column);
        }
        else {
            print!("{}\r\n> {}\r\x1b[{}C", status, shown, column);
        }
        let _ = std::io::stdout().flush();
        self.drawn = true;
    }
    fn say(&mut self, text: &str) {
        self.clear();
        for line in text.lines() {
            let safe: String = line.chars().filter(|c| !c.is_control() || *c == '\t' || *c == '\x1b').collect::<String>();
            print!("{}\r\n", safe);
        }
    }
    fn send(&mut self, frame: serde_json::Value) {
        if !pipe_write(self.handle, &format!("{}\n", frame)) {
            self.say("error: the harness is not running");
        }
    }
    fn request(&mut self, method: &str, params: serde_json::Value) -> i64 {
        let id = self.next_id;
        self.next_id += 1;
        self.send(serde_json::json!( {
            "jsonrpc": "2.0", "id": id, "method": method, "params": params
        }));
        id
    }
    fn prompt_text(&self, method: &str) -> serde_json::Value {
        serde_json::json!( {
            "sessionId": self.session.clone(), "contentBlocks": [ {
                "type": "text", "text": method
            }]
        })
    }
    fn show_prompt(&mut self) {
        if self.prompts.is_empty() {
            return;
        }
        let p = &self.prompts[0];
        let text = if p.approval {
            format!("? allow {}? {}\n  y once · a for this session · n reject", sys::jstr(&p.params, "toolName"), sys::jstr(&p.params, "reason"))
        } else {
            let q = &p.params["questions"][p.at];
            let mut t = format!("? {}", sys::jstr(q, "question"));
            if let Some(options) = q["options"].as_array() {
                for (i, option) in options.iter().enumerate() {
                    t = format!("{}\n  {}. {}", t, i + 1, sys::jstr(option, "label"));
                }
            }
            format!("{}\n  type a number or an answer, then Enter (Esc cancels)", t)
        };
        self.say(&text);
    }
    fn reply_prompt(&mut self, result: serde_json::Value) {
        let p = self.prompts.remove(0);
        self.send(serde_json::json!( {
            "jsonrpc": "2.0", "id": p.id, "result": result
        }));
        self.show_prompt();
    }
    fn server_line(&mut self, line: &str) {
        let Ok(m) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
            return;
        };
        let method = sys::jstr(&m, "method");
        let params = m["params"].clone();
        if !method.is_empty() && !m["id"].is_null() {
            if method == "approval/request" || method == "user-question/ask" {
                let approval = method == "approval/request";
                // "For this session" means an identical tool and reason, answered here until the program ends.
                let rule = format!("{} {} {}", sys::jstr(&params, "sessionId"), sys::jstr(&params, "toolName"), sys::jstr(&params, "reason"));
                if approval && self.rules.contains(&rule) {
                    self.send(serde_json::json!( {
                        "jsonrpc": "2.0", "id": m["id"].clone(), "result": {
                            "outcome": "allowed-once"
                        }
                    }));
                    return;
                }
                self.prompts.push(Prompt {
                    id: m["id"].clone(), approval, rule, params, at: 0, answers: Vec::new()
                });
                if self.prompts.len() == 1 {
                    self.show_prompt();
                }
            } else {
                self.send(serde_json::json!( {
                    "jsonrpc": "2.0", "id": m["id"].clone(), "error": {
                        "code": -32601, "message": format!("method not found: {}", method)
                    }
                }));
            }
            return;
        }
        if method.is_empty() {
            if m["error"].is_object() {
                self.busy = false;
                self.status = "error".to_string();
                self.say(&format!("error: {}", sys::jstr(&m["error"], "message")));
            }
            return;
        }
        if sys::jstr(&params, "sessionId") != self.session {
            return;
        }
        if method == "session.event" {
            let e = session_event(&params["event"]);
            let kind = sys::jstr(&e, "type");
            if kind == "turn/start" {
                self.busy = true;
                self.status = "thinking".to_string();
            }
            if kind == "tool/call" {
                self.status = format!("tool {}", sys::jstr(&e, "name"));
            }
            if kind == "assistant/message" {
                let u = &e["usage"];
                let input = u["inputTokens"].as_i64().unwrap_or(0);
                let output = u["outputTokens"].as_i64().unwrap_or(0);
                let read = u["cacheReadTokens"].as_i64().unwrap_or(0);
                let write = u["cacheWriteTokens"].as_i64().unwrap_or(0);
                self.totals.tokens += input + output + read + write;
                let spent = match &self.price {
                    Some(p) => p.cost(input, output, read, write), None => 0.0
                };
                self.cost += spent;
            }
            if kind == "turn/end" {
                self.totals.turns += 1;
                self.status = "ready".to_string();
            }
            let color = self.color;
            for l in event_lines(&e, color) {
                self.say(&l);
            }
        } else if method == "session.status" {
            if sys::jstr(&params, "status") == "running" {
                self.busy = true;
            }
            else {
                self.busy = false;
                if self.status != "error" {
                    self.status = "ready".to_string();
                }
            }
        } else if method == "session.query.completed" {
            let text = sys::jstr(&params, "finalResponse");
            if !text.trim().is_empty() {
                self.say(text.trim());
            }
        }
    }
    // Start the child and initialize it; resume the session when it was already used.
    fn start(&mut self, o: &Options, overlay: &mut Overlay, bin: &str) -> Result<(), Fail> {
        let files = overlay.files().map_err(|e| sys::failed(&format!("could not prepare the harness arguments: {}", e)))?;
        let mut args: Vec<String> = vec!["--profile".to_string(), "sdk".to_string()];
        for f in files {
            args.push("--patch".to_string());
            args.push(f);
        }
        let child = crate::run::start(bin, &args)?;
        self.handle = child.handle;
        self.pid = child.pid;
        self.prompts = Vec::new();
        self.busy = false;
        let cwd = sys::real_path(".");
        let mut params = serde_json::json!( {
            "cwd": cwd, "provider": o.provider.clone().unwrap_or_default(), "model": o.model.clone().unwrap_or_default(), "approvalRequests": true, "capabilities": {
                "userQuestions": true
            }
        });
        let effort = o.effort_wire.clone().or(o.effort.clone()).unwrap_or_default();
        if !effort.is_empty() && effort != "off" {
            params["reasoningEffort"] = serde_json::json!(effort);
        }
        self.request("initialize", params);
        if self.used {
            self.request("session/resume", serde_json::json!( {
                "sessionId": self.session.clone()
            }));
            let preset = self.prompt_text(&format!("/permission {}", o.permission));
            self.request("session/query", preset);
        }
        Ok(())
    }
    fn stop(&mut self) {
        self.request("shutdown", serde_json::json!( {}));
        pipe_close_stdin(self.handle);
        let deadline = sys::now_ms() + 2000;
        while sys::now_ms() < deadline {
            let before = sys::now_ms();
            if pipe_read_line(self.handle, 100).is_none() && sys::now_ms() - before < 80 {
                pipe_wait(self.handle);
                sys::kill_group(self.pid, 15);
                return;
            }
        }
        sys::kill_group(self.pid, 15);
        pipe_kill(self.handle);
    }
    fn restart(&mut self, o: &Options, overlay: &mut Overlay, bin: &str) {
        self.stop();
        if let Err(f) = self.start(o, overlay, bin) {
            self.say(&format!("error: {}", f.msg));
            self.quit = true;
        }
    }
    // A submitted line: a local command, a harness command, or a prompt.
    fn submit(&mut self, line: &str, o: &mut Options, overlay: &mut Overlay, bin: &str, root: &str) {
        let text = line.trim().to_string();
        if text == "/exit" || text == "/quit" {
            self.quit = true;
            return;
        }
        self.say(&format!("> {}", text));
        if text == "/new" {
            self.session = new_session_id();
            self.used = false;
            self.say("new session");
        } else if text == "/model" || text.starts_with("/model ") {
            let arg = text[6..].trim().to_string();
            let Some(next) = parse_model_spec(&arg) else {
                self.say(&format!("current model: {}/{}; use /model <provider>/<model-id> to switch", o.provider.clone().unwrap_or_default(), o.model.clone().unwrap_or_default()));
                return;
            };
            if let Some(problem) = validate_model_switch(o, &next) {
                self.say(&format!("error: {}", problem));
                return;
            }
            let mut to = o.clone();
            to.provider = Some(next.provider.clone());
            to.model = Some(next.model.clone());
            if let Err(e) = overlay.update(&to) {
                self.say(&format!("error: {}", e));
                return;
            }
            * o = to;
            self.price = resolve_price(o, root, bin);
            self.restart(o, overlay, bin);
            self.say(&format!("switched model to {}", next.spec));
        } else {
            let params = self.prompt_text(&text);
            let method = if text.starts_with("/") {
                "session/query"
            } else {
                "session/prompt"
            };
            if let Some(preset) = text.strip_prefix("/permission ") {
                let preset = preset.trim().to_string();
                if ["read-only", "workspace-write", "danger-full-access"].iter().any(|p| *p == preset.as_str()) {
                    o.permission = preset;
                }
            }
            if !text.starts_with("/") {
                self.busy = true;
                self.status = "thinking".to_string();
            }
            self.used = true;
            self.request(method, params);
        }
    }
    fn key(&mut self, key: &str, o: &mut Options, overlay: &mut Overlay, bin: &str, root: &str) {
        if !self.prompts.is_empty() {
            if self.prompts[0].approval {
                if let Some((outcome, remember)) = approval_outcome(key) {
                    if remember {
                        let rule = self.prompts[0].rule.clone();
                        self.rules.push(rule);
                    }
                    self.say(&format!("  {}", outcome));
                    self.reply_prompt(serde_json::json!( {
                        "outcome": outcome
                    }));
                }
                return;
            }
            if key == "\x1b" || key == "\x03" {
                self.reply_prompt(serde_json::json!( {
                    "cancelled": true
                }));
                return;
            }
            if let Some(line) = self.editor.key(key) {
                let at = self.prompts[0].at;
                let answer = answer_for(&self.prompts[0].params["questions"][at], &line);
                self.prompts[0].answers.push(answer);
                self.prompts[0].at += 1;
                let total = self.prompts[0].params["questions"].as_array().map(|a| a.len()).unwrap_or(0);
                if self.prompts[0].at >= total {
                    let answers = self.prompts[0].answers.clone();
                    self.reply_prompt(serde_json::json!( {
                        "answers": answers
                    }));
                } else {
                    self.show_prompt();
                }
            }
            return;
        }
        if key == "\x1b" || (key == "\x03" && self.busy) {
            if self.busy {
                self.say("interrupted");
                self.restart(o, overlay, bin);
                self.status = "stopped".to_string();
            }
        } else if key == "\x03" {
            if self.editor.chars.is_empty() {
                self.quit = true;
            } else {
                self.editor.set("");
            }
        } else if key == "\x04" && self.editor.chars.is_empty() {
            self.quit = true;
        } else if let Some(line) = self.editor.key(key) {
            self.submit(&line, o, overlay, bin, root);
        }
    }
}

fn new_session_id() -> String {
    let seed = format!("{}-{}", sys::now_ms(), std::process::id());
    let h = std::crypto::sha256::hex(seed.as_bytes());
    format!("{}-{}-4{}-a{}-{}", &h[0..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

// One read may carry a paste or several keys.
pub fn split_keys(data: &str) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    let chars: Vec<char> = data.chars().collect::<Vec<char>>();
    let mut i = 0;
    while i < chars.len() {
        let mut end = i + 1;
        if chars[i] == '\x1b' && end < chars.len() && (chars[end] == '[' || chars[end] == 'O') {
            end += 1;
            while end < chars.len() && !(chars[end].is_ascii_alphabetic() || chars[end] == '~') {
                end += 1;
            }
            end = (end + 1).min(chars.len());
        }
        keys.push(chars[i..end].iter().collect::<String>());
        i = end;
    }
    keys
}

pub fn tui_command(options: &Options, root: &str, bin: &str) -> Result<i32, Fail> {
    let mut o = options.clone();
    let mut overlay = Overlay::new(&o, root, true).map_err(|e| sys::failed(&e))?;
    // Without a terminal on both ends: one prompt per input line, output as it comes, no redraw.
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    launch_env();
    sys::trap_signals();
    let price = resolve_price(&o, root, bin);
    let session = o.session_id.clone().unwrap_or_else(|| new_session_id());
    let mut t = Tui {
        handle: 0, pid: 0, next_id: 1, session, busy: false, used: o.session_id.is_some(), quit: false, color: interactive && sys::env("NO_COLOR").is_empty(), drawn: false, totals: Totals {
            turns: 0, tokens: 0
        }, cost: 0.0, price, status: "ready".to_string(), editor: Editor::new(), prompts: Vec::new(), rules: Vec::new()
    };
    if let Err(f) = t.start(&o, &mut overlay, bin) {
        overlay.cleanup();
        return Err(f);
    }
    if interactive && !std::term::raw_enter() {
        t.stop();
        overlay.cleanup();
        return Err(sys::failed("cannot switch the terminal to raw mode"));
    }
    if let Some(latest) = crate::update::available() {
        t.say(&format!("update available: {} (you have {}) · run: steak-dsh update", latest, sys::VERSION));
    }
    let mut code = 0;
    let mut dirty = true;
    let mut queued: Vec<String> = Vec::new();
    let mut input_done = false;
    while !t.quit {
        if sys::take_signal() != 0 {
            break;
        }
        let before = sys::now_ms();
        match pipe_read_line(t.handle, 30) {
            Some(line) => {
                t.server_line(&line);
                dirty = true;
                continue;
            }
            None => {
                if sys::now_ms() - before < 25 {
                    t.say("error: the harness closed the connection");
                    code = 1;
                    break;
                }
            }
        }
        if interactive {
            let data = std::term::read_key(20);
            if !data.is_empty() {
                for key in split_keys(&data) {
                    t.key(&key, &mut o, &mut overlay, bin, root);
                }
                dirty = true;
            }
            if dirty && !t.quit {
                t.draw(&o);
                dirty = false;
            }
        } else if !t.busy {
            if !input_done {
                let mut line = String::new();
                if std::io::stdin().read_line(&mut line).unwrap_or(0) == 0 {
                    input_done = true;
                }
                else if !line.trim().is_empty() {
                    queued.push(line);
                }
            }
            if !queued.is_empty() {
                let line = queued.remove(0);
                t.submit(&line, &mut o, &mut overlay, bin, root);
            } else if input_done {
                break;
            }
        }
    }
    t.clear();
    if interactive {
        std::term::raw_exit();
    }
    t.stop();
    overlay.cleanup();
    if t.used {
        println!("session: {}", t.session);
    }
    Ok(code)
}

#[test]
fn editor_and_keys() {
    let mut e = Editor::new();
    for k in split_keys("helo\x1b[Dl\x1b[C!") {
        e.key(&k);
    }
    assert_eq!(e.text(), "hello!");
    assert_eq!(e.key("\r").unwrap(), "hello!");
    e.key("\x1b[A");
    assert_eq!(e.text(), "hello!");
    e.key("\x15");
    assert!(e.key("\r").is_none());
}

#[test]
fn events_and_answers() {
    let wire = serde_json::json!( {
        "type": "tool/call", "data": {
            "name": "bash", "arguments": "{\"command\":\"ls\"}"
        }
    });
    assert_eq!(event_lines(&session_event(&wire), false).join(""), "> bash: ls");
    let done = serde_json::json!( {
        "type": "assistant/message", "message": {
            "content": [ {
                "type": "text", "text": "hi"
            }]
        }
    });
    assert_eq!(event_lines(&done, false).join(""), "hi");
    assert_eq!(approval_outcome("a"), Some(("allowed-once", true)));
    assert_eq!(approval_outcome("x"), None);
    let q = serde_json::json!( {
        "id": "q", "options": [ {
            "label": "A"
        }, {
            "label": "B"
        }]
    });
    assert_eq!(answer_for(&q, "2")["selected"][0].as_str(), Some("B"));
    assert_eq!(answer_for(&q, "other")["custom"].as_str(), Some("other"));
}
