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
}
