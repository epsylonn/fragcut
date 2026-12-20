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

#[derive(Default)]
struct RenderState {
    child: Mutex<Option<Child>>,
    running: AtomicBool,
    cancelled: AtomicBool,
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

    // Write the picked-clip plan to a temp file the orchestrator reads with --plan.
    let plan_dir = std::env::temp_dir().join("fragcut");
    let plan_path = plan_dir.join("render-plan.json");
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

#[tauri::command]
fn cancel_render(state: State<RenderState>) -> bool {
    let mut guard = match state.child.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if let Some(child) = guard.as_mut() {
        state.cancelled.store(true, Ordering::SeqCst);
        let pid = child.id();
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(not(windows))]
        {
            let _ = child.kill();
        }
        true
    } else {
        false
    }
}

#[tauri::command]
fn is_running(state: State<RenderState>) -> bool {
    state.running.load(Ordering::SeqCst)
}

fn main() {
    tauri::Builder::default()
        .manage(RenderState::default())
        .invoke_handler(tauri::generate_handler![
            detect_tools,
            pick_file,
            open_path,
            open_file,
            analyze_demo,
            start_render,
            cancel_render,
            is_running
        ])
        .run(tauri::generate_context!())
        .expect("error while running FragCut");
}
