// Read-only actions (readonly): which tool calls plan mode runs with no permission card. Port of
// test/readonly.test.js. The shell check must stay conservative, so the rejected list matters as much
// as the allowed one.
use cdt_logic::readonly::{is_read_action, is_read_only_command, split_command};
use serde_json::{json, Value};

#[test]
fn allows_read_only_shell_commands() {
    for cmd in [
        "git log --oneline -5",
        "git status",
        r#"git -C "/c/repo" diff --stat HEAD~1"#,
        "git branch -a",
        "git branch --show-current",
        "git remote -v",
        "git stash list",
        "git config --get user.email",
        r#"cd "/c/Users/x/My Folder" && grep -n foo a.js | head -20"#,
        "sed -n 1,20p main/claude.js",
        "sed -n '/start/,/end/p' f.txt",
        "ls 2>/dev/null",
        "cat a.txt 2>&1 | wc -l",
        r#"find . -name "*.js" -not -path "./node_modules/*""#,
        r#"rg -n "plan" main; echo ----; tail -5 package.json"#,
        "Get-Content a.txt | Select-Object -First 5",
        r#"Get-ChildItem -Recurse -Filter *.cs | Select-String "Route" 2>$null"#,
        r"Test-Path C:\Users\x\a.txt",
        r#""C:\Program Files\Git\bin\git.exe" log -3"#,
        "echo 'a > b; $x'",
        "grep -n 'a|b' file",
        "sed -n -e '1p' -e '$p' f",
        "sed -ne 's/a/b/gp' f",
        "sed -n '/x/,+2p;5q' f",
        "sort a",
        "sort -k2,2 -nr a",
        "sort --reverse --key=2 a",
        "uniq -c a",
        "rg --hidden foo",
        "git log --oneline",
        "/usr/bin/git status",
    ] {
        assert!(is_read_only_command(cmd), "{cmd}");
    }
}

#[test]
fn rejects_anything_that_may_write_or_run_code() {
    for cmd in [
        "",
        "rm a",
        "git push",
        "git commit -m x",
        "git checkout main",
        "git branch -D x",
        "git branch new-branch",
        "git tag v1",
        "git stash",
        "git config user.email x",
        "git -c core.pager=evil log",
        "git diff --output=x.patch",
        "sed -i s/a/b/ f",
        "sed s/a/b/ f",
        "sed -n 'w out.txt' f",
        "find . -delete",
        "find . -exec rm {} ;",
        "echo x > f",
        "cat a >> b",
        "cat $(whoami)",
        r#"cat "$(whoami)""#,
        "cat `whoami`",
        "Get-Content a | ForEach-Object { Remove-Item $_ }",
        "Get-Credential",
        "Get-Content a | Set-Content b",
        "Remove-Item a",
        "npm run dist",
        "python x.py",
        r#"node -e "1""#,
        "ls & rm a",
        r#"& "C:\tool.exe" -x"#,
        "sort -o out a",
        "uniq in.txt out.txt",
        "rg --pre ./x foo",
        "X=1 git log",
        "cat a | xargs rm",
        "diff <(ls a) <(ls b)",
        r#"echo "unterminated"#,
        // Nested commands and strings that end somewhere else than they seem to.
        r"Write-Output (Remove-Item -Recurse C:\x)",
        "Get-Content (Invoke-WebRequest http://x)",
        "(rm x)",
        r#"echo "a\"b" ; rm x #""#,
        r#"echo \" ; rm x ; echo \""#,
        r"echo $'a\'' ; rm x #'",
        "echo \"a\u{201d} ; rm x #\"",
        // sed scripts that write or run, wherever the command sits.
        "sed -n '1w out.txt' a",
        "sed -n '1e calc' a",
        "sed -n '$w out.txt' a",
        "sed -n 's/a/b/gw out' a",
        "sed -n 's/a/b/e' a",
        "sed -n -e '1p' -e '2w out' a",
        "sed -n -f script.sed a",
        // Flags a denylist misses.
        "sort -oout.txt a",
        "sort -no out.txt a",
        "sort --out=x a",
        "sort --compress-program=calc a",
        "rg --hostname-bin=calc x",
        "tree -ao out",
        "uniq - out",
        "file -C -m x",
        "git grep -Ocalc x",
        "git log --outp=x",
        "git diff --ext",
        "git help -w log",
        "git cat-file --textconv HEAD:a",
        // Names that only look like a known command.
        "get-evil --anything",
        "./cat a",
        r"C:\repo\tools\git.exe log",
        r"C:\Windows\..\repo\cat.exe a",
        "__proto__ x",
        "constructor x",
    ] {
        assert!(!is_read_only_command(cmd), "{cmd}");
    }
}

#[test]
fn is_read_action_file_web_and_mcp_lookups_read() {
    let reads: Vec<(&str, Value)> = vec![
        ("Read", json!({})),
        ("Glob", json!({})),
        ("Grep", json!({})),
        ("LS", json!({})),
        ("NotebookRead", json!({})),
        ("WebFetch", json!({})),
        ("WebSearch", json!({})),
        ("ToolSearch", json!({})),
        ("ReadMcpResourceTool", json!({})),
        ("mcp__plugin_claude-mem_mcp-search__search", json!({})),
        ("mcp__claude_ai_Canva__get-assets", json!({})),
        ("mcp__claude_ai_Figma__get_screenshot", json!({})),
        ("Bash", json!({ "command": "git log" })),
        ("PowerShell", json!({ "command": "Get-Item a" })),
    ];
    for (tool, input) in reads {
        assert!(is_read_action(tool, &input), "{tool}");
    }
    let writes: Vec<(&str, Value)> = vec![
        ("Edit", json!({})),
        ("Write", json!({})),
        ("NotebookEdit", json!({})),
        ("Agent", json!({})),
        ("ExitPlanMode", json!({})),
        ("AskUserQuestion", json!({})),
        ("mcp__claude_ai_Canva__create-design", json!({})),
        ("mcp__claude_ai_Figma__use_figma", json!({})),
        ("mcp__mysql__query", json!({})),
        ("mcp__x__find_and_replace", json!({})),
        ("mcp__x__get_or_create", json!({})),
        ("mcp__x__list__delete", json!({})),
        ("Bash", json!({})),
        ("Bash", json!({ "command": "npm install" })),
        ("PowerShell", Value::Null),
    ];
    for (tool, input) in writes {
        assert!(!is_read_action(tool, &input), "{tool}");
    }
}

#[test]
fn split_command_words_and_segments() {
    let s = |c: &str| split_command(c);
    assert_eq!(s(r#"cd "a b" && grep -n 'x|y' f | head"#), Some(vec![vec!["cd".into(), "a b".into()], vec!["grep".into(), "-n".into(), "x|y".into(), "f".into()], vec!["head".into()]]));
    assert_eq!(s("ls 2>/dev/null; pwd"), Some(vec![vec!["ls".to_string()], vec!["pwd".to_string()]]));
    assert_eq!(s("a \\\r\nb"), Some(vec![vec!["a".to_string(), "b".to_string()]]));
    assert_eq!(s("echo x > f"), None);
}
