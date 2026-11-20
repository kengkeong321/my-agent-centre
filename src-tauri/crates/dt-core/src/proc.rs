//! Child processes. Node's spawn(..., { windowsHide: true }) is CREATE_NO_WINDOW here: a GUI app that
//! starts git or powershell must not flash a console window. Every module spawns through these.
use std::ffi::OsStr;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// tokio Command with no console window.
pub fn command<S: AsRef<OsStr>>(program: S) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut c = tokio::process::Command::new(program);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// std Command with no console window (execFileSync-style calls).
pub fn std_command<S: AsRef<OsStr>>(program: S) -> std::process::Command {
    #[allow(unused_mut)]
    let mut c = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// `taskkill /pid <pid> /T /F`: the whole process tree (flutter, scrcpy, claude.exe children).
pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = std_command("taskkill").args(["/pid", &pid.to_string(), "/T", "/F"]).output();
    }
    #[cfg(not(windows))]
    {
        let _ = std_command("kill").args(["-9", &pid.to_string()]).output();
    }
}
