//! Port of main/send-queue.js. Messages sent while another process (a terminal, another app) is busy
//! in a session. This app cannot reach that process, so a message waits here and goes out when that
//! run's turn really ends: the main agent's end_turn or an interrupt, with no background task still
//! running, the rule main/notify.js uses. A tool that is merely quiet is not a turn end, so a slow
//! build never starts a second process. Only send_now() sends with the turn still open, because the
//! user asked for it.
//!
//! It lives in the main process because every window has its own page, and two pages would send
//! twice. Items are saved to disk, so a restart keeps them; the watcher's replay of the transcript's
//! tail then tells this module whether the turn ended while the app was closed.
//!
//! Events: 'changed' (the list), to every window.
use crate::node::{self, field, truthy};
use crate::BoxFut;
use cdt_core::Emitter;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// After a turn end, before sending: long enough for the next line of a run that is still going to land.
pub const SETTLE_MS: u64 = 2000;

pub const CHANNELS: &[&str] = &["chat:queueAdd", "chat:queueCancel", "chat:queueSendNow", "chat:queueList"];

/// (req) -> { ok, chatId, error }, Chats.send in the app. Err = a thrown error's message.
pub type SendFn = Arc<dyn Fn(Value) -> BoxFut<'static, Result<Value, String>> + Send + Sync>;

struct Item {
    /// Identity (the JS module compares objects).
    key: u64,
    /// The saved fields, `error` included once a send failed.
    obj: Map<String, Value>,
    /// Set while sending, then false: shown by list(), never saved.
    sending: Option<bool>,
}

#[derive(Clone, Copy, Default)]
struct Turn {
    open: bool,
    pending: f64,
}

#[derive(Default)]
struct State {
    items: Vec<Item>,
    next_key: u64,
    /// sessionId -> the main agent's latest turn state.
    turns: HashMap<String, Turn>,
    /// sessionId -> timer waiting out the settle delay.
    timers: HashMap<String, (u64, tokio::task::AbortHandle)>,
    timer_seq: u64,
    /// sessionIds being sent right now.
    flushing: HashSet<String>,
}

struct Inner {
    file: PathBuf,
    send: SendFn,
    settle: Duration,
    emitter: Emitter,
    rt: Option<tokio::runtime::Handle>,
    st: Mutex<State>,
}

fn valid_item(x: &Value) -> bool {
    let s = |k: &str| x.get(k).and_then(Value::as_str);
    x.is_object()
        && s("id").is_some()
        && s("sessionId").is_some_and(|v| !v.is_empty())
        && s("cwd").is_some_and(|v| !v.is_empty())
        && s("prompt").is_some()
        && x.get("attachments").is_some_and(Value::is_array)
}

#[derive(Clone)]
pub struct SendQueue(Arc<Inner>);

impl SendQueue {
    /// file: where items are saved; send: Chats.send. settle_ms: SETTLE_MS outside tests.
    pub fn new(file: PathBuf, send: SendFn, settle_ms: u64, emitter: Emitter) -> Self {
        let mut st = State::default();
        for obj in load(&file) {
            st.next_key += 1;
            st.items.push(Item { key: st.next_key, obj, sending: None });
        }
        SendQueue(Arc::new(Inner {
            file,
            send,
            settle: Duration::from_millis(settle_ms),
            emitter,
            rt: tokio::runtime::Handle::try_current().ok(),
            st: Mutex::new(st),
        }))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ───── Disk ────────────────────────────────────────────────────
    fn save(&self, st: &State) {
        let file = &self.0.file;
        let tmp = PathBuf::from(format!("{}.tmp", file.display()));
        let list: Vec<&Map<String, Value>> = st.items.iter().map(|x| &x.obj).collect();
        let r = (|| -> std::io::Result<()> {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(&tmp, serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()))?;
            std::fs::rename(&tmp, file)
        })();
        if let Err(e) = r {
            eprintln!("send queue: could not save: {e}");
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Calls from the page ────────────────────────────────────────────────────
    fn list_of(st: &State) -> Value {
        Value::Array(
            st.items
                .iter()
                .map(|x| {
                    let mut o = x.obj.clone();
                    if let Some(s) = x.sending {
                        o.insert("sending".into(), Value::Bool(s));
                    }
                    Value::Object(o)
                })
                .collect(),
        )
    }

    pub fn list(&self) -> Value {
        Self::list_of(&self.lock())
    }

    pub fn has(&self, session_id: &str) -> bool {
        self.lock().items.iter().any(|x| x.obj.get("sessionId").and_then(Value::as_str) == Some(session_id))
    }

    /// The chat:send request shape, for a session that already exists. It sends after the settle
    /// delay if that session's turn has already ended.
    pub fn add(&self, req: &Value) -> Value {
        let text = node::js_trim(&node::str_or_empty(field(req, "prompt"))).to_string();
        let files = match field(req, "attachments") {
            Value::Array(a) => Value::Array(a.clone()),
            _ => json!([]),
        };
        let (sid, cwd) = (field(req, "sessionId"), field(req, "cwd"));
        if !truthy(sid) || !truthy(cwd) {
            return json!({ "ok": false, "error": "This session has no folder, so it can\u{2019}t be continued here." });
        }
        if text.is_empty() && files.as_array().is_some_and(Vec::is_empty) {
            return json!({ "ok": false, "error": "Nothing to send." });
        }
        let or_null = |k: &str| if truthy(field(req, k)) { field(req, k).clone() } else { Value::Null };
        let id = uuid::Uuid::new_v4().to_string();
        let session_id = node::js_string(sid);
        let obj = json!({
            "id": id, "sessionId": session_id, "cwd": node::js_string(cwd), "prompt": text, "attachments": files,
            "model": or_null("model"), "effort": or_null("effort"), "mode": or_null("mode"),
            "ultracode": truthy(field(req, "ultracode")), "at": node::now_ms() as u64,
        });
        let list = {
            let mut st = self.lock();
            st.next_key += 1;
            let key = st.next_key;
            st.items.push(Item { key, obj: obj.as_object().cloned().unwrap_or_default(), sending: None });
            self.changed(&st)
        };
        self.emit_list(list);
        self.arm_if_ended(&session_id);
        json!({ "ok": true, "id": id })
    }

    pub fn cancel(&self, id: &Value) -> Value {
        let (list, sid) = {
            let mut st = self.lock();
            let Some(i) = st.items.iter().position(|x| x.obj.get("id").unwrap_or(&Value::Null) == id) else {
                return json!({ "ok": false, "error": "That message is no longer queued." });
            };
            if st.items[i].sending == Some(true) {
                return json!({ "ok": false, "error": "That message is being sent." });
            }
            let item = st.items.remove(i);
            (self.changed(&st), item.obj.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string())
        };
        self.emit_list(list);
        // A failed head may have been holding the rest.
        if self.has(&sid) {
            self.arm_if_ended(&sid);
        } else {
            self.disarm(&sid);
        }
        json!({ "ok": true })
    }

    /// Sends now whatever the turn is doing, and retries a failed message.
    pub async fn send_now(&self, session_id: &str) -> Value {
        self.disarm(session_id);
        if !self.has(session_id) {
            return json!({ "ok": false, "error": "Nothing is queued for this session." });
        }
        let list = {
            let mut st = self.lock();
            for x in st.items.iter_mut().filter(|x| of(x, session_id)) {
                x.obj.remove("error");
            }
            self.changed(&st)
        };
        self.emit_list(list);
        self.flush(session_id).await;
        let st = self.lock();
        match st.items.iter().filter(|x| of(x, session_id)).find(|x| x.obj.get("error").is_some_and(truthy)) {
            Some(x) => json!({ "ok": false, "error": x.obj["error"] }),
            None => json!({ "ok": true }),
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Turn tracking ────────────────────────────────────────────────────
    /// Every session is followed, not only those with items, so a message queued just after a turn
    /// ended still sees that end.
    pub fn on_watcher_event(&self, ev: &Value) {
        let sid = field(ev, "sessionId");
        if field(ev, "kind") != "agent" || field(ev, "agentId") != "main" || !truthy(sid) {
            return;
        }
        let sid = node::js_string(sid);
        {
            let mut st = self.lock();
            let mut t = st.turns.get(&sid).copied().unwrap_or_default();
            if field(ev, "state") == "done" {
                if let Some(p) = field(ev, "pending").as_f64() {
                    t.pending = p;
                }
                t.open = t.pending > 0.0;
            } else {
                t.open = true;
            }
            st.turns.insert(sid.clone(), t);
        }
        // Any newer event cancels a waiting send: the run went on, or the replay had more lines.
        self.disarm(&sid);
        self.arm_if_ended(&sid);
    }

    fn arm_if_ended(&self, session_id: &str) {
        let mut st = self.lock();
        match st.turns.get(session_id) {
            Some(t) if !t.open => {}
            _ => return,
        }
        // A failed message holds the ones behind it, so they never overtake it. Only send_now() retries it.
        match st.items.iter().find(|x| of(x, session_id)) {
            Some(head) if !head.obj.get("error").is_some_and(truthy) => {}
            _ => return,
        }
        if let Some((_, h)) = st.timers.remove(session_id) {
            h.abort();
        }
        let Some(rt) = tokio::runtime::Handle::try_current().ok().or_else(|| self.0.rt.clone()) else {
            eprintln!("send queue: no runtime to wait out the settle delay");
            return;
        };
        st.timer_seq += 1;
        let seq = st.timer_seq;
        let deadline = tokio::time::Instant::now() + self.0.settle;
        let me = self.clone();
        let sid = session_id.to_string();
        let task = rt.spawn(async move {
            tokio::time::sleep_until(deadline).await;
            {
                let mut st = me.lock();
                if st.timers.get(&sid).map(|t| t.0) != Some(seq) {
                    return;
                }
                st.timers.remove(&sid);
            }
            // Its own task: disarming this timer must never cut a send short.
            let q = me.clone();
            tokio::spawn(async move { q.flush(&sid).await });
        });
        st.timers.insert(session_id.to_string(), (seq, task.abort_handle()));
    }

    fn disarm(&self, session_id: &str) {
        if let Some((_, h)) = self.lock().timers.remove(session_id) {
            h.abort();
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Sending ────────────────────────────────────────────────────
    /// One at a time and in order: the first message opens the chat, the rest go onto that chat's own
    /// input queue. A message queued during this loop is picked up by it.
    pub async fn flush(&self, session_id: &str) {
        if !self.lock().flushing.insert(session_id.to_string()) {
            return;
        }
        struct Done<'a>(&'a SendQueue, &'a str);
        impl Drop for Done<'_> {
            fn drop(&mut self) {
                self.0.lock().flushing.remove(self.1);
            }
        }
        let _done = Done(self, session_id);
        let mut chat_id = Value::Null;
        loop {
            let (key, req, list) = {
                let mut st = self.lock();
                let Some(item) = st.items.iter_mut().find(|x| of(x, session_id)) else { break };
                item.sending = Some(true);
                let mut req = item.obj.clone();
                for k in ["id", "at", "error"] {
                    req.remove(k);
                }
                if truthy(&chat_id) {
                    req.insert("chatId".into(), chat_id.clone());
                }
                (item.key, Value::Object(req), Self::list_of(&st))
            };
            self.emit_list(list);
            let r = match (self.0.send)(req).await {
                Ok(v) => v,
                Err(e) => json!({ "ok": false, "error": e }),
            };
            let (list, stop) = {
                let mut st = self.lock();
                let Some(i) = st.items.iter().position(|x| x.key == key) else { continue };
                st.items[i].sending = Some(false);
                if !truthy(field(&r, "ok")) {
                    let err = if truthy(field(&r, "error")) { r["error"].clone() } else { json!("Could not send.") };
                    st.items[i].obj.insert("error".into(), err);
                    (self.changed(&st), true)
                } else {
                    if truthy(field(&r, "chatId")) {
                        chat_id = r["chatId"].clone();
                    }
                    st.items.remove(i);
                    (self.changed(&st), false)
                }
            };
            self.emit_list(list);
            if stop {
                break;
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    /// Saves and answers the list to emit once the lock is released.
    fn changed(&self, st: &State) -> Value {
        self.save(st);
        Self::list_of(st)
    }

    fn emit_list(&self, list: Value) {
        self.0.emitter.emit("changed", list);
    }

    pub fn stop(&self) {
        for (_, (_, h)) in self.lock().timers.drain() {
            h.abort();
        }
    }

    // ───── IPC ────────────────────────────────────────────────────
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> cdt_core::CallResult {
        let req = node::arg(args, 0);
        match name {
            "chat:queueAdd" => Ok(self.add(&req)),
            "chat:queueCancel" => Ok(self.cancel(field(&req, "id"))),
            "chat:queueSendNow" => Ok(self.send_now(&node::js_string(field(&req, "sessionId"))).await),
            "chat:queueList" => Ok(self.list()),
            _ => Err(crate::unknown(name)),
        }
    }
    // ─────────────────────────────────────────────────────────
}

fn of(x: &Item, session_id: &str) -> bool {
    x.obj.get("sessionId").and_then(Value::as_str) == Some(session_id)
}

fn load(file: &PathBuf) -> Vec<Map<String, Value>> {
    let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    list.into_iter()
        .filter(valid_item)
        .filter_map(|x| {
            let mut o = x.as_object()?.clone();
            o.remove("sending");
            Some(o)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cdt_core::Recorder;

    const SETTLE: u64 = 2000;

    fn main(state: &str, o: Value) -> Value {
        let mut ev = json!({ "kind": "agent", "agentId": "main", "sessionId": "s1", "state": state });
        for (k, v) in o.as_object().cloned().unwrap_or_default() {
            ev[k] = v;
        }
        ev
    }
    fn msg(prompt: &str, o: Value) -> Value {
        let mut m = json!({ "sessionId": "s1", "cwd": "C:\\repo", "prompt": prompt, "attachments": [] });
        for (k, v) in o.as_object().cloned().unwrap_or_default() {
            m[k] = v;
        }
        m
    }

    type Reply = Arc<dyn Fn(&Value, usize) -> Result<Value, String> + Send + Sync>;

    struct Setup {
        q: SendQueue,
        sent: Arc<Mutex<Vec<Value>>>,
        file: PathBuf,
        rec: Arc<Recorder>,
        _dir: Option<tempfile::TempDir>,
    }
    impl Setup {
        fn sent(&self) -> Vec<Value> {
            self.sent.lock().unwrap().clone()
        }
    }

    fn setup_with(reply: Option<Reply>, file: Option<PathBuf>) -> Setup {
        let dir = if file.is_none() { Some(tempfile::tempdir().unwrap()) } else { None };
        let file = file.unwrap_or_else(|| dir.as_ref().unwrap().path().join("send-queue.json"));
        let sent = Arc::new(Mutex::new(Vec::new()));
        let s2 = sent.clone();
        let send: SendFn = Arc::new(move |req: Value| {
            let n = {
                let mut s = s2.lock().unwrap();
                s.push(req.clone());
                s.len()
            };
            let r = match &reply {
                Some(f) => f(&req, n),
                None => Ok(json!({ "ok": true, "chatId": "c1" })),
            };
            Box::pin(async move { r })
        });
        let rec = Recorder::new();
        let q = SendQueue::new(file.clone(), send, SETTLE, rec.clone());
        Setup { q, sent, file, rec, _dir: dir }
    }
    fn setup() -> Setup {
        setup_with(None, None)
    }

    /// Lets the spawned timers and sends run while the clock stays paused.
    async fn settled() {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }
    async fn tick(ms: u64) {
        tokio::time::advance(Duration::from_millis(ms)).await;
        settled().await;
    }
    fn prompts(v: &Value) -> Vec<String> {
        v.as_array().unwrap().iter().map(|x| x["prompt"].as_str().unwrap().to_string()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_does_not_send_while_the_turn_is_open() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("hi", json!({})));
        tick(60000).await;
        for state in ["thinking", "running", "error", "needs-you"] {
            s.q.on_watcher_event(&main(state, json!({})));
            tick(60000).await;
        }
        assert_eq!(s.sent().len(), 0);
        assert_eq!(s.q.list().as_array().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_turn_end_with_background_tasks_still_running_is_not_the_end() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("hi", json!({})));
        s.q.on_watcher_event(&main("done", json!({ "pending": 2 })));
        tick(60000).await;
        assert_eq!(s.sent().len(), 0);
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(SETTLE).await;
        assert_eq!(s.sent().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_interrupt_keeps_the_background_count_of_the_turn_end_before_it() {
        let s = setup();
        s.q.on_watcher_event(&main("done", json!({ "pending": 1 })));
        s.q.add(&msg("hi", json!({})));
        s.q.on_watcher_event(&main("done", json!({ "detail": "Interrupted" })));
        tick(60000).await;
        assert_eq!(s.sent().len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn it_sends_once_after_the_settle_delay() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("hi", json!({ "model": "m", "effort": "high", "mode": "plan", "ultracode": true })));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(SETTLE - 1).await;
        assert_eq!(s.sent().len(), 0);
        tick(1).await;
        assert_eq!(s.sent().len(), 1);
        assert_eq!(s.sent()[0], json!({ "sessionId": "s1", "cwd": "C:\\repo", "prompt": "hi", "attachments": [], "model": "m", "effort": "high", "mode": "plan", "ultracode": true }));
        assert_eq!(s.q.list(), json!([]));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(60000).await;
        assert_eq!(s.sent().len(), 1, "a later turn end has nothing left to send");
    }

    #[tokio::test(start_paused = true)]
    async fn a_newer_event_inside_the_settle_delay_cancels_the_send() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("hi", json!({})));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(SETTLE - 1).await;
        s.q.on_watcher_event(&main("thinking", json!({})));
        tick(60000).await;
        assert_eq!(s.sent().len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_queued_after_the_turn_ended_sends_after_the_settle_delay() {
        let s = setup();
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        s.q.add(&msg("hi", json!({})));
        tick(SETTLE).await;
        assert_eq!(s.sent().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_with_no_known_turn_waits() {
        let s = setup();
        s.q.add(&msg("hi", json!({})));
        tick(60000).await;
        assert_eq!(s.sent().len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn other_sessions_and_subagents_do_not_release_a_message() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("hi", json!({})));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0, "sessionId": "s2" })));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0, "agentId": "a1" })));
        tick(60000).await;
        assert_eq!(s.sent().len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn several_messages_go_in_order_the_first_opens_the_chat() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("one", json!({})));
        s.q.add(&msg("two", json!({ "attachments": [{ "path": "C:\\a.png", "name": "a.png", "type": "image/png", "size": 1 }] })));
        s.q.add(&msg("other", json!({ "sessionId": "s2" })));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(SETTLE).await;
        let got: Vec<(Value, Value)> = s.sent().iter().map(|r| (r["prompt"].clone(), r.get("chatId").cloned().unwrap_or(Value::Null))).collect();
        assert_eq!(got, [(json!("one"), Value::Null), (json!("two"), json!("c1"))]);
        assert_eq!(s.sent()[1]["attachments"][0]["name"], "a.png");
        assert_eq!(prompts(&s.q.list()), ["other"]);
    }

    #[tokio::test(start_paused = true)]
    async fn cancel_removes_a_message_and_a_cancelled_one_never_sends() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        let id = s.q.add(&msg("hi", json!({})))["id"].clone();
        assert_eq!(s.q.cancel(&id), json!({ "ok": true }));
        assert_eq!(s.q.cancel(&id)["ok"], false);
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(SETTLE).await;
        assert_eq!(s.sent().len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn send_now_goes_with_the_turn_still_open() {
        let s = setup();
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("hi", json!({})));
        assert_eq!(s.q.send_now("s1").await, json!({ "ok": true }));
        assert_eq!(s.sent().len(), 1);
        assert_eq!(s.q.list(), json!([]));
        assert_eq!(s.q.send_now("s1").await["ok"], false);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_send_keeps_its_error_holds_the_rest_and_only_send_now_retries() {
        let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let f2 = fail.clone();
        let reply: Reply = Arc::new(move |_, _| {
            Ok(if f2.load(std::sync::atomic::Ordering::SeqCst) { json!({ "ok": false, "error": "Folder not found" }) } else { json!({ "ok": true, "chatId": "c1" }) })
        });
        let s = setup_with(Some(reply), None);
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.add(&msg("one", json!({})));
        s.q.add(&msg("two", json!({})));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(SETTLE).await;
        assert_eq!(s.sent().len(), 1, "the second message does not overtake the first");
        let l = s.q.list();
        let got: Vec<(Value, Value)> = l.as_array().unwrap().iter().map(|x| (x["prompt"].clone(), x.get("error").cloned().unwrap_or(Value::Null))).collect();
        assert_eq!(got, [(json!("one"), json!("Folder not found")), (json!("two"), Value::Null)]);
        s.q.on_watcher_event(&main("thinking", json!({})));
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        tick(60000).await;
        assert_eq!(s.sent().len(), 1, "no automatic retry");
        fail.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(s.q.send_now("s1").await, json!({ "ok": true }));
        assert_eq!(s.sent()[1..].iter().map(|r| r["prompt"].clone()).collect::<Vec<_>>(), [json!("one"), json!("two")]);
        assert_eq!(s.q.list(), json!([]));
    }

    #[tokio::test(start_paused = true)]
    async fn a_send_that_throws_counts_as_failed() {
        let s = setup_with(Some(Arc::new(|_, _| Err("boom".to_string()))), None);
        s.q.add(&msg("hi", json!({})));
        assert_eq!(s.q.send_now("s1").await, json!({ "ok": false, "error": "boom" }));
        assert_eq!(s.q.list()[0]["error"], "boom");
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_a_failed_message_releases_the_ones_behind_it() {
        let reply: Reply = Arc::new(|r, _| Ok(if r["prompt"] == "one" { json!({ "ok": false, "error": "x" }) } else { json!({ "ok": true, "chatId": "c1" }) }));
        let s = setup_with(Some(reply), None);
        s.q.on_watcher_event(&main("done", json!({ "pending": 0 })));
        let id = s.q.add(&msg("one", json!({})))["id"].clone();
        s.q.add(&msg("two", json!({})));
        tick(SETTLE).await;
        s.q.cancel(&id);
        tick(SETTLE).await;
        assert_eq!(prompts(&Value::Array(s.sent())), ["one", "two"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_being_sent_cannot_be_cancelled_and_one_queued_meanwhile_follows_it() {
        // Each send waits for its own release.
        let releases: Arc<Mutex<Vec<tokio::sync::oneshot::Sender<()>>>> = Arc::default();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let (r2, s2) = (releases.clone(), sent.clone());
        let send: SendFn = Arc::new(move |req: Value| {
            s2.lock().unwrap().push(req);
            let (tx, rx) = tokio::sync::oneshot::channel();
            r2.lock().unwrap().push(tx);
            Box::pin(async move {
                let _ = rx.await;
                Ok(json!({ "ok": true, "chatId": "c1" }))
            })
        });
        let dir = tempfile::tempdir().unwrap();
        let q = SendQueue::new(dir.path().join("q.json"), send, SETTLE, Recorder::new());
        let id = q.add(&msg("one", json!({})))["id"].clone();
        let q2 = q.clone();
        let now = tokio::spawn(async move { q2.send_now("s1").await });
        settled().await;
        assert_eq!(q.cancel(&id)["ok"], false);
        q.add(&msg("two", json!({})));
        let release = || {
            let tx = releases.lock().unwrap().remove(0);
            let _ = tx.send(());
        };
        release();
        settled().await;
        release();
        now.await.unwrap();
        let got: Vec<(Value, Value)> = sent.lock().unwrap().iter().map(|r| (r["prompt"].clone(), r.get("chatId").cloned().unwrap_or(Value::Null))).collect();
        assert_eq!(got, [(json!("one"), Value::Null), (json!("two"), json!("c1"))]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_restart_reloads_the_messages_and_a_replayed_turn_end_sends_them() {
        let first = setup();
        first.q.on_watcher_event(&main("thinking", json!({})));
        first.q.add(&msg("hi", json!({})));
        first.q.stop();
        let again = setup_with(None, Some(first.file.clone()));
        assert_eq!(prompts(&again.q.list()), ["hi"]);
        // The replayed tail: an earlier turn end followed by more lines must not fire.
        again.q.on_watcher_event(&main("done", json!({ "pending": 0, "replay": true })));
        again.q.on_watcher_event(&main("thinking", json!({ "replay": true })));
        tick(60000).await;
        assert_eq!(again.sent().len(), 0);
        again.q.on_watcher_event(&main("done", json!({ "pending": 0, "replay": true })));
        tick(SETTLE).await;
        assert_eq!(again.sent().len(), 1);
        let disk: Value = serde_json::from_str(&std::fs::read_to_string(&first.file).unwrap()).unwrap();
        assert_eq!(disk.as_array().unwrap().len(), 0, "the sent message left the disk");
    }

    #[tokio::test]
    async fn a_corrupt_or_foreign_file_loads_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("send-queue.json");
        let load = || {
            let send: SendFn = Arc::new(|_| Box::pin(async { Ok(json!({ "ok": true })) }));
            SendQueue::new(file.clone(), send, SETTLE, Recorder::new()).list()
        };
        std::fs::write(&file, "{not json").unwrap();
        assert_eq!(load(), json!([]));
        std::fs::write(&file, r#"{"a":1}"#).unwrap();
        assert_eq!(load(), json!([]));
        std::fs::write(&file, json!([{ "id": "x" }, null, { "id": "y", "sessionId": "s", "cwd": "C:\\r", "prompt": "p", "attachments": [], "sending": true }]).to_string()).unwrap();
        assert_eq!(load(), json!([{ "id": "y", "sessionId": "s", "cwd": "C:\\r", "prompt": "p", "attachments": [] }]));
    }

    #[tokio::test]
    async fn add_refuses_a_message_with_nowhere_to_go_or_nothing_in_it() {
        let s = setup();
        assert_eq!(s.q.add(&json!({ "cwd": "C:\\r", "prompt": "x" }))["ok"], false);
        assert_eq!(s.q.add(&json!({ "sessionId": "s1", "prompt": "x" }))["ok"], false);
        assert_eq!(s.q.add(&json!({ "sessionId": "s1", "cwd": "C:\\r", "prompt": "  " }))["ok"], false);
        assert_eq!(s.q.add(&json!({ "sessionId": "s1", "cwd": "C:\\r", "prompt": "", "attachments": [{ "path": "a" }] }))["ok"], true);
    }

    #[tokio::test]
    async fn every_change_tells_the_page() {
        let s = setup();
        let id = s.q.add(&msg("hi", json!({})))["id"].clone();
        s.q.cancel(&id);
        let seen: Vec<usize> = s.rec.named("changed").iter().map(|l| l.as_array().unwrap().len()).collect();
        assert_eq!(seen, [1, 0]);
    }

    #[tokio::test]
    async fn call_routes_the_page_channels() {
        let s = setup();
        let r = s.q.call("chat:queueAdd", &[msg("hi", json!({}))], "main").await.unwrap();
        assert_eq!(r["ok"], true);
        assert_eq!(s.q.call("chat:queueList", &[], "main").await.unwrap().as_array().unwrap().len(), 1);
        assert_eq!(s.q.call("chat:queueCancel", &[Value::Null], "main").await.unwrap()["error"], "That message is no longer queued.");
        assert_eq!(s.q.call("chat:queueCancel", &[json!({ "id": r["id"] })], "main").await.unwrap(), json!({ "ok": true }));
        assert_eq!(s.q.call("chat:queueSendNow", &[json!({ "sessionId": "s1" })], "main").await.unwrap()["error"], "Nothing is queued for this session.");
    }
}
