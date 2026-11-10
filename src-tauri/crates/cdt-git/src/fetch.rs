//! The `fetch` main/avatars.js and main/github-repos.js are given (Electron's net.fetch in main.js; tests
//! pass their own): one request in, the whole response out. A module wraps each call in its own time
//! limit (`with_timeout`), as the JS wraps it in an AbortController.
use futures_util::future::BoxFuture;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone, Debug, Default)]
pub struct Request {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}
impl Request {
    pub fn get(url: impl Into<String>, headers: &[(&str, &str)]) -> Self {
        Request { method: "GET".into(), url: url.into(), headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), body: None }
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

#[derive(Clone, Debug, Default)]
pub struct Response {
    pub status: u16,
    /// Lower-case names; repeated headers joined with ", " as fetch's Headers.get does.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl Response {
    pub fn new(status: u16, headers: &[(&str, &str)], body: impl Into<Vec<u8>>) -> Self {
        Response { status, headers: headers.iter().map(|(k, v)| (k.to_lowercase(), v.to_string())).collect(), body: body.into() }
    }
    pub fn json_body(status: u16, body: &serde_json::Value) -> Self {
        Self::new(status, &[("content-type", "application/json")], body.to_string().into_bytes())
    }
    /// `res.ok`
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    /// `res.headers.get(name)`
    pub fn header(&self, name: &str) -> Option<&str> {
        let n = name.to_lowercase();
        self.headers.iter().find(|(k, _)| *k == n).map(|(_, v)| v.as_str())
    }
    /// `await res.json()`; Err is the SyntaxError's message.
    pub fn json(&self) -> Result<serde_json::Value, String> {
        serde_json::from_slice(&self.body).map_err(|e| e.to_string())
    }
}

/// Err(message): the request failed (TypeError / net error message).
pub type Fetch = Arc<dyn Fn(Request) -> BoxFuture<'static, Result<Response, String>> + Send + Sync>;

pub enum FetchError {
    /// The time limit ran out (AbortError).
    Timeout,
    Net(String),
}

pub async fn with_timeout(fetch: &Fetch, req: Request, ms: u64) -> Result<Response, FetchError> {
    match tokio::time::timeout(Duration::from_millis(ms), fetch(req)).await {
        Err(_) => Err(FetchError::Timeout),
        Ok(Err(e)) => Err(FetchError::Net(e)),
        Ok(Ok(r)) => Ok(r),
    }
}

/// The real network: reqwest with rustls, redirects followed (fetch's redirect: 'follow').
pub fn net_fetch() -> Fetch {
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::limited(20)).build().map_err(|e| e.to_string());
    Arc::new(move |req: Request| {
        let client = client.clone();
        Box::pin(async move {
            let client = client?;
            let method = reqwest::Method::from_bytes(req.method.as_bytes()).map_err(|e| e.to_string())?;
            let mut b = client.request(method, &req.url);
            for (k, v) in &req.headers {
                b = b.header(k.as_str(), v.as_str());
            }
            if let Some(body) = req.body {
                b = b.body(body);
            }
            let r = b.send().await.map_err(|e| e.to_string())?;
            let status = r.status().as_u16();
            let mut headers: Vec<(String, String)> = Vec::new();
            for (k, v) in r.headers() {
                let k = k.as_str().to_lowercase();
                let v = String::from_utf8_lossy(v.as_bytes()).into_owned();
                match headers.iter_mut().find(|(n, _)| *n == k) {
                    Some(h) => {
                        h.1.push_str(", ");
                        h.1.push_str(&v);
                    }
                    None => headers.push((k, v)),
                }
            }
            let body = r.bytes().await.map_err(|e| e.to_string())?.to_vec();
            Ok(Response { status, headers, body })
        })
    })
}
