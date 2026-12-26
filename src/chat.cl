// `steak-dsh chat`: a line-based chat. Each line is one headless dsh turn with --json.
use std::process:: {
    pipe_read_line, pipe_wait, pipe_close_stdin
};
use std::io:: {
    IsTerminal, Write
};
use crate::args:: {
    validate_model_switch, Options
};
use crate::dsh:: {
    launch_env, Overlay
};
use crate::model_spec::parse_model_spec;
use crate::overlay::headless_args;
use crate::render:: {
    count_event, render_event, summary_line, Totals
};
use crate::run:: {
    start, stop
};
use crate::sys:: {
    self, Fail
};

fn paint(text: &str, code: &str, color: bool) -> String {
    if color {
        format!("\x1b[{}m{}\x1b[0m", code, text)
    } else {
        text.to_string()
    }
}

// One turn; returns the session id dsh announced.
fn turn(o: &Options, overlay: &mut Overlay, bin: &str, session: &str, text: &str, color: bool) -> String {
    let files = match overlay.files() {
        Ok(f) => f,
        Err(e) => {
            println!("{}", paint(&format!("error: {}", e), "31", color));
            return String::new();
        }
    };
    let mut opts = o.clone();
    opts.json = true;
    opts.session_id = if session.is_empty() {
        None
    } else {
        Some(session.to_string())
    };
    let args = headless_args(&opts, &files, &vec![text.to_string()]);
    let child = match start(bin, &args) {
        Ok(c) => c,
        Err(f) => {
            println!("{}", paint(&format!("error: {}", f.msg), "31", color));
            return String::new();
        }
    };
    pipe_close_stdin(child.handle);
    let mut totals = Totals {
        turns: 0, tokens: 0
    };
    let mut announced = String::new();
    loop {
        if sys::take_signal() != 0 {
            stop(&child);
            println!("{}", paint("turn cancelled", "2", color));
            break;
        }
        let before = sys::now_ms();
        match pipe_read_line(child.handle, 100) {
            Some(line) => {
                let Ok(event) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                    continue;
                };
                if announced.is_empty() && sys::jstr(&event, "type") == "session" {
                    announced = sys::jstr(&event, "sessionId");
                }
                count_event(&mut totals, &event);
                for out in render_event(&event, color) {
                    println!("{}", out);
                }
            }
            None => {
                if sys::now_ms() - before >= 80 {
                    continue;
                }
                let code = pipe_wait(child.handle);
                if code != 0 {
                    println!("{}", paint(&format!("turn failed: dsh exit code {}", code), "31", color));
                }
                break;
            }
        }
    }
    println!("{}", summary_line(&totals, color));
    announced
}

pub fn chat_command(o: &Options, root: &str, bin: &str) -> Result<i32, Fail> {
    let mut opts = o.clone();
    let mut overlay = Overlay::new(&opts, root, false).map_err(|e| sys::failed(&e))?;
    let color = std::io::stdout().is_terminal() && sys::env("NO_COLOR").is_empty();
    let tty = std::io::stdin().is_terminal();
    let mut session = opts.session_id.clone().unwrap_or_default();
    launch_env();
    sys::trap_signals();
    loop {
        if tty {
            print!("steak> ");
            let _ = std::io::stdout().flush();
        }
        let mut line = String::new();
        let n = std::io::stdin().read_line(&mut line).unwrap_or(0);
        if n == 0 {
            break;
        }
        sys::take_signal();
        let text = line.trim().to_string();
        if text == "/exit" {
            break;
        }
        if text == "/new" {
            session = String::new();
            println!("{}", paint("new session", "2", color));
        } else if text == "/model" || text.starts_with("/model ") {
            let arg = text[6..].trim().to_string();
            if arg.is_empty() {
                let now = match (&opts.provider, &opts.model) {
                    (Some(p), Some(m)) => format!("{}/{}", p, m), _ => "profile default".to_string()
                };
                println!("{}", paint(&format!("current model: {}; use /model <provider>/<model-id> to switch", now), "2", color));
                continue;
            }
            let Some(next) = parse_model_spec(&arg) else {
                println!("{}", paint(&format!("error: /model must be <provider>/<model-id>, got \"{}\"", arg), "31", color));
                continue;
            };
            if let Some(problem) = validate_model_switch(&opts, &next) {
                println!("{}", paint(&format!("error: {}", problem), "31", color));
                continue;
            }
            let mut to = opts.clone();
            to.provider = Some(next.provider.clone());
            to.model = Some(next.model.clone());
            match overlay.update(&to) {
                Ok(()) => {
                    opts = to;
                    println!("{}", paint(&format!("switched model to {}", next.spec), "2", color));
                }
                Err(e) => println!("{}", paint(&format!("error: {}", e), "31", color)),
            }
        } else if !text.is_empty() {
            let announced = turn(&opts, &mut overlay, bin, &session, &text, color);
            if session.is_empty() {
                session = announced;
            }
        }
    }
    overlay.cleanup();
    Ok(0)
}
