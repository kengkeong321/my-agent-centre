//! The control strip on a scrcpy mirror window: rotate left, rotate right, fullscreen, always on top, side panel.
//! scrcpy has no control channel, so the first three send scrcpy's own
//! shortcut to its window (Alt+Left, Alt+Right, F11). Only the PC picture turns; the phone is left alone.
//! The pin sets the window's topmost flag directly, and keeps it set until it is clicked again.
//!
//! The strip is a native popup owned by the scrcpy window, so it stays just above it in z-order, hides
//! when it is minimized, and goes away with it. It sits on the window's top edge, or inside its top-right
//! corner (faded until hovered) when there is no room above: maximized, near the screen top, fullscreen.
//!
//! It also moves the mirror while its title bar is dragged. Windows runs a drag inside the dragged window's own
//! thread, which is the thread scrcpy draws on, so the picture would stand still until the button is let go.
//!
//! Each phone's mirror opens again where it was left, at that size, and pinned if it was (mirror_place).
//!
//! Docked, the same window shows inside a Dev Tool window's side panel: without its frame, owned by that window (so it
//! stays just above it) and kept over the area the page reports. It is not made a child window: that would join
//! scrcpy's input queue to the app's, and scrcpy only takes text while its window is the foreground one.
use std::sync::{Arc, Mutex, MutexGuard};

/// A screen rectangle in physical pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// Where the strip goes: its top-left corner, and whether it sits inside the mirror (drawn faded).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Spot {
    pub x: i32,
    pub y: i32,
    pub inside: bool,
}

/// frame: the mirror's visible frame. client: its picture area. monitor / work: its monitor, whole and
/// without the taskbar. (w, h): the strip's size. margin: the gap from the corner when inside.
pub fn place(frame: Rect, client: Rect, monitor: Rect, work: Rect, (w, h): (i32, i32), margin: i32) -> Spot {
    let fullscreen = frame.left <= monitor.left && frame.top <= monitor.top && frame.right >= monitor.right && frame.bottom >= monitor.bottom;
    if fullscreen {
        return Spot { x: monitor.right - w - margin, y: monitor.top + margin, inside: true };
    }
    if frame.top - h >= work.top {
        let x = (frame.left + (frame.right - frame.left - w) / 2).clamp(work.left, (work.right - w).max(work.left));
        return Spot { x, y: frame.top - h, inside: false };
    }
    Spot { x: client.right - w - margin, y: client.top + margin, inside: true }
}

/// The Dev Tool window a mirror is docked in, and the panel's area in it (physical pixels from the window's client
/// corner). No area: the panel is not on screen, and neither is the mirror.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Host {
    pub hwnd: isize,
    pub area: Option<Rect>,
}

/// What the strip tells the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Note {
    /// The mirror's window is there.
    Ready,
    /// The strip's "side panel" button was clicked.
    Dock,
}

#[derive(Default)]
struct Shared {
    host: Option<Host>,
    /// The strip's window, once it runs.
    strip: isize,
}

/// One mirror's line between the app and its strip thread.
#[derive(Default)]
pub struct Link(Mutex<Shared>);

impl Link {
    pub fn new(host: Option<Host>) -> Arc<Self> {
        Arc::new(Link(Mutex::new(Shared { host, strip: 0 })))
    }

    fn lock(&self) -> MutexGuard<'_, Shared> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn host(&self) -> Option<Host> {
        self.lock().host
    }

    /// The mirror's window is there.
    pub fn ready(&self) -> bool {
        self.lock().strip != 0
    }

    /// Where the mirror shows from now on. None: in its own window.
    pub fn set_host(&self, host: Option<Host>) {
        let strip = {
            let mut s = self.lock();
            s.host = host;
            s.strip
        };
        tell(strip, Tell::Host);
    }

    /// Turns the picture a quarter to the left or right.
    pub fn rotate(&self, right: bool) {
        let strip = self.lock().strip;
        tell(strip, Tell::Rotate(right));
    }
}

enum Tell {
    Host,
    Rotate(bool),
}

/// The largest size of the picture's shape that fits the area, centred across and against its top.
pub fn fit_area(area: Rect, (w, h): (i32, i32)) -> Rect {
    let (aw, ah) = ((area.right - area.left).max(1), (area.bottom - area.top).max(1));
    let (w, h) = (w.max(1) as f64, h.max(1) as f64);
    let k = (aw as f64 / w).min(ah as f64 / h);
    let (pw, ph) = (((w * k).round() as i32).max(1), ((h * k).round() as i32).max(1));
    let left = area.left + (aw - pw) / 2;
    Rect { left, top: area.top, right: left + pw, bottom: area.top + ph }
}

/// Two picture sizes of clearly different shape. Rounding to whole pixels stays below this.
pub fn other_shape(a: (i32, i32), b: (i32, i32)) -> bool {
    let (ra, rb) = (a.0.max(1) as f64 / a.1.max(1) as f64, b.0.max(1) as f64 / b.1.max(1) as f64);
    (ra / rb - 1.0).abs() > 0.02
}

#[cfg(windows)]
use win::tell;
#[cfg(windows)]
pub use win::attach;

#[cfg(not(windows))]
fn tell(_strip: isize, _what: Tell) {}

/// Not on Windows: scrcpy's own shortcuts still work in its window.
#[cfg(not(windows))]
pub fn attach(_pid: u32, _device: String, _link: Arc<Link>, _note: Arc<dyn Fn(Note) + Send + Sync>) {}

#[cfg(windows)]
mod win {
    use super::{fit_area, other_shape, place, Host, Link, Note, Rect, Tell};
    use crate::mirror_place::{self, Place};
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::{Arc, Once};
    use std::time::{Duration, Instant};
    use windows::core::{w, BOOL, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, ClientToScreen, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, EnumDisplayMonitors, FillRect, FillRgn, GetMonitorInfoW, InvalidateRect,
        MonitorFromPoint, MonitorFromWindow, SelectObject, SetBkMode, SetTextColor, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DT_CENTER, DT_SINGLELINE, DT_VCENTER, HDC, HFONT, HGDIOBJ, HMONITOR, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTONULL, OUT_DEFAULT_PRECIS, PAINTSTRUCT, ScreenToClient, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, MapVirtualKeyW, TrackMouseEvent, MAPVK_VK_TO_VSC, TME_LEAVE,
        TRACKMOUSEEVENT, VIRTUAL_KEY, VK_F11, VK_LBUTTON, VK_LEFT, VK_LMENU, VK_MENU, VK_RBUTTON, VK_RIGHT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, GetClientRect, GetForegroundWindow, GetMessageW, GetWindowLongW, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, LoadCursorW, PostQuitMessage, RegisterClassW, SetForegroundWindow, SetLayeredWindowAttributes, SetTimer, SetWindowPos, ShowWindow, TranslateMessage,
        EVENT_OBJECT_LOCATIONCHANGE, GWL_EXSTYLE, HWND_NOTOPMOST, HWND_TOPMOST, IDC_HAND, LWA_ALPHA, MA_NOACTIVATE, MSG, OBJID_WINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WINEVENT_OUTOFCONTEXT, WM_DESTROY,
        WM_ERASEBKGND, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_PAINT, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        WS_POPUP,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetCursorPos, GetSystemMetrics, GetWindowRect, IsZoomed, PostMessageW, SendMessageTimeoutW, SetWindowsHookExW, UnhookWindowsHookEx, EVENT_SYSTEM_MOVESIZEEND,
        EVENT_SYSTEM_MOVESIZESTART, GetWindowLongPtrW, GWLP_HWNDPARENT, GWL_STYLE, HHOOK, SetWindowLongPtrW, SWP_FRAMECHANGED, SW_RESTORE, SW_SHOW, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP, WS_CAPTION, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_SYSMENU, WS_THICKFRAME, WS_VISIBLE, HTCAPTION, SMTO_ABORTIFHUNG, SM_SWAPBUTTON, SWP_ASYNCWINDOWPOS, WH_MOUSE_LL, WM_APP, WM_NCHITTEST, WM_NCLBUTTONDOWN,
    };

    /// To the strip: the mouse moved during our drag (wparam 1: the button was let go).
    const WM_MOVED: u32 = WM_APP;
    /// To the strip: the link's host changed.
    const WM_HOST: u32 = WM_APP + 1;
    /// To the strip: rotate the picture (wparam: the button).
    const WM_ROTATE: u32 = WM_APP + 2;
    const CLASS: PCWSTR = w!("DevToolMirrorBar");
    /// Lives in Win32_UI_Controls, a whole feature for one constant.
    const WM_MOUSELEAVE: u32 = 0x02A3;
    /// Glyphs (Segoe UI Symbol): rotate left, rotate right, fullscreen. The pin comes after them.
    const GLYPHS: [&str; 3] = ["\u{27F2}", "\u{27F3}", "\u{26F6}"];
    const PIN: usize = GLYPHS.len();
    /// Into Dev Tool's side panel.
    const DOCK: usize = PIN + 1;
    const BUTTONS: i32 = DOCK as i32 + 1;
    /// Glyphs (Segoe MDL2 Assets): the pin's outline, and the fill that goes under it while the mirror is pinned.
    const PIN_LINE: &str = "\u{E718}";
    const PIN_FILL: &str = "\u{E841}";
    /// Glyph (Segoe MDL2 Assets): a window with its left part marked.
    const DOCK_LEFT: &str = "\u{E90C}";
    const INK: COLORREF = COLORREF(0x00_F0_F0_F0);
    const INK_PINNED: COLORREF = COLORREF(0x00_FF_B8_6C); // #6CB8FF
    // Sizes at 96 DPI.
    const BTN_W: i32 = 34;
    const BTN_H: i32 = 26;
    const PAD: i32 = 3;
    const MARGIN: i32 = 8;
    /// How far from the screen top the cursor must be before Windows has surely dropped its maximizing.
    const SNAP_CLEAR: i32 = 48;
    const FONT_PX: i32 = 17;
    const PIN_PX: i32 = 14;
    // Opacity: on the edge, and inside the mirror when not hovered.
    const ALPHA_EDGE: u8 = 240;
    const ALPHA_FADED: u8 = 90;
    const WAIT_FOR_WINDOW: Duration = Duration::from_secs(30);

    /// A title bar drag of the mirror.
    #[derive(Clone, Copy)]
    enum Drag {
        None,
        /// The strip moves the mirror. grab: the cursor's offset from the window's corner.
        Ours { mouse: HHOOK, grab: POINT },
        /// Windows moves or resizes it (picture frozen). size: the window's at the start, None when it was maximized.
        /// snap: it began at the screen top or maximized.
        Windows { size: Option<(i32, i32)>, snap: bool },
    }

    struct Bar {
        me: HWND,
        target: HWND,
        dpi: u32,
        font: HFONT,
        pin_font: HFONT,
        pinned: bool,
        inside: bool,
        hover: Option<usize>,
        pressed: Option<usize>,
        tracking: bool,
        last: Option<(i32, i32, i32, i32)>,
        hook: HWINEVENTHOOK,
        drag_hook: HWINEVENTHOOK,
        drag: Drag,
        /// A WM_MOVED is on its way.
        told: bool,
        /// The phone's id, for remembering its place.
        device: String,
        /// What the file has, or the place it opened at when nothing is remembered yet.
        kept: Option<Place>,
        /// The place at the last tick: it is written once two ticks agree.
        seen: Option<Place>,
        link: Arc<Link>,
        note: Arc<dyn Fn(Note) + Send + Sync>,
        docked: Option<Docked>,
        /// F11 was typed to leave fullscreen, so the mirror can dock.
        leaving_fullscreen: bool,
    }

    /// The mirror inside a Dev Tool window.
    #[derive(Clone, Copy)]
    struct Docked {
        host: HWND,
        /// Tells when the host moves: Windows does not move owned windows along.
        hook: HWINEVENTHOOK,
        /// The mirror's own style, put back when it pops out.
        style: isize,
        /// The picture's shape.
        shape: (i32, i32),
        /// The size it was last given: any other size is scrcpy's wish after a rotation.
        given: Option<(i32, i32)>,
        /// After a resize that meets one of its own (at its start, on a rotation) scrcpy can go on drawing for the wrong
        /// size. It draws anew on the next one, so once a new size has settled, the timer takes one row off for a tick.
        redraw: u8,
    }

    thread_local! {
        static BAR: RefCell<Option<Bar>> = const { RefCell::new(None) };
    }

    /// Waits for scrcpy (pid) to show its window, then runs the strip on its own thread until that window is gone.
    pub fn attach(pid: u32, device: String, link: Arc<Link>, note: Arc<dyn Fn(Note) + Send + Sync>) {
        let _ = std::thread::Builder::new().name("mirror-bar".into()).spawn(move || {
            unsafe {
                let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            }
            let start = Instant::now();
            let target = loop {
                if let Some(h) = find_window(pid) {
                    break h;
                }
                if start.elapsed() > WAIT_FOR_WINDOW {
                    return;
                }
                std::thread::sleep(Duration::from_millis(30));
            };
            unsafe { run(target, pid, device, link, note) };
        });
    }

    pub(super) fn tell(strip: isize, what: Tell) {
        if strip == 0 {
            return;
        }
        let (msg, wp) = match what {
            Tell::Host => (WM_HOST, 0),
            Tell::Rotate(right) => (WM_ROTATE, right as usize),
        };
        unsafe {
            let _ = PostMessageW(Some(HWND(strip as *mut c_void)), msg, WPARAM(wp), LPARAM(0));
        }
    }

    /// scrcpy's visible top-level window.
    fn find_window(pid: u32) -> Option<HWND> {
        struct Find {
            pid: u32,
            found: Option<HWND>,
        }
        unsafe extern "system" fn each(h: HWND, lp: LPARAM) -> BOOL {
            let f = &mut *(lp.0 as *mut Find);
            let mut p = 0u32;
            GetWindowThreadProcessId(h, Some(&mut p));
            if p == f.pid && IsWindowVisible(h).as_bool() {
                f.found = Some(h);
                return BOOL(0);
            }
            BOOL(1)
        }
        let mut f = Find { pid, found: None };
        unsafe {
            let _ = EnumWindows(Some(each), LPARAM(&mut f as *mut Find as isize));
        }
        f.found
    }

    unsafe fn run(target: HWND, pid: u32, device: String, link: Arc<Link>, note: Arc<dyn Fn(Note) + Send + Sync>) {
        static REGISTER: Once = Once::new();
        let Ok(module) = GetModuleHandleW(None) else { return };
        REGISTER.call_once(|| {
            let wc = WNDCLASSW {
                lpfnWndProc: Some(proc),
                hInstance: module.into(),
                lpszClassName: CLASS,
                hCursor: LoadCursorW(None, IDC_HAND).unwrap_or_default(),
                ..Default::default()
            };
            RegisterClassW(&wc);
        });
        // Owned by the scrcpy window: always just above it, hidden with it when it is minimized.
        let Ok(me) = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED, CLASS, w!("Mirror controls"), WS_POPUP, 0, 0, 0, 0, Some(target), None, Some(module.into()), None) else {
            return;
        };
        let round = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(me, DWMWA_WINDOW_CORNER_PREFERENCE, &round as *const _ as *const c_void, std::mem::size_of_val(&round) as u32);
        // Before anything here can save, or scrcpy's own spot would replace the remembered one.
        // Docked from the start, scrcpy opened off screen, and the remembered place waits for a pop out.
        let pinned = link.host().is_none() && restore(target, &device);
        let kept = place_now(target, pinned);
        // The mirror moves, resizes, rotates or goes fullscreen: follow it at once.
        let hook = SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, None, Some(on_move), pid, 0, WINEVENT_OUTOFCONTEXT);
        let drag_hook = SetWinEventHook(EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND, None, Some(on_drag), pid, 0, WINEVENT_OUTOFCONTEXT);
        BAR.with(|b| *b.borrow_mut() = Some(Bar { me, target, dpi: 0, font: HFONT::default(), pin_font: HFONT::default(), pinned, inside: false, hover: None, pressed: None, tracking: false, last: None, hook, drag_hook, drag: Drag::None, told: false, device, kept, seen: kept, link: link.clone(), note, docked: None, leaving_fullscreen: false }));
        link.lock().strip = me.0 as isize;
        settle(false);
        follow();
        send_note(Note::Ready);
        // Backstop for what the hook does not report: the mirror closing, minimizing or coming back.
        SetTimer(Some(me), 1, 250, None);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        link.lock().strip = 0;
        BAR.with(|b| {
            if let Some(bar) = b.borrow_mut().take() {
                for hook in [bar.hook, bar.drag_hook, bar.docked.map_or(HWINEVENTHOOK::default(), |d| d.hook)] {
                    if !hook.is_invalid() {
                        let _ = UnhookWinEvent(hook);
                    }
                }
                if let Drag::Ours { mouse, .. } = bar.drag {
                    let _ = UnhookWindowsHookEx(mouse);
                }
                drop_font(bar.font);
                drop_font(bar.pin_font);
            }
        });
    }

    unsafe extern "system" fn on_move(_hook: HWINEVENTHOOK, _event: u32, hwnd: HWND, id_object: i32, _id_child: i32, _thread: u32, _time: u32) {
        if id_object != OBJID_WINDOW.0 {
            return;
        }
        let (ours, docked) = BAR.with(|b| b.borrow().as_ref().map_or((false, None), |bar| (bar.target == hwnd, bar.docked)));
        if let Some(d) = docked {
            if ours || d.host == hwnd {
                lay();
            }
        } else if ours {
            follow();
            take_drag(hwnd);
        }
    }

    // ───── Docked in a Dev Tool window ────────────────────────────────────────────────────
    /// A docked mirror's left and top while its panel is not on screen: off every monitor.
    const PARKED: i32 = -30000;
    /// Off while docked: the frame, and what it brings.
    const FRAME: isize = (WS_CAPTION.0 | WS_THICKFRAME.0 | WS_SYSMENU.0 | WS_MINIMIZEBOX.0 | WS_MAXIMIZEBOX.0) as isize;

    fn docked() -> Option<Docked> {
        BAR.with(|b| b.borrow().as_ref().and_then(|bar| bar.docked))
    }

    fn set_docked(docked: Option<Docked>) {
        BAR.with(|b| {
            if let Some(bar) = b.borrow_mut().as_mut() {
                bar.docked = docked;
            }
        });
    }

    unsafe fn is_fullscreen(target: HWND) -> bool {
        let (mut r, mut info) = (RECT::default(), MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() });
        let known = GetWindowRect(target, &mut r).is_ok() && GetMonitorInfoW(MonitorFromWindow(target, MONITOR_DEFAULTTONEAREST), &mut info).as_bool();
        let m = info.rcMonitor;
        known && !IsZoomed(target).as_bool() && r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom
    }

    /// Docks the mirror or pops it out, as the link says now. raise: bring the host window forward on docking.
    unsafe fn settle(raise: bool) {
        let Some((target, link, now)) = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.target, bar.link.clone(), bar.docked))) else { return };
        let want = link.host();
        match (now, want) {
            (None, Some(host)) => {
                if !dock(target, host, raise) {
                    return;
                }
            }
            (Some(d), None) => pop_out(target, d),
            (Some(d), Some(host)) if d.host.0 as isize != host.hwnd => {
                let _ = UnhookWinEvent(d.hook);
                let hwnd = HWND(host.hwnd as *mut c_void);
                SetWindowLongPtrW(target, GWLP_HWNDPARENT, host.hwnd);
                set_docked(Some(Docked { host: hwnd, hook: watch(hwnd), ..d }));
            }
            _ => {}
        }
        lay();
    }

    /// From a thread of its own: the app side waits for the main thread, which may itself be waiting for this one to
    /// answer a window message (the host being maximized), and then both would stand still.
    fn send_note(what: Note) {
        if let Some(note) = BAR.with(|b| b.borrow().as_ref().map(|bar| bar.note.clone())) {
            std::thread::spawn(move || note(what));
        }
    }

    unsafe fn watch(host: HWND) -> HWINEVENTHOOK {
        let mut pid = 0u32;
        let thread = GetWindowThreadProcessId(host, Some(&mut pid));
        SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, None, Some(on_move), pid, thread, WINEVENT_OUTOFCONTEXT)
    }

    /// False: not yet (it is still leaving fullscreen; the timer tries again).
    unsafe fn dock(target: HWND, host: Host, raise: bool) -> bool {
        if is_fullscreen(target) {
            // Only scrcpy can end its fullscreen.
            let first = BAR.with(|b| b.borrow_mut().as_mut().is_some_and(|bar| !std::mem::replace(&mut bar.leaving_fullscreen, true)));
            if first {
                press(target, 2);
            }
            return false;
        }
        if IsIconic(target).as_bool() || IsZoomed(target).as_bool() {
            let _ = ShowWindow(target, SW_RESTORE);
        }
        let Some((_, shape)) = measure(target) else { return false };
        set_drag(Drag::None);
        let me = BAR.with(|b| {
            b.borrow_mut().as_mut().map(|bar| {
                bar.leaving_fullscreen = false;
                bar.last = None;
                bar.me
            })
        });
        if let Some(me) = me {
            let _ = ShowWindow(me, SW_HIDE);
        }
        // Hidden while it changes: no jump on screen, and Windows drops its taskbar button.
        let _ = ShowWindow(target, SW_HIDE);
        if is_topmost(target) {
            set_topmost(target, false);
        }
        let style = GetWindowLongPtrW(target, GWL_STYLE) & !(WS_VISIBLE.0 as isize);
        let hwnd = HWND(host.hwnd as *mut c_void);
        SetWindowLongPtrW(target, GWLP_HWNDPARENT, host.hwnd);
        unframe(target);
        set_docked(Some(Docked { host: hwnd, hook: watch(hwnd), style, shape, given: None, redraw: 0 }));
        if raise {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = SetForegroundWindow(hwnd);
        }
        true
    }

    unsafe fn unframe(target: HWND) {
        let style = GetWindowLongPtrW(target, GWL_STYLE);
        SetWindowLongPtrW(target, GWL_STYLE, (style & !FRAME) | WS_POPUP.0 as u32 as i32 as isize);
        let _ = SetWindowPos(target, None, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    }

    /// Back to a window of its own: where it was left, or in the middle of the host's screen the first time.
    unsafe fn pop_out(target: HWND, d: Docked) {
        let _ = UnhookWinEvent(d.hook);
        let _ = ShowWindow(target, SW_HIDE);
        set_docked(None);
        SetWindowLongPtrW(target, GWLP_HWNDPARENT, 0);
        SetWindowLongPtrW(target, GWL_STYLE, d.style);
        let _ = SetWindowPos(target, None, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(MonitorFromWindow(d.host, MONITOR_DEFAULTTONEAREST), &mut info).as_bool() {
            if let Some((outer, client)) = measure(target) {
                let work = rect(info.rcWork);
                let (edge_w, edge_h) = (outer.right - outer.left - client.0, outer.bottom - outer.top - client.1);
                let room = Rect { left: 0, top: 0, right: (work.right - work.left) * 4 / 5, bottom: (work.bottom - work.top) * 4 / 5 };
                let pic = fit_area(room, d.shape);
                let (w, h) = (pic.right - pic.left + edge_w, pic.bottom - pic.top + edge_h);
                let _ = SetWindowPos(target, None, (work.left + work.right - w) / 2, (work.top + work.bottom - h) / 2, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
            }
        }
        let device = BAR.with(|b| b.borrow().as_ref().map(|bar| bar.device.clone())).unwrap_or_default();
        let pinned = restore(target, &device);
        let _ = ShowWindow(target, SW_SHOW);
        let _ = SetForegroundWindow(target);
        let kept = place_now(target, pinned);
        BAR.with(|b| {
            if let Some(bar) = b.borrow_mut().as_mut() {
                (bar.pinned, bar.kept, bar.seen) = (pinned, kept, kept);
            }
        });
        follow();
    }

    /// Keeps the docked mirror over the panel's area, in the picture's shape.
    unsafe fn lay() {
        let Some((target, link, Some(mut d))) = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.target, bar.link.clone(), bar.docked))) else { return };
        // A minimized host hides what it owns by itself.
        if !IsWindow(Some(target)).as_bool() || !IsWindow(Some(d.host)).as_bool() || IsIconic(d.host).as_bool() {
            return;
        }
        let Some((outer, size)) = measure(target) else { return };
        // scrcpy resized its window itself: the picture was turned. Its fullscreen (F11 typed into it) is not a shape.
        if d.given.is_some_and(|g| g != size) && other_shape(size, d.shape) && !is_fullscreen(target) {
            d.shape = size;
        }
        if GetWindowLongPtrW(target, GWL_STYLE) & FRAME != 0 {
            unframe(target);
        }
        let area = link.host().and_then(|h| h.area).filter(|_| IsWindowVisible(d.host).as_bool());
        let Some(area) = area else {
            set_docked(Some(d));
            // Out of sight by place, not hidden: showing it again would give it the keyboard.
            if outer.left != PARKED {
                let _ = SetWindowPos(target, None, PARKED, PARKED, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                if GetForegroundWindow() == target {
                    let _ = SetForegroundWindow(d.host);
                }
            }
            return;
        };
        let spot = fit_area(area, d.shape);
        let mut origin = POINT::default();
        let _ = ClientToScreen(d.host, &mut origin);
        let (x, y, w, h) = (origin.x + spot.left, origin.y + spot.top, spot.right - spot.left, spot.bottom - spot.top);
        if !d.given.is_some_and(|g| g.0 == w && (g.1 - h).abs() <= 1) {
            d.redraw = 3;
        }
        let h = h - (d.redraw == 1) as i32;
        d.given = Some((w, h));
        set_docked(Some(d));
        if (outer.left, outer.top, outer.right - outer.left, outer.bottom - outer.top) != (x, y, w, h) {
            let _ = SetWindowPos(target, None, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
        }
        if !IsWindowVisible(target).as_bool() {
            // Its first time here. scrcpy takes the keyboard whenever its window shows: back to the app.
            let _ = ShowWindow(target, SW_SHOWNOACTIVATE);
            if GetForegroundWindow() == target {
                let _ = SetForegroundWindow(d.host);
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Remembered place ────────────────────────────────────────────────────
    /// Every monitor's area without the taskbar.
    unsafe fn work_areas() -> Vec<Rect> {
        unsafe extern "system" fn each(m: HMONITOR, _dc: HDC, _r: *mut RECT, lp: LPARAM) -> BOOL {
            let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(m, &mut info).as_bool() {
                (*(lp.0 as *mut Vec<Rect>)).push(rect(info.rcWork));
            }
            BOOL(1)
        }
        let mut all: Vec<Rect> = Vec::new();
        let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut all as *mut Vec<Rect> as isize));
        all
    }

    /// The window's outer rectangle and its picture area's size.
    unsafe fn measure(target: HWND) -> Option<(RECT, (i32, i32))> {
        let (mut outer, mut client) = (RECT::default(), RECT::default());
        GetWindowRect(target, &mut outer).ok()?;
        GetClientRect(target, &mut client).ok()?;
        (client.right > 0 && client.bottom > 0).then_some((outer, (client.right, client.bottom)))
    }

    /// Puts the mirror back where this phone's was left. True: it was pinned. When the screen it was on is gone, scrcpy's
    /// own spot stays.
    unsafe fn restore(target: HWND, device: &str) -> bool {
        let Some(old) = mirror_place::load(&mirror_place::file(), device) else { return false };
        // Twice: on a monitor with another scaling, Windows resizes the window as it arrives.
        for _ in 0..2 {
            let Some((outer, now)) = measure(target) else { break };
            let (edge_w, edge_h) = (outer.right - outer.left - now.0, outer.bottom - outer.top - now.1);
            let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            let _ = GetMonitorInfoW(MonitorFromPoint(POINT { x: old.x + old.w / 2, y: old.y + edge_h }, MONITOR_DEFAULTTONEAREST), &mut info);
            let work = rect(info.rcWork);
            let (w, h) = mirror_place::fit((old.w, old.h), now, (work.right - work.left - edge_w, work.bottom - work.top - edge_h));
            let (w, h) = (w + edge_w, h + edge_h);
            let spot = Rect { left: old.x, top: old.y, right: old.x + w, bottom: old.y + h };
            if !mirror_place::reachable(spot, scale(30, GetDpiForWindow(target).max(96)), &work_areas()) {
                break;
            }
            if (outer.left, outer.top, outer.right, outer.bottom) == (spot.left, spot.top, spot.right, spot.bottom) {
                break;
            }
            let _ = SetWindowPos(target, None, spot.left, spot.top, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
        }
        old.pinned && set_topmost(target, true)
    }

    /// The mirror's place, unless it is minimized, maximized or fullscreen: those are not where it was left.
    unsafe fn place_now(target: HWND, pinned: bool) -> Option<Place> {
        if !IsWindowVisible(target).as_bool() || IsIconic(target).as_bool() || IsZoomed(target).as_bool() {
            return None;
        }
        let (outer, (w, h)) = measure(target)?;
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(MonitorFromWindow(target, MONITOR_DEFAULTTONEAREST), &mut info).as_bool() {
            return None;
        }
        let m = info.rcMonitor;
        if outer.left <= m.left && outer.top <= m.top && outer.right >= m.right && outer.bottom >= m.bottom {
            return None;
        }
        Some(Place { x: outer.left, y: outer.top, w, h, pinned })
    }

    /// Writes the place down once it has settled. Not left for the close: stopping kills scrcpy, and at quit this
    /// thread goes with the app.
    unsafe fn remember() {
        let Some((target, pinned)) = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.target, bar.pinned))) else { return };
        if docked().is_some() || !matches!(drag(), Drag::None) || button_down() {
            return;
        }
        let Some(now) = place_now(target, pinned) else { return };
        let due = BAR.with(|b| {
            let mut b = b.borrow_mut();
            let bar = b.as_mut()?;
            let settled = bar.seen.replace(now) == Some(now);
            (settled && bar.kept != Some(now)).then(|| bar.device.clone())
        });
        if let Some(device) = due {
            // Not written: tried again on the next tick.
            if mirror_place::save(&mirror_place::file(), &device, now).is_ok() {
                BAR.with(|b| {
                    if let Some(bar) = b.borrow_mut().as_mut() {
                        bar.kept = Some(now);
                    }
                });
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Title bar drag ────────────────────────────────────────────────────
    fn drag() -> Drag {
        BAR.with(|b| b.borrow().as_ref().map_or(Drag::None, |bar| bar.drag))
    }

    /// Changes the drag state, letting go of the mouse hook of the one before.
    unsafe fn set_drag(drag: Drag) {
        let old = BAR.with(|b| b.borrow_mut().as_mut().map(|bar| std::mem::replace(&mut bar.drag, drag)));
        if let Some(Drag::Ours { mouse, .. }) = old {
            let _ = UnhookWindowsHookEx(mouse);
        }
    }

    unsafe fn cursor() -> Option<POINT> {
        let mut p = POINT::default();
        GetCursorPos(&mut p).ok().map(|_| p)
    }

    /// The main mouse button, also when the buttons are swapped.
    unsafe fn button_down() -> bool {
        let vk = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        GetAsyncKeyState(vk.0 as i32) < 0
    }

    fn point_param(p: POINT) -> LPARAM {
        LPARAM((((p.y as u32 & 0xFFFF) << 16) | (p.x as u32 & 0xFFFF)) as i32 as isize)
    }

    /// Within reach pixels of the top of the screen with no other monitor above: where Windows maximizes.
    unsafe fn at_screen_top(p: POINT, reach: i32) -> bool {
        MonitorFromPoint(POINT { x: p.x, y: p.y - reach }, MONITOR_DEFAULTTONULL).is_invalid()
    }

    unsafe extern "system" fn on_drag(_hook: HWINEVENTHOOK, event: u32, hwnd: HWND, _id_object: i32, _id_child: i32, _thread: u32, _time: u32) {
        if !BAR.with(|b| b.borrow().as_ref().is_some_and(|bar| bar.target == hwnd)) {
            return;
        }
        match (event, drag()) {
            (EVENT_SYSTEM_MOVESIZESTART, Drag::None) => {
                let mut r = RECT::default();
                let _ = GetWindowRect(hwnd, &mut r);
                let size = (!IsZoomed(hwnd).as_bool()).then_some((r.right - r.left, r.bottom - r.top));
                set_drag(Drag::Windows { size, snap: size.is_none() || cursor().is_some_and(|p| at_screen_top(p, 1)) });
                take_drag(hwnd);
            }
            (EVENT_SYSTEM_MOVESIZEEND, Drag::Windows { .. }) => set_drag(Drag::None),
            (EVENT_SYSTEM_MOVESIZEEND, Drag::Ours { .. }) => {
                if let Some(p) = cursor() {
                    drag_to(hwnd, p);
                }
            }
            _ => {}
        }
    }

    /// Ends a move Windows is running and carries it on from here. Tried at its start and again on every move of the
    /// window: in a fast flick the cursor is ahead of the title bar for a moment. Left to Windows: a resize, a move
    /// with the keyboard, a window still maximized, and the cursor at the screen top.
    unsafe fn take_drag(target: HWND) {
        let Drag::Windows { size, snap } = drag() else { return };
        let Some(p) = cursor() else { return };
        let reach = if snap { scale(SNAP_CLEAR, GetDpiForWindow(target).max(96)) } else { 1 };
        if !button_down() || IsZoomed(target).as_bool() || at_screen_top(p, reach) {
            return;
        }
        let mut hit = 0usize;
        let answered = SendMessageTimeoutW(target, WM_NCHITTEST, WPARAM(0), point_param(p), SMTO_ABORTIFHUNG, 200, Some(&mut hit)).0 != 0;
        if !answered || hit != HTCAPTION as usize {
            return;
        }
        let mut r = RECT::default();
        if GetWindowRect(target, &mut r).is_err() || size.is_some_and(|s| s != (r.right - r.left, r.bottom - r.top)) {
            return;
        }
        let Ok(module) = GetModuleHandleW(None) else { return };
        // Only for this drag.
        let Ok(mouse) = SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), Some(module.into()), 0) else { return };
        set_drag(Drag::Ours { mouse, grab: POINT { x: p.x - r.left, y: p.y - r.top } });
        // A button release ends Windows' move where it is (cancelling would jump back to where the drag began).
        // What the cursor did until then is caught up in on_drag.
        let mut at = p;
        let _ = ScreenToClient(target, &mut at);
        if PostMessageW(Some(target), WM_LBUTTONUP, WPARAM(0), point_param(at)).is_err() {
            set_drag(Drag::None);
        }
    }

    /// Moves the mirror so the grabbed spot of its title bar is under p.
    unsafe fn drag_to(target: HWND, p: POINT) {
        let Drag::Ours { grab, .. } = drag() else { return };
        let _ = SetWindowPos(target, None, p.x - grab.x, p.y - grab.y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }

    /// Every mouse move on the PC waits for this, so it only notes that there was one; moved() does the work.
    unsafe extern "system" fn on_mouse(code: i32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if code == 0 && wp.0 as u32 == WM_MOUSEMOVE {
            let tell = BAR.with(|b| b.borrow_mut().as_mut().and_then(|bar| (!std::mem::replace(&mut bar.told, true)).then_some(bar.me)));
            if let Some(me) = tell {
                let _ = PostMessageW(Some(me), WM_MOVED, WPARAM(0), LPARAM(0));
            }
        } else if code == 0 && wp.0 as u32 == WM_LBUTTONUP {
            if let Some(me) = BAR.with(|b| b.borrow().as_ref().map(|bar| bar.me)) {
                let _ = PostMessageW(Some(me), WM_MOVED, WPARAM(1), LPARAM(0));
            }
        }
        CallNextHookEx(None, code, wp, lp)
    }

    /// The mouse moved, or its button was let go (released), during our drag.
    unsafe fn moved(released: bool) {
        let target = BAR.with(|b| {
            b.borrow_mut().as_mut().map(|bar| {
                bar.told = false;
                bar.target
            })
        });
        let (Some(target), Some(p), Drag::Ours { .. }) = (target, cursor(), drag()) else { return };
        drag_to(target, p);
        if released {
            set_drag(Drag::None);
        } else if at_screen_top(p, 1) && button_down() {
            // Give the drag back to Windows, for maximizing. Snapping to a side does not work in a move handed back like
            // this, so the sides stay ours.
            set_drag(Drag::None);
            let _ = PostMessageW(Some(target), WM_NCLBUTTONDOWN, WPARAM(HTCAPTION as usize), point_param(p));
        }
    }
    // ─────────────────────────────────────────────────────────

    fn scale(v: i32, dpi: u32) -> i32 {
        (v as i64 * dpi as i64 / 96) as i32
    }

    unsafe fn font(px: i32, face: PCWSTR) -> HFONT {
        CreateFontW(-px, 0, 0, 0, 400, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, 0, face)
    }

    unsafe fn drop_font(font: HFONT) {
        if !font.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(font.0));
        }
    }

    fn size(dpi: u32) -> (i32, i32) {
        (scale(BTN_W * BUTTONS + PAD * 2, dpi), scale(BTN_H + PAD * 2, dpi))
    }

    fn rect(r: RECT) -> Rect {
        Rect { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }

    /// Puts the strip where it belongs for the mirror's current place and state.
    unsafe fn follow() {
        let Some((me, target)) = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.me, bar.target))) else { return };
        if !IsWindow(Some(target)).as_bool() {
            let _ = DestroyWindow(me);
            return;
        }
        if docked().is_some() || IsIconic(target).as_bool() || !IsWindowVisible(target).as_bool() {
            let _ = ShowWindow(me, SW_HIDE);
            BAR.with(|b| {
                if let Some(bar) = b.borrow_mut().as_mut() {
                    bar.last = None;
                }
            });
            return;
        }
        // Something else can clear the flag (scrcpy's window library on a resize or fullscreen change): put it back.
        if BAR.with(|b| b.borrow().as_ref().is_some_and(|bar| bar.pinned)) && !is_topmost(target) {
            set_topmost(target, true);
        }
        let dpi = GetDpiForWindow(target).max(96);
        let mut frame = RECT::default();
        if DwmGetWindowAttribute(target, DWMWA_EXTENDED_FRAME_BOUNDS, &mut frame as *mut RECT as *mut c_void, std::mem::size_of::<RECT>() as u32).is_err() {
            return;
        }
        let mut client = RECT::default();
        let _ = GetClientRect(target, &mut client);
        let mut origin = windows::Win32::Foundation::POINT::default();
        let _ = ClientToScreen(target, &mut origin);
        let client = Rect { left: origin.x, top: origin.y, right: origin.x + client.right, bottom: origin.y + client.bottom };
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(MonitorFromWindow(target, MONITOR_DEFAULTTONEAREST), &mut info).as_bool() {
            return;
        }
        let (w, h) = size(dpi);
        let spot = place(rect(frame), client, rect(info.rcMonitor), rect(info.rcWork), (w, h), scale(MARGIN, dpi));
        let (dpi_changed, moved) = BAR.with(|b| {
            let mut b = b.borrow_mut();
            let Some(bar) = b.as_mut() else { return (false, false) };
            let dpi_changed = bar.dpi != dpi;
            if dpi_changed {
                drop_font(bar.font);
                drop_font(bar.pin_font);
                bar.font = font(scale(FONT_PX, dpi), w!("Segoe UI Symbol"));
                bar.pin_font = font(scale(PIN_PX, dpi), w!("Segoe MDL2 Assets"));
                bar.dpi = dpi;
            }
            bar.inside = spot.inside;
            let now = (spot.x, spot.y, w, h);
            let moved = bar.last != Some(now);
            bar.last = Some(now);
            (dpi_changed, moved)
        });
        if moved {
            let _ = SetWindowPos(me, None, spot.x, spot.y, w, h, SWP_NOACTIVATE | SWP_NOZORDER);
        }
        set_alpha();
        if !IsWindowVisible(me).as_bool() {
            let _ = ShowWindow(me, SW_SHOWNOACTIVATE);
        }
        if dpi_changed || moved {
            let _ = InvalidateRect(Some(me), None, true);
        }
    }

    unsafe fn set_alpha() {
        let Some((me, alpha)) = BAR.with(|b| {
            b.borrow().as_ref().map(|bar| (bar.me, if bar.inside && bar.hover.is_none() { ALPHA_FADED } else { ALPHA_EDGE }))
        }) else {
            return;
        };
        let _ = SetLayeredWindowAttributes(me, COLORREF(0), alpha, LWA_ALPHA);
    }

    /// The button under x (client pixels), if any.
    fn button_at(x: i32, dpi: u32) -> Option<usize> {
        let i = (x - scale(PAD, dpi)).div_euclid(scale(BTN_W, dpi).max(1));
        (0..BUTTONS).contains(&i).then_some(i as usize)
    }

    /// One key message for the mirror's window, as Windows itself would send it.
    unsafe fn key(target: HWND, vk: VIRTUAL_KEY, alt: bool, up: bool) {
        let scan = MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) & 0xFF;
        let extended = matches!(vk, VK_LEFT | VK_RIGHT);
        let bits = 1 | scan << 16 | (extended as u32) << 24 | (alt as u32) << 29 | if up { 3 << 30 } else { 0 };
        let msg = match (alt, up) {
            (true, false) => WM_SYSKEYDOWN,
            (true, true) => WM_SYSKEYUP,
            (false, false) => WM_KEYDOWN,
            (false, true) => WM_KEYUP,
        };
        // Windows names the Alt key without its side; the scan code tells it is the left one.
        let vk = if vk == VK_LMENU { VK_MENU } else { vk };
        let _ = PostMessageW(Some(target), msg, WPARAM(vk.0 as usize), LPARAM(bits as i32 as isize));
    }

    unsafe fn is_topmost(target: HWND) -> bool {
        GetWindowLongW(target, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 != 0
    }

    /// The strip is owned by the mirror, so Windows moves it along. No BAR borrow may be held here: it gets messages.
    unsafe fn set_topmost(target: HWND, on: bool) -> bool {
        let after = if on { HWND_TOPMOST } else { HWND_NOTOPMOST };
        SetWindowPos(target, Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE).is_ok()
    }

    /// Always on top, on or off. Focus stays where it is.
    unsafe fn toggle_pin(target: HWND) {
        let Some((me, on)) = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.me, !bar.pinned))) else { return };
        if !set_topmost(target, on) {
            return;
        }
        BAR.with(|b| {
            if let Some(bar) = b.borrow_mut().as_mut() {
                bar.pinned = on;
            }
        });
        let _ = InvalidateRect(Some(me), None, false);
    }

    /// Sends the button's scrcpy shortcut to the mirror. Not typed (SendInput): typed keys go to whatever window is in
    /// front, and bringing the mirror there first can fail.
    unsafe fn press(target: HWND, button: usize) {
        match button {
            0 | 1 => {
                let arrow = if button == 0 { VK_LEFT } else { VK_RIGHT };
                key(target, VK_LMENU, true, false);
                key(target, arrow, true, false);
                key(target, arrow, true, true);
                key(target, VK_LMENU, false, true);
            }
            _ => {
                key(target, VK_F11, false, false);
                key(target, VK_F11, false, true);
            }
        }
    }

    unsafe fn paint(hwnd: HWND) {
        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        let state = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.dpi.max(96), bar.font, bar.pin_font, bar.pinned, bar.hover, bar.pressed)));
        if let Some((dpi, font, pin_font, pinned, hover, pressed)) = state {
            let mut all = RECT::default();
            let _ = GetClientRect(hwnd, &mut all);
            let bg = CreateSolidBrush(COLORREF(0x00_20_20_20));
            FillRect(hdc, &all, bg);
            let _ = DeleteObject(HGDIOBJ(bg.0));
            let old = SelectObject(hdc, HGDIOBJ(font.0));
            SetBkMode(hdc, TRANSPARENT);
            let (pad, bw, bh, r) = (scale(PAD, dpi), scale(BTN_W, dpi), scale(BTN_H, dpi), scale(8, dpi));
            for (i, glyph) in GLYPHS.into_iter().chain([PIN_LINE, DOCK_LEFT]).enumerate() {
                let mut cell = RECT { left: pad + bw * i as i32, top: pad, right: pad + bw * (i as i32 + 1), bottom: pad + bh };
                if hover == Some(i) {
                    let colour = if pressed == Some(i) { 0x00_58_58_58 } else { 0x00_40_40_40 };
                    let rgn = CreateRoundRectRgn(cell.left, cell.top, cell.right + 1, cell.bottom + 1, r, r);
                    let brush = CreateSolidBrush(COLORREF(colour));
                    let _ = FillRgn(hdc, rgn, brush);
                    let _ = DeleteObject(HGDIOBJ(brush.0));
                    let _ = DeleteObject(HGDIOBJ(rgn.0));
                }
                SelectObject(hdc, HGDIOBJ(if i >= PIN { pin_font.0 } else { font.0 }));
                SetTextColor(hdc, if i == PIN && pinned { INK_PINNED } else { INK });
                if i == PIN && pinned {
                    let mut fill: Vec<u16> = PIN_FILL.encode_utf16().collect();
                    DrawTextW(hdc, &mut fill, &mut cell, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                }
                let mut text: Vec<u16> = glyph.encode_utf16().collect();
                DrawTextW(hdc, &mut text, &mut cell, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
            }
            SelectObject(hdc, old);
        }
        let _ = EndPaint(hwnd, &ps);
    }

    fn set_hover(hover: Option<usize>, pressed: Option<Option<usize>>) -> Option<HWND> {
        BAR.with(|b| {
            let mut b = b.borrow_mut();
            let bar = b.as_mut()?;
            let changed = bar.hover != hover || pressed.is_some_and(|p| p != bar.pressed);
            bar.hover = hover;
            if let Some(p) = pressed {
                bar.pressed = p;
            }
            changed.then_some(bar.me)
        })
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        let x = (lp.0 & 0xFFFF) as i16 as i32;
        let dpi = BAR.with(|b| b.borrow().as_ref().map(|bar| bar.dpi.max(96))).unwrap_or(96);
        match msg {
            // Clicking the strip must not take focus from the mirror.
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            WM_ERASEBKGND => LRESULT(1),
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            WM_MOUSEMOVE => {
                let first = BAR.with(|b| b.borrow_mut().as_mut().map(|bar| !std::mem::replace(&mut bar.tracking, true)).unwrap_or(false));
                if first {
                    let mut t = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: hwnd, dwHoverTime: 0 };
                    let _ = TrackMouseEvent(&mut t);
                }
                if let Some(me) = set_hover(button_at(x, dpi), None) {
                    set_alpha();
                    let _ = InvalidateRect(Some(me), None, false);
                }
                LRESULT(0)
            }
            WM_MOUSELEAVE => {
                BAR.with(|b| {
                    if let Some(bar) = b.borrow_mut().as_mut() {
                        bar.tracking = false;
                    }
                });
                if let Some(me) = set_hover(None, Some(None)) {
                    set_alpha();
                    let _ = InvalidateRect(Some(me), None, false);
                }
                LRESULT(0)
            }
            WM_LBUTTONDOWN => {
                let at = button_at(x, dpi);
                if let Some(me) = set_hover(at, Some(at)) {
                    let _ = InvalidateRect(Some(me), None, false);
                }
                LRESULT(0)
            }
            WM_LBUTTONUP => {
                let at = button_at(x, dpi);
                let (pressed, target) = BAR.with(|b| b.borrow().as_ref().map(|bar| (bar.pressed, bar.target))).unwrap_or((None, HWND::default()));
                if let Some(me) = set_hover(at, Some(None)) {
                    let _ = InvalidateRect(Some(me), None, false);
                }
                if let (Some(p), Some(a)) = (pressed, at) {
                    if p == a && a == PIN {
                        toggle_pin(target);
                    } else if p == a && a == DOCK {
                        send_note(Note::Dock);
                    } else if p == a {
                        press(target, a);
                    }
                }
                LRESULT(0)
            }
            WM_MOVED => {
                moved(wp.0 == 1);
                LRESULT(0)
            }
            WM_HOST => {
                settle(true);
                LRESULT(0)
            }
            WM_ROTATE => {
                if let Some(target) = BAR.with(|b| b.borrow().as_ref().map(|bar| bar.target)) {
                    press(target, wp.0.min(1));
                }
                LRESULT(0)
            }
            WM_TIMER => {
                BAR.with(|b| {
                    if let Some(d) = b.borrow_mut().as_mut().and_then(|bar| bar.docked.as_mut()) {
                        d.redraw = d.redraw.saturating_sub(1);
                    }
                });
                settle(true);
                // Backstop for a release the hooks did not report.
                if !matches!(drag(), Drag::None) && !button_down() {
                    set_drag(Drag::None);
                }
                if let Some(target) = BAR.with(|b| b.borrow().as_ref().map(|bar| bar.target)) {
                    take_drag(target);
                    // scrcpy's window library shifts it when the monitor's scaling changes: back under the cursor.
                    if let Some(p) = cursor() {
                        drag_to(target, p);
                    }
                }
                follow();
                remember();
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON: Rect = Rect { left: 0, top: 0, right: 1920, bottom: 1080 };
    const WORK: Rect = Rect { left: 0, top: 0, right: 1920, bottom: 1032 };

    #[test]
    fn sits_on_the_top_edge_when_there_is_room() {
        let frame = Rect { left: 800, top: 200, right: 1200, bottom: 1000 };
        let client = Rect { left: 800, top: 231, right: 1200, bottom: 1000 };
        assert_eq!(place(frame, client, MON, WORK, (108, 32), 8), Spot { x: 946, y: 168, inside: false });
    }

    #[test]
    fn stays_on_screen_at_the_sides() {
        let frame = Rect { left: -300, top: 200, right: 100, bottom: 1000 };
        assert_eq!(place(frame, frame, MON, WORK, (108, 32), 8).x, 0);
        let frame = Rect { left: 1850, top: 200, right: 2250, bottom: 1000 };
        assert_eq!(place(frame, frame, MON, WORK, (108, 32), 8).x, 1812);
    }

    #[test]
    fn goes_inside_when_maximized_or_at_the_top() {
        let frame = Rect { left: 0, top: 0, right: 1920, bottom: 1032 };
        let client = Rect { left: 0, top: 31, right: 1920, bottom: 1032 };
        assert_eq!(place(frame, client, MON, WORK, (108, 32), 8), Spot { x: 1804, y: 39, inside: true });
        let frame = Rect { left: 500, top: 10, right: 900, bottom: 900 };
        let client = Rect { left: 500, top: 41, right: 900, bottom: 900 };
        assert_eq!(place(frame, client, MON, WORK, (108, 32), 8), Spot { x: 784, y: 49, inside: true });
    }

    #[test]
    fn docked_it_fills_the_panel_in_the_phones_shape() {
        let area = Rect { left: 48, top: 100, right: 348, bottom: 1100 };
        assert_eq!(fit_area(area, (720, 1600)), Rect { left: 48, top: 100, right: 348, bottom: 767 });
        // Too low for the full width: as high as the panel, in the middle.
        assert_eq!(fit_area(Rect { bottom: 500, ..area }, (720, 1600)), Rect { left: 108, top: 100, right: 288, bottom: 500 });
        assert_eq!(fit_area(area, (1600, 720)), Rect { left: 48, top: 100, right: 348, bottom: 235 });
        assert!(!other_shape((300, 667), (720, 1600)));
        assert!(other_shape((667, 300), (720, 1600)));
    }

    #[test]
    fn takes_the_screen_corner_in_fullscreen() {
        assert_eq!(place(MON, MON, MON, WORK, (108, 32), 8), Spot { x: 1804, y: 8, inside: true });
    }
}
