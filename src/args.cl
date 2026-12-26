// Flag parsing for run, chat and tui (port of lib/args.js). Errors are usage errors (exit 2).
use crate::model_spec:: {
    parse_model_spec, ModelSpec
};

pub const REMOVED_ROUTE: &str = "the antigravity route was removed because Google's terms forbid third-party Antigravity OAuth; use --model agy/<id> (see README: Google Antigravity CLI)";

#[derive(Clone, Debug)]
pub struct Options {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub api: Option<String>,
    pub key_env: Option<String>,
    pub context_window: Option<u64>,
    pub effort: Option<String>,
    pub effort_wire: Option<String>,
    pub compat: Option<serde_json::Value>,
    pub permission: String,
    pub approval_policy: String,
    pub add_dirs: Vec<String>,
    pub owned_paths: Vec<String>,
    pub session_id: Option<String>,
    pub json: bool,
    pub patches: Vec<String>,
    pub stock: bool,
    pub no_shell: bool,
    pub no_subagents: bool,
    pub no_finish_guard: bool,
    pub verify: Option<String>,
    pub long: bool,
    pub idle_timeout_sec: Option<f64>,
}

pub fn default_options() -> Options {
    Options {
        provider: None,
        model: None,
        base_url: None,
        api: None,
        key_env: None,
        context_window: None,
        effort: None,
        effort_wire: None,
        compat: None,
        permission: "danger-full-access".to_string(),
        approval_policy: "never".to_string(),
        add_dirs: Vec::new(),
        owned_paths: Vec::new(),
        session_id: None,
        json: false,
        patches: Vec::new(),
        stock: false,
        no_shell: false,
        no_subagents: false,
        no_finish_guard: false,
        verify: None,
        long: false,
        idle_timeout_sec: None,
    }
}

#[derive(Debug)]
pub struct Parsed {
    pub options: Options,
    pub task: Vec<String>,
}

pub fn parse_idle_timeout_sec(raw: &str, source: &str) -> Result<f64, String> {
    let text = raw.trim();
    let digits = text.chars().all(|c| c.is_ascii_digit() || c == '.');
    let value = if digits && !text.ends_with(".") {
        text.parse::<f64>().unwrap_or(0.0)
    } else {
        0.0
    };
    if !(value > 0.0 && value <= 2147483.0) {
        return Err(format!("{} must be a positive number of seconds (at most 2147483), got \"{}\"", source, raw));
    }
    Ok(value)
}

fn is_env_name(s: &str) -> bool {
    match s.chars().next() {
        Some(c) => (c.is_ascii_alphabetic() || c == '_') && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'),
        None => false,
    }
}

fn is_http_url(s: &str) -> bool {
    let lower = s.to_lowercase();
    let rest = if lower.starts_with("http://") {
        &lower[7..]
    } else if lower.starts_with("https://") {
        &lower[8..]
    } else {
        return false;
    };
    !rest.is_empty() && !rest.starts_with("/") && !rest.chars().any(|c| c.is_whitespace())
}

fn one_of(value: &str, flag: &str, allowed: &[&str]) -> Result<String, String> {
    if allowed.iter().any(|a| *a == value) {
        return Ok(value.to_string());
    }
    Err(format!("{} must be one of {}, got \"{}\"", flag, allowed.join(", "), value))
}

fn absolute(value: &str, flag: &str) -> Result<String, String> {
    if value.starts_with("/") {
        return Ok(value.to_string());
    }
    Err(format!("{} must be an absolute path, got \"{}\"", flag, value))
}

pub fn bundle_route(provider: &str) -> bool {
    provider == "claude-code" || provider == "openai-codex" || provider == "agy"
}

// `allow_task` is false for chat and tui; `env_idle` is STEAK_DSH_IDLE_TIMEOUT_SEC.
pub fn parse_options(argv: &Vec<String>, allow_task: bool, command: &str, env_idle: &str) -> Result<Parsed, String> {
    let mut o = default_options();
    let mut task: Vec<String> = Vec::new();
    let mut positional = false;
    let mut wire_spelling = String::new();
    let mut idle_from_flag = false;
    let mut i = 0;
    while i < argv.len() {
        let arg = argv[i].clone();
        i += 1;
        if positional || arg == "-" || !arg.starts_with("--") {
            task.push(arg);
            positional = true;
            continue;
        }
        match arg.as_str() {
            "--" => {
                positional = true;
                continue;
            }
            "--no-shell" => {
                o.no_shell = true;
                continue;
            }
            "--no-subagents" => {
                o.no_subagents = true;
                continue;
            }
            "--no-finish-guard" => {
                o.no_finish_guard = true;
                continue;
            }
            "--json" => {
                o.json = true;
                continue;
            }
            "--stock" => {
                o.stock = true;
                continue;
            }
            "--long" => {
                o.long = true;
                continue;
            }
            "--model" | "--base-url" | "--api" | "--key-env" | "--context-window" | "--effort" | "--compat" | "--permission" | "--approval-policy" | "--add-dir" | "--owned-path" | "--session-id" | "--patch" | "--verify" | "--idle-timeout" => {}
            _ => {
                return Err(format!("unknown option {}", arg));
            }
        }
        if i >= argv.len() {
            return Err(format!("option {} needs a value", arg));
        }
        let value = argv[i].clone();
        i += 1;
        match arg.as_str() {
            "--model" => {
                let Some(m) = parse_model_spec(&value) else {
                    return Err(format!("--model must be <provider>/<model-id>, got \"{}\"", value));
                };
                o.provider = Some(m.provider.clone());
                o.model = Some(m.model.clone());
            }
            "--base-url" => {
                if !is_http_url(&value) {
                    return Err(format!("--base-url must be an http(s) URL, got \"{}\"", value));
                }
                o.base_url = Some(value);
            }
            "--api" => {
                o.api = Some(one_of(&value, "--api", &["openai-completions", "openai-responses", "anthropic-messages"])?);
            }
            "--key-env" => {
                if !is_env_name(&value) {
                    return Err(format!("--key-env must be an environment variable NAME, got \"{}\"", value));
                }
                o.key_env = Some(value);
            }
            "--context-window" => {
                let n = if value.chars().all(|c| c.is_ascii_digit()) {
                    value.parse::<u64>().unwrap_or(0)
                } else {
                    0
                };
                if n == 0 {
                    return Err(format!("--context-window must be a positive integer, got \"{}\"", value));
                }
                o.context_window = Some(n);
            }
            "--effort" => {
                let mut level = value.clone();
                let mut wire = value.clone();
                if let Some(eq) = value.find('=') {
                    level = value[..eq].to_string();
                    wire = value[eq + 1..].to_string();
                    wire_spelling = value.clone();
                }
                if level.is_empty() || !level.chars().all(|c| c.is_ascii_lowercase()) || wire.is_empty() {
                    return Err(format!("--effort must be <level> or <level>=<wire value>, got \"{}\"", value));
                }
                o.effort = Some(level);
                o.effort_wire = Some(wire);
            }
            "--compat" => {
                let parsed: serde_json::Value = match serde_json::from_str(&value) {
                    Ok(v) => v,
                    Err(e) => return Err(format!("--compat is not valid JSON: {}", e)),
                };
                if !parsed.is_object() {
                    return Err("--compat must be a JSON object".to_string());
                }
                o.compat = Some(parsed);
            }
            "--permission" => {
                o.permission = one_of(&value, "--permission", &["read-only", "workspace-write", "danger-full-access"])?;
            }
            "--approval-policy" => {
                o.approval_policy = one_of(&value, "--approval-policy", &["never", "ask"])?;
            }
            "--add-dir" => o.add_dirs.push(absolute(&value, "--add-dir")?),
            "--owned-path" => o.owned_paths.push(absolute(&value, "--owned-path")?),
            "--session-id" => {
                if value.trim().is_empty() {
                    return Err("--session-id must be non-empty".to_string());
                }
                o.session_id = Some(value);
            }
            "--patch" => {
                if !std::path::Path::new(&value).exists() {
                    return Err(format!("--patch file not found: {}", value));
                }
                o.patches.push(value);
            }
            "--verify" => o.verify = Some(value),
            _ => {
                o.idle_timeout_sec = Some(parse_idle_timeout_sec(&value, "--idle-timeout")?);
                idle_from_flag = true;
            }
        }
    }
    if idle_from_flag && !allow_task {
        return Err(format!("--idle-timeout applies to run --json only (not {})", command));
    }
    if idle_from_flag && !o.json {
        return Err("--idle-timeout requires --json".to_string());
    }
    if o.idle_timeout_sec.is_none() && allow_task && o.json && !env_idle.trim().is_empty() {
        o.idle_timeout_sec = Some(parse_idle_timeout_sec(env_idle, "STEAK_DSH_IDLE_TIMEOUT_SEC")?);
    }
    validate(&o, &wire_spelling)?;
    if !allow_task && !task.is_empty() {
        return Err(format!("{} takes no task arguments, got \"{}\"", command, task.join(" ")));
    }
    if allow_task && task.is_empty() {
        return Err("run needs a task: words, or - to read it from stdin".to_string());
    }
    Ok(Parsed {
        options: o, task
    })
}

fn validate(o: &Options, wire_spelling: &str) -> Result<(), String> {
    let provider = o.provider.clone().unwrap_or_default();
    let local = provider == "local";
    let gateway = o.base_url.is_some();
    if local {
        for (flag, present) in [("--base-url", gateway), ("--api", o.api.is_some()), ("--key-env", o.key_env.is_some())] {
            if present {
                return Err(format!("{} cannot be used with --model local/...: the local route gets its endpoint from \"steak-pi local ensure\" and sets a placeholder key itself; to use your own OpenAI-compatible server, name it with another provider, e.g. --model my-server/<id> --base-url ... --api ... --key-env ...", flag));
            }
        }
    }
    if gateway {
        if o.model.is_none() {
            return Err("--base-url needs --model <provider>/<model-id> to name the route".to_string());
        }
        if o.api.is_none() {
            return Err("--base-url needs --api <openai-completions|openai-responses|anthropic-messages>".to_string());
        }
        if o.key_env.is_none() {
            return Err("--base-url needs --key-env <ENV_NAME>".to_string());
        }
    } else {
        for (flag, present, local_ok) in [("--api", o.api.is_some(), false), ("--key-env", o.key_env.is_some(), false), ("--compat", o.compat.is_some(), true), ("--context-window", o.context_window.is_some(), true)] {
            if present && !(local && local_ok) {
                return Err(format!("{} only applies to a gateway route; add --base-url (and --model)", flag));
            }
        }
        if !wire_spelling.is_empty() && !local {
            return Err(format!("--effort {}: the =<wire> spelling only applies to a declared route; add --base-url (and --model)", wire_spelling));
        }
    }
    if o.stock && o.verify.is_some() {
        return Err("--verify cannot be combined with --stock: verify-after-edit is part of the bundle that --stock leaves out".to_string());
    }
    if o.stock && o.long {
        return Err("--long cannot be combined with --stock: the long-work profile switches parts of the bundle that --stock leaves out".to_string());
    }
    if o.long && o.no_subagents {
        return Err("--no-subagents cannot be combined with --long: --long preloads the subagent tools".to_string());
    }
    if o.stock && o.no_finish_guard {
        return Err("--no-finish-guard cannot be combined with --stock: finish-guard is part of the bundle that --stock leaves out".to_string());
    }
    if o.stock && bundle_route(&provider) {
        return Err(format!("--model {}/...: the {} route is part of the bundle that --stock leaves out", provider, provider));
    }
    if bundle_route(&provider) && gateway {
        return Err(format!("--base-url cannot name the {} route: it runs on the local CLI login and takes no endpoint, --api or --key-env", provider));
    }
    Ok(())
}

// Refusal message for an in-session /model switch, or None.
pub fn validate_model_switch(current: &Options, next: &ModelSpec) -> Option<String> {
    if current.provider.clone().unwrap_or_default() == "local" || next.provider == "local" {
        return Some(format!("cannot switch to or from local/... inside a session: local models hold a process lease; restart steak-dsh with --model {}", next.spec));
    }
    if next.provider == "antigravity" {
        return Some(REMOVED_ROUTE.to_string());
    }
    if current.stock && bundle_route(&next.provider) {
        return Some(format!("--model {}/...: the {} route is part of the bundle that --stock leaves out", next.provider, next.provider));
    }
    None
}

fn words(s: &str) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    for w in s.split_whitespace() {
        v.push(w.to_string());
    }
    v
}

#[test]
fn parses_run_options() {
    let p = parse_options(&words("--model a/b/c --effort high=max --base-url https://x.test --api openai-completions --key-env K do --json"), true, "run", "").unwrap();
    assert_eq!(p.options.model, Some("b/c".to_string()));
    assert_eq!(p.options.effort_wire, Some("max".to_string()));
    assert_eq!(p.task.join(" "), "do --json");
}

#[test]
fn refuses_bad_options() {
    for bad in ["--nope x", "--idle-timeout 5 t", "--stock --long t", "--api openai-completions t", "--model local/x --api openai-responses t", "--add-dir rel t", ""] {
        assert!(parse_options(&words(bad), true, "run", "").is_err());
    }
    assert!(parse_options(&words("task"), false, "chat", "").is_err());
}
