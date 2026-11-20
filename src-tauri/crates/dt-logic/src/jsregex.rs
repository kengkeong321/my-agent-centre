//! `new RegExp(source, flags)` with JavaScript semantics, for the patterns a person types (config.json
//! stateRules, the Search box) and the ones the JS modules build. The source is parsed by the
//! ECMAScript grammar (Annex B rules without the u flag, the strict ones with it), rejected with V8's
//! own error text ("Invalid regular expression: /(/: Unterminated group"), and translated into an
//! equivalent pattern for the `regex` crate, or for `fancy-regex` when it needs lookaround or
//! backreferences.
//!
//! The translation keeps JS meaning where the engines differ: `.` stops at \n \r \u2028 \u2029; `\d`
//! `\w` `\b` are ASCII; `\s` is the JS whitespace set; `^` / `$` with the m flag treat \r, \u2028 and
//! \u2029 as line ends; a backreference to a group that has not matched matches empty; named groups
//! (duplicates in different alternatives included) are numbered groups with a name table.
//!
//! Known divergences (none reachable by the shipped config or the page's ordinary searches):
//! - Without the u flag JS matches UTF-16 code units, so `.` can match half of an astral character;
//!   here every character is one code point. Lone surrogate escapes (`\uD83D`) never match.
//! - Case-insensitive matching uses Unicode simple case folding, so ſ (U+017F) and K (U+212A) also
//!   match s / k (JS does this only with the u flag), and a backreference compares case-sensitively.
//! - Captures inside a repeated group keep their last value instead of being reset each iteration.
//! - Lookbehind must have a fixed length per alternative (fancy-regex); `(?<=a+)b` is reported as an
//!   error JS would not raise.
//! - `\p{..}` names are checked against the ECMAScript tables for general categories and binary
//!   properties; script names are accepted as the Rust regex crate accepts them (case-insensitively).
//! - A pattern that blows the backtracking limit stops matching instead of hanging.
//! - Patterns with lookaround, backreferences or m-flag anchors run on fancy-regex's backtracking VM
//!   (the exact JS line-end rule for ^ / $ needs lookbehind); everything else on the regex crate.
use std::sync::{Arc, LazyLock};

// ───── Public type ────────────────────────────────────────────────────
#[derive(Clone)]
enum Engine {
    Plain(regex::Regex),
    Fancy(fancy_regex::Regex),
}

struct Inner {
    engine: Engine,
    source: String,
    flags: String,
    global: bool,
    sticky: bool,
    groups: usize,
    names: Vec<(String, Vec<usize>)>,
}

/// A compiled JS regular expression. Cheap to clone; Send + Sync. Holds no lastIndex: callers keep it
/// (as findInText / replaceText do) where JS relies on one.
#[derive(Clone)]
pub struct JsRegex(Arc<Inner>);

impl std::fmt::Debug for JsRegex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "/{}/{}", self.0.source, self.0.flags)
    }
}

/// One match: byte offsets into the searched text; groups[i] is capture i + 1 (None: did not take part).
#[derive(Debug, Clone, PartialEq)]
pub struct JsMatch {
    pub start: usize,
    pub end: usize,
    pub groups: Vec<Option<(usize, usize)>>,
}

impl JsRegex {
    /// `new RegExp(source, flags)`; Err is the thrown SyntaxError's message.
    pub fn new(source: &str, flags: &str) -> Result<JsRegex, String> {
        let f = Flags::parse(flags).ok_or_else(|| format!("Invalid flags supplied to RegExp constructor '{flags}'"))?;
        let fail = |m: &str| format!("Invalid regular expression: /{source}/{flags}: {m}");
        let mut p = Parser::new(source, f.unicode);
        let ast = p.parse().map_err(fail)?;
        let fancy = ast.needs_fancy(f.multiline);
        let mut e = Emitter { fancy, m: f.multiline, s: f.dot_all, i: f.ignore_case, u: f.unicode, out: String::new(), opened: 0, closed: vec![false; p.groups.len() + 1] };
        if f.ignore_case {
            e.out.push_str("(?i)");
        }
        e.node(&ast);
        let engine = if fancy {
            let mut b = fancy_regex::RegexBuilder::new(&e.out);
            b.backtrack_limit(1_000_000);
            Engine::Fancy(b.build().map_err(|err| fail(&rust_error(&err.to_string())))?)
        } else {
            Engine::Plain(
                regex::RegexBuilder::new(&e.out)
                    .size_limit(64 << 20)
                    .build()
                    .map_err(|err| fail(&rust_error(&err.to_string())))?,
            )
        };
        let mut names: Vec<(String, Vec<usize>)> = Vec::new();
        for (ix, g) in p.groups.iter().enumerate() {
            if let Some(n) = &g.name {
                match names.iter_mut().find(|(k, _)| k == n) {
                    Some((_, v)) => v.push(ix + 1),
                    None => names.push((n.clone(), vec![ix + 1])),
                }
            }
        }
        Ok(JsRegex(Arc::new(Inner {
            engine,
            source: source.to_string(),
            flags: flags.to_string(),
            global: f.global,
            sticky: f.sticky,
            groups: p.groups.len(),
            names,
        })))
    }

    pub fn source(&self) -> &str {
        &self.0.source
    }
    pub fn flags(&self) -> &str {
        &self.0.flags
    }
    pub fn global(&self) -> bool {
        self.0.global
    }
    pub fn sticky(&self) -> bool {
        self.0.sticky
    }
    /// Number of capture groups.
    pub fn group_count(&self) -> usize {
        self.0.groups
    }
    /// Named groups in source order: name -> its group numbers (more than one for duplicates in
    /// different alternatives).
    pub fn names(&self) -> &[(String, Vec<usize>)] {
        &self.0.names
    }

    /// The first match starting at or after byte `pos` (text before pos is still seen by lookbehind,
    /// ^ and \b, as with lastIndex). A sticky regex only matches at pos.
    pub fn exec_at(&self, text: &str, pos: usize) -> Option<JsMatch> {
        if pos > text.len() || !text.is_char_boundary(pos) {
            return None;
        }
        let m = match &self.0.engine {
            Engine::Plain(re) => {
                let c = re.captures_at(text, pos)?;
                let all = c.get(0)?;
                JsMatch {
                    start: all.start(),
                    end: all.end(),
                    groups: (1..=self.0.groups).map(|i| c.get(i).map(|g| (g.start(), g.end()))).collect(),
                }
            }
            Engine::Fancy(re) => {
                let c = re.captures_from_pos(text, pos).ok()??;
                let all = c.get(0)?;
                JsMatch {
                    start: all.start(),
                    end: all.end(),
                    groups: (1..=self.0.groups).map(|i| c.get(i).map(|g| (g.start(), g.end()))).collect(),
                }
            }
        };
        if self.0.sticky && m.start != pos {
            return None;
        }
        Some(m)
    }

    /// `re.test(text)` with lastIndex 0 (a fresh RegExp, or one without g / y).
    pub fn test(&self, text: &str) -> bool {
        self.exec_at(text, 0).is_some()
    }

    /// `re.test(text)` honouring lastIndex (UTF-16 units) the way a g / y regex does: it starts there,
    /// and moves lastIndex to the match end, or back to 0 when nothing matched.
    pub fn test_stateful(&self, text: &str, last_index: &mut usize) -> bool {
        if !self.0.global && !self.0.sticky {
            return self.test(text);
        }
        if *last_index > crate::js::len16(text) {
            *last_index = 0;
            return false;
        }
        match self.exec_at(text, crate::js::byte_of16(text, *last_index)) {
            Some(m) => {
                *last_index = crate::js::u16_of_byte(text, m.end);
                true
            }
            None => {
                *last_index = 0;
                false
            }
        }
    }

    /// The named groups of a match as JS m.groups would hold them, in source order (None: undefined).
    pub fn named<'t>(&self, text: &'t str, m: &JsMatch) -> Option<Vec<(String, Option<&'t str>)>> {
        if self.0.names.is_empty() {
            return None;
        }
        Some(
            self.0
                .names
                .iter()
                .map(|(n, ixs)| {
                    let v = ixs.iter().find_map(|i| m.groups.get(i - 1).copied().flatten()).map(|(a, b)| &text[a..b]);
                    (n.clone(), v)
                })
                .collect(),
        )
    }
}

/// A Rust engine error as the closest V8 wording.
fn rust_error(msg: &str) -> String {
    if msg.contains("Unicode property") || msg.contains("unicode property") || msg.contains("property name") || msg.contains("property value") {
        "Invalid property name".into()
    } else if msg.contains("LookBehind") || msg.contains("look-behind") || msg.contains("lookbehind") {
        "Invalid lookbehind: only a fixed length is supported".into()
    } else if msg.contains("size limit") || msg.contains("repetition") || msg.contains("too big") {
        "Regular expression too large".into()
    } else {
        msg.to_string()
    }
}
// ─────────────────────────────────────────────────────────

// ───── Flags ────────────────────────────────────────────────────
struct Flags {
    global: bool,
    ignore_case: bool,
    multiline: bool,
    dot_all: bool,
    unicode: bool,
    sticky: bool,
}

impl Flags {
    fn parse(s: &str) -> Option<Flags> {
        let mut f = Flags { global: false, ignore_case: false, multiline: false, dot_all: false, unicode: false, sticky: false };
        let mut seen = String::new();
        for c in s.chars() {
            if seen.contains(c) {
                return None;
            }
            seen.push(c);
            match c {
                'g' => f.global = true,
                'i' => f.ignore_case = true,
                'm' => f.multiline = true,
                's' => f.dot_all = true,
                'u' => f.unicode = true,
                'y' => f.sticky = true,
                'd' => {}
                // v (unicode sets) is read as u: its extra class syntax is not supported.
                'v' => f.unicode = true,
                _ => return None,
            }
        }
        if seen.contains('u') && seen.contains('v') {
            return None;
        }
        Some(f)
    }
}
// ─────────────────────────────────────────────────────────

// ───── Syntax tree ────────────────────────────────────────────────────
#[derive(Debug, Clone, Copy, PartialEq)]
enum ClassEsc {
    Digit(bool),
    Word(bool),
    Space(bool),
}

#[derive(Debug, Clone, PartialEq)]
enum Esc {
    Set(ClassEsc),
    Prop(bool, String),
}

#[derive(Debug, Clone, PartialEq)]
enum Item {
    Ch(u32),
    Range(u32, u32),
    Esc(Esc),
}

#[derive(Debug, Clone, PartialEq)]
enum Node {
    Empty,
    Char(u32),
    Dot,
    Esc(Esc),
    Class(bool, Vec<Item>),
    Group(Box<Node>),
    NonCap(Box<Node>),
    /// Modifiers group: (i, m, s) each Some(on/off) when the group changes it.
    Mods([Option<bool>; 3], Box<Node>),
    Look { behind: bool, neg: bool, body: Box<Node> },
    Bol,
    Eol,
    WordB(bool),
    Backref(Vec<usize>),
    NamedRef(String),
    Repeat { node: Box<Node>, min: u32, max: Option<u32>, greedy: bool },
    Concat(Vec<Node>),
    Alt(Vec<Node>),
}

impl Node {
    /// m: whether the m flag is on here (a modifiers group can change it).
    fn needs_fancy(&self, m: bool) -> bool {
        match self {
            Node::Look { .. } | Node::Backref(_) | Node::NamedRef(_) => true,
            Node::Bol | Node::Eol => m,
            Node::Mods(mods, n) => n.needs_fancy(mods[1].unwrap_or(m)),
            Node::Group(n) | Node::NonCap(n) => n.needs_fancy(m),
            Node::Repeat { node, .. } => node.needs_fancy(m),
            Node::Concat(v) | Node::Alt(v) => v.iter().any(|n| n.needs_fancy(m)),
            _ => false,
        }
    }
}
// ─────────────────────────────────────────────────────────

// ───── Parser ────────────────────────────────────────────────────
struct GroupInfo {
    name: Option<String>,
    /// (disjunction id, alternative index) from the root: two groups with one name may coexist only
    /// when they sit in different alternatives of some disjunction.
    path: Vec<(usize, usize)>,
}

struct Parser {
    s: Vec<char>,
    i: usize,
    u: bool,
    /// Prescan: the pattern has a named group, so \k is a named reference even without u.
    has_named: bool,
    /// Prescan: total capture groups, for \N decisions.
    total: usize,
    groups: Vec<GroupInfo>,
    path: Vec<(usize, usize)>,
    disj: usize,
    refs: Vec<String>,
}

type PResult<T> = Result<T, &'static str>;

const SYNTAX: &str = "^$\\.*+?()[]{}|/";

impl Parser {
    fn new(src: &str, u: bool) -> Parser {
        let s: Vec<char> = src.chars().collect();
        let (total, has_named) = prescan(&s);
        Parser { s, i: 0, u, has_named, total, groups: Vec::new(), path: Vec::new(), disj: 0, refs: Vec::new() }
    }

    fn peek(&self) -> Option<char> {
        self.s.get(self.i).copied()
    }
    fn at(&self, k: usize) -> Option<char> {
        self.s.get(self.i + k).copied()
    }
    fn eat(&mut self, c: char) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn parse(&mut self) -> PResult<Node> {
        let n = self.disjunction()?;
        if self.i < self.s.len() {
            // Only an unmatched ')' stops a top-level disjunction early.
            return Err("Unmatched ')'");
        }
        for r in &self.refs {
            if !self.groups.iter().any(|g| g.name.as_deref() == Some(r.as_str())) {
                return Err("Invalid named capture referenced");
            }
        }
        // Resolve named references to their group numbers.
        let names: Vec<Option<String>> = self.groups.iter().map(|g| g.name.clone()).collect();
        Ok(resolve(n, &names))
    }

    fn disjunction(&mut self) -> PResult<Node> {
        self.disj += 1;
        let id = self.disj;
        let mut alts = Vec::new();
        let mut k = 0;
        loop {
            self.path.push((id, k));
            let a = self.alternative();
            self.path.pop();
            alts.push(a?);
            if self.eat('|') {
                k += 1;
                continue;
            }
            break;
        }
        Ok(if alts.len() == 1 { alts.pop().unwrap_or(Node::Empty) } else { Node::Alt(alts) })
    }

    fn alternative(&mut self) -> PResult<Node> {
        let mut terms = Vec::new();
        while let Some(c) = self.peek() {
            if c == '|' || c == ')' {
                break;
            }
            terms.push(self.term()?);
        }
        Ok(match terms.len() {
            0 => Node::Empty,
            1 => terms.pop().unwrap_or(Node::Empty),
            _ => Node::Concat(terms),
        })
    }

    /// A quantifier at the cursor: Some((min, max, length)) without consuming it. A '{' that is not a
    /// complete quantifier answers None.
    fn quantifier_at(&self) -> Option<(u32, Option<u32>, usize)> {
        match self.peek()? {
            '*' => Some((0, None, 1)),
            '+' => Some((1, None, 1)),
            '?' => Some((0, Some(1), 1)),
            '{' => {
                let mut j = self.i + 1;
                let num = |j: &mut usize| -> Option<u32> {
                    let st = *j;
                    let mut v: u64 = 0;
                    while let Some(c) = self.s.get(*j).filter(|c| c.is_ascii_digit()) {
                        v = (v * 10 + c.to_digit(10).unwrap_or(0) as u64).min(u32::MAX as u64);
                        *j += 1;
                    }
                    if *j == st {
                        None
                    } else {
                        Some(v as u32)
                    }
                };
                let min = num(&mut j)?;
                let max = if self.s.get(j) == Some(&',') {
                    j += 1;
                    if self.s.get(j) == Some(&'}') {
                        None
                    } else {
                        Some(num(&mut j)?)
                    }
                } else {
                    Some(min)
                };
                if self.s.get(j) != Some(&'}') {
                    return None;
                }
                Some((min, max, j + 1 - self.i))
            }
            _ => None,
        }
    }

    fn term(&mut self) -> PResult<Node> {
        let Some(c) = self.peek() else { return Ok(Node::Empty) };
        // Assertions: never quantifiable (lookahead is, without u).
        let assertion = match c {
            '^' => {
                self.i += 1;
                Some(Node::Bol)
            }
            '$' => {
                self.i += 1;
                Some(Node::Eol)
            }
            '\\' if matches!(self.at(1), Some('b') | Some('B')) => {
                let neg = self.at(1) == Some('B');
                self.i += 2;
                Some(Node::WordB(neg))
            }
            _ => None,
        };
        if let Some(a) = assertion {
            if self.quantifier_at().is_some() {
                return Err("Nothing to repeat");
            }
            return Ok(a);
        }
        let atom = match c {
            '(' => {
                let (node, look) = self.group()?;
                if let Some(behind) = look {
                    if behind || self.u {
                        if self.quantifier_at().is_some() {
                            return Err("Invalid quantifier");
                        }
                        return Ok(node);
                    }
                }
                node
            }
            '[' => self.class()?,
            '.' => {
                self.i += 1;
                Node::Dot
            }
            '*' | '+' | '?' => return Err("Nothing to repeat"),
            '{' => {
                if self.quantifier_at().is_some() {
                    return Err("Nothing to repeat");
                }
                if self.u {
                    return Err("Lone quantifier brackets");
                }
                self.i += 1;
                Node::Char('{' as u32)
            }
            '}' | ']' => {
                if self.u {
                    return Err("Lone quantifier brackets");
                }
                self.i += 1;
                Node::Char(c as u32)
            }
            '\\' => self.atom_escape()?,
            _ => {
                self.i += 1;
                Node::Char(c as u32)
            }
        };
        self.quantified(atom)
    }

    fn quantified(&mut self, atom: Node) -> PResult<Node> {
        let q = self.quantifier_at();
        let Some((min, max, len)) = q else {
            if self.u && self.peek() == Some('{') {
                return Err("Incomplete quantifier");
            }
            return Ok(atom);
        };
        self.i += len;
        if let Some(mx) = max {
            if min > mx {
                return Err("numbers out of order in {} quantifier");
            }
        }
        let greedy = !self.eat('?');
        Ok(Node::Repeat { node: Box::new(atom), min, max, greedy })
    }

    /// '(' ... ')'. The second value is Some(behind) for a lookaround.
    fn group(&mut self) -> PResult<(Node, Option<bool>)> {
        self.i += 1; // (
        if self.peek() != Some('?') {
            let ix = self.groups.len();
            self.groups.push(GroupInfo { name: None, path: self.path.clone() });
            let body = self.disjunction()?;
            if !self.eat(')') {
                return Err("Unterminated group");
            }
            let _ = ix;
            return Ok((Node::Group(Box::new(body)), None));
        }
        self.i += 1; // ?
        let look = match (self.peek(), self.at(1)) {
            (Some('='), _) => Some((false, false, 1)),
            (Some('!'), _) => Some((false, true, 1)),
            (Some('<'), Some('=')) => Some((true, false, 2)),
            (Some('<'), Some('!')) => Some((true, true, 2)),
            _ => None,
        };
        if let Some((behind, neg, len)) = look {
            self.i += len;
            let body = self.disjunction()?;
            if !self.eat(')') {
                return Err("Unterminated group");
            }
            return Ok((Node::Look { behind, neg, body: Box::new(body) }, Some(behind)));
        }
        match self.peek() {
            Some(':') => {
                self.i += 1;
                let body = self.disjunction()?;
                if !self.eat(')') {
                    return Err("Unterminated group");
                }
                Ok((Node::NonCap(Box::new(body)), None))
            }
            Some('<') => {
                self.i += 1;
                let name = self.group_name()?;
                let path = self.path.clone();
                for g in &self.groups {
                    if g.name.as_deref() == Some(name.as_str()) && !different_alternatives(&g.path, &path) {
                        return Err("Duplicate capture group name");
                    }
                }
                self.groups.push(GroupInfo { name: Some(name), path });
                let body = self.disjunction()?;
                if !self.eat(')') {
                    return Err("Unterminated group");
                }
                Ok((Node::Group(Box::new(body)), None))
            }
            Some(c) if c == '-' || "ims".contains(c) => {
                let mut mods: [Option<bool>; 3] = [None; 3];
                let mut on = true;
                let mut any = false;
                loop {
                    match self.peek() {
                        Some(':') => {
                            self.i += 1;
                            break;
                        }
                        Some('-') if on => {
                            on = false;
                            self.i += 1;
                        }
                        Some(f @ ('i' | 'm' | 's')) => {
                            let k = "ims".find(f).unwrap_or(0);
                            if mods[k].is_some() {
                                return Err("Repeated flag in flag group");
                            }
                            mods[k] = Some(on);
                            any = true;
                            self.i += 1;
                        }
                        _ => return Err("Invalid group"),
                    }
                }
                if !any {
                    return Err("Invalid flag group");
                }
                let body = self.disjunction()?;
                if !self.eat(')') {
                    return Err("Unterminated group");
                }
                Ok((Node::Mods(mods, Box::new(body)), None))
            }
            _ => Err("Invalid group"),
        }
    }

    /// A group name after "(?<" or "\k<", through its '>'.
    fn group_name(&mut self) -> PResult<String> {
        let mut name = String::new();
        loop {
            let Some(c) = self.peek() else { return Err("Invalid capture group name") };
            self.i += 1;
            if c == '>' {
                break;
            }
            let ch = if c == '\\' {
                if self.peek() != Some('u') {
                    return Err("Invalid capture group name");
                }
                self.i += 1;
                match self.unicode_escape_value(true) {
                    Some(v) => char::from_u32(v).ok_or("Invalid capture group name")?,
                    None => return Err("Invalid capture group name"),
                }
            } else {
                c
            };
            name.push(ch);
        }
        if !valid_identifier(&name) {
            return Err("Invalid capture group name");
        }
        Ok(name)
    }

    /// After "\u": \uHHHH (paired with a following \uHHHH low surrogate) or, when braces are allowed,
    /// \u{H...}. None (cursor unmoved) when it is not one.
    fn unicode_escape_value(&mut self, braces: bool) -> Option<u32> {
        let start = self.i;
        if braces && self.peek() == Some('{') {
            let mut j = self.i + 1;
            let mut v: u64 = 0;
            while let Some(d) = self.s.get(j).and_then(|c| c.to_digit(16)) {
                v = (v * 16 + d as u64).min(0x11_0000);
                j += 1;
            }
            if j > self.i + 1 && self.s.get(j) == Some(&'}') && v <= 0x10FFFF {
                self.i = j + 1;
                return Some(v as u32);
            }
            self.i = start;
            return None;
        }
        let hex4 = |p: &Parser, at: usize| -> Option<u32> {
            let mut v = 0;
            for k in 0..4 {
                v = v * 16 + p.s.get(at + k)?.to_digit(16)?;
            }
            Some(v)
        };
        let v = hex4(self, self.i)?;
        self.i += 4;
        if (0xD800..0xDC00).contains(&v) && self.peek() == Some('\\') && self.at(1) == Some('u') {
            if let Some(lo) = hex4(self, self.i + 2) {
                if (0xDC00..0xE000).contains(&lo) {
                    self.i += 6;
                    return Some(0x10000 + ((v - 0xD800) << 10) + (lo - 0xDC00));
                }
            }
        }
        Some(v)
    }

    /// '\' outside a class (not \b \B).
    fn atom_escape(&mut self) -> PResult<Node> {
        self.i += 1; // backslash
        let Some(c) = self.peek() else { return Err("\\ at end of pattern") };
        match c {
            'd' | 'D' | 's' | 'S' | 'w' | 'W' => {
                self.i += 1;
                Ok(Node::Esc(Esc::Set(set_escape(c))))
            }
            'p' | 'P' if self.u => {
                self.i += 1;
                Ok(Node::Esc(self.property(c == 'P')?))
            }
            'k' if self.u || self.has_named => {
                self.i += 1;
                if !self.eat('<') {
                    return Err("Invalid named reference");
                }
                let name = self.group_name()?;
                self.refs.push(name.clone());
                Ok(Node::NamedRef(name))
            }
            '1'..='9' => {
                let start = self.i;
                let mut n: u64 = 0;
                while let Some(d) = self.peek().and_then(|c| c.to_digit(10)) {
                    n = (n * 10 + d as u64).min(u32::MAX as u64);
                    self.i += 1;
                }
                if n as usize <= self.total {
                    return Ok(Node::Backref(vec![n as usize]));
                }
                if self.u {
                    return Err("Invalid escape");
                }
                self.i = start;
                if c >= '8' {
                    self.i += 1;
                    return Ok(Node::Char(c as u32));
                }
                Ok(Node::Char(self.octal()))
            }
            _ => Ok(Node::Char(self.char_escape(false)?)),
        }
    }

    /// Legacy octal escape at the cursor (first digit 0-7).
    fn octal(&mut self) -> u32 {
        let d = |p: &Parser| p.peek().and_then(|c| c.to_digit(8));
        let mut v = d(self).unwrap_or(0);
        self.i += 1;
        if let Some(x) = d(self) {
            if v < 4 {
                v = v * 8 + x;
                self.i += 1;
                if let Some(y) = d(self) {
                    v = v * 8 + y;
                    self.i += 1;
                }
            } else {
                v = v * 8 + x;
                self.i += 1;
            }
        }
        v
    }

    /// \p{...} after the p / P.
    fn property(&mut self, neg: bool) -> PResult<Esc> {
        if !self.eat('{') {
            return Err("Invalid property name");
        }
        let mut name = String::new();
        loop {
            match self.peek() {
                Some('}') => {
                    self.i += 1;
                    break;
                }
                Some(c) if c.is_ascii_alphanumeric() || c == '_' || c == '=' => {
                    name.push(c);
                    self.i += 1;
                }
                _ => return Err("Invalid property name"),
            }
        }
        if !valid_property(&name) {
            return Err("Invalid property name");
        }
        Ok(Esc::Prop(neg, name))
    }

    /// A CharacterEscape (or identity escape) after the backslash; in_class allows \- and \b.
    fn char_escape(&mut self, in_class: bool) -> PResult<u32> {
        let Some(c) = self.peek() else { return Err("\\ at end of pattern") };
        self.i += 1;
        Ok(match c {
            'f' => 0x0C,
            'n' => 0x0A,
            'r' => 0x0D,
            't' => 0x09,
            'v' => 0x0B,
            'b' if in_class => 0x08,
            '-' if in_class && self.u => '-' as u32,
            'c' => {
                match self.peek() {
                    Some(l) if l.is_ascii_alphabetic() => {
                        self.i += 1;
                        l as u32 % 32
                    }
                    Some(l) if in_class && !self.u && (l.is_ascii_digit() || l == '_') => {
                        self.i += 1;
                        l as u32 % 32
                    }
                    _ => {
                        if self.u {
                            return Err("Invalid Unicode escape");
                        }
                        // A literal backslash; the c is read again as itself.
                        self.i -= 1;
                        '\\' as u32
                    }
                }
            }
            '0' if !self.peek().map(|d| d.is_ascii_digit()).unwrap_or(false) => 0,
            '0'..='7' if !self.u => {
                self.i -= 1;
                self.octal()
            }
            '0'..='7' => return Err("Invalid decimal escape"),
            'x' => {
                let h = (self.peek().and_then(|c| c.to_digit(16)), self.at(1).and_then(|c| c.to_digit(16)));
                match h {
                    (Some(a), Some(b)) => {
                        self.i += 2;
                        a * 16 + b
                    }
                    _ if self.u => return Err("Invalid escape"),
                    _ => 'x' as u32,
                }
            }
            'u' => match self.unicode_escape_value(self.u) {
                Some(v) => v,
                None if self.u => return Err("Invalid Unicode escape"),
                None => 'u' as u32,
            },
            c if self.u => {
                if SYNTAX.contains(c) {
                    c as u32
                } else {
                    return Err("Invalid escape");
                }
            }
            c => c as u32,
        })
    }

    fn class(&mut self) -> PResult<Node> {
        self.i += 1; // [
        let neg = self.eat('^');
        let mut items = Vec::new();
        loop {
            match self.peek() {
                None => return Err("Unterminated character class"),
                Some(']') => {
                    self.i += 1;
                    break;
                }
                _ => {}
            }
            let a = self.class_atom()?;
            if self.peek() == Some('-') && self.at(1).is_some() && self.at(1) != Some(']') {
                self.i += 1;
                if self.peek().is_none() {
                    return Err("Unterminated character class");
                }
                let b = self.class_atom()?;
                match (&a, &b) {
                    (Item::Ch(x), Item::Ch(y)) => {
                        if x > y {
                            return Err("Range out of order in character class");
                        }
                        items.push(Item::Range(*x, *y));
                    }
                    _ => {
                        if self.u {
                            return Err("Invalid character class");
                        }
                        items.push(a);
                        items.push(Item::Ch('-' as u32));
                        items.push(b);
                    }
                }
                continue;
            }
            items.push(a);
        }
        Ok(Node::Class(neg, items))
    }

    fn class_atom(&mut self) -> PResult<Item> {
        let Some(c) = self.peek() else { return Err("Unterminated character class") };
        if c != '\\' {
            self.i += 1;
            return Ok(Item::Ch(c as u32));
        }
        self.i += 1;
        let Some(e) = self.peek() else { return Err("\\ at end of pattern") };
        match e {
            'd' | 'D' | 's' | 'S' | 'w' | 'W' => {
                self.i += 1;
                Ok(Item::Esc(Esc::Set(set_escape(e))))
            }
            'p' | 'P' if self.u => {
                self.i += 1;
                Ok(Item::Esc(self.property(e == 'P')?))
            }
            '1'..='9' if self.u => Err(if e <= '7' { "Invalid decimal escape" } else { "Invalid escape" }),
            '8' | '9' => {
                self.i += 1;
                Ok(Item::Ch(e as u32))
            }
            'k' if self.u => Err("Invalid escape"),
            _ => Ok(Item::Ch(self.char_escape(true)?)),
        }
    }
}

/// Capture count and whether any group is named, as V8's ScanForCaptures counts them.
fn prescan(s: &[char]) -> (usize, bool) {
    let (mut n, mut named) = (0, false);
    let mut i = 0;
    while i < s.len() {
        match s[i] {
            '\\' => i += 1,
            '[' => {
                i += 1;
                while i < s.len() && s[i] != ']' {
                    if s[i] == '\\' {
                        i += 1;
                    }
                    i += 1;
                }
            }
            '(' => {
                if s.get(i + 1) != Some(&'?') {
                    n += 1;
                } else if s.get(i + 2) == Some(&'<') && !matches!(s.get(i + 3), Some('=') | Some('!')) {
                    n += 1;
                    named = true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    (n, named)
}

fn different_alternatives(a: &[(usize, usize)], b: &[(usize, usize)]) -> bool {
    for (x, y) in a.iter().zip(b.iter()) {
        if x.0 != y.0 {
            return false;
        }
        if x.1 != y.1 {
            return true;
        }
    }
    false
}

fn resolve(n: Node, names: &[Option<String>]) -> Node {
    let r = |b: Box<Node>| Box::new(resolve(*b, names));
    match n {
        Node::NamedRef(name) => Node::Backref(
            names.iter().enumerate().filter(|(_, g)| g.as_deref() == Some(name.as_str())).map(|(i, _)| i + 1).collect(),
        ),
        Node::Group(b) => Node::Group(r(b)),
        Node::NonCap(b) => Node::NonCap(r(b)),
        Node::Mods(m, b) => Node::Mods(m, r(b)),
        Node::Look { behind, neg, body } => Node::Look { behind, neg, body: r(body) },
        Node::Repeat { node, min, max, greedy } => Node::Repeat { node: r(node), min, max, greedy },
        Node::Concat(v) => Node::Concat(v.into_iter().map(|x| resolve(x, names)).collect()),
        Node::Alt(v) => Node::Alt(v.into_iter().map(|x| resolve(x, names)).collect()),
        other => other,
    }
}

fn set_escape(c: char) -> ClassEsc {
    match c {
        'd' => ClassEsc::Digit(false),
        'D' => ClassEsc::Digit(true),
        's' => ClassEsc::Space(false),
        'S' => ClassEsc::Space(true),
        'w' => ClassEsc::Word(false),
        _ => ClassEsc::Word(true),
    }
}

static IDENT: LazyLock<Option<regex::Regex>> =
    LazyLock::new(|| regex::Regex::new(r"^[\p{ID_Start}$_][\p{ID_Continue}$\x{200C}\x{200D}]*$").ok());

fn valid_identifier(name: &str) -> bool {
    IDENT.as_ref().map(|re| re.is_match(name)).unwrap_or(!name.is_empty())
}

const GENERAL_CATEGORIES: &[&str] = &[
    "Cased_Letter", "LC", "Close_Punctuation", "Pe", "Connector_Punctuation", "Pc", "Control", "Cc", "cntrl",
    "Currency_Symbol", "Sc", "Dash_Punctuation", "Pd", "Decimal_Number", "Nd", "digit", "Enclosing_Mark", "Me",
    "Final_Punctuation", "Pf", "Format", "Cf", "Initial_Punctuation", "Pi", "Letter", "L", "Letter_Number", "Nl",
    "Line_Separator", "Zl", "Lowercase_Letter", "Ll", "Mark", "M", "Combining_Mark", "Math_Symbol", "Sm",
    "Modifier_Letter", "Lm", "Modifier_Symbol", "Sk", "Nonspacing_Mark", "Mn", "Number", "N", "Open_Punctuation",
    "Ps", "Other", "C", "Other_Letter", "Lo", "Other_Number", "No", "Other_Punctuation", "Po", "Other_Symbol", "So",
    "Paragraph_Separator", "Zp", "Private_Use", "Co", "Punctuation", "P", "punct", "Separator", "Z",
    "Space_Separator", "Zs", "Spacing_Mark", "Mc", "Surrogate", "Cs", "Symbol", "S", "Titlecase_Letter", "Lt",
    "Unassigned", "Cn", "Uppercase_Letter", "Lu",
];

const BINARY_PROPERTIES: &[&str] = &[
    "ASCII", "ASCII_Hex_Digit", "AHex", "Alphabetic", "Alpha", "Any", "Assigned", "Bidi_Control", "Bidi_C",
    "Bidi_Mirrored", "Bidi_M", "Case_Ignorable", "CI", "Cased", "Changes_When_Casefolded", "CWCF",
    "Changes_When_Casemapped", "CWCM", "Changes_When_Lowercased", "CWL", "Changes_When_NFKC_Casefolded", "CWKCF",
    "Changes_When_Titlecased", "CWT", "Changes_When_Uppercased", "CWU", "Dash", "Default_Ignorable_Code_Point", "DI",
    "Deprecated", "Dep", "Diacritic", "Dia", "Emoji", "Emoji_Component", "EComp", "Emoji_Modifier", "EMod",
    "Emoji_Modifier_Base", "EBase", "Emoji_Presentation", "EPres", "Extended_Pictographic", "ExtPict", "Extender",
    "Ext", "Grapheme_Base", "Gr_Base", "Grapheme_Extend", "Gr_Ext", "Hex_Digit", "Hex", "IDS_Binary_Operator", "IDSB",
    "IDS_Trinary_Operator", "IDST", "ID_Continue", "IDC", "ID_Start", "IDS", "Ideographic", "Ideo", "Join_Control",
    "Join_C", "Logical_Order_Exception", "LOE", "Lowercase", "Lower", "Math", "Noncharacter_Code_Point", "NChar",
    "Pattern_Syntax", "Pat_Syn", "Pattern_White_Space", "Pat_WS", "Quotation_Mark", "QMark", "Radical",
    "Regional_Indicator", "RI", "Sentence_Terminal", "STerm", "Soft_Dotted", "SD", "Terminal_Punctuation", "Term",
    "Unified_Ideograph", "UIdeo", "Uppercase", "Upper", "Variation_Selector", "VS", "White_Space", "space",
    "XID_Continue", "XIDC", "XID_Start", "XIDS",
];

fn valid_property(name: &str) -> bool {
    match name.split_once('=') {
        None => GENERAL_CATEGORIES.contains(&name) || BINARY_PROPERTIES.contains(&name),
        Some((k, v)) => match k {
            "General_Category" | "gc" => GENERAL_CATEGORIES.contains(&v),
            "Script" | "sc" | "Script_Extensions" | "scx" => {
                !v.is_empty() && v.chars().next().map(|c| c.is_ascii_uppercase()).unwrap_or(false) && !v.contains('=')
            }
            _ => false,
        },
    }
}
// ─────────────────────────────────────────────────────────

// ───── Emitter ────────────────────────────────────────────────────
const WORD: &str = "0-9A-Za-z_";
const LINE_END: &str = r"\n\r\x{2028}\x{2029}";
const NOTHING: &str = r"[^\x{0}-\x{10FFFF}]";

struct Emitter {
    fancy: bool,
    m: bool,
    s: bool,
    i: bool,
    u: bool,
    out: String,
    /// Groups opened so far (source order) and which have closed: a reference to a group that has not
    /// closed yet always matches empty in JS.
    opened: usize,
    closed: Vec<bool>,
}

fn hex(c: u32) -> String {
    format!("\\x{{{c:X}}}")
}

fn is_surrogate(c: u32) -> bool {
    (0xD800..0xE000).contains(&c)
}

impl Emitter {
    fn lit(&mut self, c: u32) {
        if is_surrogate(c) {
            self.out.push_str(NOTHING);
        } else if char::from_u32(c).map(|ch| ch.is_ascii_alphanumeric()).unwrap_or(false) {
            self.out.push(char::from_u32(c).unwrap_or('?'));
        } else {
            self.out.push_str(&hex(c));
        }
    }

    fn set(&mut self, e: ClassEsc) {
        match e {
            ClassEsc::Digit(n) => self.out.push_str(if n { "[^0-9]" } else { "[0-9]" }),
            ClassEsc::Word(n) => {
                // JS keeps \w ASCII under i without u; with u it also takes ſ and K, as folding does here.
                let wrap = self.i && !self.u;
                if wrap {
                    self.out.push_str("(?-i:");
                }
                self.out.push_str(&format!("[{}{WORD}]", if n { "^" } else { "" }));
                if wrap {
                    self.out.push(')');
                }
            }
            ClassEsc::Space(n) => self.out.push_str(&format!("[{}{}]", if n { "^" } else { "" }, crate::js::SPACE_CLASS)),
        }
    }

    fn esc(&mut self, e: &Esc) {
        match e {
            Esc::Set(s) => self.set(*s),
            Esc::Prop(neg, name) => self.out.push_str(&format!("\\{}{{{name}}}", if *neg { 'P' } else { 'p' })),
        }
    }

    fn class(&mut self, neg: bool, items: &[Item]) {
        let mut body = String::new();
        for it in items {
            match it {
                Item::Ch(c) => {
                    if !is_surrogate(*c) {
                        body.push_str(&hex(*c));
                    }
                }
                Item::Range(a, b) => {
                    let lo = if is_surrogate(*a) { 0xE000 } else { *a };
                    let hi = if is_surrogate(*b) { 0xD7FF } else { *b };
                    if lo <= hi {
                        body.push_str(&format!("{}-{}", hex(lo), hex(hi)));
                    } else if *a < 0xD800 && *b >= 0xE000 {
                        body.push_str(&format!("{}-{}", hex(*a), hex(*b)));
                    }
                }
                Item::Esc(Esc::Set(ClassEsc::Digit(n))) => body.push_str(if *n { "[^0-9]" } else { "0-9" }),
                Item::Esc(Esc::Set(ClassEsc::Word(n))) => {
                    if *n {
                        body.push_str(&format!("[^{WORD}]"))
                    } else {
                        body.push_str(WORD)
                    }
                }
                Item::Esc(Esc::Set(ClassEsc::Space(n))) => {
                    if *n {
                        body.push_str(&format!("[^{}]", crate::js::SPACE_CLASS))
                    } else {
                        body.push_str(crate::js::SPACE_CLASS)
                    }
                }
                Item::Esc(Esc::Prop(n, name)) => body.push_str(&format!("\\{}{{{name}}}", if *n { 'P' } else { 'p' })),
            }
        }
        if body.is_empty() {
            self.out.push_str(if neg { r"(?s:.)" } else { NOTHING });
        } else {
            self.out.push_str(&format!("[{}{body}]", if neg { "^" } else { "" }));
        }
    }

    fn node(&mut self, n: &Node) {
        match n {
            Node::Empty => self.out.push_str("(?:)"),
            Node::Char(c) => self.lit(*c),
            Node::Dot => {
                if self.s {
                    self.out.push_str("(?s:.)")
                } else {
                    self.out.push_str(&format!("[^{LINE_END}]"))
                }
            }
            Node::Esc(e) => self.esc(e),
            Node::Class(neg, items) => self.class(*neg, items),
            Node::Group(b) => {
                self.opened += 1;
                let ix = self.opened;
                self.out.push('(');
                self.node(b);
                self.out.push(')');
                if let Some(c) = self.closed.get_mut(ix) {
                    *c = true;
                }
            }
            Node::NonCap(b) => {
                self.out.push_str("(?:");
                self.node(b);
                self.out.push(')');
            }
            Node::Mods(mods, b) => {
                let saved = (self.i, self.m, self.s);
                match mods[0] {
                    Some(true) => self.out.push_str("(?i:"),
                    Some(false) => self.out.push_str("(?-i:"),
                    None => self.out.push_str("(?:"),
                }
                if let Some(v) = mods[0] {
                    self.i = v;
                }
                if let Some(v) = mods[1] {
                    self.m = v;
                }
                if let Some(v) = mods[2] {
                    self.s = v;
                }
                self.node(b);
                self.out.push(')');
                (self.i, self.m, self.s) = saved;
            }
            Node::Look { behind, neg, body } => {
                self.out.push_str(match (behind, neg) {
                    (false, false) => "(?=",
                    (false, true) => "(?!",
                    (true, false) => "(?<=",
                    (true, true) => "(?<!",
                });
                self.node(body);
                self.out.push(')');
            }
            Node::Bol => {
                if !self.m {
                    self.out.push('^')
                } else {
                    // Only reached on the fancy engine (needs_fancy).
                    self.out.push_str(&format!("(?:^|(?<=[{LINE_END}]))"))
                }
            }
            Node::Eol => {
                if !self.m {
                    self.out.push('$')
                } else {
                    self.out.push_str(&format!("(?:$|(?=[{LINE_END}]))"))
                }
            }
            Node::WordB(neg) => {
                if !self.fancy {
                    self.out.push_str(if *neg { r"(?-u:\B)" } else { r"(?-u:\b)" });
                } else {
                    let w = format!("[{WORD}]");
                    let s = if *neg {
                        format!("(?-i:(?:(?<={w})(?={w})|(?<!{w})(?!{w})))")
                    } else {
                        format!("(?-i:(?:(?<={w})(?!{w})|(?<!{w})(?={w})))")
                    };
                    self.out.push_str(&s);
                }
            }
            Node::Backref(ixs) => {
                // JS: a group that has not matched (yet) matches the empty string.
                let mut close = 0;
                for ix in ixs.iter().filter(|ix| self.closed.get(**ix).copied().unwrap_or(false)) {
                    self.out.push_str(&format!("(?:(?({ix})\\{ix}|"));
                    close += 1;
                }
                for _ in 0..close {
                    self.out.push_str("))");
                }
            }
            Node::NamedRef(_) => self.out.push_str("(?:)"),
            Node::Repeat { node, min, max, greedy } => {
                if let Node::Look { .. } = **node {
                    // A quantified lookahead (Annex B): an iteration that matches empty is rejected, so
                    // with min 0 it never constrains anything; otherwise it must hold once.
                    if *min == 0 {
                        self.out.push_str("(?:)");
                    } else {
                        self.node(node);
                    }
                    return;
                }
                self.out.push_str("(?:");
                self.node(node);
                self.out.push(')');
                let q = match (min, max) {
                    (0, None) => "*".to_string(),
                    (1, None) => "+".to_string(),
                    (0, Some(1)) => "?".to_string(),
                    (a, None) => format!("{{{a},}}"),
                    (a, Some(b)) if a == b => format!("{{{a}}}"),
                    (a, Some(b)) => format!("{{{a},{b}}}"),
                };
                self.out.push_str(&q);
                if !greedy {
                    self.out.push('?');
                }
            }
            Node::Concat(v) => {
                for x in v {
                    self.node(x);
                }
            }
            Node::Alt(v) => {
                self.out.push_str("(?:");
                for (k, x) in v.iter().enumerate() {
                    if k > 0 {
                        self.out.push('|');
                    }
                    self.node(x);
                }
                self.out.push(')');
            }
        }
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn all(re: &JsRegex, t: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut pos = 0;
        while let Some(m) = re.exec_at(t, pos) {
            out.push(t[m.start..m.end].to_string());
            pos = if m.end == m.start { m.end + t[m.end..].chars().next().map(|c| c.len_utf8()).unwrap_or(1) } else { m.end };
            if pos > t.len() {
                break;
            }
        }
        out
    }

    #[test]
    fn basics() {
        let re = JsRegex::new("^\\s*git\\s", "i").unwrap();
        assert!(re.test("  GIT status"));
        assert!(!re.test("legit x"));
        let re = JsRegex::new("\\bcat\\b", "g").unwrap();
        assert_eq!(all(&re, "cat cats concat (cat) écat"), vec!["cat", "cat", "cat"]);
        let re = JsRegex::new("(?<![\\p{L}\\p{N}_])(?:cat)(?![\\p{L}\\p{N}_])", "giu").unwrap();
        assert_eq!(all(&re, "cat cats écat cat_x (cat)"), vec!["cat", "cat"]);
        assert!(JsRegex::new("(?<a>x)\\k<a>", "").unwrap().test("xx"));
        assert!(JsRegex::new("\\1(a)", "").unwrap().test("a"));
        assert!(JsRegex::new("(a)|\\1b", "").unwrap().test("b"));
        assert_eq!(JsRegex::new("(", "u").unwrap_err(), "Invalid regular expression: /(/u: Unterminated group");
        assert!(JsRegex::new("a", "gg").is_err());
    }

    #[test]
    fn multiline_anchors() {
        let re = JsRegex::new("^b", "gm").unwrap();
        assert_eq!(all(&re, "a\nb\nab"), vec!["b"]);
        let re = JsRegex::new("x$", "gm").unwrap();
        assert_eq!(all(&re, "x\r\nax\rx"), vec!["x", "x", "x"]);
        let re = JsRegex::new("(?<=a)x$", "gm").unwrap();
        assert_eq!(all(&re, "ax\u{2028}ax"), vec!["x", "x"]);
    }
}
