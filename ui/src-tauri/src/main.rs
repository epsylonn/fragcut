// FragCut desktop UI (Tauri v2).
//
// Thin native shell around the Node orchestrator (orchestrator/render.mjs):
//   detect_tools  - locate node / core / HLAE / CS2 / ffmpeg on this machine
//   pick_file     - native open/save dialog (rfd)
//   analyze_demo  - run `fragcut-core plan` to list every highlight in a demo
//   start_render  - write the picked clips as a plan file, spawn
//                   `node render.mjs --plan ...`, stream its log lines to the
//                   webview as "render-log" events and emit "render-done" at exit
//   cancel_render - kill the whole process tree (node -> HLAE -> CS2)
//   open_path     - reveal a file/folder in Explorer
//   open_file     - open a file with its default application

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

/// The UI is laid out for a 1360x900 viewport and shown at 80%: the window is
/// 1088x720 and WebView2 zooms the page to 0.8, so every element is 20% smaller
/// while the layout stays identical.
const UI_ZOOM: f64 = 0.8;

#[derive(Default)]
struct RenderState {
    child: Mutex<Option<Child>>,
    running: AtomicBool,
    cancelled: AtomicBool,
    /// cs2.exe processes started by the current render (parsed from the
    /// orchestrator log). HLAE only launches cs2.exe and exits, so cs2 is not
    /// in node's process tree and has to be stopped by pid when cancelling.
    cs2_pids: Mutex<Vec<u32>>,
    /// cs2.exe processes that were already running before the render started.
    preexisting_cs2: Mutex<Vec<u32>>,
    /// Work folder of the current render (`<out>.fragcut-work`); removed when
    /// the user cancels so no multi-GB takes folder is left behind.
    work_dir: Mutex<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Tools {
    node: String,
    core: String,
    render_script: String,
    hlae: String,
    cs2: String,
    ffmpeg: String,
    replays_dir: String,
    out_dir: String,
    home: String,
    /// SteamID64 of the Steam account logged in on this machine (empty when
    /// unknown). The UI marks that player as "you" in the picker.
    steam_id: String,
}

#[derive(Serialize, Clone)]
struct LogLine {
    stream: &'static str,
    line: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DonePayload {
    success: bool,
    code: Option<i32>,
    cancelled: bool,
    error: Option<String>,
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

// ---------------------------------------------------------------------------
// processes started by a render
// ---------------------------------------------------------------------------

/// `[render] cs2.exe started (pid 26136)` -> Some(26136).
fn parse_cs2_pid(line: &str) -> Option<u32> {
    let rest = line.split("cs2.exe started (pid ").nth(1)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

/// Pids from `tasklist /FO CSV /NH` output (`"cs2.exe","26136","Console",...`).
fn parse_tasklist_csv(text: &str, image: &str) -> Vec<u32> {
    let mut out = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if !t.starts_with('"') {
            continue;
        }
        let mut cols = t.split("\",\"");
        let name = cols.next().unwrap_or("").trim_start_matches('"');
        let pid = cols.next().unwrap_or("").trim_matches('"');
        if name.eq_ignore_ascii_case(image) {
            if let Ok(p) = pid.parse::<u32>() {
                out.push(p);
            }
        }
    }
    out
}

fn list_pids(image: &str) -> Vec<u32> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FI", &format!("IMAGENAME eq {image}"), "/FO", "CSV", "/NH"]);
    hide_window(&mut cmd);
    match cmd.output() {
        Ok(o) => parse_tasklist_csv(&String::from_utf8_lossy(&o.stdout), image),
        Err(_) => Vec::new(),
    }
}

fn kill_pid_tree(pid: u32) {
    if !cfg!(windows) {
        return;
    }
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null());
    hide_window(&mut cmd);
    let _ = cmd.status();
}

/// Work folder the orchestrator uses for a render to `out`:
/// `<dir>\<name without extension>.fragcut-work` (see render.mjs main()).
fn work_dir_for(out: &str) -> PathBuf {
    let p = Path::new(out.trim());
    let parent = p.parent().map(|d| d.to_path_buf()).unwrap_or_default();
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    parent.join(format!("{stem}.fragcut-work"))
}

fn remove_dir_retry(path: &Path) {
    for _ in 0..20 {
        if !path.exists() {
            return;
        }
        match std::fs::remove_dir_all(path) {
            Ok(_) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => thread::sleep(Duration::from_millis(200)),
        }
    }
}

/// Stops the cs2.exe processes started by the current render. With `sweep`,
/// any cs2.exe that is not in the pre-existing set is stopped too (covers a
/// cancel that lands before the pid line reached the log pump).
fn stop_cs2(state: &RenderState, sweep: bool) {
    let pre = state.preexisting_cs2.lock().map(|g| g.clone()).unwrap_or_default();
    let mut pids = state.cs2_pids.lock().map(|g| g.clone()).unwrap_or_default();
    if sweep {
        for p in list_pids("cs2.exe") {
            if !pre.contains(&p) && !pids.contains(&p) {
                pids.push(p);
            }
        }
    }
    for p in pids {
        kill_pid_tree(p);
    }
}

/// Only one FragCut may run at a time: two instances would share the temp plan
/// file and could start two CS2 captures. A second launch brings the existing
/// window to the front and exits.
#[cfg(windows)]
fn acquire_single_instance() -> bool {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE};
    let name: Vec<u16> = "Local\\FragCut-Desktop-SingleInstance".encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let h = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if h.is_null() {
            return true; // cannot tell - let it run
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let title: Vec<u16> = "FragCut".encode_utf16().chain(std::iter::once(0)).collect();
            let hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
            if !hwnd.is_null() {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
            return false;
        }
        // The handle is intentionally kept until the process exits (raw pointer,
        // no destructor): the mutex is released by the OS when FragCut quits.
        true
    }
}

// ---------------------------------------------------------------------------
// tool discovery
// ---------------------------------------------------------------------------

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for name in names {
            let candidate = dir.join(exe_name(name));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn push_unique(list: &mut Vec<PathBuf>, p: PathBuf) {
    if !list.iter().any(|d| d == &p) {
        list.push(p);
    }
}

/// Directories that contain the FragCut tree (the one with orchestrator/render.mjs).
/// The exe-relative tree comes first: the dist layout has the exe at the tree root
/// (<home>/fragcut.exe), the dev layout has it at <recreation>/ui/src-tauri/target/release.
fn app_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(|p| p.to_path_buf());
        while let Some(d) = cur {
            if d.join("orchestrator").join("render.mjs").is_file() {
                push_unique(&mut dirs, d.clone());
            }
            cur = d.parent().map(|p| p.to_path_buf());
        }
    }
    dirs
}

fn find_app_file(rel: &str) -> Option<PathBuf> {
    for dir in app_dirs() {
        let p = dir.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Root of the FragCut tree the running exe belongs to (the directory that holds
/// `orchestrator/render.mjs`), else the exe's own directory.
fn home_dir() -> Option<PathBuf> {
    if let Some(d) = app_dirs().into_iter().next() {
        return Some(d);
    }
    std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.to_path_buf()))
}

/// Bundled file relative to the app tree, e.g. `runtime/node.exe`.
fn bundled(rel: &str) -> Option<PathBuf> {
    find_app_file(rel)
}

fn env_file(var: &str) -> Option<PathBuf> {
    let v = std::env::var_os(var)?;
    let p = PathBuf::from(v);
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

fn find_hlae() -> Option<PathBuf> {
    if let Some(p) = env_file("FRAGCUT_HLAE_EXE") {
        return Some(p);
    }
    // dist layout: <home>\tools\hlae\HLAE.exe
    if let Some(p) = bundled("tools/hlae/HLAE.exe") {
        return Some(p);
    }
    // dev layout: <repo>\tools\hlae-upstream\extracted\HLAE.exe
    for dir in app_dirs() {
        for root in [dir.parent().map(|p| p.to_path_buf()), Some(dir.clone())].into_iter().flatten() {
            let p = root.join("tools").join("hlae-upstream").join("extracted").join(exe_name("HLAE"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    find_in_path(&["HLAE", "hlae"])
}

fn find_cs2() -> Option<PathBuf> {
    if let Some(p) = env_file("FRAGCUT_CS2_EXE") {
        return Some(p);
    }
    let rel = "steamapps/common/Counter-Strike Global Offensive/game/bin/win64/cs2.exe";
    let mut candidates: Vec<PathBuf> = vec![
        PathBuf::from(r"C:\Program Files (x86)\Steam").join(rel),
        PathBuf::from(r"C:\Program Files\Steam").join(rel),
        PathBuf::from(r"C:\SteamLibrary").join(rel),
    ];
    for d in ["D", "E", "F", "G", "H", "I"] {
        candidates.push(PathBuf::from(format!(r"{d}:\SteamLibrary")).join(rel));
        candidates.push(PathBuf::from(format!(r"{d}:\Steam")).join(rel));
        candidates.push(PathBuf::from(format!(r"{d}:\Games\SteamLibrary")).join(rel));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn find_ffmpeg() -> Option<PathBuf> {
    if let Some(p) = env_file("FRAGCUT_FFMPEG_EXE") {
        return Some(p);
    }
    // dist layout: <home>\tools\ffmpeg\ffmpeg.exe
    if let Some(p) = bundled("tools/ffmpeg/ffmpeg.exe") {
        return Some(p);
    }
    if let Some(p) = find_in_path(&["ffmpeg"]) {
        return Some(p);
    }
    let p = PathBuf::from(r"C:\ProgramData\chocolatey\bin\ffmpeg.exe");
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

fn find_node() -> Option<PathBuf> {
    if let Some(p) = env_file("FRAGCUT_NODE_EXE") {
        return Some(p);
    }
    // dist layout: <home>\runtime\node.exe
    if let Some(p) = bundled("runtime/node.exe") {
        return Some(p);
    }
    if let Some(p) = find_in_path(&["node"]) {
        return Some(p);
    }
    for c in [
        r"E:\nodejs\node.exe",
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
        r"D:\nodejs\node.exe",
    ] {
        let p = PathBuf::from(c);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Reads one value from the Windows registry with `reg query`
/// (e.g. key `HKCU\Software\Valve\Steam\ActiveProcess`, value `ActiveUser`).
fn reg_query_value(key: &str, value: &str) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let mut cmd = Command::new("reg");
    cmd.args(["query", key, "/v", value]);
    hide_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let trimmed = line.trim_start();
        let mut cols = trimmed.split_whitespace();
        let (Some(name), Some(kind)) = (cols.next(), cols.next()) else {
            continue;
        };
        if !name.eq_ignore_ascii_case(value) || !kind.starts_with("REG_") {
            continue;
        }
        let rest = trimmed[name.len()..].trim_start();
        let data = rest[kind.len()..].trim();
        if !data.is_empty() {
            return Some(data.to_string());
        }
    }
    None
}

/// SteamID64 = 76561197960265728 + account id (the 32-bit id Steam stores).
fn steam_id64_from_account(account_id: u32) -> Option<String> {
    if account_id == 0 {
        return None;
    }
    Some((76_561_197_960_265_728u64 + account_id as u64).to_string())
}

/// Parses the `ActiveUser` registry value (REG_DWORD, shown as 0x... by reg.exe).
fn parse_active_user(raw: &str) -> Option<String> {
    let t = raw.trim();
    let parsed = if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        u32::from_str_radix(hex, 16).ok()
    } else {
        t.parse::<u32>().ok()
    };
    parsed.and_then(steam_id64_from_account)
}

/// Finds the SteamID64 of the most recently used account in Steam's
/// `config/loginusers.vdf` (the block that has `"MostRecent" "1"`).
fn steam_id_from_loginusers(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        let mut toks = line.split_whitespace();
        let (Some(k), Some(v), None) = (toks.next(), toks.next(), toks.next()) else {
            continue;
        };
        if !k.trim_matches('"').eq_ignore_ascii_case("MostRecent") || v.trim_matches('"') != "1" {
            continue;
        }
        // The account id key sits directly above the block's opening brace.
        for prev in lines[..i].iter().rev().take(8) {
            let t = prev.trim();
            if t.len() == 19 && t.starts_with('"') && t.ends_with('"') {
                let inner = &t[1..18];
                if inner.chars().all(|c| c.is_ascii_digit()) {
                    return Some(inner.to_string());
                }
            }
            if t == "}" {
                break;
            }
        }
    }
    None
}

/// SteamID64 of the Steam user logged in on this machine: the running Steam
/// client's ActiveUser first, then the last-used account in loginusers.vdf.
fn detect_steam_id() -> String {
    if let Some(raw) = reg_query_value(r"HKCU\Software\Valve\Steam\ActiveProcess", "ActiveUser") {
        if let Some(id) = parse_active_user(&raw) {
            return id;
        }
    }
    if let Some(steam_path) = reg_query_value(r"HKCU\Software\Valve\Steam", "SteamPath") {
        let vdf = PathBuf::from(steam_path.replace('/', "\\")).join("config").join("loginusers.vdf");
        if let Ok(text) = std::fs::read_to_string(&vdf) {
            if let Some(id) = steam_id_from_loginusers(&text) {
                return id;
            }
        }
    }
    String::new()
}

fn clean_path(p: PathBuf) -> String {
    // Normalise separators so the UI shows one style (Windows accepts both).
    let text = p.to_string_lossy().to_string();
    if cfg!(windows) {
        text.replace('/', "\\")
    } else {
        text
    }
}

fn s(p: Option<PathBuf>) -> String {
    p.map(clean_path).unwrap_or_default()
}

#[tauri::command]
fn detect_tools() -> Tools {
    let cs2 = find_cs2();
    let replays_dir = cs2
        .as_ref()
        .and_then(|c| c.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(|game| game.join("csgo").join("replays"))
        .filter(|p| p.is_dir())
        .map(clean_path)
        .unwrap_or_default();
    let out_dir = std::env::var_os("USERPROFILE")
        .map(|p| PathBuf::from(p).join("Videos"))
        .filter(|p| p.is_dir())
        .map(clean_path)
        .unwrap_or_default();
    Tools {
        node: s(find_node()),
        core: s(find_app_file("core/fragcut-core.exe")),
        render_script: s(find_app_file("orchestrator/render.mjs")),
        hlae: s(find_hlae()),
        cs2: s(cs2),
        ffmpeg: s(find_ffmpeg()),
        replays_dir,
        out_dir,
        home: s(home_dir()),
        steam_id: detect_steam_id(),
    }
}

// ---------------------------------------------------------------------------
// file dialogs / shell
// ---------------------------------------------------------------------------

#[tauri::command]
fn pick_file(title: String, extensions: Vec<String>, save: bool, default_path: Option<String>) -> Option<String> {
    let mut d = rfd::FileDialog::new().set_title(&title);
    if !extensions.is_empty() {
        let exts: Vec<&str> = extensions.iter().map(|e| e.as_str()).collect();
        d = d.add_filter("Supported files", &exts);
    }
    if let Some(p) = default_path {
        if !p.trim().is_empty() {
            let pb = PathBuf::from(p.trim());
            if let Some(dir) = pb.parent() {
                if dir.is_dir() {
                    d = d.set_directory(dir);
                }
            }
            if save {
                if let Some(name) = pb.file_name() {
                    d = d.set_file_name(name.to_string_lossy());
                }
            }
        }
    }
    let res = if save { d.save_file() } else { d.pick_file() };
    res.map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("path does not exist: {path}"));
    }
    #[cfg(windows)]
    {
        let arg = if p.is_dir() {
            p.to_string_lossy().to_string()
        } else {
            format!("/select,{}", p.to_string_lossy())
        };
        Command::new("explorer")
            .arg(arg)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let dir = if p.is_dir() {
            p
        } else {
            p.parent().map(|d| d.to_path_buf()).unwrap_or(p)
        };
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener).arg(dir).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn open_file(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(format!("file does not exist: {path}"));
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", &p.to_string_lossy()]);
        hide_window(&mut cmd);
        cmd.spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener).arg(&p).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PathInfo {
    file: bool,
    dir: bool,
    parent_dir: bool,
}

/// Lets the UI check a path before acting on it: warn before overwriting an
/// existing video, reject a folder as the output path, and flag tool paths
/// that do not exist in the Setup dialog.
#[tauri::command]
fn path_info(path: String) -> PathInfo {
    let p = PathBuf::from(path.trim());
    let parent_dir = p.parent().map(|d| !d.as_os_str().is_empty() && d.is_dir()).unwrap_or(false);
    PathInfo { file: p.is_file(), dir: p.is_dir(), parent_dir }
}

/// Puts plain text on the Windows clipboard. Done in Rust because the WebView2
/// `navigator.clipboard` API pops up a native permission dialog.
#[cfg(windows)]
fn copy_to_clipboard(text: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows_sys::Win32::System::Ole::CF_UNICODETEXT;

    let wide: Vec<u16> = std::ffi::OsStr::new(text)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let mut opened = false;
        for _ in 0..10 {
            if OpenClipboard(std::ptr::null_mut::<std::ffi::c_void>() as HWND) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !opened {
            return Err("the clipboard is busy, try again".to_string());
        }
        let result = (|| -> Result<(), String> {
            if EmptyClipboard() == 0 {
                return Err("cannot clear the clipboard".to_string());
            }
            let bytes = wide.len() * std::mem::size_of::<u16>();
            let h = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if h.is_null() {
                return Err("out of memory".to_string());
            }
            let p = GlobalLock(h);
            if p.is_null() {
                GlobalFree(h);
                return Err("out of memory".to_string());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), p as *mut u16, wide.len());
            GlobalUnlock(h);
            // On success the clipboard owns the memory block.
            if SetClipboardData(CF_UNICODETEXT as u32, h as HANDLE).is_null() {
                GlobalFree(h);
                return Err("cannot write to the clipboard".to_string());
            }
            Ok(())
        })();
        CloseClipboard();
        result
    }
}

#[cfg(not(windows))]
fn copy_to_clipboard(_text: &str) -> Result<(), String> {
    Err("copy is only supported on Windows".to_string())
}

#[tauri::command]
fn copy_text(text: String) -> Result<(), String> {
    copy_to_clipboard(&text)
}

// ---------------------------------------------------------------------------
// demo analysis (fragcut-core plan)
// ---------------------------------------------------------------------------

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AnalyzeRequest {
    core: String,
    demo: String,
    #[serde(default = "default_pre")]
    pre_seconds: f64,
    #[serde(default = "default_post")]
    post_seconds: f64,
    #[serde(default = "default_skip_gap")]
    skip_gap_seconds: f64,
    #[serde(default)]
    include_deaths: bool,
    #[serde(default)]
    include_teamkills: bool,
}

fn default_pre() -> f64 {
    2.0
}
fn default_post() -> f64 {
    2.5
}
fn default_skip_gap() -> f64 {
    1.5
}

/// Runs `fragcut-core plan` with no clip limit and returns the full plan JSON:
/// every candidate highlight with its tick range, POV target and per-kill details.
/// The render resolution / fps in this plan are placeholders; the UI overwrites
/// them in the plan it sends to start_render.
#[tauri::command(async)]
fn analyze_demo(req: AnalyzeRequest) -> Result<serde_json::Value, String> {
    let core = req.core.trim();
    if core.is_empty() || !Path::new(core).is_file() {
        return Err(format!("Planner binary not found: {core}"));
    }
    let demo = req.demo.trim();
    if demo.is_empty() || !Path::new(demo).is_file() {
        return Err(format!("Demo file not found: {demo}"));
    }
    let mut cmd = Command::new(core);
    cmd.arg("plan")
        .arg("--demo")
        .arg(demo)
        .arg("--max-clips")
        .arg("0")
        .arg("--pre-seconds")
        .arg(req.pre_seconds.to_string())
        .arg("--post-seconds")
        .arg(req.post_seconds.to_string())
        .arg("--skip-gap-seconds")
        .arg(req.skip_gap_seconds.to_string())
        .arg("--fps")
        .arg("60")
        .arg("--width")
        .arg("1920")
        .arg("--height")
        .arg("1080")
        .arg("--spec-mode")
        .arg("2");
    if req.include_deaths {
        cmd.arg("--include-deaths");
    }
    if req.include_teamkills {
        cmd.arg("--include-teamkills");
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("Could not run the planner: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("Demo analysis failed (exit {:?})", out.status.code())
        } else {
            err
        });
    }
    serde_json::from_slice::<serde_json::Value>(&out.stdout)
        .map_err(|e| format!("Could not parse the planner output: {e}"))
}

// ---------------------------------------------------------------------------
// render process control
// ---------------------------------------------------------------------------

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RenderRequest {
    node: String,
    core: String,
    render_script: String,
    hlae: String,
    cs2: String,
    ffmpeg: String,
    /// Complete render plan (match metadata, chosen clips, width/height/outputFps/specMode).
    plan: serde_json::Value,
    out: String,
    #[serde(default)]
    no_audio: bool,
    #[serde(rename = "noTrueView", alias = "noTrueview", default)]
    no_trueview: bool,
    #[serde(default)]
    keep_work: bool,
    #[serde(default)]
    work_dir: String,
}

fn build_args(req: &RenderRequest, plan_path: &Path) -> Vec<String> {
    let mut args: Vec<String> = vec![
        req.render_script.clone(),
        "--plan".into(),
        plan_path.to_string_lossy().to_string(),
        "--out".into(),
        req.out.clone(),
        "--core".into(),
        req.core.clone(),
        "--hlae".into(),
        req.hlae.clone(),
        "--cs2".into(),
        req.cs2.clone(),
        "--ffmpeg".into(),
        req.ffmpeg.clone(),
    ];
    if req.no_audio {
        args.push("--no-audio".into());
    }
    if req.no_trueview {
        args.push("--no-trueview".into());
    }
    if req.keep_work {
        args.push("--keep".into());
    }
    let work = req.work_dir.trim();
    if !work.is_empty() {
        args.push("--work".into());
        args.push(work.to_string());
    }
    args
}

fn pump<R: Read + Send + 'static>(app: AppHandle, reader: R, stream: &'static str) {
    thread::spawn(move || {
        let br = BufReader::new(reader);
        for line in br.lines() {
            match line {
                Ok(l) => {
                    if let Some(pid) = parse_cs2_pid(&l) {
                        let st = app.state::<RenderState>();
                        let mut g = st.cs2_pids.lock().unwrap_or_else(|e| e.into_inner());
                        if !g.contains(&pid) {
                            g.push(pid);
                        }
                    }
                    let _ = app.emit("render-log", LogLine { stream, line: l });
                }
                Err(_) => break,
            }
        }
    });
}

#[tauri::command]
fn start_render(app: AppHandle, state: State<RenderState>, req: RenderRequest) -> Result<(), String> {
    let demo = req.plan.get("demoPath").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if demo.trim().is_empty() {
        return Err("No demo selected.".into());
    }
    if !Path::new(demo.trim()).is_file() {
        return Err(format!("Demo file not found: {demo}"));
    }
    let clip_count = req.plan.get("clips").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    if clip_count == 0 {
        return Err("Select at least one highlight to render.".into());
    }
    if req.out.trim().is_empty() {
        return Err("Select an output .mp4 path first.".into());
    }
    for (label, p) in [
        ("node", &req.node),
        ("render script", &req.render_script),
        ("HLAE.exe", &req.hlae),
        ("cs2.exe", &req.cs2),
        ("ffmpeg", &req.ffmpeg),
    ] {
        if !Path::new(p.trim()).is_file() {
            return Err(format!("{label} not found: {p}"));
        }
    }
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("A render is already running.".into());
    }
    // Remember what this run is about to start so a cancel or a quit can stop
    // cs2.exe (not a child of node) and remove the work folder.
    if let Ok(mut g) = state.preexisting_cs2.lock() {
        *g = list_pids("cs2.exe");
    }
    if let Ok(mut g) = state.cs2_pids.lock() {
        g.clear();
    }
    if let Ok(mut g) = state.work_dir.lock() {
        *g = work_dir_for(&req.out).to_string_lossy().to_string();
    }

    // Write the picked-clip plan to a temp file the orchestrator reads with --plan.
    let plan_dir = std::env::temp_dir().join("fragcut");
    let plan_path = plan_dir.join(format!("render-plan-{}.json", std::process::id()));
    let write_res = std::fs::create_dir_all(&plan_dir)
        .and_then(|_| serde_json::to_vec_pretty(&req.plan).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)))
        .and_then(|bytes| std::fs::write(&plan_path, bytes));
    if let Err(e) = write_res {
        state.running.store(false, Ordering::SeqCst);
        return Err(format!("could not write the render plan: {e}"));
    }

    let args = build_args(&req, &plan_path);
    let mut cmd = Command::new(req.node.trim());
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = Path::new(&req.render_script).parent() {
        cmd.current_dir(dir);
    }
    hide_window(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            state.running.store(false, Ordering::SeqCst);
            let _ = std::fs::remove_file(&plan_path);
            return Err(format!("failed to start node: {e}"));
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    state.cancelled.store(false, Ordering::SeqCst);
    {
        let mut guard = state.child.lock().map_err(|_| "state lock poisoned".to_string())?;
        *guard = Some(child);
    }
    if let Some(o) = stdout {
        pump(app.clone(), o, "stdout");
    }
    if let Some(e) = stderr {
        pump(app.clone(), e, "stderr");
    }

    let app_handle = app.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(150));
        let st = app_handle.state::<RenderState>();
        let outcome: Option<Result<std::process::ExitStatus, String>> = {
            let mut guard = match st.child.lock() {
                Ok(g) => g,
                Err(_) => break,
            };
            match guard.as_mut() {
                Some(c) => match c.try_wait() {
                    Ok(Some(status)) => {
                        *guard = None;
                        Some(Ok(status))
                    }
                    Ok(None) => None,
                    Err(e) => {
                        *guard = None;
                        Some(Err(e.to_string()))
                    }
                },
                None => break,
            }
        };
        if let Some(res) = outcome {
            let _ = std::fs::remove_file(&plan_path);
            // Give the log pump threads a moment to drain the last lines.
            thread::sleep(Duration::from_millis(200));
            let cancelled = st.cancelled.load(Ordering::SeqCst);
            // cs2.exe is started by HLAE, which exits right away, so cs2 is not
            // in node's process tree: stop whatever this run started that is
            // still alive (cancelling node alone would leave the game running).
            stop_cs2(&st, cancelled);
            if cancelled {
                let wd = st.work_dir.lock().map(|g| g.clone()).unwrap_or_default();
                if !wd.is_empty() {
                    let p = PathBuf::from(&wd);
                    if p.exists() {
                        thread::sleep(Duration::from_millis(300));
                        remove_dir_retry(&p);
                    }
                    let line = if p.exists() {
                        format!("[fragcut] render cancelled: stopped cs2.exe, but could not remove {}", wd)
                    } else {
                        format!("[fragcut] render cancelled: stopped cs2.exe and removed {}", wd)
                    };
                    let _ = app_handle.emit("render-log", LogLine { stream: "app", line });
                }
            }
            st.running.store(false, Ordering::SeqCst);
            let payload = match res {
                Ok(status) => {
                    let code = status.code();
                    DonePayload {
                        success: status.success() && !cancelled,
                        code,
                        cancelled,
                        error: None,
                    }
                }
                Err(e) => DonePayload {
                    success: false,
                    code: None,
                    cancelled,
                    error: Some(e),
                },
            };
            let _ = app_handle.emit("render-done", payload);
            break;
        }
    });

    Ok(())
}

/// Kills node (and its children) plus every cs2.exe the render started. The
/// watcher thread then removes the work folder and emits `render-done`.
#[tauri::command]
fn cancel_render(state: State<RenderState>) -> bool {
    let pid = {
        let mut guard = match state.child.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        match guard.as_mut() {
            Some(child) => {
                state.cancelled.store(true, Ordering::SeqCst);
                child.id()
            }
            None => return false,
        }
    };
    #[cfg(windows)]
    kill_pid_tree(pid);
    #[cfg(not(windows))]
    {
        if let Ok(mut g) = state.child.lock() {
            if let Some(c) = g.as_mut() {
                let _ = c.kill();
            }
        }
    }
    stop_cs2(&state, true);
    true
}

/// Called from the "Cancel render & quit" dialog when the window is closed
/// during a render: stops the render (node, cs2.exe), removes the work folder
/// and exits.
#[tauri::command]
fn quit_app(app: AppHandle, state: State<RenderState>) {
    state.cancelled.store(true, Ordering::SeqCst);
    let pid = state.child.lock().ok().and_then(|mut g| g.as_mut().map(|c| c.id()));
    if let Some(pid) = pid {
        #[cfg(windows)]
        kill_pid_tree(pid);
        #[cfg(not(windows))]
        {
            if let Ok(mut g) = state.child.lock() {
                if let Some(c) = g.as_mut() {
                    let _ = c.kill();
                }
            }
        }
        stop_cs2(&state, true);
        let wd = state.work_dir.lock().map(|g| g.clone()).unwrap_or_default();
        if !wd.is_empty() {
            let p = PathBuf::from(&wd);
            if p.exists() {
                thread::sleep(Duration::from_millis(300));
                remove_dir_retry(&p);
            }
        }
    }
    app.exit(0);
}

#[tauri::command]
fn is_running(state: State<RenderState>) -> bool {
    state.running.load(Ordering::SeqCst)
}

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

// ---------------------------------------------------------------------------
// WebView2 runtime
// ---------------------------------------------------------------------------
//
// The window is rendered by the Microsoft Edge WebView2 runtime. Windows 11
// ships it; on Windows 10 it may be missing, and then the window would never
// appear. Check the registry up front and say what to install instead.

const WEBVIEW2_CLIENT: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
const WEBVIEW2_DOWNLOAD_URL: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";

/// A WebView2 install shows up as a `pv` version value; an empty string or
/// "0.0.0.0" means "not installed".
fn webview2_installed_from(values: &[Option<String>]) -> bool {
    values.iter().flatten().any(|v| {
        let t = v.trim();
        !t.is_empty() && t != "0.0.0.0"
    })
}

fn webview2_version() -> Option<String> {
    let keys = [
        format!(r"HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT}"),
        format!(r"HKLM\SOFTWARE\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT}"),
        format!(r"HKCU\Software\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT}"),
    ];
    let vals: Vec<Option<String>> = keys.iter().map(|k| reg_query_value(k, "pv")).collect();
    if !webview2_installed_from(&vals) {
        return None;
    }
    vals.into_iter().flatten().map(|v| v.trim().to_string()).find(|v| !v.is_empty() && v != "0.0.0.0")
}

#[cfg(windows)]
fn ensure_webview2() {
    if webview2_version().is_some() {
        return;
    }
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let msg = format!(
        "FragCut needs the Microsoft Edge WebView2 Runtime to show its window, but it is not installed on this computer.\n\nInstall it from:\n{WEBVIEW2_DOWNLOAD_URL}\n\nThen start FragCut again."
    );
    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let text = wide(&msg);
    let title = wide("FragCut");
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR);
    }
    std::process::exit(1);
}

#[cfg(not(windows))]
fn ensure_webview2() {}

// ---------------------------------------------------------------------------
// portable self-update
// ---------------------------------------------------------------------------
//
// FragCut ships as a portable folder (no installer), so the Tauri updater -
// which installs MSI/NSIS bundles - does not apply. Instead:
//   check_update   - reads the latest GitHub release (tag, notes, assets) and
//                    compares its version with this build's version.
//   install_update - downloads the release zip with curl.exe, checks its
//                    SHA-256 against the digest GitHub reports for the asset,
//                    extracts it with tar.exe and writes a small cmd script
//                    that waits for FragCut to exit, copies the new files over
//                    the bundle folder and starts FragCut again.

const UPDATE_FEED: &str = "https://api.github.com/repos/epsylonn/fragcut/releases/latest";
/// Testing hook: point the update check at another release JSON feed.
const UPDATE_FEED_ENV: &str = "FRAGCUT_UPDATE_FEED";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    available: bool,
    version: String,
    current: String,
    notes: String,
    /// Direct download of the Windows zip; empty when the release has no
    /// asset with a SHA-256 digest (then only the release page is offered).
    url: String,
    sha256: String,
    size: u64,
    page_url: String,
}

/// "v1.3.0" / "1.3.0-beta.1" -> (1, 3, 0). Only the numeric major.minor.patch
/// part takes part in the comparison.
fn parse_semver(s: &str) -> Option<(u64, u64, u64)> {
    let t = s.trim().trim_start_matches(['v', 'V']);
    let core = t.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(c), Some(cur)) => c > cur,
        _ => false,
    }
}

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Picks the Windows release archive out of a GitHub release's asset list.
/// Only assets that carry a SHA-256 digest (`digest: "sha256:..."`) qualify.
fn pick_windows_asset(assets: &[serde_json::Value], version: &str) -> Option<(String, u64, String, String)> {
    let wanted = format!("fragcut-{version}-win64.zip").to_lowercase();
    let mut fallback = None;
    for a in assets {
        let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let lower = name.to_lowercase();
        if !lower.starts_with("fragcut-") || !lower.ends_with("-win64.zip") {
            continue;
        }
        let url = a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("");
        let digest = a.get("digest").and_then(|v| v.as_str()).unwrap_or("");
        let sha = digest.strip_prefix("sha256:").unwrap_or("").to_lowercase();
        if url.is_empty() || !is_hex_sha256(&sha) {
            continue;
        }
        let size = a.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
        if lower == wanted {
            return Some((name.to_string(), size, url.to_string(), sha));
        }
        if fallback.is_none() {
            fallback = Some((name.to_string(), size, url.to_string(), sha));
        }
    }
    fallback
}

fn update_info_from_release(json: &serde_json::Value, current: &str) -> Result<UpdateInfo, String> {
    if let Some(msg) = json.get("message").and_then(|v| v.as_str()) {
        if json.get("tag_name").is_none() {
            return Err(format!("GitHub API: {msg}"));
        }
    }
    let tag = json.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    if version.is_empty() || parse_semver(&version).is_none() {
        return Err("the release feed has no usable version tag".to_string());
    }
    let page_url = json.get("html_url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut notes = json.get("body").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if notes.chars().count() > 6000 {
        notes = notes.chars().take(6000).collect::<String>() + "…";
    }
    let available = is_newer(&version, current);
    let (url, sha256, size) = if available {
        let assets = json.get("assets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        match pick_windows_asset(&assets, &version) {
            Some((_name, size, url, sha)) => (url, sha, size),
            None => (String::new(), String::new(), 0),
        }
    } else {
        (String::new(), String::new(), 0)
    };
    Ok(UpdateInfo { available, version, current: current.to_string(), notes, url, sha256, size, page_url })
}

/// Only https links are accepted; plain http is allowed for a local test feed.
fn url_allowed(url: &str) -> bool {
    let u = url.trim().to_lowercase();
    if u.starts_with("https://") {
        return true;
    }
    let local_feed = std::env::var(UPDATE_FEED_ENV).map(|v| !v.trim().is_empty()).unwrap_or(false);
    local_feed && (u.starts_with("http://127.0.0.1:") || u.starts_with("http://localhost:"))
}

/// Windows system tools first (System32\curl.exe, System32\tar.exe), then PATH.
fn system_tool(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        let p = PathBuf::from(root).join("System32").join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    find_in_path(&[name.trim_end_matches(".exe")])
}

fn curl_get(url: &str, max_time: u32) -> Result<Vec<u8>, String> {
    let curl = system_tool("curl.exe").ok_or_else(|| "curl.exe was not found on this system".to_string())?;
    let mut cmd = Command::new(curl);
    cmd.args([
        "-sS",
        "-L",
        "--fail",
        "--max-time",
        &max_time.to_string(),
        "-H",
        &format!("User-Agent: FragCut/{}", env!("CARGO_PKG_VERSION")),
        "-H",
        "Accept: application/vnd.github+json",
        url,
    ]);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("could not run curl.exe: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("request failed (curl exit {:?})", out.status.code())
        } else {
            err
        });
    }
    Ok(out.stdout)
}

#[tauri::command(async)]
fn check_update() -> Result<UpdateInfo, String> {
    let feed = std::env::var(UPDATE_FEED_ENV)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| UPDATE_FEED.to_string());
    if !url_allowed(&feed) {
        return Err("the update feed URL must start with https://".to_string());
    }
    let body = curl_get(feed.trim(), 20)?;
    let json: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "the update feed did not return JSON".to_string())?;
    update_info_from_release(&json, env!("CARGO_PKG_VERSION"))
}

fn sha256_hex_file(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut f = std::fs::File::open(path).map_err(|e| format!("could not open {}: {e}", path.display()))?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("could not read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let ca = std::fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    let sa = ca.to_string_lossy();
    let sb = cb.to_string_lossy();
    let sa = sa.trim_end_matches(['\\', '/']);
    let sb = sb.trim_end_matches(['\\', '/']);
    if cfg!(windows) {
        sa.eq_ignore_ascii_case(sb)
    } else {
        sa == sb
    }
}

/// Finds the folder inside the extracted archive that holds fragcut.exe
/// (the release zip wraps everything in one top-level folder, e.g. `fragcut/`).
fn find_update_root(extract_dir: &Path) -> Option<PathBuf> {
    let ok = |d: &Path| d.join("fragcut.exe").is_file() && d.join("orchestrator").join("render.mjs").is_file();
    if ok(extract_dir) {
        return Some(extract_dir.to_path_buf());
    }
    let mut found: Option<PathBuf> = None;
    for ent in std::fs::read_dir(extract_dir).ok()?.flatten() {
        let p = ent.path();
        if p.is_dir() && ok(&p) {
            if found.is_some() {
                return None; // ambiguous archive
            }
            found = Some(p);
        }
    }
    found
}

/// Runs after FragCut has exited: waits until fragcut.exe is gone, copies the
/// extracted update over the bundle folder and starts FragCut again. All paths
/// come from environment variables so the script stays plain ASCII (cmd.exe
/// reads batch files in the OEM code page, which would garble non-ASCII paths).
const APPLY_SCRIPT: &str = "@echo off\r\n\
setlocal\r\n\
:wait\r\n\
tasklist /FI \"IMAGENAME eq %FRAGCUT_UPD_EXE%\" /NH 2>nul | find /I \"%FRAGCUT_UPD_EXE%\" >nul\r\n\
if not errorlevel 1 (\r\n\
  ping -n 1 -w 400 127.0.0.1 >nul\r\n\
  goto wait\r\n\
)\r\n\
robocopy \"%FRAGCUT_UPD_SRC%\" \"%FRAGCUT_UPD_DST%\" /E /IS /IT /R:5 /W:1 /NJH /NJS /NP /NFL /NDL >nul\r\n\
start \"\" \"%FRAGCUT_UPD_START%\"\r\n\
(goto) 2>nul & del /f /q \"%~f0\" & rd /s /q \"%FRAGCUT_UPD_DIR%\"\r\n";

/// Downloads, verifies and stages an update, then hands the swap over to the
/// apply script. The caller quits FragCut afterwards (quit_app) so the script
/// can replace fragcut.exe and restart it.
#[tauri::command(async)]
fn install_update(state: State<RenderState>, url: String, sha256: String, version: String) -> Result<(), String> {
    if state.running.load(Ordering::SeqCst) {
        return Err("A render is running - finish or cancel it before updating.".into());
    }
    if !cfg!(windows) {
        return Err("self-update is only supported on Windows".into());
    }
    let url = url.trim();
    if !url_allowed(url) {
        return Err("the update URL is not allowed".into());
    }
    let want = sha256.trim().to_lowercase();
    if !is_hex_sha256(&want) {
        return Err("the release asset has no valid SHA-256 digest".into());
    }
    if parse_semver(&version).is_none() {
        return Err("invalid version".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let install_dir = exe
        .parent()
        .ok_or_else(|| "cannot locate the FragCut folder".to_string())?
        .to_path_buf();
    let exe_name = exe
        .file_name()
        .ok_or_else(|| "cannot locate fragcut.exe".to_string())?
        .to_string_lossy()
        .to_string();
    // Only the portable bundle (exe at the tree root, next to orchestrator\)
    // can update itself.
    let home = home_dir().ok_or_else(|| "cannot locate the FragCut folder".to_string())?;
    if !same_dir(&home, &install_dir) || !install_dir.join("orchestrator").join("render.mjs").is_file() {
        return Err("Self-update only works in the portable FragCut folder (fragcut.exe next to orchestrator\\). Download the new zip from the release page instead.".into());
    }
    // The folder has to be writable.
    let probe = install_dir.join(format!(".fragcut-write-test-{}", std::process::id()));
    std::fs::write(&probe, b"x").map_err(|e| format!("The FragCut folder is not writable: {e}"))?;
    let _ = std::fs::remove_file(&probe);

    let staging = std::env::temp_dir().join(format!("fragcut-update-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    let extract = staging.join("pkg");
    std::fs::create_dir_all(&extract).map_err(|e| format!("could not create the update folder: {e}"))?;
    let zip = staging.join("update.zip");

    // 1. download
    let curl = system_tool("curl.exe").ok_or_else(|| "curl.exe was not found on this system".to_string())?;
    let mut dl = Command::new(curl);
    dl.args([
        "-sS",
        "-L",
        "--fail",
        "--max-time",
        "900",
        "--retry",
        "2",
        "-H",
        &format!("User-Agent: FragCut/{}", env!("CARGO_PKG_VERSION")),
        "-o",
    ]);
    dl.arg(&zip).arg(url);
    dl.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    hide_window(&mut dl);
    let dl_out = dl.output().map_err(|e| format!("could not run curl.exe: {e}"))?;
    if !dl_out.status.success() || !zip.is_file() {
        let _ = std::fs::remove_dir_all(&staging);
        let err = String::from_utf8_lossy(&dl_out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("download failed (curl exit {:?})", dl_out.status.code())
        } else {
            err
        });
    }

    // 2. verify
    let got = match sha256_hex_file(&zip) {
        Ok(v) => v,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(e);
        }
    };
    if got != want {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!("checksum mismatch: the download does not match the release (expected {want}, got {got})"));
    }

    // 3. extract
    let tar = system_tool("tar.exe").ok_or_else(|| "tar.exe was not found on this system".to_string())?;
    let mut ex = Command::new(&tar);
    ex.arg("-xf").arg(&zip).arg("-C").arg(&extract);
    ex.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    hide_window(&mut ex);
    let ex_out = ex.output().map_err(|e| format!("could not run tar.exe: {e}"))?;
    let _ = std::fs::remove_file(&zip);
    if !ex_out.status.success() {
        let _ = std::fs::remove_dir_all(&staging);
        let err = String::from_utf8_lossy(&ex_out.stderr).trim().to_string();
        return Err(format!("could not extract the update: {err}"));
    }
    let root = match find_update_root(&extract) {
        Some(r) => r,
        None => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err("the update archive does not contain a FragCut bundle".to_string());
        }
    };

    // 4. hand over to a small cmd script that swaps the files after this process exits
    let script = staging.join("apply-update.cmd");
    std::fs::write(&script, APPLY_SCRIPT).map_err(|e| format!("could not write the update script: {e}"))?;
    let start_path = install_dir.join(&exe_name);
    let mut cmd = Command::new("cmd");
    cmd.arg("/C")
        .arg(&script)
        .env("FRAGCUT_UPD_SRC", &root)
        .env("FRAGCUT_UPD_DST", &install_dir)
        .env("FRAGCUT_UPD_EXE", &exe_name)
        .env("FRAGCUT_UPD_START", &start_path)
        .env("FRAGCUT_UPD_DIR", &staging)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut cmd);
    cmd.spawn().map_err(|e| {
        let _ = std::fs::remove_dir_all(&staging);
        format!("could not start the update script: {e}")
    })?;
    Ok(())
}

/// Removes staging folders left by earlier self-updates (best effort).
fn cleanup_update_dirs() {
    if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            if name.starts_with("fragcut-update-") {
                let _ = std::fs::remove_dir_all(ent.path());
            }
        }
    }
}

/// Opens an http(s) link in the default browser (used for the release page).
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let u = url.trim();
    let lower = u.to_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("only http(s) links can be opened".into());
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
        let verb = wide("open");
        let target = wide(u);
        let r = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        // ShellExecuteW returns a value > 32 on success.
        if (r as isize) > 32 {
            Ok(())
        } else {
            Err(format!("could not open the link (code {})", r as isize))
        }
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener).arg(u).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn main() {
    #[cfg(windows)]
    ensure_webview2();
    #[cfg(windows)]
    if !acquire_single_instance() {
        return;
    }
    cleanup_update_dirs();
    tauri::Builder::default()
        .manage(RenderState::default())
        .setup(|app| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_zoom(UI_ZOOM);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window while a render is running would leave node and
            // cs2.exe behind; ask the UI first ("Cancel render & quit?").
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let running = window.state::<RenderState>().running.load(Ordering::SeqCst);
                if running {
                    api.prevent_close();
                    let _ = window.emit("close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            detect_tools,
            pick_file,
            open_path,
            open_file,
            open_url,
            path_info,
            analyze_demo,
            start_render,
            cancel_render,
            quit_app,
            copy_text,
            is_running,
            app_version,
            check_update,
            install_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running FragCut");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_user_converts_to_steam_id64() {
        assert_eq!(parse_active_user("0x031aad4e").as_deref(), Some("76561198012345678"));
        assert_eq!(parse_active_user("0x1").as_deref(), Some("76561197960265729"));
        assert_eq!(parse_active_user("0x0"), None);
        assert_eq!(parse_active_user("garbage"), None);
    }

    #[test]
    fn loginusers_vdf_picks_most_recent_account() {
        let vdf = "\"users\"\n{\n\t\"76561198000000002\"\n\t{\n\t\t\"AccountName\"\t\t\"old\"\n\t\t\"MostRecent\"\t\t\"0\"\n\t}\n\t\"76561198012345678\"\n\t{\n\t\t\"AccountName\"\t\t\"me\"\n\t\t\"MostRecent\"\t\t\"1\"\n\t}\n}\n";
        assert_eq!(steam_id_from_loginusers(vdf).as_deref(), Some("76561198012345678"));
        assert_eq!(steam_id_from_loginusers("\"users\"\n{\n}\n"), None);
    }

    #[test]
    fn cs2_pid_is_read_from_the_render_log() {
        assert_eq!(parse_cs2_pid("[render] cs2.exe started (pid 26136)"), Some(26136));
        assert_eq!(parse_cs2_pid("[render]   ...waiting for cs2.exe to finish: 96s elapsed, 1 cs2 process(es), 915 frames recorded"), None);
        assert_eq!(parse_cs2_pid("[render] cs2.exe started (pid )"), None);
        assert_eq!(parse_cs2_pid(""), None);
    }

    #[test]
    fn tasklist_csv_lists_only_the_requested_image() {
        let csv = "\"cs2.exe\",\"26136\",\"Console\",\"1\",\"1,234,567 K\"\r\n\"hlae.exe\",\"42\",\"Console\",\"1\",\"9,000 K\"\r\n\"CS2.EXE\",\"777\",\"Console\",\"1\",\"1 K\"\r\nINFO: No tasks are running which match the specified criteria.\r\n";
        assert_eq!(parse_tasklist_csv(csv, "cs2.exe"), vec![26136, 777]);
        assert_eq!(parse_tasklist_csv("INFO: No tasks are running which match the specified criteria.\r\n", "cs2.exe"), Vec::<u32>::new());
        assert_eq!(parse_tasklist_csv("", "cs2.exe"), Vec::<u32>::new());
    }

    #[test]
    fn work_dir_matches_the_orchestrator_layout() {
        assert_eq!(work_dir_for(r"C:\Users\me\Videos\demo-highlights.mp4"), PathBuf::from(r"C:\Users\me\Videos\demo-highlights.fragcut-work"));
        assert_eq!(work_dir_for(r"C:\out\a.b.mp4"), PathBuf::from(r"C:\out\a.b.fragcut-work"));
        assert_eq!(work_dir_for(r"D:\clips\noext"), PathBuf::from(r"D:\clips\noext.fragcut-work"));
    }

    #[test]
    fn semver_comparison_decides_if_an_update_is_newer() {
        assert_eq!(parse_semver("v1.3.0"), Some((1, 3, 0)));
        assert_eq!(parse_semver("1.3.0-beta.1"), Some((1, 3, 0)));
        assert_eq!(parse_semver("nope"), None);
        assert!(is_newer("v1.3.1", "1.3.0"));
        assert!(is_newer("1.10.0", "1.9.9"));
        assert!(is_newer("2.0.0", "1.99.99"));
        assert!(is_newer("v1.3.0", "1.2.9"));
        assert!(!is_newer("v1.3.0", "1.3.0"));
        assert!(!is_newer("1.2.9", "1.3.0"));
        assert!(!is_newer("garbage", "1.3.0"));
        assert!(!is_newer("1.4.0", "garbage"));
        // Pre-1.0 numbering: 0.x releases are ordered the same way and 1.0.0 follows 0.9.x.
        assert!(is_newer("v0.6.3", "0.6.2"));
        assert!(is_newer("0.7.0", "0.6.9"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("0.6.2", "0.6.2"));
        assert!(!is_newer("0.6.1", "0.6.2"));
    }

    #[test]
    fn release_feed_picks_the_windows_zip_with_digest() {
        let sha = "a".repeat(64);
        let json = serde_json::json!({
            "tag_name": "v1.3.1",
            "html_url": "https://github.com/epsylonn/fragcut/releases/tag/v1.3.1",
            "body": "Fixes",
            "assets": [
                {"name": "source.zip", "size": 10, "browser_download_url": "https://example.invalid/source.zip", "digest": "sha256:zz"},
                {"name": "fragcut-1.3.1-win64.zip", "size": 123, "browser_download_url": "https://example.invalid/fragcut-1.3.1-win64.zip", "digest": format!("sha256:{sha}")}
            ]
        });
        let info = update_info_from_release(&json, "1.3.0").unwrap();
        assert!(info.available);
        assert_eq!(info.version, "1.3.1");
        assert_eq!(info.url, "https://example.invalid/fragcut-1.3.1-win64.zip");
        assert_eq!(info.sha256, sha);
        assert_eq!(info.size, 123);
        assert_eq!(info.notes, "Fixes");
        assert_eq!(info.page_url, "https://github.com/epsylonn/fragcut/releases/tag/v1.3.1");
        // Same version: nothing to install.
        let same = update_info_from_release(&json, "1.3.1").unwrap();
        assert!(!same.available && same.url.is_empty());
        // An asset without a digest is not offered for automatic install.
        let nodigest = serde_json::json!({
            "tag_name": "v9.0.0",
            "assets": [{"name": "fragcut-9.0.0-win64.zip", "size": 1, "browser_download_url": "https://example.invalid/x.zip"}]
        });
        let info2 = update_info_from_release(&nodigest, "1.3.0").unwrap();
        assert!(info2.available && info2.url.is_empty());
        // API error bodies are reported as errors.
        assert!(update_info_from_release(&serde_json::json!({"message": "API rate limit exceeded"}), "1.3.0").is_err());
    }

    #[test]
    fn update_archive_root_is_found() {
        let base = std::env::temp_dir().join(format!("fragcut-test-root-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let top = base.join("fragcut");
        std::fs::create_dir_all(top.join("orchestrator")).unwrap();
        std::fs::write(top.join("fragcut.exe"), b"x").unwrap();
        std::fs::write(top.join("orchestrator").join("render.mjs"), b"x").unwrap();
        assert_eq!(find_update_root(&base), Some(top.clone()));
        std::fs::remove_file(top.join("orchestrator").join("render.mjs")).unwrap();
        assert_eq!(find_update_root(&base), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn sha256_matches_known_vector() {
        let p = std::env::temp_dir().join(format!("fragcut-test-sha-{}.txt", std::process::id()));
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(sha256_hex_file(&p).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn webview2_presence_comes_from_the_pv_value() {
        assert!(!webview2_installed_from(&[None, None, None]));
        assert!(!webview2_installed_from(&[Some(String::new()), Some("0.0.0.0".into())]));
        assert!(webview2_installed_from(&[None, Some("131.0.2903.112".into())]));
    }

    #[test]
    fn update_links_must_be_https() {
        assert!(url_allowed("https://github.com/epsylonn/fragcut/releases"));
        assert!(!url_allowed("http://example.com/file.zip"));
        assert!(!url_allowed("file:///C:/Windows/System32/cmd.exe"));
        assert!(!url_allowed("javascript:alert(1)"));
    }

    #[test]
    fn apply_script_is_plain_ascii_and_uses_env_paths() {
        assert!(APPLY_SCRIPT.is_ascii());
        for needle in ["%FRAGCUT_UPD_SRC%", "%FRAGCUT_UPD_DST%", "%FRAGCUT_UPD_EXE%", "%FRAGCUT_UPD_START%", "robocopy", ":wait"] {
            assert!(APPLY_SCRIPT.contains(needle), "missing {needle}");
        }
    }
}
