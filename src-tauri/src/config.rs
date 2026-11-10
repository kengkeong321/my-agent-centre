// Port of main/config.js: the bundled config.json is the defaults; <userData>/config.json (copied from
// the defaults the first time) is laid over it. Objects merge key by key; arrays and scalars replace.
use serde_json::{Map, Value};
use std::path::PathBuf;

pub struct Loaded {
    pub config: Value,
    pub path: PathBuf,
    pub error: Option<String>,
}

pub fn deep_merge(base: &Value, over: &Value) -> Value {
    match (base, over) {
        (Value::Object(b), Value::Object(o)) => {
            let mut out: Map<String, Value> = b.clone();
            for (k, v) in o {
                let merged = match b.get(k) {
                    Some(bv) => deep_merge(bv, v),
                    None => v.clone(),
                };
                out.insert(k.clone(), merged);
            }
            Value::Object(out)
        }
        _ => over.clone(),
    }
}

// Bundled files (config.json) sit in the repository root in dev and next to the exe when installed.
pub fn bundled(name: &str) -> PathBuf {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join(name);
    if cfg!(debug_assertions) && dev.exists() {
        return dev;
    }
    std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.join(name))).unwrap_or(dev)
}

pub fn load(user_dir: &std::path::Path) -> Loaded {
    let bundled_path = bundled("config.json");
    let defaults: Value = std::fs::read_to_string(&bundled_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Object(Map::new()));
    let path = user_dir.join("config.json");
    if !path.exists() {
        let _ = std::fs::create_dir_all(user_dir);
        let _ = std::fs::copy(&bundled_path, &path);
    }
    match std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|s| serde_json::from_str::<Value>(&s).map_err(|e| e.to_string())) {
        Ok(user) => Loaded { config: deep_merge(&defaults, &user), path, error: None },
        Err(e) => Loaded { config: defaults, path, error: Some(format!("config.json could not be read, using defaults: {e}")) },
    }
}

#[cfg(test)]
mod tests {
    use super::deep_merge;
    use serde_json::json;

    #[test]
    fn objects_merge_arrays_replace() {
        let a = json!({"ui": {"idleSeconds": 5, "logLimit": 10}, "repos": [1, 2]});
        let b = json!({"ui": {"idleSeconds": 9}, "repos": [3]});
        assert_eq!(deep_merge(&a, &b), json!({"ui": {"idleSeconds": 9, "logLimit": 10}, "repos": [3]}));
    }
}
