//! Codex's approval requests as the page's permission cards, and the card's answer back as Codex's
//! response. Cards go through cdt-claude's Approvals (hold / reply), so the page needs nothing new: a
//! request becomes a HoldReq whose tool and input the card already knows how to draw, and the
//! PermissionResult that reply() resolves ({ behavior, updatedPermissions? }) is turned into Codex's answer.
//!
//! Card → Codex: allow → accept, always → acceptForSession, deny → decline. item/permissions/requestApproval
//! takes no decision: allow grants the requested profile for the turn, always for the session, deny grants
//! nothing.
use serde_json::{json, Map, Value};

pub const COMMAND: &str = "item/commandExecution/requestApproval";
pub const FILE_CHANGE: &str = "item/fileChange/requestApproval";
pub const PERMISSIONS: &str = "item/permissions/requestApproval";

pub fn is_approval(method: &str) -> bool {
    matches!(method, COMMAND | FILE_CHANGE | PERMISSIONS)
}

/// What the card shows for one request.
#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    pub tool: String,
    pub input: Value,
    pub title: String,
    pub description: String,
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// The card for a request. `item` is the thread item it is about (item/started), when known: a file change
/// request carries only its itemId, the changes are on the item.
pub fn card(method: &str, params: &Value, item: Option<&Value>) -> Card {
    let reason = s(params, "reason");
    match method {
        COMMAND => {
            let mut command = s(params, "command");
            if command.is_empty() {
                command = item.map(|i| s(i, "command")).unwrap_or_default();
            }
            let mut input = Map::new();
            input.insert("command".into(), json!(command));
            if let Some(cwd) = params.get("cwd").filter(|c| c.is_string()) {
                input.insert("cwd".into(), cwd.clone());
            }
            if !reason.is_empty() {
                input.insert("description".into(), json!(reason));
            }
            Card { tool: "Bash".into(), input: Value::Object(input), title: "Codex wants to run a command".into(), description: reason }
        }
        FILE_CHANGE => {
            let changes: Vec<Value> = item.and_then(|i| i.get("changes")).and_then(Value::as_array).cloned().unwrap_or_default();
            let paths: Vec<String> = changes.iter().map(|c| s(c, "path")).filter(|p| !p.is_empty()).collect();
            let body: Vec<String> = changes
                .iter()
                .map(|c| {
                    let kind = c.get("kind").and_then(|k| k.get("type")).and_then(Value::as_str).unwrap_or("update");
                    format!("# {} ({kind})\n{}", s(c, "path"), s(c, "diff"))
                })
                .collect();
            let mut input = Map::new();
            input.insert("file_path".into(), json!(paths.join(", ")));
            input.insert("content".into(), json!(body.join("\n")));
            if let Some(g) = params.get("grantRoot").filter(|g| g.is_string()) {
                input.insert("grantRoot".into(), g.clone());
            }
            let title = if paths.len() == 1 { "Codex wants to change a file".to_string() } else { "Codex wants to change files".to_string() };
            Card { tool: "Write".into(), input: Value::Object(input), title, description: reason }
        }
        _ => {
            let mut input = Map::new();
            input.insert("permissions".into(), params.get("permissions").cloned().unwrap_or(json!({})));
            if let Some(cwd) = params.get("cwd") {
                input.insert("cwd".into(), cwd.clone());
            }
            if !reason.is_empty() {
                input.insert("reason".into(), json!(reason));
            }
            Card { tool: "Permissions".into(), input: Value::Object(input), title: "Codex wants more access".into(), description: reason }
        }
    }
}

/// The card's suggestions: one entry, so the page offers "always" (canAlways is "has suggestions").
pub fn suggestions() -> Value {
    json!([{ "type": "codex", "decision": "acceptForSession" }])
}

/// allow | always | deny from the PermissionResult Approvals::reply resolves.
pub fn answer_of(result: &Value) -> &'static str {
    if result.get("behavior").and_then(Value::as_str) != Some("allow") {
        return "deny";
    }
    match result.get("updatedPermissions").and_then(Value::as_array) {
        Some(p) if !p.is_empty() => "always",
        _ => "allow",
    }
}

/// Codex's response to `method` for a card answer.
pub fn response(method: &str, params: &Value, answer: &str) -> Value {
    if method == PERMISSIONS {
        return match answer {
            "allow" => json!({ "permissions": params.get("permissions").cloned().unwrap_or(json!({})), "scope": "turn" }),
            "always" => json!({ "permissions": params.get("permissions").cloned().unwrap_or(json!({})), "scope": "session" }),
            _ => json!({ "permissions": {}, "scope": "turn" }),
        };
    }
    let decision = match answer {
        "allow" => "accept",
        "always" => "acceptForSession",
        "cancel" => "cancel",
        _ => "decline",
    };
    json!({ "decision": decision })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_map_to_codex_decisions() {
        let allow = json!({ "behavior": "allow", "updatedInput": {} });
        let always = json!({ "behavior": "allow", "updatedInput": {}, "updatedPermissions": [{ "type": "codex" }] });
        let deny = json!({ "behavior": "deny", "message": "no" });
        assert_eq!(answer_of(&allow), "allow");
        assert_eq!(answer_of(&always), "always");
        assert_eq!(answer_of(&deny), "deny");
        assert_eq!(answer_of(&json!({ "behavior": "allow", "updatedPermissions": [] })), "allow");
        assert_eq!(response(COMMAND, &json!({}), "allow"), json!({ "decision": "accept" }));
        assert_eq!(response(FILE_CHANGE, &json!({}), "always"), json!({ "decision": "acceptForSession" }));
        assert_eq!(response(COMMAND, &json!({}), "deny"), json!({ "decision": "decline" }));
        assert_eq!(response(COMMAND, &json!({}), "cancel"), json!({ "decision": "cancel" }));
        let p = json!({ "permissions": { "network": { "enabled": true } } });
        assert_eq!(response(PERMISSIONS, &p, "allow"), json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" }));
        assert_eq!(response(PERMISSIONS, &p, "always")["scope"], "session");
        assert_eq!(response(PERMISSIONS, &p, "deny"), json!({ "permissions": {}, "scope": "turn" }));
    }

    #[test]
    fn cards_use_tools_the_page_draws() {
        let c = card(COMMAND, &json!({ "command": "dir", "cwd": "C:\\w", "reason": "List it." }), None);
        assert_eq!((c.tool.as_str(), c.input["command"].as_str(), c.description.as_str()), ("Bash", Some("dir"), "List it."));
        let item = json!({ "changes": [{ "path": "C:\\w\\a.txt", "kind": { "type": "add" }, "diff": "ok\n" }] });
        let c = card(FILE_CHANGE, &json!({ "itemId": "f" }), Some(&item));
        assert_eq!(c.tool, "Write");
        assert_eq!(c.input["file_path"], "C:\\w\\a.txt");
        assert!(c.input["content"].as_str().unwrap().contains("ok"));
        let c = card(PERMISSIONS, &json!({ "permissions": { "network": { "enabled": true } } }), None);
        assert_eq!(c.tool, "Permissions");
    }
}
