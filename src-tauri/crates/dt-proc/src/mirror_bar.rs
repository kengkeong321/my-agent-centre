//! The control strip on a scrcpy mirror window: rotate left, rotate right, fullscreen, always on top.
//! scrcpy has no control channel, so the first three bring the mirror forward and type scrcpy's own
//! shortcut into it (Alt+Left, Alt+Right, F11). Only the PC picture turns; the phone is left alone.
//! The pin sets the window's topmost flag directly, and keeps it set until it is clicked again.
//!
//! The strip is a native popup owned by the scrcpy window, so it stays just above it in z-order, hides
//! when it is minimized, and goes away with it. It sits on the window's top edge, or inside its top-right
//! corner (faded until hovered) when there is no room above: maximized, near the screen top, fullscreen.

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

#[cfg(windows)]
pub use win::attach;

/// Not on Windows: scrcpy's own shortcuts still work in its window.
#[cfg(not(windows))]
pub fn attach(_pid: u32) {}

#[cfg(windows)]
mod win {
    use super::{place, Rect};
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::Once;
    use std::time::{Duration, Instant};
    use windows::core::{w, BOOL, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, ClientToScreen, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect, FillRgn, GetMonitorInfoW, InvalidateRect,
        MonitorFromWindow, SelectObject, SetBkMode, SetTextColor, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DT_CENTER, DT_SINGLELINE, DT_VCENTER, HFONT, HGDIOBJ, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, OUT_DEFAULT_PRECIS, PAINTSTRUCT, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, SendInput, TrackMouseEvent, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, TME_LEAVE,
        TRACKMOUSEEVENT, VIRTUAL_KEY, VK_F11, VK_LEFT, VK_LMENU, VK_RIGHT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, GetClientRect, GetForegroundWindow, GetMessageW, GetWindowLongW, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, LoadCursorW, PostQuitMessage, RegisterClassW, SetForegroundWindow, SetLayeredWindowAttributes, SetTimer, SetWindowPos, ShowWindow, TranslateMessage,
        EVENT_OBJECT_LOCATIONCHANGE, GWL_EXSTYLE, HWND_NOTOPMOST, HWND_TOPMOST, IDC_HAND, LWA_ALPHA, MA_NOACTIVATE, MSG, OBJID_WINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WINEVENT_OUTOFCONTEXT, WM_DESTROY,
        WM_ERASEBKGND, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_PAINT, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        WS_POPUP,
    };

    const CLASS: PCWSTR = w!("DevToolMirrorBar");
    /// Lives in Win32_UI_Controls, a whole feature for one constant.
    const WM_MOUSELEAVE: u32 = 0x02A3;
    /// Glyphs (Segoe UI Symbol): rotate left, rotate right, fullscreen. The pin comes after them.
    const GLYPHS: [&str; 3] = ["\u{27F2}", "\u{27F3}", "\u{26F6}"];
    const PIN: usize = GLYPHS.len();
    const BUTTONS: i32 = GLYPHS.len() as i32 + 1;
    /// Glyphs (Segoe MDL2 Assets): the pin's outline, and the fill that goes under it while the mirror is pinned.
    const PIN_LINE: &str = "\u{E718}";
    const PIN_FILL: &str = "\u{E841}";
    const INK: COLORREF = COLORREF(0x00_F0_F0_F0);
    const INK_PINNED: COLORREF = COLORREF(0x00_FF_B8_6C); // #6CB8FF
    // Sizes at 96 DPI.
    const BTN_W: i32 = 34;
    const BTN_H: i32 = 26;
    const PAD: i32 = 3;
    const MARGIN: i32 = 8;
    const FONT_PX: i32 = 17;
    const PIN_PX: i32 = 14;
    // Opacity: on the edge, and inside the mirror when not hovered.
    const ALPHA_EDGE: u8 = 240;
    const ALPHA_FADED: u8 = 90;
    const WAIT_FOR_WINDOW: Duration = Duration::from_secs(30);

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
    }

    thread_local! {
        static BAR: RefCell<Option<Bar>> = const { RefCell::new(None) };
    }

    /// Waits for scrcpy (pid) to show its window, then runs the strip on its own thread until that window is gone.
    pub fn attach(pid: u32) {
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
                std::thread::sleep(Duration::from_millis(200));
            };
            unsafe { run(target, pid) };
        });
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

    unsafe fn run(target: HWND, pid: u32) {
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
        // The mirror moves, resizes, rotates or goes fullscreen: follow it at once.
        let hook = SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, None, Some(on_move), pid, 0, WINEVENT_OUTOFCONTEXT);
        BAR.with(|b| *b.borrow_mut() = Some(Bar { me, target, dpi: 0, font: HFONT::default(), pin_font: HFONT::default(), pinned: false, inside: false, hover: None, pressed: None, tracking: false, last: None, hook }));
        follow();
        // Backstop for what the hook does not report: the mirror closing, minimizing or coming back.
        SetTimer(Some(me), 1, 250, None);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        BAR.with(|b| {
            if let Some(bar) = b.borrow_mut().take() {
                if !bar.hook.is_invalid() {
                    let _ = UnhookWinEvent(bar.hook);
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
        let ours = BAR.with(|b| b.borrow().as_ref().is_some_and(|bar| bar.target == hwnd));
        if ours {
            follow();
        }
    }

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
        if IsIconic(target).as_bool() || !IsWindowVisible(target).as_bool() {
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

    fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
        let extended = matches!(vk, VK_LEFT | VK_RIGHT);
        let mut flags = KEYBD_EVENT_FLAGS(0);
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if up {
            flags |= KEYEVENTF_KEYUP;
        }
        let scan = unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) } as u16;
        INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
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

    /// Brings the mirror forward and types the button's scrcpy shortcut into it.
    unsafe fn press(target: HWND, button: usize) {
        if GetForegroundWindow() != target {
            let _ = SetForegroundWindow(target);
            std::thread::sleep(Duration::from_millis(40));
        }
        let keys: Vec<INPUT> = match button {
            0 => vec![key(VK_LMENU, false), key(VK_LEFT, false), key(VK_LEFT, true), key(VK_LMENU, true)],
            1 => vec![key(VK_LMENU, false), key(VK_RIGHT, false), key(VK_RIGHT, true), key(VK_LMENU, true)],
            _ => vec![key(VK_F11, false), key(VK_F11, true)],
        };
        SendInput(&keys, std::mem::size_of::<INPUT>() as i32);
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
            for (i, glyph) in GLYPHS.into_iter().chain([PIN_LINE]).enumerate() {
                let mut cell = RECT { left: pad + bw * i as i32, top: pad, right: pad + bw * (i as i32 + 1), bottom: pad + bh };
                if hover == Some(i) {
                    let colour = if pressed == Some(i) { 0x00_58_58_58 } else { 0x00_40_40_40 };
                    let rgn = CreateRoundRectRgn(cell.left, cell.top, cell.right + 1, cell.bottom + 1, r, r);
                    let brush = CreateSolidBrush(COLORREF(colour));
                    let _ = FillRgn(hdc, rgn, brush);
                    let _ = DeleteObject(HGDIOBJ(brush.0));
                    let _ = DeleteObject(HGDIOBJ(rgn.0));
                }
                SelectObject(hdc, HGDIOBJ(if i == PIN { pin_font.0 } else { font.0 }));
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
                    } else if p == a {
                        press(target, a);
                    }
                }
                LRESULT(0)
            }
            WM_TIMER => {
                follow();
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
    fn takes_the_screen_corner_in_fullscreen() {
        assert_eq!(place(MON, MON, MON, WORK, (108, 32), 8), Spot { x: 1804, y: 8, inside: true });
    }
}
