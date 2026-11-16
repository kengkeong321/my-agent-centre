//! Port of renderer/lib/paths.js: folder identity on plain strings, Windows rules.
pub fn norm(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}
pub fn same(a: &str, b: &str) -> bool {
    norm(a) == norm(b)
}
pub fn base(p: &str) -> String {
    p.split(['\\', '/']).filter(|s| !s.is_empty()).last().map(str::to_string).unwrap_or_else(|| p.to_string())
}
pub fn parent(p: &str) -> String {
    match p.rfind(['\\', '/']) {
        Some(i) if i > 0 => p[..i].to_string(),
        _ => p.to_string(),
    }
}
pub fn is_under(child: &str, root: &str) -> bool {
    let r = norm(root);
    !r.is_empty() && norm(child).starts_with(&format!("{r}\\"))
}
/// The git work tree holding `p`: the nearest folder at or above it with a `.git` entry (a folder, or a
/// file for worktrees and submodules). None outside a repository. Reads the disk.
pub fn git_root(p: &str) -> Option<String> {
    let mut dir = std::path::Path::new(p.trim_end_matches(['\\', '/']));
    loop {
        if dir.as_os_str().is_empty() {
            return None;
        }
        if dir.join(".git").exists() {
            return Some(dir.to_string_lossy().into_owned());
        }
        dir = dir.parent()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_js() {
        assert_eq!(norm("C:\\"), "c:");
        assert!(same("C:/A/b/", "c:\\a\\B"));
        assert!(same("", ""));
        assert_eq!(base("\\"), "\\");
        assert_eq!(base("C:\\"), "C:");
        assert_eq!(parent("C:\\a"), "C:");
        assert_eq!(parent("abc"), "abc");
        assert!(!is_under("C:\\a\\bc", "C:\\a\\b"));
        assert!(is_under("C:\\a\\b\\c", "c:/a/b"));
        assert!(!is_under("C:\\a", ""));
    }
    #[test]
    fn git_root_walks_up_to_the_repo() {
        let tmp = std::env::temp_dir().join(format!("cdt-gitroot-{}", std::process::id()));
        let repo = tmp.join("repo");
        let sub = repo.join("src-tauri").join("crates");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let repo = repo.to_string_lossy().into_owned();
        assert_eq!(git_root(&sub.to_string_lossy()), Some(repo.clone()));
        assert_eq!(git_root(&format!("{repo}\\")), Some(repo));
        assert_eq!(git_root(""), None);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
