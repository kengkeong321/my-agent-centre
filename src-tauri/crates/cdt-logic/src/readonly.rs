//! Port of main/readonly.js. Read-only actions: which tool calls only read (files, the web, MCP lookups,
//! read-only shell commands), so plan mode can run them with no permission card (approvals planAutoAllow).
//! The shell check is conservative: anything it cannot prove read-only (an unknown command, a write flag,
//! redirection to a file, command substitution, a script block) is not a read, and the card shows as
//! before. Flags of a command that can write or run something are allowlisted, because a denylist misses
//! attached values (-oFILE), abbreviations (--outp) and flags nobody listed.
use crate::js;
use crate::record_facts::re;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// Tools that only read files or look things up.
pub const READ_TOOLS: &[&str] = &[
    "Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "ToolSearch", "ListAgents", "TaskList", "TaskGet",
    "ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool",
];
/// An MCP tool whose name starts with one of these verbs (mcp__server__get_thing) and holds none of the
/// write words below only reads. "query" is not a verb here: a database server's query tool takes any
/// SQL. This still trusts the tool's name, which its server chooses.
const MCP_READ_VERBS: &[&str] = &["get", "list", "search", "read", "fetch", "find", "view", "describe", "whoami"];
const MCP_WRITE_WORDS: &[&str] = &[
    "or", "and", "create", "update", "upsert", "delete", "remove", "drop", "alter", "insert", "replace", "set", "write", "put",
    "post", "patch", "add", "edit", "modify", "move", "rename", "save", "upload", "send", "run", "exec", "execute", "apply",
    "commit", "push", "merge", "start", "stop", "kill", "cancel", "reset", "clear", "purge", "revoke", "grant",
];

// ───── Shell parsing ────────────────────────────────────────────────────
/// Redirections that write nothing: stderr/stdout to the null device, or one stream into the other.
/// `/^>>?\s*(\/dev\/null|\$null|&[12])(?=$|[\s;|&)])/i` -> the match length.
fn safe_redirect(rest: &[char]) -> Option<usize> {
    if rest.first() != Some(&'>') {
        return None;
    }
    let mut j = if rest.get(1) == Some(&'>') { 2 } else { 1 };
    while rest.get(j).map(|c| js::is_space(*c)).unwrap_or(false) {
        j += 1;
    }
    let starts_ci = |s: &str| -> bool {
        let n = s.chars().count();
        rest.len() >= j + n && rest[j..j + n].iter().zip(s.chars()).all(|(a, b)| a.to_ascii_lowercase() == b)
    };
    let target = if starts_ci("/dev/null") {
        9
    } else if starts_ci("$null") {
        5
    } else if rest.get(j) == Some(&'&') && matches!(rest.get(j + 1), Some('1') | Some('2')) {
        2
    } else {
        return None;
    };
    let end = j + target;
    match rest.get(end) {
        None => Some(end),
        Some(c) if js::is_space(*c) || matches!(c, ';' | '|' | '&' | ')') => Some(end),
        _ => None,
    }
}

/// PowerShell closes a string at a typographic quote too, so a string here may be code there.
fn smart_quote(c: char) -> bool {
    ('\u{2018}'..='\u{201f}').contains(&c)
}

/// Splits a command line into segments (one per command between && || ; | and newlines), each a list of
/// words with their quotes removed. Returns None when the line holds anything that could run or write
/// beyond the plain commands: $( ), backticks, <( ), { }, ( ), a lone & (background or PowerShell's call
/// operator), or a > redirection to a file. Also None for anything that hides where a string ends: an
/// escaped quote, $'...' with its own escapes, and typographic quotes.
pub fn split_command(cmd: &str) -> Option<Vec<Vec<String>>> {
    if cmd.chars().any(smart_quote) {
        return None;
    }
    let s: Vec<char> = cmd.chars().collect();
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    fn end_word(words: &mut Vec<String>, word: &mut String, in_word: &mut bool) {
        if *in_word {
            words.push(std::mem::take(word));
        }
        word.clear();
        *in_word = false;
    }
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        let next = s.get(i + 1).copied();
        if quote == Some('\'') {
            if c == '\'' {
                quote = None;
            } else {
                word.push(c);
            }
            i += 1;
            continue;
        }
        if c == '`' {
            return None;
        }
        if c == '$' && next == Some('(') {
            return None;
        }
        if quote == Some('"') {
            if c == '\\' && next == Some('"') {
                return None;
            }
            if c == '"' {
                quote = None;
            } else {
                word.push(c);
            }
            i += 1;
            continue;
        }
        if c == '\\' && matches!(next, Some('"') | Some('\'')) {
            return None;
        }
        if c == '$' && matches!(next, Some('"') | Some('\'')) {
            return None;
        }
        if c == '(' || c == ')' {
            return None; // a subshell in bash, a nested command in PowerShell
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
            in_word = true;
            i += 1;
            continue;
        }
        if c == '{' || c == '}' {
            return None;
        }
        if c == '\\' && matches!(next, Some('\n') | Some('\r')) {
            i += if next == Some('\r') && s.get(i + 2) == Some(&'\n') { 3 } else { 2 };
            continue;
        }
        if c == '>' || (c == '&' && next == Some('>')) {
            // A digit right before (2>) belongs to the redirection, not to a word.
            if in_word && word.chars().count() == 1 && word.chars().all(|d| d.is_ascii_digit()) {
                word.clear();
                in_word = false;
            }
            let from = if c == '&' { i + 1 } else { i };
            let len = safe_redirect(&s[from..])?;
            end_word(&mut words, &mut word, &mut in_word);
            i += len - if c == '&' { 0 } else { 1 };
            i += 1;
            continue;
        }
        if c == '&' || c == '|' {
            if next == Some(c) {
                i += 1;
            } else if c == '&' {
                return None;
            }
            end_word(&mut words, &mut word, &mut in_word);
            if !words.is_empty() {
                segments.push(std::mem::take(&mut words));
            }
            i += 1;
            continue;
        }
        if c == ';' || c == '\n' || c == '\r' {
            end_word(&mut words, &mut word, &mut in_word);
            if !words.is_empty() {
                segments.push(std::mem::take(&mut words));
            }
            i += 1;
            continue;
        }
        if c == ' ' || c == '\t' {
            end_word(&mut words, &mut word, &mut in_word);
            i += 1;
            continue;
        }
        word.push(c);
        in_word = true;
        i += 1;
    }
    if quote.is_some() {
        return None;
    }
    end_word(&mut words, &mut word, &mut in_word);
    if !words.is_empty() {
        segments.push(words);
    }
    Some(segments)
}

/// The command name of a segment: base name, lower case, no .exe ("C:\Git\bin\git.exe" -> "git"). A bare
/// name resolves through PATH. A path counts only under the system's program folders, so ./cat or a
/// git.exe inside a checkout is not taken for the real command; it gets the name '' and no rule.
static SYSTEM_DIR: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(?:[a-z]:[\\/](?:program files(?: \(x86\))?|windows)[\\/]|/(?:usr/(?:local/)?bin|bin|mingw64/bin|c/program files(?: \(x86\))?|c/windows)/)")
});

fn command_name(w: &str) -> String {
    let has_sep = w.contains(['\\', '/']);
    // The pattern is case-insensitive over ASCII only, so ASCII lower case first is the same test.
    if has_sep && (!SYSTEM_DIR.is_match(&w.to_ascii_lowercase()) || w.contains("..")) {
        return String::new();
    }
    let base = w.rsplit(['\\', '/']).next().unwrap_or("").to_lowercase();
    base.strip_suffix(".exe").map(str::to_string).unwrap_or(base)
}
// ─────────────────────────────────────────────────────────

// ───── Command rules ────────────────────────────────────────────────────
// Each rule takes the arguments (words after the command name) and says whether the call only reads.
fn without(args: &[String], bad: &[&str]) -> bool {
    !args.iter().any(|a| bad.iter().any(|b| a == b || a.starts_with(&format!("{b}="))))
}

fn positionals(args: &[String]) -> usize {
    args.iter().filter(|a| !a.starts_with('-')).count()
}

const GIT_READS: &[&str] = &[
    "status", "log", "diff", "show", "blame", "grep", "ls-files", "ls-tree", "cat-file", "rev-parse", "describe", "shortlog", "rev-list",
    "merge-base", "name-rev", "whatchanged", "help", "version",
];
const GIT_LIST_FLAGS: &[&str] = &[
    "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--list", "-l", "--show-current", "--contains", "--no-contains", "--merged",
    "--no-merged", "--sort", "--points-at", "--format", "--color", "--no-color", "--column", "--no-column",
];

fn git_reads(args: &[String]) -> bool {
    let mut i = 0;
    // git -C <path> is a read of another folder; other global options (-c sets config, which can name a
    // pager or a diff program) are not trusted.
    while args.get(i).map(|a| a == "-C").unwrap_or(false) {
        i += 2;
    }
    let Some(sub) = args.get(i) else { return true };
    let rest: &[String] = args.get(i + 1..).unwrap_or(&[]);
    // --output writes a file; -O<program> / --open-files-in-pager and --ext-diff run a program. git
    // accepts abbreviated long options and an attached -O value, so these match by prefix.
    if rest.iter().any(|a| a.starts_with("--ou") || a.starts_with("--op") || a.starts_with("--ext") || a.starts_with("-O")) {
        return false;
    }
    let sub = sub.as_str();
    if sub == "help" && rest.iter().any(|a| a.starts_with('-')) {
        return false; // -w and -m start a viewer
    }
    if sub == "cat-file" && rest.iter().any(|a| a == "--textconv" || a == "--filters") {
        return false; // run configured programs
    }
    if GIT_READS.contains(&sub) {
        return true;
    }
    if sub == "branch" || sub == "tag" {
        // Only list: every flag is a list flag (or its =value form) and no name is given unless --list is.
        let flags: Vec<&String> = rest.iter().filter(|a| a.starts_with('-')).collect();
        if !flags.iter().all(|a| GIT_LIST_FLAGS.contains(&a.split('=').next().unwrap_or(""))) {
            return false;
        }
        return positionals(rest) == 0
            || flags.iter().any(|a| {
                a.as_str() == "--list" || a.as_str() == "-l" || a.starts_with("--contains") || a.starts_with("--merged") || a.starts_with("--points-at")
            });
    }
    let first = rest.first().map(|s| s.as_str());
    if sub == "remote" {
        return rest.is_empty() || rest.iter().all(|a| a == "-v" || a == "--verbose") || first == Some("show") || first == Some("get-url");
    }
    if sub == "stash" {
        return first == Some("list") || first == Some("show");
    }
    if sub == "worktree" {
        return first == Some("list");
    }
    if sub == "config" {
        // A lookup: --get* / --list, or one bare key (git config user.email); a key and a value sets it.
        let flags: Vec<&String> = rest.iter().filter(|a| a.starts_with('-')).collect();
        let ok_flag = |a: &str| {
            a.starts_with("--get") || ["--list", "-l", "--global", "--local", "--system", "--show-origin", "--show-scope", "--name-only"].contains(&a)
        };
        if !flags.iter().all(|a| ok_flag(a)) {
            return false;
        }
        let n = positionals(rest);
        if flags.iter().any(|a| a.as_str() == "--list" || a.as_str() == "-l") {
            return n == 0;
        }
        if flags.iter().any(|a| a.starts_with("--get")) {
            return n <= 2; // key and an optional value pattern
        }
        return n == 1;
    }
    if sub == "reflog" {
        return rest.is_empty() || first == Some("show") || first.map(|f| f.starts_with('-')).unwrap_or(false);
    }
    false
}

/// sed reads only with -n and a script made of commands that cannot write or run anything: print-style
/// commands and s/// with print-style flags, each with optional line or /regex/ addresses. The w and e
/// commands and flags (and anything else) fail the pattern, wherever they sit in the script.
static SED_SCRIPT: LazyLock<Regex> = LazyLock::new(|| {
    let any = r"[^\n\r\x{2028}\x{2029}]";
    let sp = format!("[{}]", js::SPACE_CLASS);
    let addr = format!(r"(?:[0-9]+|\$|/(?:[^/\\]|\\{any})*/I?)");
    let cmd = format!(r"(?:[pl=dn]|[qQ][0-9]*|s/(?:[^/\\]|\\{any})*/(?:[^/\\]|\\{any})*/[gpiIm0-9]*)");
    let item = format!(r"(?:{addr}(?:,(?:{addr}|\+[0-9]+))?{sp}*!?{sp}*)?{cmd}");
    re(&format!(r"^{sp}*{item}(?:{sp}*;{sp}*{item})*{sp}*;?{sp}*$"))
});
static SED_FLAGS: LazyLock<Regex> = LazyLock::new(|| re(r"^-[nErsuz]+$"));
static SED_FLAGS_E: LazyLock<Regex> = LazyLock::new(|| re(r"^-[nErsuz]*e$"));

fn sed_reads(args: &[String]) -> bool {
    let mut scripts: Vec<Option<String>> = Vec::new();
    let mut rest: Vec<String> = Vec::new();
    let mut quiet = false;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            rest.extend(args[i + 1..].iter().cloned());
            break;
        }
        if a == "--quiet" || a == "--silent" {
            quiet = true;
        } else if a == "--expression" {
            i += 1;
            scripts.push(args.get(i).cloned());
        } else if let Some(s) = a.strip_prefix("--expression=") {
            scripts.push(Some(s.to_string()));
        } else if SED_FLAGS.is_match(a) {
            quiet = quiet || a.contains('n');
        } else if SED_FLAGS_E.is_match(a) {
            quiet = quiet || a.contains('n');
            i += 1;
            scripts.push(args.get(i).cloned());
        } else if a.starts_with('-') && a != "-" {
            return false;
        } else {
            rest.push(a.clone());
        }
        i += 1;
    }
    if scripts.is_empty() && !rest.is_empty() {
        scripts.push(Some(rest[0].clone()));
    }
    quiet && !scripts.is_empty() && scripts.iter().all(|s| s.as_deref().map(|s| SED_SCRIPT.is_match(s)).unwrap_or(false))
}

/// sort writes with -o (also attached, -oFILE, and abbreviated, --out=FILE) and runs a program with
/// --compress-program, so its flags are an allowlist. -k and -t take the rest of the word as their value.
const SORT_LONG: &[&str] = &[
    "--reverse", "--numeric-sort", "--general-numeric-sort", "--human-numeric-sort", "--version-sort", "--month-sort", "--random-sort",
    "--unique", "--stable", "--check", "--merge", "--ignore-case", "--ignore-leading-blanks", "--dictionary-order", "--ignore-nonprinting",
    "--zero-terminated", "--key", "--field-separator",
];
static SORT_SHORT: LazyLock<Regex> = LazyLock::new(|| re(r"^-[bcCdfgiMhmnRrsuVz]*(?:[kt][^\n\r\x{2028}\x{2029}]*)?$"));

fn sort_reads(args: &[String]) -> bool {
    args.iter().all(|a| {
        if a == "-" || a == "--" || !a.starts_with('-') {
            return true;
        }
        if a.starts_with("--") {
            return SORT_LONG.contains(&a.split('=').next().unwrap_or(""));
        }
        SORT_SHORT.is_match(a)
    })
}

static TREE_OUT: LazyLock<Regex> = LazyLock::new(|| re(r"^-[^-]*o"));

/// The rule for a command name, None when it has none.
fn rule(name: &str, args: &[String]) -> Option<bool> {
    Some(match name {
        "cat" | "head" | "tail" | "wc" | "ls" | "dir" | "pwd" | "cd" | "echo" | "printf" | "grep" | "egrep" | "fgrep" | "cut" | "tr" | "diff"
        | "cmp" | "stat" | "du" | "df" | "which" | "where" | "type" | "realpath" | "dirname" | "basename" | "jq" | "column" | "nl" | "true" => true,
        "file" => without(args, &["-C", "--compile"]),
        "rg" => without(args, &["--pre", "--hostname-bin"]),
        "tree" => !args.iter().any(|a| TREE_OUT.is_match(a)),
        "sort" => sort_reads(args),
        // A second name is the output file.
        "uniq" => args.iter().filter(|a| a.as_str() == "-" || !a.starts_with('-')).count() <= 1,
        "find" => without(args, &["-exec", "-execdir", "-delete", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]),
        "sed" => sed_reads(args),
        "git" => git_reads(args),
        _ => return None,
    })
}

/// PowerShell cmdlets that only read (lower case). A Get-* name is not enough: any script on PATH can have one.
const PS_READS: &[&str] = &[
    "select-string", "select-object", "where-object", "sort-object", "measure-object", "format-table", "format-list", "format-wide",
    "out-string", "test-path", "resolve-path", "split-path", "join-path", "convertfrom-json", "convertto-json", "write-output",
    "set-location", "push-location", "pop-location", "get-content", "get-childitem", "get-item", "get-itemproperty",
    "get-itempropertyvalue", "get-location", "get-member", "get-filehash", "get-acl", "get-date", "get-command", "get-alias",
    "get-module", "get-variable", "get-host", "get-process", "get-service", "get-psdrive", "get-volume", "get-disk", "get-culture",
    "get-timezone", "get-uptime", "get-computerinfo", "get-ciminstance", "get-wmiobject", "get-winevent", "get-eventlog",
    "get-nettcpconnection", "get-netipaddress",
    // Aliases of read cmdlets.
    "gc", "gci", "gi", "gl", "gm", "gps", "sls", "select", "measure", "ft", "fl", "sl",
];
// ─────────────────────────────────────────────────────────

/// True when every command in the line only reads.
pub fn is_read_only_command(cmd: &str) -> bool {
    if js::trim(cmd).is_empty() {
        return false;
    }
    let Some(segments) = split_command(cmd) else { return false };
    if segments.is_empty() {
        return false;
    }
    segments.iter().all(|words| {
        let name = command_name(&words[0]);
        let args = &words[1..];
        if let Some(r) = rule(&name, args) {
            return r;
        }
        PS_READS.contains(&name.as_str())
    })
}

static MCP_TOOL: LazyLock<Regex> = LazyLock::new(|| re(r"^mcp__[^\n\r\x{2028}\x{2029}]+?__([^\n\r\x{2028}\x{2029}]+)$"));
static MCP_SPLIT: LazyLock<Regex> = LazyLock::new(|| re(r"[_-]+"));

/// True when the tool call only reads (input is the tool's input, used for shell commands).
pub fn is_read_action(tool: &str, input: &Value) -> bool {
    if READ_TOOLS.contains(&tool) {
        return true;
    }
    if tool == "Bash" || tool == "PowerShell" {
        return match js::get(Some(input), "command") {
            Some(Value::String(c)) => is_read_only_command(c),
            _ => false,
        };
    }
    if let Some(m) = MCP_TOOL.captures(tool) {
        let name = m.get(1).map(|g| g.as_str().to_lowercase()).unwrap_or_default();
        let words: Vec<&str> = MCP_SPLIT.split(&name).collect();
        let first = words.first().copied().unwrap_or("");
        return MCP_READ_VERBS.contains(&first) && !words.iter().any(|w| MCP_WRITE_WORDS.contains(w));
    }
    false
}
