//! Plan usage for the title-bar meter: the same data as /usage (5-hour window,
//! week, per-model week), polled from one idle Claude process that is kept for the life of the app,
//! started with no MCP servers so it holds no MCP or database connections (Chats probe, lean). It polls
//! every 5 minutes, on window focus, and shortly after activity in any session (app chats, VS Code,
//! terminal), at most once per 2 minutes, so the meter follows usage without a reload. When the CLI
//! answers no plan limits for a plan that has them (Anthropic's usage endpoint refused, 429), it backs
//! off for 10 minutes and keeps the last numbers on screen, marked stale.
//!
//! Events: 'update' (the state). The app calls nudge() on the chats' 'rate-limit' event, on their
//! 'result' chat events and on live watcher 'agent' events, as the app wires it.
//!
//! With Claude switched off (set_enabled(false)) nothing polls: no timer, no focus or nudge poll, and no
//! kept Claude process is started. Switching it back on starts the poller again.
use crate::approvals::now_ms;
use crate::claude::Chats;
use crate::claude_stream::lock;
use dt_core::{CallResult, Emitter};
use futures_util::future::{BoxFuture, Shared};
use futures_util::FutureExt;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::AbortHandle;

// Each poll makes the CLI call Anthropic's /api/oauth/usage, which answers 429 (and the CLI then stops
// asking for about 50 minutes) when it is read too often. Plan usage moves slowly: read it sparingly.
const POLL_MS: u64 = 5 * 60 * 1000;
const FOCUS_RECHECK_MS: u64 = 2 * 60 * 1000;
const NUDGE_MS: u64 = 3 * 1000;
const MIN_GAP_MS: u64 = 2 * 60 * 1000;
/// After the CLI answered no plan limits for a plan that has them (the endpoint refused), no poll asks
/// again for this long; a sign-in (restart) asks at once.
const BACKOFF_MS: u64 = 10 * 60 * 1000;

/// A JSON number as JavaScript writes it (18, not 18.0).
pub(crate) fn num(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9e15 {
        json!(f as i64)
    } else {
        json!(f)
    }
}

/// Number(x) || 0.
fn number_or_zero(v: &Value) -> f64 {
    let n = match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    };
    if n.is_nan() {
        0.0
    } else {
        n
    }
}

/// Rows the meter shows, in order: 5-hour window, week (all models), then each per-model week (e.g.
/// Fable). Windows the account does not have (null) are left out.
pub fn usage_rows(data: &Value) -> Value {
    let rl = &data["rate_limits"];
    if !rl.is_object() {
        return json!([]);
    }
    let row = |key: String, label: String, title: String, v: &Value| -> Option<Value> {
        let u = v.get("utilization").filter(|u| !u.is_null())?;
        if !v.is_object() {
            return None;
        }
        let pct = number_or_zero(u).clamp(0.0, 100.0);
        let resets = v.get("resets_at").filter(|r| crate::approvals::truthy(r)).cloned().unwrap_or(Value::Null);
        Some(json!({ "key": key, "label": label, "title": title, "pct": num(pct), "resetsAt": resets }))
    };
    let mut rows = vec![];
    rows.extend(row("five_hour".into(), "5H".into(), "Current session (5-hour window)".into(), &rl["five_hour"]));
    rows.extend(row("seven_day".into(), "Week".into(), "This week — all models".into(), &rl["seven_day"]));
    if let Some(ms) = rl["model_scoped"].as_array() {
        for (i, m) in ms.iter().enumerate() {
            let name = m.get("display_name").filter(|n| crate::approvals::truthy(n)).map(|n| crate::approvals::js_str(Some(n))).unwrap_or_else(|| format!("Model {}", i + 1));
            rows.extend(row(format!("model:{name}"), name.clone(), format!("This week — {name}"), m));
        }
    }
    Value::Array(rows)
}

/// chats.control(req) as the poller calls it.
pub type ControlFn = Arc<dyn Fn(Value) -> BoxFuture<'static, Value> + Send + Sync>;

struct Inner {
    emitter: Emitter,
    control: ControlFn,
    state: Mutex<Value>,
    busy: Mutex<Option<Shared<BoxFuture<'static, Value>>>>,
    checked_at: Mutex<u64>,
    /// No poll asks before this time (ms); 0 = no back-off.
    retry_at: Mutex<u64>,
    timer: Mutex<Option<AbortHandle>>,
    nudge_timer: Mutex<Option<AbortHandle>>,
    enabled: AtomicBool,
}

#[derive(Clone)]
pub struct Usage {
    inner: Arc<Inner>,
}

impl Usage {
    pub fn new(emitter: Emitter, chats: Chats) -> Usage {
        Usage::with_control(
            emitter,
            Arc::new(move |req| {
                let c = chats.clone();
                async move { c.control(&req).await }.boxed()
            }),
        )
    }

    /// With any control(): the tests' stand-in for Chats.
    pub fn with_control(emitter: Emitter, control: ControlFn) -> Usage {
        Usage {
            inner: Arc::new(Inner {
                emitter,
                control,
                state: Mutex::new(json!({ "ok": false, "loading": true, "available": null, "rows": [], "at": 0, "error": null })),
                busy: Mutex::new(None),
                checked_at: Mutex::new(0),
                retry_at: Mutex::new(0),
                timer: Mutex::new(None),
                nudge_timer: Mutex::new(None),
                enabled: AtomicBool::new(true),
            }),
        }
    }

    pub fn get(&self) -> Value {
        lock(&self.inner.state).clone()
    }

    pub fn enabled(&self) -> bool {
        self.inner.enabled.load(Ordering::SeqCst)
    }

    /// The Claude engine switch. Off stops the timers and every later poll; on starts the poller again.
    pub fn set_enabled(&self, on: bool) {
        if self.inner.enabled.swap(on, Ordering::SeqCst) == on {
            return;
        }
        if on {
            self.start();
        } else {
            self.stop();
        }
    }

    /// Overlapping polls share one request. With Claude off, or while backing off after the endpoint
    /// refused, it returns the last state and asks nothing.
    pub async fn poll(&self) -> Value {
        if !self.enabled() || now_ms() < *lock(&self.inner.retry_at) {
            return self.get();
        }
        let fut = {
            let mut busy = lock(&self.inner.busy);
            if let Some(b) = busy.as_ref() {
                b.clone()
            } else {
                *lock(&self.inner.checked_at) = now_ms();
                let inner = self.inner.clone();
                let f: BoxFuture<'static, Value> = async move {
                    let r = (inner.control)(json!({ "kind": "usage", "keep": true, "lean": true })).await;
                    let state = {
                        let mut st = lock(&inner.state);
                        let d = if r["data"].is_null() { json!({}) } else { r["data"].clone() };
                        let has_plan = d.get("rate_limits_available") != Some(&Value::Bool(false));
                        if r["ok"] == json!(true) && has_plan && !d["rate_limits"].is_object() {
                            // The plan has limits but the CLI's read of them failed (Anthropic's usage
                            // endpoint answers 429 for a while after too many reads): it answers
                            // rate_limits: null. Keep the last good numbers on screen and say they are stale,
                            // rather than hiding the meter as if the account had no limits.
                            // Asking again soon would only prolong the refusal: back off.
                            st["loading"] = json!(false);
                            st["available"] = json!(true);
                            st["error"] = json!("Anthropic did not return plan limits (usage endpoint busy or rate-limited). Retrying in 10 minutes.");
                            *lock(&inner.retry_at) = now_ms() + BACKOFF_MS;
                        } else if r["ok"] == json!(true) {
                            *lock(&inner.retry_at) = 0;
                            *st = json!({ "ok": true, "loading": false, "available": d.get("rate_limits_available") != Some(&Value::Bool(false)), "rows": usage_rows(&d), "at": now_ms(), "error": null });
                        } else {
                            // Keep the last good numbers on screen and say they are stale.
                            let e = r.get("error").filter(|e| crate::approvals::truthy(e)).cloned().unwrap_or(json!("Could not read usage."));
                            st["loading"] = json!(false);
                            st["error"] = e;
                        }
                        st.clone()
                    };
                    *lock(&inner.busy) = None;
                    inner.emitter.emit("update", state.clone());
                    state
                }
                .boxed();
                let s = f.shared();
                *busy = Some(s.clone());
                s
            }
        };
        fut.await
    }

    pub fn start(&self) {
        if !self.enabled() {
            return;
        }
        self.stop();
        let me = self.clone();
        tokio::spawn(async move { me.poll().await });
        let me = self.clone();
        let t = tokio::spawn(async move {
            let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + Duration::from_millis(POLL_MS), Duration::from_millis(POLL_MS));
            loop {
                iv.tick().await;
                let m = me.clone();
                tokio::spawn(async move { m.poll().await });
            }
        });
        *lock(&self.inner.timer) = Some(t.abort_handle());
    }

    /// Claude became signed in (the caller has closed the old kept process): the meter starts over. The
    /// state goes back to loading, so a "no plan limits" answer from the signed-out process no longer hides
    /// it, then a fresh poll runs after any poll already in flight (that one may still ask the old process).
    pub async fn restart(&self) {
        if !self.enabled() {
            return;
        }
        let state = {
            let mut st = lock(&self.inner.state);
            *st = json!({ "ok": false, "loading": true, "available": null, "rows": [], "at": 0, "error": null });
            st.clone()
        };
        self.inner.emitter.emit("update", state);
        let in_flight = lock(&self.inner.busy).clone();
        if let Some(b) = in_flight {
            b.await;
        }
        // A new sign-in asks at once, whatever back-off the old process's answers set.
        *lock(&self.inner.retry_at) = 0;
        self.poll().await;
    }

    pub fn on_focus(&self) {
        if self.enabled() && now_ms().saturating_sub(*lock(&self.inner.checked_at)) > FOCUS_RECHECK_MS {
            let me = self.clone();
            tokio::spawn(async move { me.poll().await });
        }
    }

    /// Something used the plan (a turn ended, limits moved, a session wrote a transcript line). Triggers
    /// in a row make one poll, and polls stay at least MIN_GAP_MS apart while sessions are busy.
    pub fn nudge(&self) {
        if !self.enabled() {
            return;
        }
        let mut nt = lock(&self.inner.nudge_timer);
        if nt.is_some() {
            return;
        }
        let checked = *lock(&self.inner.checked_at);
        let wait = NUDGE_MS.max((checked + MIN_GAP_MS).saturating_sub(now_ms()));
        let me = self.clone();
        *nt = Some(
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                *lock(&me.inner.nudge_timer) = None;
                me.poll().await;
            })
            .abort_handle(),
        );
    }

    pub fn stop(&self) {
        if let Some(t) = lock(&self.inner.timer).take() {
            t.abort();
        }
        if let Some(t) = lock(&self.inner.nudge_timer).take() {
            t.abort();
        }
    }

    /// IPC: usage:get.
    pub async fn call(&self, name: &str, _args: &[Value], _window: &str) -> CallResult {
        match name {
            "usage:get" => Ok(self.get()),
            _ => Err(format!("No handler registered for '{name}'")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dt_core::Recorder;

    const R1: &str = "2026-10-02T15:00:00Z";
    const R2: &str = "2026-10-08T09:00:00Z";

    fn cols(rows: &Value) -> Vec<Value> {
        rows.as_array().unwrap().iter().map(|r| json!([r["label"], r["pct"], r["resetsAt"]])).collect()
    }

    #[test]
    fn five_hour_week_and_each_per_model_week_in_that_order() {
        let rows = usage_rows(&json!({
            "rate_limits_available": true,
            "rate_limits": {
                "five_hour": { "utilization": 42.4, "resets_at": R1 },
                "seven_day": { "utilization": 18, "resets_at": R2 },
                "seven_day_opus": { "utilization": 5, "resets_at": R2 },
                "model_scoped": [{ "display_name": "Fable", "utilization": 30, "resets_at": R2 }],
            },
        }));
        assert_eq!(cols(&rows), vec![json!(["5H", 42.4, R1]), json!(["Week", 18, R2]), json!(["Fable", 30, R2])]);
        assert_eq!(rows[2]["title"], "This week — Fable");
        assert_eq!(rows[2]["key"], "model:Fable");
    }

    #[test]
    fn windows_the_account_does_not_have_are_left_out() {
        let rows = usage_rows(&json!({ "rate_limits": { "five_hour": null, "seven_day": { "utilization": 0, "resets_at": null } } }));
        assert_eq!(cols(&rows), vec![json!(["Week", 0, null])]);
    }

    #[test]
    fn no_plan_limits_gives_no_rows() {
        assert_eq!(usage_rows(&json!({ "rate_limits_available": false, "rate_limits": null })), json!([]));
        assert_eq!(usage_rows(&Value::Null), json!([]));
    }

    #[test]
    fn percent_is_clamped() {
        let rows = usage_rows(&json!({ "rate_limits": { "five_hour": { "utilization": 130 }, "seven_day": { "utilization": -2 }, "model_scoped": [{ "utilization": "7" }] } }));
        assert_eq!(rows.as_array().unwrap().iter().map(|r| r["pct"].clone()).collect::<Vec<_>>(), vec![json!(100), json!(0), json!(7)]);
        assert_eq!(rows[2]["label"], "Model 1");
    }

    #[tokio::test]
    async fn a_failed_poll_keeps_the_last_numbers_and_reports_the_error() {
        let answer = Arc::new(Mutex::new(json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": { "five_hour": { "utilization": 10, "resets_at": R1 } } } })));
        let calls = Arc::new(Mutex::new(vec![]));
        let (a, c) = (answer.clone(), calls.clone());
        let rec = Recorder::new();
        let u = Usage::with_control(
            rec.clone(),
            Arc::new(move |req| {
                lock(&c).push(req);
                let r = lock(&a).clone();
                async move { r }.boxed()
            }),
        );
        u.poll().await;
        assert_eq!(lock(&calls)[0], json!({ "kind": "usage", "keep": true, "lean": true }));
        assert_eq!(u.get()["rows"][0]["pct"], 10);
        assert_eq!(u.get()["available"], true);
        *lock(&answer) = json!({ "ok": false, "error": "offline" });
        u.poll().await;
        assert_eq!(u.get()["rows"][0]["pct"], 10);
        assert_eq!(u.get()["error"], "offline");
        assert_eq!(rec.named("update").len(), 2);
    }

    #[tokio::test]
    async fn null_limits_on_a_plan_keep_the_last_numbers_and_report_stale() {
        let answer = Arc::new(Mutex::new(json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": { "seven_day": { "utilization": 40, "resets_at": R2 } } } })));
        let a = answer.clone();
        let u = Usage::with_control(Recorder::new(), Arc::new(move |_| { let r = lock(&a).clone(); async move { r }.boxed() }));
        u.poll().await;
        let at = u.get()["at"].clone();
        *lock(&answer) = json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": null } });
        u.poll().await;
        assert_eq!(cols(&u.get()["rows"]), vec![json!(["Week", 40, R2])]);
        assert_eq!(u.get()["at"], at, "the age is the last good read's");
        assert!(u.get()["error"].is_string());
        assert_eq!(u.get()["available"], true);
        assert_eq!(u.get()["loading"], false);
    }

    #[tokio::test]
    async fn null_limits_on_the_first_poll_is_an_error_not_no_plan() {
        let u = Usage::with_control(
            Recorder::new(),
            Arc::new(|_| async { json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": null } }) }.boxed()),
        );
        u.poll().await;
        assert_eq!(u.get()["rows"], json!([]));
        assert!(u.get()["error"].is_string());
        assert_eq!(u.get()["available"], true);
        assert_eq!(u.get()["loading"], false);
    }

    #[tokio::test]
    async fn after_null_limits_polls_back_off_until_a_sign_in() {
        let n = Arc::new(Mutex::new(0));
        let n2 = n.clone();
        let u = Usage::with_control(
            Recorder::new(),
            Arc::new(move |_| {
                *lock(&n2) += 1;
                async { json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": null } }) }.boxed()
            }),
        );
        u.poll().await;
        assert_eq!(*lock(&n), 1);
        u.poll().await;
        assert_eq!(*lock(&n), 1, "a poll while backing off asks nothing");
        assert!(u.get()["error"].is_string(), "and the stale state stays");
        u.restart().await;
        assert_eq!(*lock(&n), 2, "a sign-in asks at once");
    }

    #[tokio::test]
    async fn an_ordinary_error_does_not_back_off() {
        let n = Arc::new(Mutex::new(0));
        let n2 = n.clone();
        let u = Usage::with_control(
            Recorder::new(),
            Arc::new(move |_| {
                *lock(&n2) += 1;
                async { json!({ "ok": false, "error": "offline" }) }.boxed()
            }),
        );
        u.poll().await;
        u.poll().await;
        assert_eq!(*lock(&n), 2);
    }

    #[tokio::test]
    async fn overlapping_polls_share_one_request() {
        let n = Arc::new(Mutex::new(0));
        let n2 = n.clone();
        let u = Usage::with_control(
            Recorder::new(),
            Arc::new(move |_| {
                *lock(&n2) += 1;
                async {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": { "five_hour": { "utilization": 1, "resets_at": R1 } } } })
                }
                .boxed()
            }),
        );
        let (a, b, c) = tokio::join!(u.poll(), u.poll(), u.poll());
        assert_eq!(*lock(&n), 1);
        assert_eq!(a, b);
        assert_eq!(b, c);
        u.poll().await;
        assert_eq!(*lock(&n), 2, "a poll after the shared one finished asks again");
    }

    #[tokio::test]
    async fn restart_after_sign_in_polls_again_after_the_signed_out_answer() {
        // First answer: the signed-out process (no plan limits). It is still in flight when sign-in lands.
        let signed_in = Arc::new(AtomicBool::new(false));
        let n = Arc::new(Mutex::new(0));
        let (s2, n2) = (signed_in.clone(), n.clone());
        let rec = Recorder::new();
        let u = Usage::with_control(
            rec.clone(),
            Arc::new(move |_| {
                *lock(&n2) += 1;
                let on = s2.load(Ordering::SeqCst);
                async move {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    if on {
                        json!({ "ok": true, "data": { "rate_limits_available": true, "rate_limits": { "seven_day": { "utilization": 19, "resets_at": R2 } } } })
                    } else {
                        json!({ "ok": true, "data": { "rate_limits_available": false, "rate_limits": null } })
                    }
                }
                .boxed()
            }),
        );
        let old = { let u = u.clone(); tokio::spawn(async move { u.poll().await }) };
        tokio::time::sleep(Duration::from_millis(5)).await;
        signed_in.store(true, Ordering::SeqCst);
        u.restart().await;
        old.await.unwrap();
        assert_eq!(*lock(&n), 2, "the in-flight poll is not reused as the fresh one");
        assert_eq!(u.get()["available"], true);
        assert_eq!(cols(&u.get()["rows"]), vec![json!(["Week", 19, R2])]);
        assert_eq!(rec.named("update")[0]["loading"], true, "the meter starts over at loading");
    }

    #[tokio::test]
    async fn with_claude_off_nothing_polls() {
        let n = Arc::new(Mutex::new(0));
        let n2 = n.clone();
        let u = Usage::with_control(
            Recorder::new(),
            Arc::new(move |_| {
                *lock(&n2) += 1;
                async { json!({ "ok": true, "data": {} }) }.boxed()
            }),
        );
        u.set_enabled(false);
        u.poll().await;
        u.nudge();
        u.on_focus();
        u.start();
        assert!(lock(&u.inner.nudge_timer).is_none(), "no nudge is queued");
        assert!(lock(&u.inner.timer).is_none(), "no poll timer runs");
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(*lock(&n), 0);
        u.set_enabled(true);
        assert!(lock(&u.inner.timer).is_some(), "switching on starts the poller");
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(*lock(&n), 1, "and polls at once");
        u.stop();
    }
}
