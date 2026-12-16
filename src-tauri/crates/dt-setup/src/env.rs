//! The user's environment variables (HKCU\Environment): adding a folder to PATH, and bringing this
//! process up to date with what an installer just changed. No admin rights: HKLM is only read.
use std::path::{Path, PathBuf};

/// Variables the tools set that the app reads (dt-proc's sdk_adb; Flutter and Gradle read both).
const VARS: [&str; 2] = ["ANDROID_HOME", "JAVA_HOME"];

/// `%NAME%` → its value; a name with no value stays as written, as Windows does.
pub fn expand(s: &str, get: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(a) = rest.find('%') {
        out.push_str(&rest[..a]);
        let after = &rest[a + 1..];
        match after.find('%') {
            Some(b) => match get(&after[..b]).filter(|_| b > 0) {
                Some(v) => {
                    out.push_str(&v);
                    rest = &after[b + 1..];
                }
                None => {
                    out.push('%');
                    rest = after;
                }
            },
            None => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn same(a: &str, b: &str) -> bool {
    let n = |s: &str| s.trim().trim_matches('"').trim_end_matches(['\\', '/']).to_lowercase();
    n(a) == n(b)
}

/// `path` with the folders of `add` it does not have yet at its end; None when it has them all.
pub fn with_folders(path: &str, add: &[String]) -> Option<String> {
    let mut parts: Vec<String> = path.split(';').filter(|p| !p.trim().is_empty()).map(String::from).collect();
    let n = parts.len();
    for a in add.iter().filter(|a| !a.trim().is_empty()) {
        if !parts.iter().any(|p| same(p, a)) {
            parts.push(a.clone());
        }
    }
    (parts.len() > n).then(|| parts.join(";"))
}

#[cfg(windows)]
mod reg {
    use windows_registry::{Key, Type, CURRENT_USER, LOCAL_MACHINE};

    /// The tests write to a key of their own.
    pub const USER: &str = if cfg!(test) { r"Software\dt-setup-test" } else { "Environment" };
    const MACHINE: &str = r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";

    pub fn user(name: &str) -> Option<String> {
        CURRENT_USER.open(USER).ok()?.get_string(name).ok()
    }
    pub fn machine(name: &str) -> Option<String> {
        LOCAL_MACHINE.open(MACHINE).ok()?.get_string(name).ok()
    }

    /// Writes PATH back in the type it had: a plain string would stop its %NAME% parts from resolving.
    /// A PATH that is there but cannot be read is an error, never an empty one to overwrite.
    pub fn edit_path(f: impl Fn(&str) -> Option<String>) -> Result<(), String> {
        let k: Key = CURRENT_USER.create(USER).map_err(|e| e.to_string())?;
        let ty = k.get_type("Path").ok();
        let cur = match ty {
            None => String::new(),
            Some(_) => k.get_string("Path").map_err(|e| format!("Your PATH could not be read: {e}"))?,
        };
        let Some(next) = f(&cur) else { return Ok(()) };
        if ty == Some(Type::String) { k.set_string("Path", &next) } else { k.set_expand_string("Path", &next) }.map_err(|e| e.to_string())
    }
    pub fn set_user(name: &str, value: &str) -> Result<(), String> {
        CURRENT_USER.create(USER).and_then(|k| k.set_string(name, value)).map_err(|e| e.to_string())
    }

    /// Tells Explorer, so programs started from now on get the new values.
    pub fn announce() {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE};
        let name: Vec<u16> = "Environment\0".encode_utf16().collect();
        unsafe {
            SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, WPARAM(0), LPARAM(name.as_ptr() as isize), SMTO_ABORTIFHUNG, 3000, None);
        }
    }
}

#[cfg(not(windows))]
mod reg {
    pub fn user(_: &str) -> Option<String> {
        None
    }
    pub fn machine(_: &str) -> Option<String> {
        None
    }
    pub fn edit_path(_: impl Fn(&str) -> Option<String>) -> Result<(), String> {
        Ok(())
    }
    pub fn set_user(_: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    pub fn announce() {}
}

/// Adds PATH folders and variables installed programs wrote to the registry after this process (or the
/// one that started it) began: an app opened from the setup's last page has the setup's old environment.
/// Only adds; call it before other threads start.
pub fn refresh() {
    let var = |n: &str| std::env::var(n).ok();
    let mut add: Vec<String> = Vec::new();
    for p in [reg::machine("Path"), reg::user("Path")].into_iter().flatten() {
        add.extend(p.split(';').map(|x| expand(x, var)));
    }
    if let Some(next) = with_folders(&std::env::var("PATH").unwrap_or_default(), &add) {
        std::env::set_var("PATH", next);
    }
    for n in VARS {
        if std::env::var_os(n).is_none_or(|v| v.is_empty()) {
            if let Some(v) = reg::user(n).or_else(|| reg::machine(n)).filter(|v| !v.is_empty()) {
                std::env::set_var(n, expand(&v, var));
            }
        }
    }
}

/// Puts `dir` on the user's PATH for good.
pub fn add_to_user_path(dir: &Path) -> Result<(), String> {
    let add = [dir.display().to_string()];
    reg::edit_path(|cur| with_folders(cur, &add))?;
    reg::announce();
    Ok(())
}

/// Sets a user variable unless the user or the PC already has one.
pub fn set_if_missing(name: &str, value: &Path) -> Result<(), String> {
    if reg::user(name).or_else(|| reg::machine(name)).is_some_and(|v| !v.is_empty()) {
        return Ok(());
    }
    reg::set_user(name, &value.display().to_string())?;
    reg::announce();
    Ok(())
}

/// The first of `names` on PATH. %LOCALAPPDATA%\Microsoft\WindowsApps is passed over: its python.exe only
/// opens the Microsoft Store.
pub fn on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .filter(|d| !d.to_string_lossy().to_lowercase().contains(r"microsoft\windowsapps"))
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|f| f.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_expand_and_unknown_ones_stay() {
        let get = |n: &str| (n == "USERPROFILE").then(|| r"C:\Users\a".to_string());
        assert_eq!(expand(r"%USERPROFILE%\bin", get), r"C:\Users\a\bin");
        assert_eq!(expand(r"%NOPE%\bin;%USERPROFILE%", get), r"%NOPE%\bin;C:\Users\a");
        assert_eq!(expand("100%", get), "100%");
    }

    #[test]
    fn a_folder_is_added_once_and_the_rest_is_untouched() {
        let cur = r"%USERPROFILE%\bin;C:\Tools\";
        assert_eq!(with_folders(cur, &[r"c:\tools".into()]), None);
        assert_eq!(with_folders(cur, &[r"C:\New".into()]).unwrap(), r"%USERPROFILE%\bin;C:\Tools\;C:\New");
        assert_eq!(with_folders("", &[r"C:\New".into()]).unwrap(), r"C:\New");
    }

    #[cfg(windows)]
    #[test]
    fn the_users_path_keeps_its_type_and_parts() {
        use windows_registry::{Type, CURRENT_USER};
        let _ = CURRENT_USER.remove_tree(reg::USER);
        add_to_user_path(Path::new(r"C:\First")).unwrap();
        let k = CURRENT_USER.create(reg::USER).unwrap();
        assert_eq!(k.get_string("Path").unwrap(), r"C:\First", "a user with no PATH yet");
        let long = format!(r"%USERPROFILE%\bin;{}", "C:\\x;".repeat(900));
        for ty in [Type::ExpandString, Type::String] {
            if ty == Type::String { k.set_string("Path", &long) } else { k.set_expand_string("Path", &long) }.unwrap();
            add_to_user_path(Path::new(r"C:\New")).unwrap();
            add_to_user_path(Path::new(r"c:\new\")).unwrap();
            let now = k.get_string("Path").unwrap();
            assert_eq!(k.get_type("Path").unwrap(), ty);
            assert!(now.starts_with(r"%USERPROFILE%\bin;C:\x;") && now.ends_with(r"C:\x;C:\New") && now.len() > 3600, "{}", now.len());
        }
        k.set_string("ANDROID_HOME", r"D:\mine").unwrap();
        set_if_missing("ANDROID_HOME", Path::new(r"C:\other")).unwrap();
        assert_eq!(k.get_string("ANDROID_HOME").unwrap(), r"D:\mine", "the user's own value stays");
        CURRENT_USER.remove_tree(reg::USER).unwrap();
    }
}
