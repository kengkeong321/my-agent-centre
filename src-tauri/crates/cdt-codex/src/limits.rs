//! Codex plan usage as title-bar meter rows, shaped like cdt-claude usage::usage_rows
//! ({ key, label, title, pct, resetsAt }). Codex reports one snapshot per limit id (account/rateLimits/read,
//! account/rateLimits/updated), each with a primary and a secondary window whose length is given in
//! minutes: a free plan's primary window is 30 days, not 5 hours, so labels come from the length.
use serde_json::{json, Map, Value};

/// Folds a snapshot into the store by its limitId. Null fields keep what was known: an update can arrive
/// for another limit (or with nothing in it) and must not blank the meter.
pub fn merge(store: &mut Map<String, Value>, snapshot: &Value) {
    let Some(o) = snapshot.as_object() else { return };
    let id = o.get("limitId").and_then(Value::as_str).unwrap_or("codex").to_string();
    let slot = store.entry(id).or_insert_with(|| json!({}));
    let Some(slot) = slot.as_object_mut() else { return };
    for (k, v) in o {
        if !v.is_null() {
            slot.insert(k.clone(), v.clone());
        }
    }
}

/// Seeds the store from an account/rateLimits/read result.
pub fn merge_read(store: &mut Map<String, Value>, result: &Value) {
    if let Some(by) = result.get("rateLimitsByLimitId").and_then(Value::as_object) {
        for v in by.values() {
            merge(store, v);
        }
    }
    if let Some(rl) = result.get("rateLimits") {
        merge(store, rl);
    }
}

fn window_label(mins: Option<i64>) -> (String, String) {
    match mins {
        Some(300) => ("5H".into(), "5-hour window".into()),
        Some(10080) => ("Week".into(), "this week".into()),
        Some(43200) => ("Month".into(), "30-day window".into()),
        Some(m) if m > 0 && m < 1440 && m % 60 == 0 => (format!("{}H", m / 60), format!("{}-hour window", m / 60)),
        Some(m) if m > 0 && m % 1440 == 0 => (format!("{}D", m / 1440), format!("{}-day window", m / 1440)),
        Some(m) if m > 0 => (format!("{m}m"), format!("{m}-minute window")),
        _ => ("Codex".into(), "usage window".into()),
    }
}

/// Unix seconds → the ISO 8601 string Claude's rows carry.
fn iso(secs: Option<i64>) -> Value {
    secs.and_then(|s| chrono::DateTime::from_timestamp(s, 0)).map(|d| json!(d.to_rfc3339())).unwrap_or(Value::Null)
}

/// Rows for every limit that has a window: the "codex" limit first, then the others by id.
pub fn rows(store: &Map<String, Value>) -> Value {
    let mut ids: Vec<&String> = store.keys().collect();
    ids.sort_by_key(|k| (k.as_str() != "codex", (*k).clone()));
    let mut out = vec![];
    for id in ids {
        let snap = &store[id.as_str()];
        let name = snap.get("limitName").and_then(Value::as_str).filter(|n| !n.is_empty()).map(String::from);
        for which in ["primary", "secondary"] {
            let w = &snap[which];
            let Some(pct) = w.get("usedPercent").and_then(Value::as_f64) else { continue };
            let (label, span) = window_label(w.get("windowDurationMins").and_then(Value::as_i64));
            let title = match &name {
                Some(n) => format!("Codex {n} — {span}"),
                None if id == "codex" => format!("Codex — {span}"),
                None => format!("Codex {id} — {span}"),
            };
            let pct = pct.clamp(0.0, 100.0);
            let pct = if pct.fract() == 0.0 { json!(pct as i64) } else { json!(pct) };
            out.push(json!({ "key": format!("codex:{id}:{which}"), "label": label, "title": title, "pct": pct, "resetsAt": iso(w.get("resetsAt").and_then(Value::as_i64)), "engine": "codex" }));
        }
    }
    Value::Array(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_follow_window_length_and_ignore_blank_updates() {
        let mut st = Map::new();
        merge_read(
            &mut st,
            &json!({ "rateLimits": { "limitId": "codex", "primary": { "usedPercent": 100, "windowDurationMins": 43200, "resetsAt": 1795568819 }, "secondary": null } }),
        );
        merge(&mut st, &json!({ "limitId": "premium", "primary": null, "secondary": null }));
        let r = rows(&st);
        assert_eq!(r.as_array().unwrap().len(), 1);
        assert_eq!(r[0]["label"], "Month");
        assert_eq!(r[0]["pct"], 100);
        assert_eq!(r[0]["key"], "codex:codex:primary");
        assert!(r[0]["resetsAt"].as_str().unwrap().starts_with("2026-11-2"));
        merge(&mut st, &json!({ "limitId": "codex", "primary": { "usedPercent": 12.5, "windowDurationMins": 300 }, "secondary": { "usedPercent": 30, "windowDurationMins": 10080 } }));
        let r = rows(&st);
        assert_eq!((r[0]["label"].as_str(), r[1]["label"].as_str()), (Some("5H"), Some("Week")));
        assert_eq!(r[0]["pct"], 12.5);
        assert!(r[0]["resetsAt"].is_null());
    }
}
