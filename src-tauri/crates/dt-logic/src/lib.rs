//! Pure logic of the main process, ported 1:1 from the former classify.js, record-facts.js, interpret.js,
//! readonly.js, transcript.js and the parts of renderer/lib/session-model.js and search-query.js the main
//! process requires. No I/O beyond what the JS does (none). `js` and `jsregex` carry the JavaScript
//! semantics (UTF-16 lengths, JSON.stringify, RegExp) the outputs depend on.
pub mod js;
pub mod line_index;
pub mod jsregex;
pub mod classify;
pub mod interpret;
pub mod readonly;
pub mod record_facts;
pub mod search_query;
pub mod session_model;
pub mod transcript;

pub use classify::{make_classifier, Class, Classifier, Classify};
pub use jsregex::JsRegex;
