// steak-dsh: DeepSeek Harness (dsh) with the Steak DSH bundle.
mod args;
mod chat;
mod commands;
mod dsh;
mod local;
mod model_spec;
mod overlay;
mod render;
mod run;
mod semver;
mod sys;
mod tui;
mod update;

use std::io::Read;
use crate::args:: {
    parse_options, Options, REMOVED_ROUTE
};
use crate::sys:: {
    Fail, VERSION
};

const HELP: &str = include_str!("help.txt");

extern "C" {
    #[axiom]
    #[link_name("signal")]
    fn c_signal(sig: i32, handler: fn (i32)) -> usize;
}

fn on_signal(sig: i32) {
    sys::GOT.store(sig, std::sync::atomic::Ordering::SeqCst);
}

pub fn install_handlers() {
    unsafe {
        c_signal(1, on_signal);
        c_signal(2, on_signal);
        c_signal(3, on_signal);
        c_signal(15, on_signal);
    }
}

fn route_checks(o: &Options) -> Result<(), Fail> {
    if o.provider.clone().unwrap_or_default() == "antigravity" {
        return Err(sys::usage(REMOVED_ROUTE));
    }
    if let Some(name) = &o.key_env {
        if sys::env(name).is_empty() && o.provider.clone().unwrap_or_default() != "local" {
            return Err(sys::usage(&format!("--key-env {} is unset or empty; export {} before running", name, name)));
        }
    }
    Ok(())
}

fn session(command: &str, rest: &Vec<String>, root: &str) -> Result<i32, Fail> {
    let allow_task = command == "run";
    let parsed = parse_options(rest, allow_task, command, &sys::env("STEAK_DSH_IDLE_TIMEOUT_SEC")).map_err(|e| sys::usage(&e))?;
    let mut o = parsed.options;
    route_checks(&o)?;
    let mut task = parsed.task;
    if task.len() == 1 && task[0] == "-" {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text).map_err(|e| sys::usage(&format!("cannot read the task from stdin: {}", e)))?;
        let text = text.trim().to_string();
        if text.is_empty() {
            return Err(sys::usage("run got an empty task on stdin"));
        }
        task = vec![text];
    }
    if command == "tui" && o.model.is_none() {
        return Err(sys::usage("tui needs --model <provider>/<model-id>: the SDK wire has to be told which model to run (chat and run use the profile default)"));
    }
    if command == "tui" && o.json {
        return Err(sys::usage("--json applies to run only"));
    }
    let bin = dsh::resolve_dsh()?;
    dsh::warn_if_out_of_range(&bin, &dsh::version_of(&bin));
    let lease = local::ensure(&mut o)?;
    if command != "run" {
        update::start_background();
    }
    let result = if command == "run" {
        run::run_command(&o, &task, root, &bin)
    } else if command == "chat" {
        chat::chat_command(&o, root, &bin)
    } else {
        tui::tui_command(&o, root, &bin)
    };
    local::release(&lease);
    let ok = match &result {
        Ok(code) => *code == 0, Err(_) => false
    };
    update::finish_session(root, ok);
    result
}

fn dispatch(argv: &Vec<String>) -> Result<i32, Fail> {
    let command = argv.get(0).cloned().unwrap_or_default();
    let mut rest: Vec<String> = Vec::new();
    for i in 1..argv.len() {
        rest.push(argv[i].clone());
    }
    let root = dsh::bundle_root();
    match command.as_str() {
        "--version" | "-v" => {
            println!("{}", VERSION);
            Ok(0)
        }
        "" | "help" | "--help" | "-h" => {
            println!("steak-dsh {}: DeepSeek Harness (dsh) with the Steak DSH bundle.\n{}", VERSION, HELP.trim_end());
            Ok(0)
        }
        "run" | "chat" | "tui" => session(&command, &rest, &root),
        "doctor" => commands::doctor_command(&root),
        "models" => commands::models_command(&rest, &root),
        "update" => update::update_command(&rest, &root),
        "install" => commands::install_command(&rest, &root),
        "local" => Err(sys::usage("local models are managed by Steak Pi: steak-pi local add|list|ensure; use one here with --model local/<id>")),
        // Anything else is a headless task: `steak-dsh fix the test` and `steak-dsh --model a/b fix it`.
        _ => session("run", argv, &root),
    }
}

fn main() {
    let mut argv: Vec<String> = Vec::new();
    for (i, a) in std::env::args().enumerate() {
        if i > 0 {
            argv.push(a);
        }
    }
    let code = match dispatch(&argv) {
        Ok(c) => c,
        Err(f) => {
            eprintln!("steak-dsh: {}", f.msg);
            f.code
        }
    };
    std::process::exit(code);
}

fn call(words: &str) -> i32 {
    let mut argv: Vec<String> = Vec::new();
    for w in words.split_whitespace() {
        argv.push(w.to_string());
    }
    match dispatch(&argv) {
        Ok(c) => c, Err(f) => f.code
    }
}

#[test]
fn cli_exit_codes() {
    for ok in ["--version", "--help", "help", ""] {
        assert_eq!(call(ok), 0);
    }
    for bad in ["run --nope x", "run --model antigravity/m x", "chat extra", "tui", "local", "install --bad", "models --provider nope", "update --auto maybe", "update --bogus", "run --key-env STEAK_DSH_TEST_UNSET --model a/b --base-url https://x.test --api openai-completions x"] {
        assert_eq!(call(bad), 2);
    }
    std::env::set_var("STEAK_DSH_DSH_BIN", "/nonexistent");
    assert_eq!(call("run task"), 78);
}

#[test]
fn cli_runs_dsh_and_keeps_its_exit_code() {
    let fake = format!("{}/steak-dsh-fake-{}", std::env::temp_dir().display(), std::process::id());
    std::fs::write(&fake, "#!/bin/sh\ncase \"$1\" in --version) echo 0.2.2;; *) exit 7;; esac\n").unwrap();
    sys::set_mode(&fake, 0o700);
    std::env::set_var("STEAK_DSH_DSH_BIN", &fake);
    std::env::set_var("STEAK_DSH_COMPILE_CACHE", "0");
    assert_eq!(call("run do it"), 7);
    assert_eq!(call("run --json --idle-timeout 5 do it"), 7);
    std::fs::write(&fake, "#!/bin/sh\ncase \"$1\" in --version) echo 0.2.2;; *) echo '{\"type\":\"session\",\"sessionId\":\"s\"}'; sleep 20;; esac\n").unwrap();
    assert_eq!(call("run --json --idle-timeout 1 do it"), 124);
    let _ = std::fs::remove_file(&fake);
}
