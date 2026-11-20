//! Where the app keeps its files ("userData"): %APPDATA%\DevTool, or DT_USER_DIR in debug builds.
//! A folder from an old name (ClaudeDevTool, ClaudeAgentStage) moves here on first start (app.rs).
use std::path::PathBuf;

pub fn user_dir() -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(d) = std::env::var_os("DT_USER_DIR").filter(|d| !d.is_empty()) {
            return PathBuf::from(d);
        }
    }
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Roaming"));
    appdata.join("DevTool")
}

/// os.homedir()
pub fn home() -> PathBuf {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_default()
}

/// %LOCALAPPDATA%
pub fn local_app_data() -> PathBuf {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Local"))
}

/// ~/.claude
pub fn claude_dir() -> PathBuf {
    home().join(".claude")
}
