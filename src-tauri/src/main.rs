#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

const MAX_LOG_BYTES: usize = 2 * 1024 * 1024; // 2 MB strict upper limit
const TRIM_TARGET_BYTES: usize = 1536 * 1024; // Keep newest ~1.5 MB when trimming old logs
static LOG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(windows)]
#[repr(C)]
struct SystemTimeWin {
    w_year: u16,
    w_month: u16,
    w_day_of_week: u16,
    w_day: u16,
    w_hour: u16,
    w_minute: u16,
    w_second: u16,
    w_milliseconds: u16,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetLocalTime(lp_system_time: *mut SystemTimeWin);
}

#[cfg(windows)]
#[link(name = "shell32")]
extern "system" {
    fn SHChangeNotify(w_event_id: i32, u_flags: u32, dw_item1: *const std::ffi::c_void, dw_item2: *const std::ffi::c_void);
}

fn format_local_timestamp() -> String {
    #[cfg(windows)]
    {
        let mut st = SystemTimeWin {
            w_year: 0,
            w_month: 0,
            w_day_of_week: 0,
            w_day: 0,
            w_hour: 0,
            w_minute: 0,
            w_second: 0,
            w_milliseconds: 0,
        };
        unsafe {
            GetLocalTime(&mut st);
        }
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
            st.w_year, st.w_month, st.w_day, st.w_hour, st.w_minute, st.w_second, st.w_milliseconds
        )
    }
    #[cfg(not(windows))]
    {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("{}", ms)
    }
}

fn get_log_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            return dir.join("SolidCAD.log");
        }
    }
    PathBuf::from("SolidCAD.log")
}

fn append_lines_to_path(log_path: &Path, lines: &[String], max_bytes: usize, trim_target: usize) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    let mut incoming = String::new();
    for line in lines {
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if !trimmed.is_empty() {
            incoming.push_str(trimmed);
            incoming.push('\n');
        }
    }
    if incoming.is_empty() {
        return Ok(());
    }

    // Ensure single batch itself never exceeds max_bytes
    let incoming_bytes: &[u8] = if incoming.len() > max_bytes {
        let start = incoming.len() - max_bytes;
        let slice = &incoming.as_bytes()[start..];
        if let Some(nl) = slice.iter().position(|&b| b == b'\n') {
            &slice[nl + 1..]
        } else {
            slice
        }
    } else {
        incoming.as_bytes()
    };

    let existing_len = fs::metadata(log_path).map(|m| m.len() as usize).unwrap_or(0);

    if existing_len + incoming_bytes.len() <= max_bytes {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path)
            .map_err(|e| e.to_string())?;
        f.write_all(incoming_bytes).map_err(|e| e.to_string())?;
        return Ok(());
    }

    // File would exceed 2MB: trim oldest lines from the front and keep the newest tail
    let existing = fs::read(log_path).unwrap_or_default();
    let notice = format!(
        "[{}] [SYSTEM] [LOG] 日志达到 {}KB 上限，已自动清理前面旧日志\n",
        format_local_timestamp(),
        max_bytes / 1024
    );
    let notice_bytes = notice.as_bytes();
    let max_keep = trim_target
        .min(max_bytes.saturating_sub(incoming_bytes.len() + notice_bytes.len()));

    let tail: &[u8] = if max_keep == 0 || existing.is_empty() {
        &[]
    } else if existing.len() <= max_keep {
        &existing
    } else {
        let raw_start = existing.len() - max_keep;
        // Advance to next newline so we never cut a UTF-8 char or log line in half
        if let Some(nl) = existing[raw_start..].iter().position(|&b| b == b'\n') {
            &existing[raw_start + nl + 1..]
        } else {
            &[]
        }
    };

    let mut f = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(log_path)
        .map_err(|e| e.to_string())?;
    f.write_all(notice_bytes).map_err(|e| e.to_string())?;
    f.write_all(tail).map_err(|e| e.to_string())?;
    f.write_all(incoming_bytes).map_err(|e| e.to_string())?;
    Ok(())
}

fn append_log_lines(lines: &[String]) {
    let lock = LOG_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().ok();
    let primary = get_log_path();
    if append_lines_to_path(&primary, lines, MAX_LOG_BYTES, TRIM_TARGET_BYTES).is_err() {
        // Fallback to current working directory if exe dir is read-only
        let _ = append_lines_to_path(Path::new("SolidCAD.log"), lines, MAX_LOG_BYTES, TRIM_TARGET_BYTES);
    }
}

fn write_backend_log(level: &str, category: &str, msg: &str) {
    let line = format!("[{}] [{}] [{}] {}", format_local_timestamp(), level, category, msg);
    append_log_lines(&[line]);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DxfFilePayload {
    file_path: String,
    content: String,
    is_binary_dwg: bool,
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i] as u32;
        let b1 = if i + 1 < input.len() { input[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < input.len() {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveResult {
    file_path: String,
}

fn read_text_lossy(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    // 1. Strict UTF-8 first (fast path for modern DXFs)
    if let Ok(utf8) = std::str::from_utf8(&bytes) {
        return Ok(utf8.to_string());
    }
    // 2. Fallback to GB18030 (covers GBK / GB2312 legacy Chinese AutoCAD/ZWCAD/GstarCAD DXFs cleanly!)
    let (decoded, _, _) = encoding_rs::GB18030.decode(&bytes);
    Ok(decoded.into_owned())
}

fn find_oda_converter() -> Option<PathBuf> {
    // 1. Check standard Windows Program Files locations for ODA File Converter
    for root in [r"C:\Program Files\ODA", r"C:\Program Files (x86)\ODA"] {
        let dir = Path::new(root);
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let candidate = entry.path().join("ODAFileConverter.exe");
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }
    // 2. Check PATH
    if let Ok(out) = Command::new("where.exe").arg("ODAFileConverter.exe").output() {
        if out.status.success() {
            if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                let p = PathBuf::from(first.trim());
                if p.exists() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    if let Ok(out) = Command::new("where.exe").arg(exe_name).output() {
        if out.status.success() {
            if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                let p = PathBuf::from(first.trim());
                if p.exists() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn make_temp_dir(prefix: &str) -> Result<PathBuf, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("solidcad_{}_{}", prefix, ts));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn convert_dwg_to_dxf_text(dwg_path: &Path) -> Result<String, String> {
    let tmp = make_temp_dir("dwg_in")?;
    let in_dir = tmp.join("in");
    let out_dir = tmp.join("out");
    fs::create_dir_all(&in_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stem = dwg_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("drawing");
    let copied_dwg = in_dir.join(format!("{}.dwg", stem));
    fs::copy(dwg_path, &copied_dwg).map_err(|e| e.to_string())?;
    let expected_dxf = out_dir.join(format!("{}.dxf", stem));

    let res = if let Some(oda) = find_oda_converter() {
        let status = Command::new(oda)
            .arg(&in_dir)
            .arg(&out_dir)
            .arg("ACAD2018")
            .arg("DXF")
            .arg("0")
            .arg("1")
            .status()
            .map_err(|e| format!("启动 ODAFileConverter 失败: {}", e))?;
        if status.success() && expected_dxf.exists() {
            read_text_lossy(&expected_dxf)
        } else {
            Err("ODA File Converter 转换 DWG 失败".to_string())
        }
    } else if let Some(dwg2dxf) = find_in_path("dwg2dxf.exe") {
        let status = Command::new(dwg2dxf)
            .arg("-o")
            .arg(&expected_dxf)
            .arg(&copied_dwg)
            .status()
            .map_err(|e| format!("启动 dwg2dxf 失败: {}", e))?;
        if status.success() && expected_dxf.exists() {
            read_text_lossy(&expected_dxf)
        } else {
            Err("LibreDWG 转换 DWG 失败".to_string())
        }
    } else {
        Err("未检测到 DWG 转换引擎。请安装免费的 ODA File Converter（opendesign.com）后即可直接透明打开/保存 .dwg 图纸。".to_string())
    };

    let _ = fs::remove_dir_all(&tmp);
    res
}

fn convert_dxf_text_to_dwg(dxf_content: &str, target_dwg: &Path) -> Result<(), String> {
    let tmp = make_temp_dir("dwg_out")?;
    let in_dir = tmp.join("in");
    let out_dir = tmp.join("out");
    fs::create_dir_all(&in_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stem = target_dwg
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("drawing");
    let tmp_dxf = in_dir.join(format!("{}.dxf", stem));
    fs::write(&tmp_dxf, dxf_content.as_bytes()).map_err(|e| e.to_string())?;
    let out_dwg = out_dir.join(format!("{}.dwg", stem));

    let res = if let Some(oda) = find_oda_converter() {
        let status = Command::new(oda)
            .arg(&in_dir)
            .arg(&out_dir)
            .arg("ACAD2018")
            .arg("DWG")
            .arg("0")
            .arg("1")
            .status()
            .map_err(|e| format!("启动 ODAFileConverter 失败: {}", e))?;
        if status.success() && out_dwg.exists() {
            fs::copy(&out_dwg, target_dwg).map(|_| ()).map_err(|e| e.to_string())
        } else {
            Err("ODA File Converter 导出 DWG 失败".to_string())
        }
    } else if let Some(dxf2dwg) = find_in_path("dxf2dwg.exe") {
        let status = Command::new(dxf2dwg)
            .arg("-o")
            .arg(&out_dwg)
            .arg(&tmp_dxf)
            .status()
            .map_err(|e| format!("启动 dxf2dwg 失败: {}", e))?;
        if status.success() && out_dwg.exists() {
            fs::copy(&out_dwg, target_dwg).map(|_| ()).map_err(|e| e.to_string())
        } else {
            Err("LibreDWG 导出 DWG 失败".to_string())
        }
    } else {
        Err("未检测到 DWG 转换引擎。请安装免费的 ODA File Converter 后即可保存为 .dwg，或先另存为 .dxf 格式。".to_string())
    };

    let _ = fs::remove_dir_all(&tmp);
    res
}

fn load_cad_path(path_buf: &Path) -> Result<DxfFilePayload, String> {
    let is_dwg = path_buf
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("dwg"))
        .unwrap_or(false);
    write_backend_log("INFO", "FILE", &format!("读取文件: {} (DWG={})", path_buf.display(), is_dwg));
    if is_dwg {
        // 1. If user has ODA File Converter or dwg2dxf installed, use it first
        if let Ok(dxf_text) = convert_dwg_to_dxf_text(path_buf) {
            write_backend_log(
                "INFO",
                "FILE",
                &format!("外部转换器读取 DWG 成功: {} ({} bytes)", path_buf.display(), dxf_text.len()),
            );
            return Ok(DxfFilePayload {
                file_path: path_buf.to_string_lossy().into_owned(),
                content: dxf_text,
                is_binary_dwg: false,
            });
        }
        // 2. Otherwise pass raw binary DWG directly to built-in LibreDWG WASM parser (zero external install needed!)
        let bytes = fs::read(path_buf).map_err(|e| {
            write_backend_log("ERROR", "FILE", &format!("读取 DWG 失败: {} -> {}", path_buf.display(), e));
            e.to_string()
        })?;
        write_backend_log(
            "INFO",
            "FILE",
            &format!("内置 DWG WASM 引擎直读: {} ({} bytes)", path_buf.display(), bytes.len()),
        );
        return Ok(DxfFilePayload {
            file_path: path_buf.to_string_lossy().into_owned(),
            content: base64_encode(&bytes),
            is_binary_dwg: true,
        });
    }

    match read_text_lossy(path_buf) {
        Ok(content) => {
            write_backend_log(
                "INFO",
                "FILE",
                &format!("读取成功: {} ({} bytes)", path_buf.display(), content.len()),
            );
            Ok(DxfFilePayload {
                file_path: path_buf.to_string_lossy().into_owned(),
                content,
                is_binary_dwg: false,
            })
        }
        Err(err) => {
            write_backend_log("ERROR", "FILE", &format!("读取失败: {} -> {}", path_buf.display(), err));
            Err(err)
        }
    }
}

fn save_cad_path(target: &Path, dxf_content: &str) -> Result<SaveResult, String> {
    let is_dwg = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("dwg"))
        .unwrap_or(false);
    write_backend_log(
        "INFO",
        "FILE",
        &format!("保存文件: {} ({} bytes, DWG={})", target.display(), dxf_content.len(), is_dwg),
    );
    let res = if is_dwg {
        convert_dxf_text_to_dwg(dxf_content, target)
    } else {
        fs::write(target, dxf_content.as_bytes()).map_err(|e| e.to_string())
    };
    match res {
        Ok(()) => {
            write_backend_log("INFO", "FILE", &format!("保存成功: {}", target.display()));
            Ok(SaveResult {
                file_path: target.to_string_lossy().into_owned(),
            })
        }
        Err(err) => {
            write_backend_log("ERROR", "FILE", &format!("保存失败: {} -> {}", target.display(), err));
            Err(err)
        }
    }
}

#[tauri::command]
async fn open_dxf_file(app: tauri::AppHandle) -> Result<Option<DxfFilePayload>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("打开 CAD 图纸 / 3D 工程 (DXF / DWG / SolidCAD)")
        .add_filter("CAD 图纸与 3D 工程", &["dxf", "dwg", "solidcad"])
        .add_filter("AutoCAD DXF 图纸", &["dxf"])
        .add_filter("SolidCAD 3D 工程", &["solidcad"])
        .add_filter("AutoCAD DWG 图纸", &["dwg"])
        .add_filter("所有文件", &["*"])
        .blocking_pick_file();

    let Some(fp) = picked else {
        return Ok(None);
    };
    let path_buf = match fp {
        FilePath::Path(p) => p,
        FilePath::Url(u) => u.to_file_path().map_err(|_| "无法解析文件路径".to_string())?,
    };
    load_cad_path(&path_buf).map(Some)
}

#[tauri::command]
async fn save_dxf_file(
    app: tauri::AppHandle,
    file_path: Option<String>,
    content: String,
) -> Result<Option<SaveResult>, String> {
    let target = match file_path {
        Some(p) if !p.trim().is_empty() => PathBuf::from(p),
        _ => {
            let picked = app
                .dialog()
                .file()
                .set_title("保存 CAD 图纸 (DXF / DWG)")
                .set_file_name("未命名图纸.dxf")
                .add_filter("AutoCAD DXF 图纸", &["dxf"])
                .add_filter("AutoCAD DWG 图纸 (需 ODA)", &["dwg"])
                .blocking_save_file();
            let Some(fp) = picked else {
                return Ok(None);
            };
            match fp {
                FilePath::Path(p) => p,
                FilePath::Url(u) => u.to_file_path().map_err(|_| "无法解析保存路径".to_string())?,
            }
        }
    };
    save_cad_path(&target, &content).map(Some)
}

#[tauri::command]
async fn save_dxf_as(
    app: tauri::AppHandle,
    default_name: Option<String>,
    content: String,
) -> Result<Option<SaveResult>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("另存为 CAD 图纸 (DXF / DWG)")
        .set_file_name(default_name.unwrap_or_else(|| "未命名图纸.dxf".to_string()))
        .add_filter("AutoCAD DXF 图纸", &["dxf"])
        .add_filter("AutoCAD DWG 图纸 (需 ODA)", &["dwg"])
        .blocking_save_file();

    let Some(fp) = picked else {
        return Ok(None);
    };
    let target = match fp {
        FilePath::Path(p) => p,
        FilePath::Url(u) => u.to_file_path().map_err(|_| "无法解析保存路径".to_string())?,
    };
    save_cad_path(&target, &content).map(Some)
}

#[tauri::command]
async fn save_binary_file(
    app: tauri::AppHandle,
    default_name: String,
    filter_name: String,
    ext: String,
    data: Vec<u8>,
) -> Result<Option<SaveResult>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title(format!("导出 {}", filter_name))
        .set_file_name(&default_name)
        .add_filter(&filter_name, &[ext.as_str()])
        .blocking_save_file();

    let Some(fp) = picked else {
        return Ok(None);
    };
    let target = match fp {
        FilePath::Path(p) => p,
        FilePath::Url(u) => u.to_file_path().map_err(|_| "无法解析保存路径".to_string())?,
    };
    fs::write(&target, &data).map_err(|e| {
        write_backend_log("ERROR", "EXPORT", &format!("导出失败: {} -> {}", target.display(), e));
        e.to_string()
    })?;
    write_backend_log(
        "INFO",
        "EXPORT",
        &format!("导出成功 ({}): {} ({} bytes)", filter_name, target.display(), data.len()),
    );
    Ok(Some(SaveResult {
        file_path: target.to_string_lossy().into_owned(),
    }))
}

#[tauri::command]
fn append_logs(entries: Vec<String>) -> Result<(), String> {
    append_log_lines(&entries);
    Ok(())
}

#[tauri::command]
fn get_log_file_path() -> String {
    get_log_path().to_string_lossy().into_owned()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AssocResult {
    exe_path: String,
    extensions: Vec<String>,
    has_existing_user_choice: bool,
}

#[tauri::command]
fn register_file_associations() -> Result<AssocResult, String> {
    #[cfg(not(windows))]
    {
        return Err("当前仅支持在 Windows 系统上一键注册文件关联".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径: {}", e))?;
        let exe_str = exe.to_string_lossy().into_owned();
        let open_cmd = format!("\"{}\" \"%1\"", exe_str);
        let icon_val = format!("\"{}\",0", exe_str);
        let prog_id = "SolidCAD.Drawing";

        let reg_add = |key: &str, value_name: Option<&str>, data: &str| -> Result<(), String> {
            let mut cmd = Command::new("reg.exe");
            cmd.creation_flags(CREATE_NO_WINDOW).arg("add").arg(key);
            match value_name {
                Some(name) => {
                    cmd.arg("/v").arg(name);
                }
                None => {
                    cmd.arg("/ve");
                }
            }
            cmd.arg("/t").arg("REG_SZ").arg("/d").arg(data).arg("/f");
            let status = cmd.status().map_err(|e| format!("调用 reg.exe 失败: {}", e))?;
            if !status.success() {
                return Err(format!("写入注册表失败: {}", key));
            }
            Ok(())
        };

        // 1. Register ProgID SolidCAD.Drawing under HKCU (no admin required!)
        reg_add(&format!(r"HKCU\Software\Classes\{}", prog_id), None, "SolidCAD CAD 图纸与 3D 工程")?;
        reg_add(&format!(r"HKCU\Software\Classes\{}\DefaultIcon", prog_id), None, &icon_val)?;
        reg_add(&format!(r"HKCU\Software\Classes\{}\shell\open", prog_id), None, "使用 SolidCAD 打开")?;
        reg_add(&format!(r"HKCU\Software\Classes\{}\shell\open\command", prog_id), None, &open_cmd)?;

        // 2. Register under Applications\SolidCAD.exe so it appears cleanly in Windows "Open With"
        let exe_name = exe
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("SolidCAD.exe");
        reg_add(
            &format!(r"HKCU\Software\Classes\Applications\{}", exe_name),
            Some("FriendlyAppName"),
            "SolidCAD",
        )?;
        reg_add(
            &format!(r"HKCU\Software\Classes\Applications\{}\shell\open\command", exe_name),
            None,
            &open_cmd,
        )?;

        // 3. Associate .dxf, .dwg, .solidcad
        let exts = [".dxf", ".dwg", ".solidcad"];
        let mut has_existing_user_choice = false;
        for ext in exts {
            reg_add(&format!(r"HKCU\Software\Classes\{}", ext), None, prog_id)?;
            reg_add(
                &format!(r"HKCU\Software\Classes\{}\OpenWithProgids", ext),
                Some(prog_id),
                "",
            )?;
            reg_add(
                &format!(r"HKCU\Software\Classes\Applications\{}\SupportedTypes", exe_name),
                Some(ext),
                "",
            )?;
            // Check if Windows Explorer UserChoice already locks this extension to another app
            if let Ok(out) = Command::new("reg.exe")
                .creation_flags(CREATE_NO_WINDOW)
                .args([
                    "query",
                    &format!(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{}\UserChoice", ext),
                    "/v",
                    "ProgId",
                ])
                .output()
            {
                if out.status.success() {
                    let txt = String::from_utf8_lossy(&out.stdout);
                    if !txt.contains(prog_id) && !txt.contains(exe_name) {
                        has_existing_user_choice = true;
                    }
                }
            }
        }

        // 4. Notify Windows Explorer immediately to refresh file icons & associations
        unsafe {
            SHChangeNotify(0x08000000, 0x0000, std::ptr::null(), std::ptr::null());
        }

        write_backend_log(
            "INFO",
            "ASSOC",
            &format!(
                "已注册默认文件关联 (.dxf/.dwg/.solidcad) -> {} (hasExistingUserChoice={})",
                exe_str, has_existing_user_choice
            ),
        );

        Ok(AssocResult {
            exe_path: exe_str,
            extensions: exts.iter().map(|s| s.to_string()).collect(),
            has_existing_user_choice,
        })
    }
}

#[tauri::command]
fn set_window_title(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    window.set_title(&title).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_cad_file(file_path: String) -> Result<DxfFilePayload, String> {
    let p = PathBuf::from(&file_path);
    if !p.exists() {
        return Err(format!("文件不存在: {}", file_path));
    }
    load_cad_path(&p)
}

static STARTUP_DXF_CONSUMED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn get_startup_dxf() -> Result<Option<DxfFilePayload>, String> {
    if STARTUP_DXF_CONSUMED.swap(true, Ordering::SeqCst) {
        return Ok(None);
    }
    for arg in std::env::args().skip(1) {
        let lower = arg.to_lowercase();
        if lower.ends_with(".dxf") || lower.ends_with(".dwg") || lower.ends_with(".solidcad") {
            let p = PathBuf::from(&arg);
            if p.exists() {
                return load_cad_path(&p).map(Some);
            }
        }
    }
    Ok(None)
}

fn main() {
    let exe_str = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "unknown".to_string());
    let args: Vec<String> = std::env::args().skip(1).collect();
    write_backend_log(
        "INFO",
        "APP",
        &format!(
            "=== SolidCAD 启动 === exe={} | log={} | max=2MB | args={:?}",
            exe_str,
            get_log_path().display(),
            args
        ),
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                let strs: Vec<String> = paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                write_backend_log("INFO", "DRAGDROP", &format!("拖入文件: {:?}", strs));
                if let Ok(json) = serde_json::to_string(&strs) {
                    if let Some(wv) = window.get_webview_window("main") {
                        let _ = wv.eval(&format!(
                            "window.__solidcadDropPaths && window.__solidcadDropPaths({})",
                            json
                        ));
                    }
                }
            }
            tauri::WindowEvent::CloseRequested { .. } => {
                write_backend_log("INFO", "APP", "收到窗口关闭请求");
            }
            tauri::WindowEvent::Destroyed => {
                write_backend_log("INFO", "APP", "=== SolidCAD 退出 ===");
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            open_dxf_file,
            save_dxf_file,
            save_dxf_as,
            save_binary_file,
            set_window_title,
            read_cad_file,
            get_startup_dxf,
            append_logs,
            get_log_file_path,
            register_file_associations
        ])
        .run(tauri::generate_context!())
        .expect("error while running SolidCAD");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_log_rolling_trim_strictly_under_limit() {
        let tmp_path = std::env::temp_dir().join(format!(
            "solidcad_log_test_{}.log",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let _ = fs::remove_file(&tmp_path);

        let max_bytes = 2048;
        let trim_target = 1536;
        for i in 0..80 {
            let line = format!("[2026-12-21 15:00:00.000] [INFO] [TEST] step {:03} - some cad operation payload text", i);
            append_lines_to_path(&tmp_path, &[line], max_bytes, trim_target).unwrap();
            let sz = fs::metadata(&tmp_path).unwrap().len() as usize;
            assert!(sz <= max_bytes, "log size {} exceeded limit {}", sz, max_bytes);
        }

        let content = fs::read_to_string(&tmp_path).unwrap();
        assert!(content.contains("step 079"), "newest log must be kept");
        assert!(!content.contains("step 000"), "oldest log must be trimmed");
        assert!(content.contains("已自动清理前面旧日志"), "trim notice must exist");

        let _ = fs::remove_file(&tmp_path);
    }
}
