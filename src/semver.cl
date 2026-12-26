// Minimal SemVer for the engines.dsh admission check (port of lib/semver.js).
#[derive(Clone, Debug)]
pub struct Version {
    pub core: Vec<u64>,
    pub pre: Vec<String>,
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

fn is_ident(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

pub fn parse_version(text: &str) -> Option<Version> {
    let mut s = text.trim().to_string();
    if s.starts_with("v") {
        s = s[1..].to_string();
    }
    if let Some(i) = s.find('+') {
        if !is_ident(&s[i + 1..]) {
            return None;
        }
        s = s[..i].to_string();
    }
    let mut pre: Vec<String> = Vec::new();
    if let Some(i) = s.find('-') {
        if !is_ident(&s[i + 1..]) {
            return None;
        }
        for p in s[i + 1..].split('.') {
            pre.push(p.to_string());
        }
        s = s[..i].to_string();
    }
    let mut core: Vec<u64> = Vec::new();
    for p in s.split('.') {
        if !is_digits(p) {
            return None;
        }
        core.push(p.parse::<u64>().ok()?);
    }
    if core.len() != 3 {
        return None;
    }
    Some(Version {
        core, pre
    })
}

// -1, 0 or 1. A release sorts after its prereleases.
fn compare_pre(a: &Vec<String>, b: &Vec<String>) -> i32 {
    if a.is_empty() || b.is_empty() {
        if a.is_empty() && b.is_empty() {
            return 0;
        }
        return if a.is_empty() {
            1
        } else {
            -1
        };
    }
    let mut i = 0;
    while i < a.len() || i < b.len() {
        if i >= a.len() {
            return -1;
        }
        if i >= b.len() {
            return 1;
        }
        let x = &a[i];
        let y = &b[i];
        let xn = is_digits(x);
        let yn = is_digits(y);
        if xn && yn {
            let p = x.parse::<u64>().unwrap_or(0);
            let q = y.parse::<u64>().unwrap_or(0);
            if p != q {
                return if p < q {
                    -1
                } else {
                    1
                };
            }
        } else if xn != yn {
            return if xn {
                -1
            } else {
                1
            };
        } else if x != y {
            return if x < y {
                -1
            } else {
                1
            };
        }
        i += 1;
    }
    0
}

pub fn compare_versions(a: &Version, b: &Version) -> i32 {
    for i in 0..3 {
        if a.core[i] != b.core[i] {
            return if a.core[i] < b.core[i] {
                -1
            } else {
                1
            };
        }
    }
    compare_pre(&a.pre, &b.pre)
}

fn split_comparator(c: &str) -> (String, String) {
    for op in [">=", "<=", ">", "<", "="] {
        if c.starts_with(op) {
            return (op.to_string(), c[op.len()..].trim().to_string());
        }
    }
    ("=".to_string(), c.to_string())
}

// Unparseable input is never satisfied (the caller warns).
pub fn satisfies(version: &str, range: &str) -> bool {
    let Some(v) = parse_version(version) else {
        return false;
    };
    for alternative in range.split("||") {
        let mut count = 0;
        let mut all = true;
        let mut pre_ok = v.pre.is_empty();
        for c in alternative.split_whitespace() {
            count += 1;
            let (op, rest) = split_comparator(c);
            let Some(t) = parse_version(&rest) else {
                all = false;
                continue;
            };
            let cmp = compare_versions(&v, &t);
            let hit = match op.as_str() {
                ">=" => cmp >= 0,
                "<=" => cmp <= 0,
                ">" => cmp > 0,
                "<" => cmp < 0,
                _ => cmp == 0,
            };
            all = all && hit;
            if !t.pre.is_empty() && t.core == v.core {
                pre_ok = true;
            }
        }
        if count > 0 && all && pre_ok {
            return true;
        }
    }
    false
}

#[test]
fn engine_range() {
    let r = ">=0.2.2-rc.1 <0.3.0";
    assert!(satisfies("0.2.2-rc.1", r));
    assert!(satisfies("v0.2.9+build", r));
    assert!(!satisfies("0.3.0", r));
    assert!(!satisfies("0.2.3-rc.1", r));
    assert!(!satisfies("junk", r));
    assert!(satisfies("1.0.0", "2.0.0 || 1.0.0"));
}
