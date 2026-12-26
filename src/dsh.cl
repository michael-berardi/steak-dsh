// Finding the bundle root and dsh, the child environment, the compile cache, and the generated overlay.
use crate::args::Options;
use crate::overlay:: {
    build_rows, sdk_permission_rows
};
use crate::semver:: {
    parse_version, satisfies
};
use crate::sys:: {
    self, Fail
};

const HINT: &str = "install it with: npm i -g @deepseek-ai/dsh";
pub const HOST_ONLY_ENV: [&str; 3] = ["ULTRATERM_UI_TRANSCRIPT_FILE", "ULTRATERM_UI_SESSION_ID", "ULTRATERM_MAIN_SCREEN"];
const CACHE_TTL_SECS: u64 = 2592000;
const CACHE_MAX_FILES: usize = 4096;

// STEAK_DSH_ROOT, else the first folder above the program that holds cordis.patch.yml, else the working folder.
pub fn bundle_root() -> String {
    let set = sys::env("STEAK_DSH_ROOT");
    if !set.is_empty() {
        return set;
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = sys::parent_of(&sys::real_path(&exe.display().to_string()));
        for _ in 0..6 {
            if sys::exists(&format!("{}/cordis.patch.yml", dir)) {
                return dir;
            }
            dir = sys::parent_of(&dir);
        }
    }
    sys::real_path(".")
}

pub fn resolve_dsh() -> Result<String, Fail> {
    let explicit = sys::env("STEAK_DSH_DSH_BIN");
    if !explicit.is_empty() {
        if sys::is_executable(&explicit) {
            return Ok(explicit);
        }
        return Err(Fail {
            code: 78, msg: format!("STEAK_DSH_DSH_BIN points at \"{}\", which is not an executable file; {}", explicit, HINT)
        });
    }
    match sys::which("dsh") {
        Some(p) => Ok(p),
        None => Err(Fail {
            code: 78, msg: format!("dsh was not found on PATH; {} (or point STEAK_DSH_DSH_BIN at it)", HINT)
        }),
    }
}

// The installed package's own version, read from its package.json.
fn packaged_version(bin: &str) -> Option<String> {
    let mut dir = sys::parent_of(&sys::real_path(bin));
    for _ in 0..4 {
        if let Some(m) = sys::read_json(&format!("{}/package.json", dir)) {
            let v = sys::jstr(&m, "version");
            if sys::jstr(&m, "name") == "@deepseek-ai/dsh" && parse_version(&v).is_some() {
                return Some(v);
            }
            return None;
        }
        dir = sys::parent_of(&dir);
    }
    None
}

pub fn version_of(bin: &str) -> Option<String> {
    if let Some(v) = packaged_version(bin) {
        return Some(v);
    }
    let out = std::process::Command::new(bin).arg("--version").stdin(std::process::Stdio::null()).output().ok()?;
    if out.status.code() != Some(0) {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if parse_version(&text).is_some() {
        Some(text)
    } else {
        None
    }
}

// One warning line, never fatal.
pub fn warn_if_out_of_range(bin: &str, version: &Option<String>) {
    match version {
        None => eprintln!("steak-dsh: warning: could not read the dsh version from {}; continuing", bin),
        Some(v) => {
            if !satisfies(v, sys::DSH_RANGE) {
                eprintln!("steak-dsh: warning: dsh {} is outside the supported range \"{}\"; continuing", v, sys::DSH_RANGE);
            }
        }
    }
}

// Telemetry off and host-app variables removed, for every child started after this.
pub fn quiet_env() {
    for name in HOST_ONLY_ENV {
        std::env::remove_var(name);
    }
    std::env::set_var("DSH_TELEMETRY_MODE", "DISABLED");
    std::env::set_var("DO_NOT_TRACK", "1");
}

fn walk(dir: &str, files: &mut Vec<String>, dirs: &mut Vec<String>) {
    for name in sys::list_dir(dir) {
        let full = format!("{}/{}", dir, name);
        // Symlinks are never followed or removed.
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        if meta.is_dir() {
            dirs.push(full.clone());
            walk(&full, files, dirs);
        } else if meta.is_file() {
            files.push(full);
        }
    }
}

fn age_secs(path: &str) -> u64 {
    std::fs::metadata(path).ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).map(|d| d.as_secs()).unwrap_or(0)
}

// Keep files written in the last 30 days, at most 4096 of them; drop empty folders older than a minute.
pub fn prune_compile_cache(dir: &str) {
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => {}
        _ => return,
    }
    let mut files: Vec<String> = Vec::new();
    let mut dirs: Vec<String> = Vec::new();
    walk(dir, &mut files, &mut dirs);
    let mut fresh: Vec<(u64, String)> = Vec::new();
    for f in &files {
        let age = age_secs(f);
        if age > CACHE_TTL_SECS {
            let _ = std::fs::remove_file(f);
        } else {
            fresh.push((age, f.clone()));
        }
    }
    if fresh.len() > CACHE_MAX_FILES {
        fresh.sort_by(|a, b| a.0.cmp(&b.0));
        for item in &fresh[CACHE_MAX_FILES..] {
            let _ = std::fs::remove_file(&item.1);
        }
    }
    dirs.reverse();
    for d in &dirs {
        if sys::list_dir(d).is_empty() && age_secs(d) >= 60 {
            let _ = std::fs::remove_dir(d);
        }
    }
}

// Switch Node's compiled-code cache on for the harness (STEAK_DSH_COMPILE_CACHE=0 turns it off).
pub fn launch_env() {
    quiet_env();
    if sys::env("STEAK_DSH_COMPILE_CACHE") == "0" || !sys::env("NODE_COMPILE_CACHE").is_empty() {
        return;
    }
    let mut base = sys::env("XDG_CACHE_HOME");
    if base.is_empty() {
        base = format!("{}/.cache", sys::home());
    }
    let dir = format!("{}/steak-dsh/compile-cache", base);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    prune_compile_cache(&dir);
    std::env::set_var("NODE_COMPILE_CACHE", &dir);
}

pub struct Overlay {
    pub base: Vec<String>,
    pub user: Vec<String>,
    pub text: String,
    pub generated: String,
    pub root: String,
    pub sdk: bool,
}

fn render(o: &Options, root: &str, sdk: bool) -> Result<String, String> {
    let built = build_rows(o, root);
    for note in &built.notes {
        eprintln!("steak-dsh: {}", note);
    }
    let mut rows = built.rows;
    if sdk {
        for r in sdk_permission_rows(o) {
            rows.push(r);
        }
    }
    if rows.is_empty() {
        return Ok(String::new());
    }
    // JSON is YAML, so the overlay needs no YAML writer.
    serde_json::to_string_pretty(&serde_json::Value::Array(rows)).map_err(|e| format!("cannot write the overlay: {}", e))
}

fn write_generated(text: &str) -> Result<String, String> {
    let mut tmp = sys::env("TMPDIR");
    if tmp.is_empty() {
        tmp = "/tmp".to_string();
    }
    let dir = format!("{}/steak-dsh-{}-{}", tmp.trim_end_matches('/'), std::process::id(), sys::now_ms());
    std::fs::create_dir(&dir).map_err(|e| format!("cannot create {}: {}", dir, e))?;
    sys::set_mode(&dir, 0o700);
    let file = format!("{}/overlay.yml", dir);
    std::fs::write(&file, text).map_err(|e| format!("cannot write {}: {}", file, e))?;
    sys::set_mode(&file, 0o600);
    Ok(file)
}

impl Overlay {
    pub fn new(o: &Options, root: &str, sdk: bool) -> Result<Overlay, String> {
        let mut base: Vec<String> = Vec::new();
        if !o.stock {
            base.push(format!("{}/cordis.patch.yml", root));
        }
        if o.long {
            base.push(format!("{}/long.patch.yml", root));
        }
        let text = render(o, root, sdk)?;
        let generated = if text.is_empty() {
            String::new()
        } else {
            write_generated(&text)?
        };
        Ok(Overlay {
            base, user: o.patches.clone(), text, generated, root: root.to_string(), sdk
        })
    }

    // The files to pass, rewriting a generated overlay a temp cleaner removed.
    pub fn files(&mut self) -> Result<Vec<String>, String> {
        if !self.text.is_empty() && !sys::exists(&self.generated) {
            self.generated = write_generated(&self.text)?;
        }
        let mut all: Vec<String> = Vec::new();
        for f in &self.base {
            if !sys::exists(f) {
                return Err(format!("patch file {} no longer exists", f));
            }
            all.push(f.clone());
        }
        if !self.generated.is_empty() {
            all.push(self.generated.clone());
        }
        for f in &self.user {
            if !sys::exists(f) {
                return Err(format!("patch file {} no longer exists", f));
            }
            all.push(f.clone());
        }
        Ok(all)
    }

    pub fn update(&mut self, o: &Options) -> Result<(), String> {
        let text = render(o, &self.root, self.sdk)?;
        if text != self.text {
            self.cleanup();
            self.text = text;
            if !self.text.is_empty() {
                self.generated = write_generated(&self.text)?;
            }
        }
        let _ = self.files()?;
        Ok(())
    }

    pub fn cleanup(&mut self) {
        if !self.generated.is_empty() {
            let _ = std::fs::remove_dir_all(sys::parent_of(&self.generated));
            self.generated = String::new();
        }
    }
}

#[test]
fn overlay_is_written_and_removed() {
    let mut o = crate::args::default_options();
    o.no_shell = true;
    let mut v = Overlay::new(&o, &bundle_root(), false).unwrap();
    let files = v.files().unwrap();
    let generated = v.generated.clone();
    assert!(files.len() == 2 && sys::exists(&generated));
    v.cleanup();
    assert!(!sys::exists(&generated));
}
