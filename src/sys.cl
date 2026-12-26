// Small system helpers shared by the launcher: files, environment, signals, errors.
use std::sync::atomic:: {
    AtomicI32, Ordering
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DSH_RANGE: &str = ">=0.2.2-rc.1 <0.3.0";
pub const REPO_SLUG: &str = "michael-berardi/steak-dsh";

// Exit code and message of a refused command.
#[derive(Debug)]
pub struct Fail {
    pub code: i32,
    pub msg: String,
}

pub fn usage(msg: &str) -> Fail {
    Fail {
        code: 2, msg: msg.to_string()
    }
}

pub fn failed(msg: &str) -> Fail {
    Fail {
        code: 1, msg: msg.to_string()
    }
}

extern "C" {
    #[axiom]
    fn kill(pid: i32, sig: i32) -> i32;
}

pub static GOT: AtomicI32 = AtomicI32::new(0);

// HUP, INT, QUIT and TERM are noted (handlers are set in main.cl) so children can be stopped and files removed.
pub fn trap_signals() {
    crate::install_handlers();
}

pub fn take_signal() -> i32 {
    GOT.swap(0, Ordering::SeqCst)
}

pub fn kill_group(pid: i32, sig: i32) {
    if pid > 1 {
        unsafe {
            kill(-pid, sig);
        }
    }
}

pub fn pid_alive(pid: i32) -> bool {
    pid > 0 && unsafe {
        kill(pid, 0)
    } == 0
}

pub fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

pub fn home() -> String {
    env("HOME")
}

pub fn is_set(name: &str) -> bool {
    let v = env(name).trim().to_lowercase();
    !(v.is_empty() || v == "0" || v == "false" || v == "no")
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn exists(path: &str) -> bool {
    std::path::Path::new(path).exists()
}

pub fn is_executable(path: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(m) => m.is_file() && m.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

pub fn which(name: &str) -> Option<String> {
    for dir in env("PATH").split(":") {
        if dir.is_empty() {
            continue;
        }
        let p = format!("{}/{}", dir, name);
        if is_executable(&p) {
            return Some(p);
        }
    }
    None
}

pub fn parent_of(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".to_string(),
        Some(i) => path[..i].to_string(),
        None => ".".to_string(),
    }
}

pub fn base_name(path: &str) -> String {
    match path.rfind('/') {
        Some(i) => path[i + 1..].to_string(),
        None => path.to_string(),
    }
}

pub fn real_path(path: &str) -> String {
    match std::fs::canonicalize(path) {
        Ok(p) => p.display().to_string(),
        Err(_) => path.to_string(),
    }
}

// Names (not paths) inside a directory.
pub fn list_dir(path: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(path) {
        for e in entries {
            if let Ok(entry) = e {
                out.push(entry.file_name().to_string_lossy().to_string());
            }
        }
    }
    out.sort();
    out
}

pub fn set_mode(path: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
}

// Write through a private temporary file and rename, so readers never see half a file.
pub fn write_atomic(path: &str, text: &str) -> Result<(), String> {
    let dir = parent_of(path);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {}", dir, e))?;
    let tmp = format!("{}.{}.tmp", path, std::process::id());
    std::fs::write(&tmp, text).map_err(|e| format!("{}: {}", tmp, e))?;
    set_mode(&tmp, 0o600);
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {}", path, e)
    })
}

pub fn read_json(path: &str) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn jstr(v: &serde_json::Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
}
