// Update check, notice, install and rollback (docs/updates.md). One anonymous GET at most once a day; an
// installer-managed copy is upgraded by the release's own installer, checked against SHA256SUMS before it runs.
use std::io:: {
    IsTerminal, Write
};
use std::process:: {
    Command, Stdio
};
use std::os::unix::process::CommandExt;
use crate::semver:: {
    compare_versions, parse_version
};
use crate::sys:: {
    self, Fail
};

const DAY_MS: i64 = 86400000;
const KEEP_PREVIOUS_SECS: u64 = 604800;
const LOG_MAX: usize = 262144;
const QUIET_ENV: [&str; 4] = ["CI", "CLAUDECODE", "CODEX_SANDBOX", "GEMINI_CLI"];

fn cache_dir() -> String {
    let mut base = sys::env("XDG_CACHE_HOME");
    if base.is_empty() {
        base = format!("{}/.cache", sys::home());
    }
    format!("{}/steak-dsh", base)
}

fn cache_path() -> String {
    format!("{}/update.json", cache_dir())
}

fn config_path() -> String {
    let mut dir = sys::env("DSH_HOME").trim().to_string();
    if dir.is_empty() {
        dir = format!("{}/.dsh", sys::home());
    }
    format!("{}/steak-dsh.json", dir)
}

pub fn read_cache() -> serde_json::Value {
    match sys::read_json(&cache_path()) {
        Some(v) if v.is_object() => v,
        _ => serde_json::json!( {}),
    }
}
// A cache that cannot be written never breaks a session.
fn put_cache(key: &str, value: serde_json::Value) {
    let mut c = read_cache();
    c[key] = value;
    let _ = sys::write_atomic(&cache_path(), &c.to_string());
}

pub struct Settings {
    pub check: bool,
    pub auto: bool,
    pub asked: bool,
}

pub fn settings() -> Settings {
    let v = sys::read_json(&config_path()).unwrap_or(serde_json::json!( {}));
    let u = &v["updates"];
    Settings {
        check: u["checkAutomatically"].as_bool() != Some(false), auto: u["auto"].as_bool() == Some(true), asked: u["autoAsked"].as_bool() == Some(true)
    }
}
// Keeps every other setting; an unreadable file is never overwritten.
pub fn save_auto(on: bool) -> Result<(), String> {
    let path = config_path();
    let mut v = serde_json::json!( {});
    if sys::exists(&path) {
        v = match sys::read_json(&path) {
            Some(x) if x.is_object() => x,
            _ => return Err(format!("cannot save the setting: {} is not valid JSON; fix or remove it", path)),
        };
    }
    if !v["updates"].is_object() {
        v["updates"] = serde_json::json!( {});
    }
    v["updates"]["auto"] = serde_json::json!(on);
    v["updates"]["autoAsked"] = serde_json::json!(true);
    let text = serde_json::to_string_pretty(&v).map_err(|e| format!("{}", e))?;
    sys::write_atomic(&path, &format!("{}\n", text))
}

pub fn checks_off() -> String {
    for name in QUIET_ENV {
        if sys::is_set(name) {
            return format!("{} is set", name);
        }
    }
    if sys::is_set("STEAK_DSH_NO_UPDATE_CHECK") {
        return "STEAK_DSH_NO_UPDATE_CHECK is set".to_string();
    }
    if !settings().check {
        return format!("updates.checkAutomatically is false in {}", config_path());
    }
    String::new()
}

// Only a stable x.y.z strictly newer than `current`.
pub fn is_newer(current: &str, candidate: &str) -> bool {
    let c = candidate.trim();
    if c.contains("-") || c.contains("+") {
        return false;
    }
    match (parse_version(current), parse_version(c)) {
        (Some(have), Some(next)) => compare_versions(&next, &have) > 0,
        _ => false,
    }
}

pub fn release_notes(body: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in body.lines() {
        let text = line.trim_start_matches(|c: char| c.is_whitespace() || c == '#' || c == '>' || c == '*' || c == '-').trim();
        if text.is_empty() || (text.starts_with("http") && !text.contains(" ")) {
            continue;
        }
        out.push(text.chars().take(160).collect::<String>());
        if out.len() == 3 {
            break;
        }
    }
    out
}

// The latest stable version ("" when the newest release is not stable) and its notes.
pub fn parse_release(body: &str) -> Result<(String, Vec<String>), String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|e| format!("unreadable release record: {}", e))?;
    let tag = sys::jstr(&v, "tag_name");
    let version = tag.trim_start_matches('v').to_string();
    let stable = v["draft"].as_bool() != Some(true) && v["prerelease"].as_bool() != Some(true) && parse_version(&version).is_some() && !version.contains("-");
    if !stable {
        return Ok((String::new(), Vec::new()));
    }
    Ok((version, release_notes(&sys::jstr(&v, "body"))))
}

fn fetch(url: &str, seconds: &str) -> Result<Vec<u8>, String> {
    let out = Command::new("curl").args(&["-fsSL".to_string(), "--max-time".to_string(), seconds.to_string(), "-A".to_string(), "steak-dsh-update-check".to_string(), url.to_string()])
    .stdin(Stdio::null()).output().map_err(|e| format!("could not run curl: {}", e))?;
    if out.status.code() != Some(0) {
        return Err(format!("{} ({})", String::from_utf8_lossy(&out.stderr).trim(), url));
    }
    Ok(out.stdout)
}

// The attempt is recorded before the request, so a cut-off check still counts toward the daily limit.
pub fn check_now() -> Result<(String, Vec<String>), String> {
    put_cache("checkedAt", serde_json::json!(sys::now_ms()));
    let mut url = sys::env("STEAK_DSH_UPDATE_API").trim().to_string();
    if url.is_empty() {
        url = format!("https://api.github.com/repos/{}/releases/latest", sys::REPO_SLUG);
    }
    let result = fetch(&url, "4").and_then(|b| parse_release(&String::from_utf8_lossy(&b)));
    match &result {
        Ok((latest, notes)) => {
            put_cache("latest", serde_json::json!(latest.clone()));
            put_cache("notes", serde_json::json!(notes.clone()));
            put_cache("error", serde_json::Value::Null);
        }
        Err(e) => put_cache("error", serde_json::json!(e.clone())),
    }
    result
}

fn due(cache: &serde_json::Value) -> bool {
    let at = cache["checkedAt"].as_i64().unwrap_or(0);
    let age = sys::now_ms() - at;
    !(at > 0 && age >= 0 && age < DAY_MS)
}

// "installer" (<home>/app/release-x.y.z), "source" (a git checkout) or "unknown".
pub fn install_kind(root: &str) -> String {
    let dir = sys::real_path(root);
    if sys::base_name(&dir).starts_with("release-") && sys::base_name(&sys::parent_of(&dir)) == "app" {
        return "installer".to_string();
    }
    if sys::exists(&format!("{}/.git", dir)) {
        return "source".to_string();
    }
    "unknown".to_string()
}

pub fn update_hint(kind: &str, root: &str) -> String {
    if kind == "installer" {
        return "steak-dsh update".to_string();
    }
    if kind == "source" {
        return format!("git -C {} pull", root);
    }
    format!("curl -fsSL https://github.com/{}/releases/latest/download/install.sh | sh", sys::REPO_SLUG)
}

pub fn expected_sum(sums: &str, name: &str) -> Option<String> {
    for line in sums.lines() {
        let mut parts = line.split_whitespace();
        if let (Some(sum), Some(file)) = (parts.next(), parts.next()) {
            if file.trim_start_matches('*') == name {
                return Some(sum.to_lowercase());
            }
        }
    }
    None
}

fn install_version(version: &str, root: &str, log: &str) -> Result<(), String> {
    if install_kind(root) != "installer" {
        return Err(format!("this copy is not managed by the installer; update it with: {}", update_hint(&install_kind(root), root)));
    }
    let mut base = sys::env("STEAK_DSH_RELEASE_BASE");
    if base.is_empty() {
        base = format!("https://github.com/{}/releases/download/v{}", sys::REPO_SLUG, version);
    }
    let base = base.trim_end_matches('/').to_string();
    let sums = String::from_utf8_lossy(&fetch(&format!("{}/SHA256SUMS", base), "120")?).to_string();
    let script = fetch(&format!("{}/install.sh", base), "120")?;
    let Some(want) = expected_sum(&sums, "install.sh") else {
        return Err("SHA256SUMS has no line for install.sh; nothing was installed".to_string());
    };
    if std::crypto::sha256::hex(&script) != want {
        return Err("checksum mismatch for install.sh; nothing was installed".to_string());
    }
    let home = sys::parent_of(&sys::parent_of(&sys::real_path(root)));
    let dir = format!("{}/update-{}", cache_dir(), std::process::id());
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}", e))?;
    let file = format!("{}/install.sh", dir);
    std::fs::write(&file, &script).map_err(|e| format!("{}", e))?;
    let mut cmd = Command::new("sh");
    cmd.arg(&file).env("STEAK_DSH_HOME", &home).env("STEAK_DSH_VERSION", version);
    let result = if log.is_empty() {
        cmd.status().map(|s| s.code())
    } else {
        cmd.stdin(Stdio::null()).output().map(|o| {
            let mut text = format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
            if text.len() > LOG_MAX {
                text = text.chars().take(LOG_MAX / 4).collect::<String>();
            }
            let _ = std::fs::write(log, text);
            o.status.code()
        })
    };
    let _ = std::fs::remove_dir_all(&dir);
    match result {
        Ok(Some(0)) => Ok(()),
        Ok(code) => Err(format!("the installer exited with {}", code.unwrap_or(-1))),
        Err(e) => Err(format!("could not run the installer: {}", e)),
    }
}

fn spawn_detached(args: &[&str]) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let mut cmd = Command::new(exe.display().to_string());
    for a in args {
        cmd.arg(*a);
    }
    for name in crate::dsh::HOST_ONLY_ENV {
        cmd.env_remove(name);
    }
    let _ = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0).spawn();
}

// At the start of an interactive session on a terminal: check in a detached child, never waited for.
pub fn start_background() {
    if !(std::io::stdout().is_terminal() && std::io::stderr().is_terminal()) || !checks_off().is_empty() {
        return;
    }
    if due(&read_cache()) {
        spawn_detached(&["update", "--background"]);
    }
}

// The newer version to announce, if any.
pub fn available() -> Option<String> {
    let c = read_cache();
    let latest = sys::jstr(&c, "latest");
    if !is_newer(sys::VERSION, &latest) || sys::jstr(&c, "skip") == latest {
        return None;
    }
    Some(latest)
}

// End of a session: notice or opt-in install, then the rollback-copy rule.
pub fn finish_session(root: &str, succeeded: bool) {
    prune_rollback(root, succeeded);
    if !(std::io::stdout().is_terminal() && std::io::stderr().is_terminal()) || !checks_off().is_empty() {
        return;
    }
    let Some(latest) = available() else {
        return;
    };
    let c = read_cache();
    let tried = sys::jstr(&c["auto"], "version") == latest;
    if !tried && settings().auto && install_kind(root) == "installer" {
        put_cache("auto", serde_json::json!( {
            "version": latest.clone(), "state": "started", "at": sys::now_ms()
        }));
        spawn_detached(&["update", "--apply", latest.as_str()]);
        return;
    }
    let state = sys::jstr(&c["auto"], "state");
    if tried && (state == "installed" || (state == "started" && sys::now_ms() - c["auto"]["at"].as_i64().unwrap_or(0) < 3600000)) {
        return;
    }
    if sys::jstr(&c["shown"], "version") == latest && sys::now_ms() - c["shown"]["at"].as_i64().unwrap_or(0) < DAY_MS {
        return;
    }
    put_cache("shown", serde_json::json!( {
        "version": latest.clone(), "at": sys::now_ms()
    }));
    eprintln!("steak-dsh {} available (you have {}) · run: steak-dsh update", latest, sys::VERSION);
    if tried {
        eprintln!("automatic install failed: {} · skip: steak-dsh update --skip", sys::jstr(&c["auto"], "cause"));
    } else {
        eprintln!("turn on automatic updates: steak-dsh update --auto on · skip: steak-dsh update --skip");
    }
}

fn releases_in(app: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in sys::list_dir(app) {
        if let Some(v) = name.strip_prefix("release-") {
            if parse_version(v).is_some() && !v.contains("-") {
                out.push(v.to_string());
            }
        }
    }
    out
}

// Remove the rollback copy once this release finished a session, or 7 days after it became current.
pub fn prune_rollback(root: &str, succeeded: bool) {
    if install_kind(root) != "installer" {
        return;
    }
    let me = sys::real_path(root);
    let app = sys::parent_of(&me);
    let current = format!("{}/current", app);
    if sys::real_path(&current) != me {
        return;
    }
    let age = std::fs::symlink_metadata(&current).ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).map(|d| d.as_secs()).unwrap_or(0);
    if !succeeded && age < KEEP_PREVIOUS_SECS {
        return;
    }
    for v in releases_in(&app) {
        if is_newer(&v, sys::VERSION) {
            let _ = std::fs::remove_dir_all(format!("{}/release-{}", app, v));
        }
    }
}

fn rollback(root: &str) -> Result<i32, Fail> {
    if install_kind(root) != "installer" {
        return Err(sys::failed("rollback works only for a copy the installer manages"));
    }
    let app = sys::parent_of(&sys::real_path(root));
    let current = format!("{}/current", app);
    let active = sys::base_name(&sys::real_path(&current)).replace("release-", "");
    let mut previous = String::new();
    for v in releases_in(&app) {
        if is_newer(&v, &active) && (previous.is_empty() || is_newer(&previous, &v)) {
            previous = v;
        }
    }
    if previous.is_empty() {
        return Err(sys::failed("no previous release is kept (it is removed once the new version has finished a session, or after 7 days)"));
    }
    let target = format!("{}/release-{}", app, previous);
    let check = Command::new(format!("{}/bin/steak-dsh", target)).arg("--version").stdin(Stdio::null()).output();
    let ok = match check {
        Ok(o) => o.status.code() == Some(0) && String::from_utf8_lossy(&o.stdout).trim() == previous, Err(_) => false
    };
    if !ok {
        return Err(sys::failed(&format!("release {} does not start; nothing was changed", previous)));
    }
    let tmp = format!("{}.rollback.{}", current, std::process::id());
    std::os::unix::fs::symlink(&target, &tmp).map_err(|e| sys::failed(&format!("{}", e)))?;
    std::fs::rename(&tmp, &current).map_err(|e| sys::failed(&format!("cannot switch {}: {}", current, e)))?;
    put_cache("skip", serde_json::json!(active.clone()));
    println!("steak-dsh: rolled back to {}; {} is skipped until a newer release", previous, active);
    Ok(0)
}

fn ask(question: &str, by_default: bool) -> bool {
    print!("{}", question);
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    let _ = std::io::stdin().read_line(&mut line);
    let t = line.trim().to_lowercase();
    if t.is_empty() {
        by_default
    } else {
        t == "y" || t == "yes"
    }
}

// `steak-dsh update [--check | --skip | --auto on|off|status | --rollback]`
pub fn update_command(argv: &Vec<String>, root: &str) -> Result<i32, Fail> {
    let flag = argv.get(0).cloned().unwrap_or_default();
    let value = argv.get(1).cloned().unwrap_or_default();
    let takes = flag == "--auto" || flag == "--apply";
    if argv.len() > 2 || (!takes && argv.len() > 1) {
        return Err(sys::usage(&format!("update takes one option, got {}", argv.join(" "))));
    }
    let kind = install_kind(root);
    let log = format!("{}/update.log", cache_dir());
    match flag.as_str() {
        "--auto" => {
            if value == "status" {
                let off = checks_off();
                println!("automatic updates: {}\nupdate checks: {}\nversion: {}", if settings().auto {
                    "on"
                } else {
                    "off"
                }, if off.is_empty() {
                    "on".to_string()
                } else {
                    format!("off ({})", off)
                }, sys::VERSION);
                return Ok(0);
            }
            if value != "on" && value != "off" {
                return Err(sys::usage("update --auto needs on, off or status"));
            }
            save_auto(value == "on").map_err(|e| sys::failed(&e))?;
            if value == "off" {
                let _ = std::fs::remove_file(&log);
            }
            println!("automatic updates: {}", value);
            return Ok(0);
        }
        "--rollback" => return rollback(root),
        "--background" => {
            let _ = check_now();
            return Ok(0);
        }
        "--apply" => {
            if !is_newer(sys::VERSION, &value) {
                return Err(sys::usage("update --apply needs a newer x.y.z version"));
            }
            let _ = std::fs::create_dir_all(cache_dir());
            let lock = format!("{}/update-install.lock", cache_dir());
            let holder = std::fs::read_to_string(&lock).ok().and_then(|s| s.trim().parse::<i32>().ok()).unwrap_or(0);
            if sys::pid_alive(holder) {
                return Ok(0);
            }
            let _ = std::fs::write(&lock, format!("{}", std::process::id()));
            let result = install_version(&value, root, &log);
            let _ = std::fs::remove_file(&lock);
            let (state, cause, code) = match result {
                Ok(()) => ("installed", String::new(), 0), Err(e) => ("failed", e, 1)
            };
            put_cache("auto", serde_json::json!( {
                "version": value.clone(), "state": state, "at": sys::now_ms(), "cause": cause
            }));
            return Ok(code);
        }
        "--check" | "--skip" | "" => {}
        _ => return Err(sys::usage(&format!("unknown update option {} (try steak-dsh --help)", flag))),
    }
    let cached = read_cache();
    let (latest, notes) = if flag == "--skip" && !due(&cached) && !sys::jstr(&cached, "latest").is_empty() {
        (sys::jstr(&cached, "latest"), Vec::new())
    } else {
        check_now().map_err(|e| sys::failed(&format!("update check failed: {}", e)))?
    };
    if !is_newer(sys::VERSION, &latest) {
        println!("steak-dsh {} is up to date", sys::VERSION);
        return Ok(0);
    }
    if flag == "--check" {
        println!("steak-dsh {} available (you have {}) · run: {}", latest, sys::VERSION, update_hint(&kind, root));
        return Ok(10);
    }
    if flag == "--skip" {
        put_cache("skip", serde_json::json!(latest.clone()));
        println!("steak-dsh: {} skipped; a newer release will be announced again", latest);
        return Ok(0);
    }
    println!("steak-dsh {} → {}", sys::VERSION, latest);
    for line in &notes {
        println!("  {}", line);
    }
    if kind != "installer" {
        return Err(sys::failed(&format!("this copy is not managed by the installer; update it with: {}", update_hint(&kind, root))));
    }
    let tty = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    if tty && !ask(&format!("Install {} now? [Y/n] ", latest), true) {
        println!("nothing was changed");
        return Ok(0);
    }
    install_version(&latest, root, "").map_err(|e| sys::failed(&format!("update failed: {}", e)))?;
    println!("steak-dsh {} installed; it applies from the next launch", latest);
    let s = settings();
    if tty && !s.auto && !s.asked {
        let on = ask("Install future updates automatically? [y/N] ", false);
        match save_auto(on) {
            Ok(()) => {
                if on {
                    println!("automatic updates: on (turn off: steak-dsh update --auto off)");
                }
            }
            Err(e) => eprintln!("steak-dsh: {}", e),
        }
    }
    Ok(0)
}

#[test]
fn versions_notes_and_sums() {
    assert!(is_newer("0.26.0", "0.26.1") && is_newer("0.26.0", "v1.0.0"));
    for no in ["0.26.0", "0.25.9", "0.27.0-rc.1", "next", ""] {
        assert!(!is_newer("0.26.0", no));
    }
    let (v, notes) = parse_release("{\"tag_name\":\"v1.2.3\",\"body\":\"# Title\\n\\n- one\\nhttps://x.test\\n- two\\n- three\"}").unwrap();
    assert_eq!(v, "1.2.3");
    assert_eq!(notes.join("|"), "Title|one|two");
    assert_eq!(parse_release("{\"tag_name\":\"v2.0.0\",\"prerelease\":true}").unwrap().0, "");
    assert!(parse_release("nope").is_err());
    assert_eq!(expected_sum("AB  install.sh\ncd *x", "install.sh").unwrap(), "ab");
    assert!(expected_sum("ab other", "install.sh").is_none());
}

#[test]
fn kinds() {
    assert_eq!(install_kind("/nowhere/app/release-1.0.0"), "installer");
    assert_eq!(install_kind("/nowhere"), "unknown");
    assert!(update_hint("unknown", "/x").contains("install.sh"));
}
