#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DxfFilePayload {
    file_path: String,
    content: String,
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
    let content = if is_dwg {
        convert_dwg_to_dxf_text(path_buf)?
    } else {
        read_text_lossy(path_buf)?
    };
    Ok(DxfFilePayload {
        file_path: path_buf.to_string_lossy().into_owned(),
        content,
    })
}

fn save_cad_path(target: &Path, dxf_content: &str) -> Result<SaveResult, String> {
    let is_dwg = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("dwg"))
        .unwrap_or(false);
    if is_dwg {
        convert_dxf_text_to_dwg(dxf_content, target)?;
    } else {
        fs::write(target, dxf_content.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(SaveResult {
        file_path: target.to_string_lossy().into_owned(),
    })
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
    fs::write(&target, &data).map_err(|e| e.to_string())?;
    Ok(Some(SaveResult {
        file_path: target.to_string_lossy().into_owned(),
    }))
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

#[tauri::command]
fn get_startup_dxf() -> Option<DxfFilePayload> {
    for arg in std::env::args().skip(1) {
        let lower = arg.to_lowercase();
        if lower.ends_with(".dxf") || lower.ends_with(".dwg") || lower.ends_with(".solidcad") {
            let p = PathBuf::from(&arg);
            if p.exists() {
                if let Ok(payload) = load_cad_path(&p) {
                    return Some(payload);
                }
            }
        }
    }
    None
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let strs: Vec<String> = paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                if let Ok(json) = serde_json::to_string(&strs) {
                    if let Some(wv) = window.get_webview_window("main") {
                        let _ = wv.eval(&format!(
                            "window.__solidcadDropPaths && window.__solidcadDropPaths({})",
                            json
                        ));
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_dxf_file,
            save_dxf_file,
            save_dxf_as,
            save_binary_file,
            set_window_title,
            read_cad_file,
            get_startup_dxf
        ])
        .run(tauri::generate_context!())
        .expect("error while running SolidCAD");
}
