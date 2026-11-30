//! The line index behind the editor's ghost text. It learns every line of a project's text files and,
//! given the start of a line being typed, answers with the rest of the most common line that starts
//! that way. Lines count only against files with the same extension. The renderer's
//! lib/ghost-text.js applies the same rule to the open file's own lines; keep the two in step.
use std::collections::{BTreeMap, HashMap};
use std::ops::Bound;

/// Characters a typed prefix needs before anything is suggested.
pub const MIN_PREFIX: usize = 3;
/// A learned line, trimmed, is between these lengths in characters.
pub const MIN_LINE: usize = 4;
pub const MAX_LINE: usize = 200;
/// Candidates looked at per answer; a very common prefix stops here.
pub const SCAN_LIMIT: usize = 2000;
/// Past these the index stops growing.
pub const MAX_FILES: usize = 20_000;
pub const MAX_LINES: usize = 500_000;

/// The lowercase extension of the last path segment, without the dot ("" when there is none).
pub fn ext_of(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).next().unwrap_or("");
    match name.rfind('.') {
        Some(i) if i > 0 => name[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

/// A prefix worth answering: long enough and not only punctuation.
pub fn prefix_ok(prefix: &str) -> bool {
    prefix.chars().count() >= MIN_PREFIX && prefix.chars().any(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The line as learned (trimmed), or None when it is too short or too long.
pub fn keep_line(line: &str) -> Option<&str> {
    let t = line.trim();
    let n = t.chars().count();
    (MIN_LINE..=MAX_LINE).contains(&n).then_some(t)
}

/// Picks the best of (line, count) candidates that start with prefix, in sorted order: the highest
/// count, then the shorter line, then the first. Answers the rest of the line after the prefix.
pub fn pick<'a>(prefix: &str, cands: impl IntoIterator<Item = (&'a str, u32)>) -> Option<String> {
    let mut best: Option<(&str, u32, usize)> = None;
    for (line, count) in cands {
        if line.len() <= prefix.len() || !line.starts_with(prefix) {
            continue;
        }
        let n = line.chars().count();
        let better = match best {
            None => true,
            Some((_, bc, bn)) => count > bc || (count == bc && n < bn),
        };
        if better {
            best = Some((line, count, n));
        }
    }
    best.map(|(l, _, _)| l[prefix.len()..].to_string())
}

#[derive(Default)]
pub struct LineIndex {
    /// extension → learned line → how many times it appears.
    by_ext: HashMap<String, BTreeMap<String, u32>>,
    /// file → (extension, the lines it added).
    files: HashMap<String, (String, Vec<String>)>,
    unique: usize,
}

impl LineIndex {
    pub fn file_count(&self) -> usize {
        self.files.len()
    }
    pub fn line_count(&self) -> usize {
        self.unique
    }

    /// Replaces what the file taught with its new text. False when the file cap is reached and the
    /// file was not learned. Past the line cap only lines already known are counted.
    pub fn set_file(&mut self, rel: &str, text: &str) -> bool {
        self.remove_file(rel);
        if self.files.len() >= MAX_FILES {
            return false;
        }
        let ext = ext_of(rel);
        let map = self.by_ext.entry(ext.clone()).or_default();
        let mut kept = Vec::new();
        for l in text.lines().filter_map(keep_line) {
            if let Some(c) = map.get_mut(l) {
                *c += 1;
            } else if self.unique < MAX_LINES {
                map.insert(l.to_string(), 1);
                self.unique += 1;
            } else {
                continue;
            }
            kept.push(l.to_string());
        }
        self.files.insert(rel.to_string(), (ext, kept));
        true
    }

    pub fn remove_file(&mut self, rel: &str) {
        let Some((ext, lines)) = self.files.remove(rel) else { return };
        let Some(map) = self.by_ext.get_mut(&ext) else { return };
        for l in lines {
            if let Some(c) = map.get_mut(&l) {
                *c -= 1;
                if *c == 0 {
                    map.remove(&l);
                    self.unique -= 1;
                }
            }
        }
    }

    /// The rest of the best learned line starting with prefix, among files with extension ext.
    pub fn suggest(&self, ext: &str, prefix: &str) -> Option<String> {
        if !prefix_ok(prefix) {
            return None;
        }
        let map = self.by_ext.get(ext)?;
        let range = map.range::<str, _>((Bound::Included(prefix), Bound::Unbounded));
        pick(prefix, range.take(SCAN_LIMIT).take_while(|(l, _)| l.starts_with(prefix)).map(|(l, c)| (l.as_str(), *c)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ext_is_lowercase_and_from_the_last_segment() {
        assert_eq!(ext_of("src/A.CS"), "cs");
        assert_eq!(ext_of("a.b/Makefile"), "");
        assert_eq!(ext_of("dir\\x.min.js"), "js");
        assert_eq!(ext_of(".gitignore"), "");
    }

    #[test]
    fn the_most_common_line_wins_then_the_shorter() {
        let mut ix = LineIndex::default();
        ix.set_file("a.js", "showToast('saved');\nshowToast('deleted', 'warn');\n  showToast('saved');\n");
        assert_eq!(ix.suggest("js", "showT").as_deref(), Some("oast('saved');"));
        ix.set_file("b.js", "showToast('deleted', 'warn');\nshowToast('deleted', 'warn');\n");
        assert_eq!(ix.suggest("js", "showT").as_deref(), Some("oast('deleted', 'warn');"));
        let mut t = LineIndex::default();
        t.set_file("c.js", "const abc = 12345;\nconst abc = 1;\n");
        assert_eq!(t.suggest("js", "const abc").as_deref(), Some(" = 1;"));
    }

    #[test]
    fn short_prefixes_lines_and_punctuation_are_ignored() {
        let mut ix = LineIndex::default();
        ix.set_file("a.cs", "abc\n}}}}}}\nreturn result;\n");
        assert_eq!(ix.suggest("cs", "re"), None);
        assert_eq!(ix.suggest("cs", "}}}"), None);
        assert_eq!(ix.suggest("cs", "ab"), None);
        assert_eq!(ix.suggest("cs", "abc"), None, "a three-character line is not learned");
        assert_eq!(ix.suggest("cs", "ret").as_deref(), Some("urn result;"));
        assert_eq!(ix.suggest("cs", "return result;"), None, "nothing left to add");
        let long = format!("x{}", "y".repeat(MAX_LINE));
        ix.set_file("b.cs", &long);
        assert_eq!(ix.suggest("cs", "xyy"), None);
    }

    #[test]
    fn lines_count_only_against_the_same_extension() {
        let mut ix = LineIndex::default();
        ix.set_file("a.cs", "await _db.ExecuteAsync(p);\n");
        assert_eq!(ix.suggest("dart", "await _db"), None);
        assert_eq!(ix.suggest("cs", "await _db").as_deref(), Some(".ExecuteAsync(p);"));
    }

    #[test]
    fn set_and_remove_keep_counts_right() {
        let mut ix = LineIndex::default();
        ix.set_file("a.js", "let first = 1;\nlet first = 1;\n");
        ix.set_file("b.js", "let first = 2;\n");
        assert_eq!(ix.suggest("js", "let fi").as_deref(), Some("rst = 1;"));
        ix.set_file("a.js", "nothing here\n");
        assert_eq!(ix.suggest("js", "let fi").as_deref(), Some("rst = 2;"));
        ix.remove_file("b.js");
        assert_eq!(ix.suggest("js", "let fi"), None);
        assert_eq!(ix.line_count(), 1);
        assert_eq!(ix.file_count(), 1);
    }

    #[test]
    fn the_caps_stop_growth() {
        let mut ix = LineIndex::default();
        for i in 0..MAX_FILES {
            assert!(ix.set_file(&format!("f{i}.txt"), ""));
        }
        assert!(!ix.set_file("one-more.txt", "line one here"));
        assert!(ix.set_file("f0.txt", "line one here"), "a known file can still change");
        let mut lx = LineIndex::default();
        let text: String = (0..MAX_LINES + 5).map(|i| format!("line {i}\n")).collect();
        lx.set_file("big.txt", &text);
        assert_eq!(lx.line_count(), MAX_LINES);
    }
}
