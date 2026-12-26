// Renderer for the dsh headless --json event stream (port of lib/render.js).

#[derive(Clone, Debug)]
pub struct Totals {
    pub turns: i64,
    pub tokens: i64,
}

fn paint(text: &str, code: &str, color: bool) -> String {
    if color {
        format!("{}{}\x1b[0m", code, text)
    } else {
        text.to_string()
    }
}

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max - 1).collect();
    out.push('…');
    out
}

fn one_line(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    words.join(" ")
}

fn value_text(v: &serde_json::Value) -> String {
    match v.as_str() {
        Some(s) => s.to_string(),
        None => {
            if v.is_null() {
                "\"\"".to_string()
            } else {
                v.to_string()
            }
        }
    }
}

// One short representative argument for a tool-call line.
pub fn short_args(input: &serde_json::Value) -> String {
    if input.is_null() {
        return String::new();
    }
    if let Some(s) = input.as_str() {
        return clip(&one_line(s), 80);
    }
    for key in ["command", "file_path", "path", "pattern", "url", "query", "prompt", "task"] {
        if let Some(s) = input[key].as_str() {
            return clip(&one_line(s), 80);
        }
    }
    if let Some(map) = input.as_object() {
        for (_, v) in map {
            if let Some(s) = v.as_str() {
                return clip(&one_line(s), 80);
            }
        }
    }
    clip(&one_line(&input.to_string()), 80)
}

pub fn render_event(event: &serde_json::Value, color: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    match event["type"].as_str().unwrap_or("") {
        "text" => {
            let t = event["text"].as_str().unwrap_or("");
            if !t.is_empty() {
                out.push(t.to_string());
            }
        }
        "tool_call" => {
            let line = format!("> {}: {}", value_text(&event["tool"]), short_args(&event["input"]));
            out.push(paint(&line, "\x1b[2m", color));
        }
        "tool_result" => {
            if event["status"].as_str() == Some("error") {
                let line = format!("! {}", clip(&one_line(&value_text(&event["result"])), 200));
                out.push(paint(&line, "\x1b[31m", color));
            }
        }
        "error" => {
            let msg = if event["message"].is_null() {
                "unknown error".to_string()
            } else {
                value_text(&event["message"])
            };
            out.push(paint(&format!("error: {}", one_line(&msg)), "\x1b[31m", color));
        }
        _ => {}
    }
    out
}

pub fn count_event(totals: &mut Totals, event: &serde_json::Value) {
    if event["type"].as_str() != Some("status") {
        return;
    }
    let phase = event["phase"].as_str().unwrap_or("");
    if phase == "turn_end" {
        totals.turns += 1;
    }
    if phase == "step_end" {
        let u = &event["usage"];
        totals.tokens += match u["totalTokens"].as_i64() {
            Some(n) => n,
            None => u["inputTokens"].as_i64().unwrap_or(0) + u["outputTokens"].as_i64().unwrap_or(0),
        };
    }
}

pub fn summary_line(totals: &Totals, color: bool) -> String {
    let s = if totals.turns == 1 {
        ""
    } else {
        "s"
    };
    paint(&format!("{} turn{}, {} tokens", totals.turns, s, totals.tokens), "\x1b[2m", color)
}

#[test]
fn renders_and_counts() {
    let call: serde_json::Value = serde_json::from_str("{\"type\":\"tool_call\",\"tool\":\"bash\",\"input\":{\"command\":\"ls   -l\"}}").unwrap();
    assert_eq!(render_event(&call, false)[0], "> bash: ls -l");
    let step: serde_json::Value = serde_json::from_str("{\"type\":\"status\",\"phase\":\"step_end\",\"usage\":{\"inputTokens\":2,\"outputTokens\":3}}").unwrap();
    let mut t = Totals {
        turns: 1, tokens: 0
    };
    count_event(&mut t, &step);
    assert_eq!(summary_line(&t, false), "1 turn, 5 tokens");
}
