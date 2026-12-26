// `steak-dsh run`: one headless dsh run; exit with dsh's code. With --json and --idle-timeout a stalled
// event stream is ended with exit 124.
use std::process:: {
    pipe_spawn, pipe_read_line, pipe_wait, pipe_kill
};
use std::os::unix::process::ExitStatusExt;
use std::io::Write;
use crate::args::Options;
use crate::dsh:: {
    launch_env, Overlay
};
use crate::overlay::headless_args;
use crate::sys:: {
    self, Fail
};

pub const IDLE_EXIT: i32 = 124;

// Tracks tool calls still waiting for a result; the idle clock stops while any is open.
pub struct Watch {
    pub session_id: String,
    pub open: Vec<String>,
    pub anonymous: i64,
}

impl Watch {
    pub fn new(session_id: &str) -> Watch {
        Watch {
            session_id: session_id.to_string(), open: Vec::new(), anonymous: 0
        }
    }
    pub fn busy(&self) -> bool {
        !self.open.is_empty() || self.anonymous > 0
    }
    pub fn observe(&mut self, line: &str) {
        let Ok(e) = serde_json::from_str::<serde_json::Value>(line) else {
            return;
        };
        let sid = sys::jstr(&e, "sessionId");
        if !sid.is_empty() {
            self.session_id = sid;
        }
        let kind = sys::jstr(&e, "type");
        let mut id = sys::jstr(&e, "callId");
        if id.is_empty() {
            id = sys::jstr(&e, "id");
        }
        if id.is_empty() {
            id = sys::jstr(&e, "toolCallId");
        }
        if kind == "tool_call" {
            if id.is_empty() {
                self.anonymous += 1;
            } else if !self.open.contains(&id) {
                self.open.push(id);
            }
        } else if kind == "tool_result" {
            if let Some(i) = self.open.iter().position(|x| *x == id) {
                self.open.remove(i);
            } else if self.anonymous > 0 {
                self.anonymous -= 1;
            }
        } else if kind == "final" || (kind == "status" && sys::jstr(&e, "phase") == "turn_end") {
            self.open.clear();
            self.anonymous = 0;
        }
    }
}

pub fn stalled_events(seconds: f64, session_id: &str) -> (String, String) {
    let message = format!("steak-dsh: stalled-stream: no NDJSON output for {}s (idle timeout)", seconds);
    let mut err = serde_json::json!( {
        "type": "error", "code": "stalled-stream", "cause": "stalled-stream", "message": message.clone(), "idleTimeoutSec": seconds
    });
    let mut fin = serde_json::json!( {
        "type": "final", "reason": {
            "kind": "error", "cause": "stalled-stream", "error": {
                "code": "stalled-stream", "message": message.clone()
            }
        }, "text": ""
    });
    if !session_id.is_empty() {
        err["sessionId"] = serde_json::json!(session_id);
        fin["sessionId"] = serde_json::json!(session_id);
    }
    (format!("{}\n{}\n", err, fin), message)
}

// A child in its own process group whose pid is known: sh prints it, then becomes the program.
pub struct Child {
    pub handle: i64,
    pub pid: i32,
}

pub fn start(bin: &str, args: &Vec<String>) -> Result<Child, Fail> {
    let mut all: Vec<String> = vec!["-c".to_string(), "echo $$; exec \"$0\" \"$@\"".to_string(), bin.to_string()];
    for a in args {
        all.push(a.clone());
    }
    let handle = pipe_spawn("/bin/sh", all, "");
    let first = if handle > 0 {
        pipe_read_line(handle, 10000)
    } else {
        None
    };
    let pid = first.and_then(|s| s.trim().parse::<i32>().ok()).unwrap_or(0);
    if pid <= 0 {
        return Err(sys::failed(&format!("could not start dsh ({})", bin)));
    }
    Ok(Child {
        handle, pid
    })
}

// TERM to the group, a grace period, then KILL.
pub fn stop(c: &Child) {
    sys::kill_group(c.pid, 15);
    let deadline = sys::now_ms() + 2000;
    while sys::now_ms() < deadline {
        let before = sys::now_ms();
        if pipe_read_line(c.handle, 50).is_none() && sys::now_ms() - before < 40 {
            break;
        }
    }
    pipe_kill(c.handle);
}

fn watched(bin: &str, args: &Vec<String>, seconds: f64, session: &str) -> Result<i32, Fail> {
    let child = start(bin, args)?;
    let mut watch = Watch::new(session);
    let limit = (seconds * 1000.0) as i64;
    let mut last = sys::now_ms();
    let mut out = std::io::stdout();
    loop {
        let sig = sys::take_signal();
        if sig != 0 {
            sys::kill_group(child.pid, sig);
        }
        let before = sys::now_ms();
        match pipe_read_line(child.handle, 100) {
            Some(line) => {
                watch.observe(&line);
                if writeln!(out, "{}", line).is_err() || out.flush().is_err() {
                    stop(&child);
                    return Ok(1);
                }
                last = sys::now_ms();
            }
            None => {
                // None well before the wait ran out means the stream is closed.
                if sys::now_ms() - before < 80 && sys::take_signal() == 0 {
                    break;
                }
                if watch.busy() {
                    last = sys::now_ms();
                }
                if sys::now_ms() - last >= limit {
                    stop(&child);
                    let (payload, message) = stalled_events(seconds, &watch.session_id);
                    let _ = write!(out, "{}", payload);
                    let _ = out.flush();
                    eprintln!("{}", message);
                    return Ok(IDLE_EXIT);
                }
            }
        }
    }
    let code = pipe_wait(child.handle) as i32;
    sys::kill_group(child.pid, 15);
    Ok(code)
}

pub fn run_command(o: &Options, task: &Vec<String>, root: &str, bin: &str) -> Result<i32, Fail> {
    let mut overlay = Overlay::new(o, root, false).map_err(|e| sys::failed(&e))?;
    let files = overlay.files().map_err(|e| sys::failed(&e))?;
    let args = headless_args(o, &files, task);
    launch_env();
    sys::trap_signals();
    let idle = o.idle_timeout_sec.unwrap_or(0.0);
    let result = if o.json && idle > 0.0 {
        watched(bin, &args, idle, &o.session_id.clone().unwrap_or_default())
    } else {
        // dsh shares the terminal, so Ctrl-C reaches it directly; the launcher only waits and cleans up.
        match std::process::Command::new(bin).args(&args).status() {
            Ok(st) => Ok(match st.code() {
                Some(c) => c, None => 128 + st.signal().unwrap_or(1)
            }),
            Err(e) => Err(sys::failed(&format!("could not start dsh ({}): {}", bin, e))),
        }
    };
    overlay.cleanup();
    result
}

#[test]
fn idle_clock_pauses_for_open_tools() {
    let mut w = Watch::new("");
    w.observe("{\"type\":\"tool_call\",\"callId\":\"a\",\"sessionId\":\"s\"}");
    assert!(w.busy());
    w.observe("{\"type\":\"tool_result\",\"callId\":\"a\"}");
    assert!(!w.busy());
    w.observe("{\"type\":\"tool_call\"}");
    w.observe("{\"type\":\"status\",\"phase\":\"turn_end\"}");
    assert!(!w.busy());
    let (payload, message) = stalled_events(5.0, &w.session_id);
    assert!(payload.contains("\"sessionId\":\"s\"") && message.contains("stalled-stream"));
}
