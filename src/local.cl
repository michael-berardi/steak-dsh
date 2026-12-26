// The local/<id> route: Steak Pi's local manager makes the server ready and takes the lease back afterwards.
use crate::args::Options;
use crate::sys:: {
    self, Fail
};

const KEY_ENV: &str = "STEAK_DSH_LOCAL_KEY";
const MISSING: &str = "the local route needs Steak Pi's local manager (`steak-pi local`), which was not found; install Steak Pi and add a model with `steak-pi local add`, or pass --base-url (with --model <provider>/<id>, --api and --key-env) to use any OpenAI-compatible server yourself";

pub fn resolve_steak_pi() -> Option<String> {
    let explicit = sys::env("STEAK_DSH_STEAK_PI_BIN");
    if !explicit.is_empty() {
        return if sys::is_executable(&explicit) {
            Some(explicit)
        } else {
            None
        };
    }
    sys::which("steak-pi")
}

fn profiles_dir() -> String {
    let mut dir = sys::env("PI_CODING_AGENT_DIR").trim().to_string();
    if dir.is_empty() {
        dir = format!("{}/.pi/agent", sys::home());
    }
    format!("{}/local/profiles", dir)
}

pub fn list_profiles() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for f in sys::list_dir(&profiles_dir()) {
        if f.ends_with(".json") {
            out.push(f[..f.len() - 5].to_string());
        }
    }
    out
}

fn profile_context(id: &str) -> Option<u64> {
    if id.contains("/") || id.contains("..") {
        return None;
    }
    let v = sys::read_json(&format!("{}/{}.json", profiles_dir(), id))?;
    v.get("ctx").and_then(|c| c.as_u64()).filter(|n| *n > 0)
}

pub fn is_loopback(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let host = match rest.find('/') {
        Some(i) => &rest[..i], None => rest
    };
    if host.starts_with("[::1]") {
        return true;
    }
    let name = match host.find(':') {
        Some(i) => &host[..i], None => host
    };
    name == "localhost" || (name.starts_with("127.") && name.chars().all(|c| c.is_ascii_digit() || c == '.'))
}

// The base URL from the "ready: local/<id> at <url>" line.
pub fn parse_ready(stdout: &str, id: &str) -> Result<String, String> {
    for line in stdout.lines() {
        let Some(rest) = line.strip_prefix("ready: local/") else {
            continue;
        };
        let Some(at) = rest.find(" at ") else {
            continue;
        };
        let got = &rest[..at];
        if got != id {
            return Err(format!("\"steak-pi local ensure {}\" answered for local/{}, not local/{}", id, got, id));
        }
        let url = rest[at + 4..].split_whitespace().next().unwrap_or("").to_string();
        if !is_loopback(&url) {
            return Err(format!("\"steak-pi local ensure {}\" gave {}, which is not a server on this machine (http://127.0.0.1, localhost or [::1])", id, url));
        }
        return Ok(url);
    }
    Err(format!("\"steak-pi local ensure {}\" exited 0 but printed no \"ready: local/{} at <baseUrl>\" line", id, id))
}

// Gives the options the declared endpoint. The returned id (empty for other routes) must go to `release`.
pub fn ensure(o: &mut Options) -> Result<String, Fail> {
    if o.provider.clone().unwrap_or_default() != "local" {
        return Ok(String::new());
    }
    let id = o.model.clone().unwrap_or_default();
    let Some(bin) = resolve_steak_pi() else {
        return Err(sys::usage(MISSING));
    };
    let out = std::process::Command::new(&bin).arg("local").arg("ensure").arg(&id).stdin(std::process::Stdio::null()).output()
    .map_err(|e| sys::usage(&format!("could not run {} local ensure {}: {}", bin, id, e)))?;
    if out.status.code() != Some(0) {
        let mut detail = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if detail.is_empty() {
            detail = format!("steak-pi local ensure {} failed", id);
        }
        return Err(Fail {
            code: 2, msg: detail
        });
    }
    match parse_ready(&String::from_utf8_lossy(&out.stdout), &id) {
        Ok(url) => {
            std::env::set_var(KEY_ENV, "local-no-key");
            o.base_url = Some(url);
            o.api = Some("openai-completions".to_string());
            o.key_env = Some(KEY_ENV.to_string());
            if o.context_window.is_none() {
                o.context_window = profile_context(&id);
            }
            Ok(id)
        }
        Err(e) => {
            release(&id);
            Err(sys::usage(&e))
        }
    }
}

pub fn release(id: &str) {
    if id.is_empty() {
        return;
    }
    let Some(bin) = resolve_steak_pi() else {
        return;
    };
    match std::process::Command::new(&bin).arg("local").arg("release").arg(id).output() {
        Ok(out) => {
            if out.status.code() != Some(0) {
                eprintln!("steak-dsh: could not release the local model lease for {}: {}", id, String::from_utf8_lossy(&out.stderr).trim());
            }
        }
        Err(e) => eprintln!("steak-dsh: could not release the local model lease for {}: {}", id, e),
    }
}

pub fn doctor_line() -> String {
    match resolve_steak_pi() {
        Some(b) => format!("steak-pi local: {} (available; profiles: {})", b, list_profiles().len()),
        None => "steak-pi local: not found (only needed for --model local/<id>)".to_string(),
    }
}

// Whether the optional tuner is installed; runs nothing but `uio --version`.
pub fn tuning_line() -> String {
    let explicit = sys::env("STEAK_PI_UIO");
    let found = if !explicit.is_empty() {
        Some(explicit).filter(|p| sys::is_executable(p))
    } else {
        sys::which("uio").or_else(|| Some(format!("{}/.local/bin/uio", sys::home())).filter(|p| sys::is_executable(p)))
    };
    let head = match found {
        Some(b) => {
            let v = std::process::Command::new(&b).arg("--version").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
            format!("{} at {}", if v.is_empty() {
                "uio (version unknown)".to_string()
            } else {
                v
            }, b)
        }
        None => "uio not installed (optional: steak-pi local tune)".to_string(),
    };
    let ids = list_profiles();
    if ids.is_empty() {
        return format!("local tuning: {}; no local profiles", head);
    }
    let mut parts: Vec<String> = Vec::new();
    for id in &ids {
        let at = sys::read_json(&format!("{}/{}.json", profiles_dir(), id)).map(|v| v["uioLastTune"]["at"].as_str().unwrap_or("").to_string()).unwrap_or_default();
        if at.len() >= 10 {
            parts.push(format!("{}: tuned {}", id, &at[..10]));
        } else {
            parts.push(format!("{}: no uio tune record", id));
        }
    }
    format!("local tuning: {}; {}", head, parts.join("; "))
}

#[test]
fn ready_line() {
    assert_eq!(parse_ready("x\nready: local/m at http://127.0.0.1:8/v1 (ok)\n", "m").unwrap(), "http://127.0.0.1:8/v1");
    assert!(parse_ready("ready: local/m at http://example.test/v1", "m").is_err());
    assert!(parse_ready("ready: local/n at http://localhost/v1", "m").is_err());
    assert!(parse_ready("", "m").is_err());
}
