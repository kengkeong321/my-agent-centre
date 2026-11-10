//! Where the app keeps its files. Same folder as the Electron build (main/main.js "userData"), so both
//! builds read one profile: %APPDATA%\ClaudeDevTool, or CAS_USER_DIR in debug builds.
use std::path::PathBuf;

pub fn user_dir() -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(d) = std::env::var_os("CAS_USER_DIR").filter(|d| !d.is_empty()) {
            return PathBuf::from(d);
        }
    }
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Roaming"));
    appdata.join("ClaudeDevTool")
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
