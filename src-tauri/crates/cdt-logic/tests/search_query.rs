// The query logic of the Search side view (search_query): the "Query logic" section of
// test/search.test.js. The engine (main/search.js) is ported elsewhere.
use cdt_logic::search_query as q;
use serde_json::json;

fn count(o: serde_json::Value, s: &str) -> usize {
    let r = q::build_regex(&o).expect("compiles");
    q::find_in_text(s, &r, 1000).matches.len()
}

#[test]
fn build_regex_literal_text_is_escaped_case_and_whole_word_apply() {
    assert_eq!(count(json!({ "query": "a.b" }), "a.b axb"), 1);
    assert_eq!(count(json!({ "query": "Foo" }), "foo FOO Foo"), 3);
    assert_eq!(count(json!({ "query": "Foo", "matchCase": true }), "foo FOO Foo"), 1);
    assert_eq!(count(json!({ "query": "cat", "wholeWord": true }), "cat cats concat cat_x (cat)"), 2);
    assert_eq!(count(json!({ "query": "-x", "wholeWord": true }), "a -x b"), 1);
    assert_eq!(count(json!({ "query": "f\\w+", "regex": true }), "foo fib f"), 2);
    assert_eq!(count(json!({ "query": "^b", "regex": true }), "a\nb\nab"), 1, "^ is per line");
}

#[test]
fn build_regex_errors_and_empty() {
    assert_eq!(q::build_regex(&json!({ "query": "(", "regex": true })).unwrap_err().error, "Invalid regular expression: Unterminated group");
    assert!(q::build_regex(&json!({ "query": "x*", "regex": true })).unwrap_err().error.contains("empty text"));
    assert!(q::build_regex(&json!({ "query": "" })).unwrap_err().empty);
    assert!(q::build_regex(&json!({})).unwrap_err().empty);
}

#[test]
fn find_in_text_line_column_preview_crlf() {
    let r = q::build_regex(&json!({ "query": "needle" })).unwrap();
    let found = q::find_in_text("one\r\n    a needle here\r\nneedle", &r, 1000);
    let m = &found.matches;
    let got: Vec<(i64, i64, i64)> = m.iter().map(|m| (m["line"].as_i64().unwrap(), m["col"].as_i64().unwrap(), m["len"].as_i64().unwrap())).collect();
    assert_eq!(got, vec![(2, 7, 6), (3, 1, 6)]);
    assert_eq!(m[0]["preview"], json!("a needle here"), "indent and \\r dropped");
    let p = m[0]["preview"].as_str().unwrap();
    let pcol = m[0]["pcol"].as_u64().unwrap() as usize;
    assert_eq!(&p[pcol..pcol + 6], "needle");
}

#[test]
fn find_in_text_max_cuts_the_list_and_says_so() {
    let r = q::build_regex(&json!({ "query": "x" })).unwrap();
    let out = q::find_in_text(&"x".repeat(10), &r, 4);
    assert_eq!(out.matches.len(), 4);
    assert!(out.more);
}

#[test]
fn find_in_text_counts_utf16_units() {
    let r = q::build_regex(&json!({ "query": "b" })).unwrap();
    let m = &q::find_in_text("😀a\n😀😀b", &r, 10).matches[0];
    assert_eq!((m["line"].clone(), m["col"].clone(), m["offset"].clone()), (json!(2), json!(5), json!(8)));
}

#[test]
fn replace_text_literal_dollar_stays_regex_expands_captures_lookarounds_work() {
    assert_eq!(q::replace_text("a b a", &q::build_regex(&json!({ "query": "a" })).unwrap(), "$1$", false, None).text, "$1$ b $1$");
    let re = q::build_regex(&json!({ "query": "(\\w+)@(\\w+)", "regex": true })).unwrap();
    assert_eq!(q::replace_text("me@home x", &re, "$2 at $1 ($&) $$", true, None).text, "home at me (me@home) $ x");
    let look = q::build_regex(&json!({ "query": "foo(?=bar)", "regex": true })).unwrap();
    assert_eq!(q::replace_text("foobar foobaz", &look, "X", true, None).text, "Xbar foobaz");
    let named = q::build_regex(&json!({ "query": "(?<k>\\d+)", "regex": true })).unwrap();
    assert_eq!(q::replace_text("v1", &named, "[$<k>]", true, None).text, "v[1]");
}

#[test]
fn replace_text_offsets_limit_it_to_chosen_matches() {
    let re = q::build_regex(&json!({ "query": "a" })).unwrap();
    assert_eq!(q::replace_text("a a a", &re, "b", false, Some(&[2])), q::Replaced { text: "a b a".into(), count: 1 });
}

#[test]
fn replacement_for_previews_a_regex_replacement_from_captured_groups() {
    let re = q::build_regex(&json!({ "query": "(\\w+)=(\\w+)", "regex": true })).unwrap();
    let m = q::find_in_text("k=v", &re, 1000).matches[0].clone();
    assert_eq!(q::replacement_for_value(&m, "$2=$1", true), "v=k");
    assert_eq!(q::replacement_for_value(&m, "$12|$3|$0|$<x>|$", true), "k2|$3|$0|$<x>|$");
}

#[test]
fn glob_matcher_names_folders_double_star_and_braces() {
    let g = |list: &str, rel: &str| q::glob_matcher(list, true).unwrap().test(rel);
    assert!(q::glob_matcher("  ", true).is_none());
    assert!(g("*.js", "a/b/c.js"));
    assert!(!g("*.js", "a/b/c.jsx"));
    assert!(g("src", "src/a/b.txt"));
    assert!(g("lib", "x/lib/y.txt"), "a bare folder name matches at any depth");
    assert!(g("src/**/*.ts", "src/a/b/c.ts"));
    assert!(g("src/**/*.ts", "src/c.ts"));
    assert!(!g("src/*.ts", "src/a/c.ts"));
    assert!(g("*.{cs,cshtml}", "Views/Home.CSHTML"));
    assert!(g("*.md, *.txt", "notes.txt"));
}
