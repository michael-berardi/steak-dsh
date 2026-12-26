// doctor, install, models and the TUI's price lookup.
use std::process:: {
    Command, Stdio
};
use std::os::unix::process::ExitStatusExt;
use crate::args::Options;
use crate::dsh:: {
    quiet_env, resolve_dsh, version_of, warn_if_out_of_range
};
use crate::local;
use crate::sys:: {
    self, Fail
};

const CHECK_PLUGIN: &str = "import(require('node:url').pathToFileURL(process.argv[1]).href).then((m)=>process.exit(typeof m.name==='string'&&Array.isArray(m.inject)&&typeof m.apply==='function'?0:3),(e)=>{console.error(e.message);process.exit(1)})";

// Some(problem) when a plugin does not load or does not have the plugin shape.
fn plugin_problem(file: &str) -> Option<String> {
    let text = match std::fs::read_to_string(file) {
        Ok(s) => s,
        Err(e) => return Some(format!("could not read plugin: {}", e)),
    };
    match Command::new("node").arg("-e").arg(CHECK_PLUGIN).arg(file).stdin(Stdio::null()).output() {
        Ok(o) => match o.status.code() {
            Some(0) => None,
            Some(3) => Some("not a plugin module (needs name, inject, apply)".to_string()),
            _ => Some(String::from_utf8_lossy(&o.stderr).trim().to_string()),
        },
        Err(_) => {
            if text.contains("name") && text.contains("apply") {
                None
            } else {
                Some("not a plugin module (needs name, inject, apply)".to_string())
            }
        }
    }
}

pub fn agy_line() -> String {
    let set = sys::env("STEAK_DSH_AGY_BIN");
    let found = if !set.is_empty() {
        Some(set).filter(|p| sys::is_executable(p))
    } else {
        sys::which("agy")
    };
    match found {
        None => "agy: not found (only needed for --model agy/<id>)".to_string(),
        Some(path) => {
            let a = models_of("agy", "");
            match a.1 {
                None => format!("agy: {} (installed; signed in; {} models)", path, a.0.len()),
                Some((_, detail)) => format!("agy: {} (installed; sign-in not confirmed): {}", path, detail),
            }
        }
    }
}

pub fn doctor_command(root: &str) -> Result<i32, Fail> {
    quiet_env();
    let bin = resolve_dsh()?;
    let version = version_of(&bin);
    println!("dsh: {} ({})", bin, version.clone().unwrap_or("version unknown".to_string()));
    warn_if_out_of_range(&bin, &version);
    let bundle = format!("{}/cordis.patch.yml", root);
    let mut ok = sys::exists(&bundle);
    println!("bundle: {} ({})", bundle, if ok {
        "present"
    } else {
        "MISSING"
    });
    let dir = format!("{}/plugins", root);
    let mut seen = 0;
    for file in sys::list_dir(&dir) {
        if !file.ends_with(".js") {
            continue;
        }
        seen += 1;
        match plugin_problem(&format!("{}/{}", dir, file)) {
            None => println!("plugin {}: ok", file),
            Some(e) => {
                println!("plugin {}: FAILED {}", file, e);
                ok = false;
            }
        }
    }
    if seen == 0 {
        println!("plugins: MISSING ({})", dir);
        ok = false;
    }
    println!("{}", agy_line());
    println!("{}", local::doctor_line());
    println!("{}", local::tuning_line());
    Ok(if ok {
        0
    } else {
        1
    })
}

fn bundles(profile: &str) -> Vec<String> {
    let mut home = sys::env("DSH_HOME").trim().to_string();
    if home.is_empty() {
        home = format!("{}/.dsh", sys::home());
    }
    let mut out: Vec<String> = Vec::new();
    if let Some(v) = sys::read_json(&format!("{}/profiles/{}/package.json", home, profile)) {
        if let Some(list) = v["dsh"]["profile"]["bundles"].as_array() {
            for b in list {
                out.push(b.as_str().unwrap_or("").to_string());
            }
        }
    }
    out
}

pub fn install_command(argv: &Vec<String>, root: &str) -> Result<i32, Fail> {
    let mut profile = "headless".to_string();
    let mut i = 0;
    while i < argv.len() {
        if argv[i] != "--profile" {
            return Err(sys::usage(&format!("unknown install option {}", argv[i])));
        }
        if i + 1 >= argv.len() {
            return Err(sys::usage("--profile needs a name"));
        }
        profile = argv[i + 1].clone();
        i += 2;
    }
    let bin = resolve_dsh()?;
    warn_if_out_of_range(&bin, &version_of(&bin));
    let before = bundles(&profile);
    quiet_env();
    let st = Command::new(&bin).args(&["plugin".to_string(), "--profile".to_string(), profile.clone(), "add".to_string(), root.to_string()]).status()
    .map_err(|e| sys::failed(&format!("could not start dsh ({}): {}", bin, e)))?;
    let code = match st.code() {
        Some(c) => c, None => 128 + st.signal().unwrap_or(1)
    };
    if code == 0 {
        let after = bundles(&profile);
        let mut added: Vec<String> = Vec::new();
        for b in &after {
            if !before.contains(b) {
                added.push(b.clone());
            }
        }
        if added.is_empty() {
            println!("steak-dsh: profile \"{}\" bundles unchanged ({})", profile, if after.is_empty() {
                "none listed".to_string()
            } else {
                after.join(", ")
            });
        } else {
            println!("steak-dsh: profile \"{}\" now enables: {}", profile, added.join(", "));
        }
    }
    Ok(code)
}

fn host(root: &str, args: &[&str]) -> Result<serde_json::Value, String> {
    let mut cmd = Command::new("node");
    cmd.arg(format!("{}/host/models.mjs", root));
    for a in args {
        cmd.arg(*a);
    }
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| format!("could not run node: {}", e))?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let last = text.trim().lines().last().unwrap_or("").to_string();
    serde_json::from_str(&last).map_err(|_| format!("no answer from the route: {}", String::from_utf8_lossy(&out.stderr).trim()))
}

// The ids one route offers, or (code, message).
fn models_of(provider: &str, root: &str) -> (Vec<String>, Option<(String, String)>) {
    let root = if root.is_empty() {
        crate::dsh::bundle_root()
    } else {
        root.to_string()
    };
    let mut ids: Vec<String> = Vec::new();
    match host(&root, &["list", provider]) {
        Ok(v) => {
            if v["error"].is_object() {
                return (ids, Some((sys::jstr(&v["error"], "code"), sys::jstr(&v["error"], "message"))));
            }
            if let Some(list) = v["ids"].as_array() {
                for id in list {
                    let s = id.as_str().unwrap_or("").to_string();
                    if !ids.contains(&s) {
                        ids.push(s);
                    }
                }
            }
            ids.sort();
            (ids, None)
        }
        Err(e) => (ids, Some(("FAILED".to_string(), e))),
    }
}

pub fn models_command(argv: &Vec<String>, root: &str) -> Result<i32, Fail> {
    let mut sources: Vec<String> = vec!["claude-code".to_string(), "openai-codex".to_string(), "agy".to_string()];
    if !local::list_profiles().is_empty() {
        sources.push("local".to_string());
    }
    let mut json = false;
    let mut wanted: Vec<String> = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        if argv[i] == "--json" {
            json = true;
        }
        else if argv[i] == "--provider" {
            i += 1;
            if i >= argv.len() {
                return Err(sys::usage("--provider needs a name"));
            }
            if !sources.contains(&argv[i]) {
                return Err(sys::usage(&format!("--provider must be one of {}, got \"{}\"", sources.join(", "), argv[i])));
            }
            if !wanted.contains(&argv[i]) {
                wanted.push(argv[i].clone());
            }
        } else {
            return Err(sys::usage(&format!("unknown models option {}", argv[i])));
        }
        i += 1;
    }
    quiet_env();
    let providers = if wanted.is_empty() {
        sources
    } else {
        wanted
    };
    let mut models: Vec<String> = Vec::new();
    let mut routes = serde_json::json!( {});
    let mut errors: Vec<String> = Vec::new();
    for p in &providers {
        let answer = if p == "local" {
            (local::list_profiles(), None)
        } else {
            models_of(p, root)
        };
        for id in &answer.0 {
            models.push(format!("{}/{}", p, id));
        }
        match answer.1 {
            Some((code, message)) => {
                errors.push(format!("steak-dsh: {}: no models: {}: {}", p, code, message));
                routes[p.as_str()] = serde_json::json!( {
                    "models": 0, "error": {
                        "code": code, "message": message
                    }
                });
            }
            None => routes[p.as_str()] = serde_json::json!( {
                "models": answer.0.len()
            }),
        }
    }
    if json {
        let doc = serde_json::json!( {
            "models": models, "routes": routes
        });
        println!("{}", serde_json::to_string_pretty(&doc).unwrap_or_default());
    } else {
        for m in &models {
            println!("{}", m);
        }
    }
    for e in &errors {
        eprintln!("{}", e);
    }
    Ok(if errors.is_empty() {
        0
    } else {
        1
    })
}

pub struct Price {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

impl Price {
    pub fn cost(&self, input: i64, output: i64, read: i64, write: i64) -> f64 {
        (input as f64 * self.input + output as f64 * self.output + read as f64 * self.cache_read + write as f64 * self.cache_write) / 1000000.0
    }
}

pub fn price_row(v: &serde_json::Value) -> Option<Price> {
    let input = v["input"].as_f64()?;
    let output = v["output"].as_f64()?;
    if input < 0.0 || output < 0.0 {
        return None;
    }
    Some(Price {
        input, output, cache_read: v["cacheRead"].as_f64().unwrap_or(0.0), cache_write: v["cacheWrite"].as_f64().unwrap_or(0.0)
    })
}

// Never a guess: the harness library's row, zero for an unlisted plan model, else nothing.
pub fn resolve_price(o: &Options, root: &str, bin: &str) -> Option<Price> {
    let provider = o.provider.clone()?;
    let model = o.model.clone()?;
    let plan = provider == "claude-code" || provider == "openai-codex";
    if o.base_url.is_some() && !plan {
        return None;
    }
    let library = if provider == "claude-code" {
        "anthropic".to_string()
    } else {
        provider
    };
    let found = host(root, &["price", bin, library.as_str(), model.as_str()]).ok().and_then(|v| price_row(&v));
    match found {
        Some(p) => Some(p),
        None => if plan {
            Some(Price {
                input: 0.0, output: 0.0, cache_read: 0.0, cache_write: 0.0
            })
        } else {
            None
        },
    }
}

#[test]
fn prices() {
    let p = price_row(&serde_json::json!( {
        "input": 2.0, "output": 10.0, "cacheRead": 0.5
    })).unwrap();
    assert!((p.cost(1000000, 100000, 1000000, 5) - 3.5).abs() < 0.001);
    assert!(price_row(&serde_json::json!( {
        "input": -1.0, "output": 1.0
    })).is_none());
    assert!(price_row(&serde_json::Value::Null).is_none());
}

#[test]
fn doctor_checks_plugin_shape() {
    let root = crate::dsh::bundle_root();
    assert_eq!(plugin_problem(&format!("{}/plugins/rules.js", root)), None);
    assert!(plugin_problem(&format!("{}/nope.js", root)).is_some());
}
