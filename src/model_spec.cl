// Provider-neutral `<provider>/<model-id>` syntax (port of lib/model-spec.js).
#[derive(Clone, Debug)]
pub struct ModelSpec {
    pub provider: String,
    pub model: String,
    pub spec: String,
}

pub fn parse_model_spec(raw: &str) -> Option<ModelSpec> {
    let spec = raw.trim().to_string();
    if spec.is_empty() || spec.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let slash = spec.find('/')?;
    if slash == 0 || slash == spec.len() - 1 {
        return None;
    }
    let provider = spec[..slash].to_string();
    let model = spec[slash + 1..].to_string();
    if model.starts_with("/") || model.ends_with("/") {
        return None;
    }
    Some(ModelSpec {
        provider, model, spec
    })
}

#[test]
fn model_ids_keep_slashes() {
    let m = parse_model_spec(" acme/org/model-1 ").unwrap();
    assert_eq!(m.provider, "acme");
    assert_eq!(m.model, "org/model-1");
    for bad in ["", "a", "/a", "a/", "a//b", "a/b/", "a /b"] {
        assert!(parse_model_spec(bad).is_none());
    }
}
