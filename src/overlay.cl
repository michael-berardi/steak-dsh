// The generated dsh overlay rows (port of lib/overlay.js). JSON is valid YAML, so JSON text is emitted.
use crate::args::Options;
use serde_json:: {
    json, Value
};

// Compat switches dsh refuses on a declared gateway route; they are left out with a note.
const WITHHELD_COMPAT: [&str; 14] = [
"sendSessionAffinityHeaders", "sessionAffinityFormat", "openRouterRouting", "vercelGatewayRouting", "zaiToolStream",
"supportsOpenAIGrammarTools", "supportsMidConvoSystemMessages", "supportsMidConvoToolAdditions",
"supportsMidConvoToolChanges", "supportsMidConvoEffort", "supportsAdditionalTools", "supportsToolSearch",
"supportsExplicitPromptCacheMode", "allowedFallbackModels",
];

pub struct Rows {
    pub rows: Vec<Value>,
    pub notes: Vec<String>,
}

fn disabled(id: &str) -> Value {
    json!( {
        "id": id, "disabled": true
    })
}

fn file_url(path: &str) -> String {
    let mut out = "file://".to_string();
    for c in path.chars() {
        match c {
            '%' => out.push_str("%25"),
            ' ' => out.push_str("%20"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            _ => out.push(c),
        }
    }
    out
}

pub fn build_rows(o: &Options, root: &str) -> Rows {
    let mut rows: Vec<Value> = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    let model = o.model.clone().unwrap_or_default();
    let provider = o.provider.clone().unwrap_or_default();
    if o.base_url.is_some() {
        let mut m = json!( {
            "id": model.clone()
        });
        if let Some(n) = o.context_window {
            m["contextWindow"] = json!(n);
        }
        // A declared gateway model has no catalog entry, so dsh would refuse an effort it was not told about.
        if let Some(effort) = &o.effort {
            if effort != "off" {
                let mut efforts = json!( {
                    "off": null
                });
                efforts[effort.as_str()] = json!(o.effort_wire.clone().unwrap_or(effort.clone()));
                m["reasoningEfforts"] = efforts;
            }
        }
        let mut route = json!( {
            "apiKeyEnv": o.key_env.clone().unwrap_or_default(),
            "api": o.api.clone().unwrap_or_default(),
            "baseURL": o.base_url.clone().unwrap_or_default(),
            "models": [m],
        });
        if let Some(compat) = &o.compat {
            let mut kept = json!( {});
            let mut count = 0;
            let mut dropped: Vec<String> = Vec::new();
            if let Some(map) = compat.as_object() {
                for (key, value) in map {
                    if value.is_null() || WITHHELD_COMPAT.iter().any(|w| *w == key.as_str()) {
                        dropped.push(key.clone());
                    } else {
                        kept[key.as_str()] = value.clone();
                        count += 1;
                    }
                }
            }
            if count > 0 {
                route["compat"] = kept;
            }
            if !dropped.is_empty() {
                notes.push(format!("compat {} cannot be set on a declared dsh route and was left out", dropped.join(", ")));
            }
        }
        let mut providers = json!( {});
        providers[provider.as_str()] = route;
        rows.push(json!( {
            "id": "llm-pi-ai", "config": {
                "providers": providers
            }
        }));
    }
    if o.model.is_some() {
        let mut config = json!( {
            "provider": provider.clone(), "model": model.clone()
        });
        if let Some(effort) = &o.effort {
            config["reasoningEffort"] = json!(effort.clone());
        }
        rows.push(json!( {
            "id": "agent-default-model", "config": config
        }));
    }
    if o.no_shell {
        for id in ["tool-bash", "tool-pwsh", "tool-jobs"] {
            rows.push(disabled(id));
        }
        // Without an explicit --verify, verify-after-edit would reopen the shell from a project config.
        if !o.stock && o.verify.is_none() {
            rows.push(disabled("steak-verify-after-edit"));
        }
    }
    if o.no_subagents {
        for id in ["tool-subagent", "tool-subagent-fork", "tool-subagent-control"] {
            rows.push(disabled(id));
        }
        if !o.stock {
            rows.push(disabled("steak-more-tools"));
        }
    }
    if o.no_finish_guard {
        rows.push(disabled("steak-finish-guard"));
    }
    if !o.owned_paths.is_empty() {
        let plugin = file_url(&format!("{}/plugins/owned-paths.js", root));
        rows.push(json!( {
            "insert": [ {
                "id": "steak-owned-paths", "name": plugin, "config": {
                    "paths": o.owned_paths.clone()
                }
            }]
        }));
    }
    if let Some(v) = &o.verify {
        rows.push(json!( {
            "id": "steak-verify-after-edit", "config": {
                "command": v.clone()
            }
        }));
    }
    Rows {
        rows, notes
    }
}

// Permission rows for the SDK profile (tui): the chosen preset becomes the default.
pub fn sdk_permission_rows(o: &Options) -> Vec<Value> {
    let ask = if o.approval_policy == "ask" {
        "ask"
    } else {
        "never"
    };
    let preset = o.permission.clone();
    let policy = if preset == "danger-full-access" {
        "never"
    } else {
        ask
    };
    let presets = json!( {
        "read-only": {
            "sandbox": "read-only", "approval": ask
        },
        "workspace-write": {
            "sandbox": "workspace-write", "approval": ask
        },
        "danger-full-access": {
            "sandbox": "danger-full-access", "approval": "never"
        },
    });
    let mut rows: Vec<Value> = Vec::new();
    rows.push(json!( {
        "id": "approval", "config": {
            "policy": policy
        }
    }));
    rows.push(json!( {
        "id": "permission", "config": {
            "defaultPreset": preset, "presets": presets
        }
    }));
    rows
}

// The dsh headless argument list for one run of `task` words.
pub fn headless_args(o: &Options, files: &Vec<String>, task: &Vec<String>) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    args.push("headless".to_string());
    for f in files {
        args.push("--patch".to_string());
        args.push(f.clone());
    }
    if o.json {
        args.push("--json".to_string());
    }
    args.push("--permission-mode".to_string());
    args.push(o.permission.clone());
    args.push("--approval-policy".to_string());
    args.push(o.approval_policy.clone());
    for dir in &o.add_dirs {
        args.push("--add-dir".to_string());
        args.push(dir.clone());
    }
    if let Some(id) = &o.session_id {
        args.push("--session-id".to_string());
        args.push(id.clone());
    }
    // Everything after -- is task text, so task words are never parsed as dsh flags.
    args.push("--".to_string());
    for t in task {
        args.push(t.clone());
    }
    args
}

#[test]
fn rows_and_args() {
    let mut o = crate::args::default_options();
    o.provider = Some("p".to_string());
    o.model = Some("m".to_string());
    o.base_url = Some("https://x.test".to_string());
    o.compat = Some(json!( {
        "zaiToolStream": true, "a": 1
    }));
    o.no_shell = true;
    let r = build_rows(&o, "/r");
    assert_eq!(r.rows.len(), 6);
    assert_eq!(r.notes.len(), 1);
    assert_eq!(r.rows[0]["config"]["providers"]["p"]["compat"]["a"].as_i64(), Some(1));
    let a = headless_args(&o, &Vec::new(), &Vec::new());
    assert_eq!(a.join(" "), "headless --permission-mode danger-full-access --approval-policy never --");
    assert_eq!(sdk_permission_rows(&o)[1]["config"]["defaultPreset"].as_str(), Some("danger-full-access"));
}
