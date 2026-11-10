//! Port of main/defined-agents.js. The agent types the office gives a desk to:
//! <home>/.claude/agents/*.md plus the folder's own .claude/agents/*.md. The name is the frontmatter's
//! `name:`, else the file name.
use crate::node;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

pub const CHANNELS: &[&str] = &["agents:defined"];

/// The names, sorted and without duplicates. home: the user's home folder (app.getPath('home')).
pub fn defined_agents(project: Option<&str>, home: &Path) -> Vec<String> {
    let mut dirs: Vec<PathBuf> = vec![home.join(".claude").join("agents")];
    if let Some(p) = project.filter(|p| !p.is_empty()) {
        dirs.push(Path::new(p).join(".claude").join("agents"));
    }
    let name_re = regex::Regex::new(r#"(?m)^name:\s*["']?([^"'\r\n]+)"#).ok();
    let mut names = BTreeSet::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let f = e.file_name().to_string_lossy().into_owned();
            if !f.ends_with(".md") {
                continue;
            }
            // Unreadable: the file name will do.
            let text = std::fs::read(e.path()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
            let head = node::utf16_prefix(&text, 2000);
            let m = name_re.as_ref().and_then(|r| r.captures(head)).and_then(|c| c.get(1)).map(|m| m.as_str().to_string());
            let n = m.unwrap_or_else(|| f[..f.len() - 3].to_string());
            names.insert(node::js_trim(&n).to_string());
        }
    }
    names.into_iter().collect()
}

/// main.js agents:defined: (req) -> definedAgents(req.project, home).
pub async fn call(name: &str, args: &[Value], _window: &str) -> cdt_core::CallResult {
    match name {
        "agents:defined" => {
            let req = node::arg(args, 0);
            let project = node::str_or_empty(node::field(&req, "project"));
            Ok(json!(defined_agents(Some(&project), &cdt_core::dirs::home())))
        }
        _ => Err(crate::unknown(name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_and_project_agents_sorted_and_deduped() {
        let home = tempfile::tempdir().unwrap();
        let proj = tempfile::tempdir().unwrap();
        let hd = home.path().join(".claude").join("agents");
        let pd = proj.path().join(".claude").join("agents");
        std::fs::create_dir_all(&hd).unwrap();
        std::fs::create_dir_all(&pd).unwrap();
        std::fs::write(hd.join("zeta.md"), "---\nname: \"bantu-web\"\n---\n").unwrap();
        std::fs::write(hd.join("plain.md"), "no frontmatter").unwrap();
        std::fs::write(hd.join("notes.txt"), "name: skip").unwrap();
        std::fs::write(pd.join("x.md"), "---\nname: bantu-web  \n").unwrap();
        std::fs::write(pd.join("y.md"), "---\nname: 'alpha'\n").unwrap();
        let got = defined_agents(Some(&proj.path().to_string_lossy()), home.path());
        assert_eq!(got, ["alpha", "bantu-web", "plain"]);
        assert_eq!(defined_agents(None, home.path()), ["bantu-web", "plain"]);
    }
}
