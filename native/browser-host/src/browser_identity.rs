// 跨平台识别拉起 kettu-browser-host 的宿主浏览器进程，仅在本地映射为规范化枚举标识，
// 严禁将本机绝对路径、用户名或完整命令行外传至握手消息、日志或渲染层。

use std::collections::HashSet;

const MAX_ANCESTOR_HOPS: usize = 6;

/// 与 Kettu 桌面端对齐的规范化外部浏览器标识枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserId {
    Chrome,
    ChromeBeta,
    ChromeCanary,
    ChromeDev,
    Edge,
    Brave,
    Arc,
    Dia,
    Vivaldi,
    Chromium,
    Opera,
}

impl BrowserId {
    /// 返回与桌面端协议约定的小写规范化字符串。
    pub const fn as_str(self) -> &'static str {
        match self {
            BrowserId::Chrome => "chrome",
            BrowserId::ChromeBeta => "chrome-beta",
            BrowserId::ChromeCanary => "chrome-canary",
            BrowserId::ChromeDev => "chrome-dev",
            BrowserId::Edge => "edge",
            BrowserId::Brave => "brave",
            BrowserId::Arc => "arc",
            BrowserId::Dia => "dia",
            BrowserId::Vivaldi => "vivaldi",
            BrowserId::Chromium => "chromium",
            BrowserId::Opera => "opera",
        }
    }
}

/// 宿主进程识别结果三态：
/// - `Known`: 确认属于已知浏览器品牌；
/// - `Unknown`: 成功读取到非包装父进程，但不属于任何已知浏览器品牌；
/// - `Unavailable`: 无法读取父进程信息或仅有歧义进程名，交由桌面端按旧版逻辑回退。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostBrowserDetection {
    Known(BrowserId),
    Unknown,
    Unavailable,
}

impl HostBrowserDetection {
    /// 转换为 hostInfo 帧中的可选 `hostBrowserId` 字段值。
    pub const fn wire_browser_id(self) -> Option<&'static str> {
        match self {
            HostBrowserDetection::Known(id) => Some(id.as_str()),
            HostBrowserDetection::Unknown => Some("unknown"),
            HostBrowserDetection::Unavailable => None,
        }
    }
}

/// 进程树单步检查结果（全部仅停留在进程本地内存中，不外传）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessSnapshot {
    pub parent_pid: Option<u32>,
    /// 进程完整可执行路径（优先使用）。
    pub exe_path: Option<String>,
    /// 进程短名或 argv[0] 备用线索（例如 Windows `szExeFile` 或 Linux `comm`）。
    pub fallback_name: Option<String>,
    /// macOS `.app/Contents/Info.plist` 中提取的 `CFBundleIdentifier`（如有）。
    pub bundle_id: Option<String>,
}

/// 判断给定路径或文件名是否属于中间包装壳进程（如 Windows `cmd.exe`、Unix shell、Flatpak/Snap wrapper）。
pub fn is_wrapper_process(path_or_name: &str) -> bool {
    let Some(stem) = extract_file_stem(path_or_name) else {
        return false;
    };
    matches!(
        stem.as_str(),
        "cmd"
            | "conhost"
            | "powershell"
            | "pwsh"
            | "wscript"
            | "cscript"
            | "sh"
            | "bash"
            | "dash"
            | "zsh"
            | "ash"
            | "fish"
            | "ksh"
            | "env"
            | "bwrap"
            | "flatpak-spawn"
            | "zypak-helper"
            | "zypak-sandbox"
            | "snap-exec"
            | "sudo"
            | "doas"
            | "nohup"
            | "timeout"
    )
}

/// 将 macOS `CFBundleIdentifier` 映射为规范化浏览器标识。
pub fn classify_macos_bundle_id(bundle_id: &str) -> Option<BrowserId> {
    let lower = bundle_id.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower == "com.vivaldi.vivaldi" || lower.starts_with("com.vivaldi.vivaldi.") {
        return Some(BrowserId::Vivaldi);
    }
    if lower == "com.google.chrome.canary" || lower.starts_with("com.google.chrome.canary.") {
        return Some(BrowserId::ChromeCanary);
    }
    if lower == "com.google.chrome.beta" || lower.starts_with("com.google.chrome.beta.") {
        return Some(BrowserId::ChromeBeta);
    }
    if lower == "com.google.chrome.dev" || lower.starts_with("com.google.chrome.dev.") {
        return Some(BrowserId::ChromeDev);
    }
    if lower == "com.google.chrome" || lower.starts_with("com.google.chrome.") {
        return Some(BrowserId::Chrome);
    }
    if lower == "com.microsoft.edgemac" || lower.starts_with("com.microsoft.edgemac.") {
        return Some(BrowserId::Edge);
    }
    if lower == "com.brave.browser" || lower.starts_with("com.brave.browser.") {
        return Some(BrowserId::Brave);
    }
    // 精确区分 The Browser Company 旗下的 Arc 与 Dia，避免相互误归或波及同前缀未知应用。
    if lower == "company.thebrowser.browser" || lower.starts_with("company.thebrowser.browser.") {
        return Some(BrowserId::Arc);
    }
    if lower == "company.thebrowser.dia" || lower.starts_with("company.thebrowser.dia.") {
        return Some(BrowserId::Dia);
    }
    if lower == "org.chromium.chromium" || lower.starts_with("org.chromium.chromium.") {
        return Some(BrowserId::Chromium);
    }
    if lower == "com.operasoftware.opera"
        || lower.starts_with("com.operasoftware.opera.")
        || lower == "com.operasoftware.operagx"
        || lower.starts_with("com.operasoftware.operagx.")
        || lower == "com.operasoftware.operanext"
        || lower.starts_with("com.operasoftware.operanext.")
        || lower == "com.operasoftware.operadeveloper"
        || lower.starts_with("com.operasoftware.operadeveloper.")
    {
        return Some(BrowserId::Opera);
    }
    None
}

/// 从 macOS XML 格式的 `Info.plist` 文本中提取 `CFBundleIdentifier` 值。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn parse_plist_bundle_id(plist_xml: &str) -> Option<String> {
    let key_marker = "<key>CFBundleIdentifier</key>";
    let key_pos = plist_xml.find(key_marker)?;
    let rest = &plist_xml[key_pos + key_marker.len()..];
    let str_start = rest.find("<string>")?;
    let after_open = &rest[str_start + "<string>".len()..];
    // 仅在紧邻下一个 `<key>` 之前读取对应的 `<string>`，防止跨键错配。
    if let Some(next_key) = rest.find("<key>")
        && next_key < str_start
    {
        return None;
    }
    let str_end = after_open.find("</string>")?;
    let value = after_open[..str_end].trim();
    if value.is_empty() {
        return None;
    }
    Some(value.to_string())
}

/// 提取 macOS 可执行路径中最外层 `.app` 应用包的根目录路径。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn extract_macos_app_bundle_root(exe_path: &str) -> Option<String> {
    let normalized = clean_raw_path(exe_path)?;
    let mut prefix = String::new();
    let is_abs = normalized.starts_with('/');
    for seg in normalized.split('/').filter(|s| !s.is_empty()) {
        if is_abs || !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        if seg.to_ascii_lowercase().ends_with(".app") {
            return Some(prefix);
        }
    }
    None
}

/// 从 Linux `/proc/<pid>/status` 文本中解析 `PPid` 字段。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_linux_ppid_from_status(status: &str) -> Option<u32> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("PPid:") {
            return rest.trim().parse::<u32>().ok();
        }
    }
    None
}

/// 从 Linux `/proc/<pid>/cmdline` 字节流中提取 `argv[0]`（以 NUL 分隔）。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_linux_cmdline_argv0(cmdline: &[u8]) -> Option<String> {
    let end = cmdline
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(cmdline.len());
    let text = String::from_utf8_lossy(&cmdline[..end]).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

/// 清理原始路径字符串：去空白、剥离 Linux ` (deleted)` 后缀与 Windows 扩展前缀，并统一 `/` 分隔。
fn clean_raw_path(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if let Some(stripped) = s.strip_suffix(" (deleted)") {
        s = stripped.trim_end();
    }
    if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
        s = stripped;
    } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
        s = stripped;
    } else if let Some(stripped) = s.strip_prefix(r"\??\") {
        s = stripped;
    }
    if s.is_empty() {
        return None;
    }
    Some(s.replace('\\', "/"))
}

/// 提取路径最后一段并去除 `.exe` 后缀（小写）。
fn extract_file_stem(path_or_name: &str) -> Option<String> {
    let cleaned = clean_raw_path(path_or_name)?;
    let last = cleaned
        .split('/')
        .rev()
        .find(|seg| !seg.is_empty())?
        .to_ascii_lowercase();
    let stem = last.strip_suffix(".exe").unwrap_or(&last).to_string();
    if stem.is_empty() { None } else { Some(stem) }
}

/// 将路径段拆分为字母数字小写词元，便于做边界精确匹配。
fn split_tokens(segment: &str) -> Vec<&str> {
    segment
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .collect()
}

/// 截取与浏览器应用身份相关的路径尾段，排除 `/Users/<username>` 或 `/home/<username>` 中的用户名干扰。
fn relevant_app_segments(segments: &[String]) -> &[String] {
    if let Some(app_idx) = segments.iter().position(|s| s.ends_with(".app")) {
        return &segments[app_idx..];
    }
    // 跳过 Windows 盘符前缀（例如 `c:`）。
    let start = if segments
        .first()
        .is_some_and(|s| s.len() == 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.ends_with(':'))
    {
        1
    } else {
        0
    };
    let tail = &segments[start..];
    // 跳过 `users/<username>` 或 `home/<username>`，防止用户名中的字符污染品牌判断。
    if tail.len() >= 3 && (tail[0] == "users" || tail[0] == "home") {
        return &tail[2..];
    }
    tail
}

fn has_exact_segment(segments: &[String], target: &str) -> bool {
    segments.iter().any(|s| s == target)
}

fn has_token(segments: &[String], token: &str) -> bool {
    segments.iter().any(|s| split_tokens(s).contains(&token))
}

fn is_bare_ambiguous_chrome_name(name: &str) -> bool {
    let Some(cleaned) = clean_raw_path(name) else {
        return false;
    };
    if cleaned.contains('/') {
        return false;
    }
    matches!(
        cleaned.to_ascii_lowercase().as_str(),
        "chrome" | "chrome.exe"
    )
}

/// 跨平台根据可执行文件路径或进程名分类规范化浏览器标识。
///
/// 安全设计：
/// - 自动忽略 `/Users/<user>` 与 `/home/<user>` 用户名段；
/// - 具体品牌优先于 Chromium，Chromium 优先于 Google Chrome；
/// - 对于裸 `chrome` / `chrome.exe`（无 `Google` 路径上下文）不强行归类为 Google Chrome，
///   避免将未知 Chromium 套壳浏览器误标成 Google Chrome。
pub fn classify_executable_path(path_or_name: &str) -> Option<BrowserId> {
    let cleaned = clean_raw_path(path_or_name)?;
    let segments: Vec<String> = cleaned
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if segments.is_empty() {
        return None;
    }

    let file_name = segments.last()?.as_str();
    let file_stem = file_name.strip_suffix(".exe").unwrap_or(file_name);
    let relevant = relevant_app_segments(&segments);
    let stem_tokens = split_tokens(file_stem);

    // 1. Vivaldi
    if file_stem == "vivaldi"
        || file_stem.starts_with("vivaldi-")
        || file_stem.starts_with("vivaldi ")
        || file_stem.starts_with("vivaldi_")
        || relevant.iter().any(|seg| {
            seg == "vivaldi"
                || seg == "vivaldi.app"
                || seg.starts_with("vivaldi ")
                || seg.starts_with("vivaldi-")
        })
    {
        return Some(BrowserId::Vivaldi);
    }

    // 2. Microsoft Edge
    if file_stem == "msedge"
        || file_stem.starts_with("msedge-")
        || file_stem.starts_with("msedge ")
        || file_stem.starts_with("microsoft edge")
        || file_stem.starts_with("microsoft-edge")
        || relevant.iter().any(|seg| {
            seg == "msedge"
                || seg.starts_with("msedge-")
                || seg.starts_with("microsoft edge")
                || seg.starts_with("microsoft-edge")
        })
        || relevant.windows(2).any(|w| {
            w[0] == "microsoft"
                && (w[1] == "edge" || w[1].starts_with("edge ") || w[1].starts_with("edge-"))
        })
    {
        return Some(BrowserId::Edge);
    }

    // 3. Brave
    if file_stem == "brave"
        || file_stem.starts_with("brave-")
        || file_stem.starts_with("brave ")
        || relevant.iter().any(|seg| {
            seg == "bravesoftware"
                || seg == "brave.com"
                || seg == "brave-browser"
                || seg == "brave"
                || seg == "brave.app"
                || seg.starts_with("brave browser")
                || seg.starts_with("brave-browser")
        })
    {
        return Some(BrowserId::Brave);
    }

    // 4. Arc（严格匹配，避免 `arc` 子串误伤其它应用或目录名）
    if file_stem == "arc"
        || file_stem.starts_with("arc helper")
        || relevant.iter().any(|seg| {
            seg == "arc.app" || seg == "arc helper.app" || seg.starts_with("thebrowsercompany.arc")
        })
    {
        return Some(BrowserId::Arc);
    }

    // 5. Dia（严格匹配，避免 `dia` 子串误伤 media / dialog / obsidian / nvidia 等应用或用户名）
    if file_stem == "dia"
        || file_stem.starts_with("dia helper")
        || relevant.iter().any(|seg| {
            seg == "dia.app" || seg == "dia helper.app" || seg.starts_with("thebrowsercompany.dia")
        })
    {
        return Some(BrowserId::Dia);
    }

    // 6. Opera（含 Opera GX / Beta / Developer）
    if file_stem == "opera"
        || file_stem.starts_with("opera-")
        || file_stem.starts_with("opera ")
        || relevant.iter().any(|seg| {
            seg == "opera"
                || seg == "opera.app"
                || seg == "opera gx"
                || seg == "opera gx.app"
                || seg == "opera software"
                || seg.starts_with("opera ")
                || seg.starts_with("opera-")
        })
    {
        return Some(BrowserId::Opera);
    }

    // 6. Chromium（必须在 Google Chrome 之前判断，防止 Windows `Chromium\Application\chrome.exe` 误判）
    if file_stem == "chromium"
        || file_stem.starts_with("chromium-")
        || file_stem.starts_with("chromium ")
        || relevant.iter().any(|seg| {
            seg == "chromium"
                || seg == "chromium.app"
                || seg == "chromium-browser"
                || seg.starts_with("chromium ")
                || seg.starts_with("chromium-")
        })
    {
        return Some(BrowserId::Chromium);
    }

    // 7. Google Chrome 家族（必须具有明确的 Google Chrome 品牌特征，拒绝将未知浏览器的裸 `chrome.exe` 误标）
    let is_google_chrome_family = file_stem.starts_with("google chrome")
        || file_stem.starts_with("google-chrome")
        || relevant.iter().any(|seg| {
            seg.starts_with("google chrome")
                || seg.starts_with("google-chrome")
                || seg == "com.google.chrome"
                || seg.starts_with("com.google.chrome.")
        })
        || (has_exact_segment(relevant, "google")
            && (stem_tokens.contains(&"chrome") || has_token(relevant, "chrome")));

    if is_google_chrome_family {
        if has_token(relevant, "canary") || has_token(relevant, "sxs") {
            return Some(BrowserId::ChromeCanary);
        }
        if has_token(relevant, "beta") {
            return Some(BrowserId::ChromeBeta);
        }
        if has_token(relevant, "dev") || has_token(relevant, "unstable") {
            return Some(BrowserId::ChromeDev);
        }
        return Some(BrowserId::Chrome);
    }

    None
}

/// 沿父进程链解包并分类宿主浏览器（纯状态机，便于三端共享与单元测试）。
pub fn resolve_browser_from_chain<F>(start_pid: u32, mut inspect: F) -> HostBrowserDetection
where
    F: FnMut(u32) -> Option<ProcessSnapshot>,
{
    let mut visited = HashSet::new();
    let mut current_pid = start_pid;

    for _ in 0..MAX_ANCESTOR_HOPS {
        if current_pid <= 1 || !visited.insert(current_pid) {
            break;
        }
        let Some(snapshot) = inspect(current_pid) else {
            break;
        };

        // 1. 优先判断是否为中间包装进程（如 Windows `cmd.exe`、Unix shell、容器包装器），若是则继续向上追溯。
        let primary_ref = snapshot
            .exe_path
            .as_deref()
            .or(snapshot.fallback_name.as_deref());
        if primary_ref.is_some_and(is_wrapper_process) {
            match snapshot.parent_pid {
                Some(ppid) if ppid > 1 => {
                    current_pid = ppid;
                    continue;
                }
                _ => return HostBrowserDetection::Unavailable,
            }
        }

        // 2. macOS `.app` 的 `CFBundleIdentifier` 具有最高置信度（兼容应用被重命名）。
        if let Some(bundle_id) = snapshot.bundle_id.as_deref()
            && let Some(known) = classify_macos_bundle_id(bundle_id)
        {
            return HostBrowserDetection::Known(known);
        }

        // 3. 根据完整可执行路径分类。
        if let Some(exe_path) = snapshot.exe_path.as_deref() {
            if let Some(known) = classify_executable_path(exe_path) {
                return HostBrowserDetection::Known(known);
            }
            if let Some(fallback) = snapshot.fallback_name.as_deref()
                && let Some(known) = classify_executable_path(fallback)
            {
                return HostBrowserDetection::Known(known);
            }
            // 已拿到完整路径但非任何已知浏览器 -> 明确上报 Unknown，避免被误标成 Google Chrome。
            return HostBrowserDetection::Unknown;
        }

        // 4. 无法读取完整路径时，退回进程短名：能明确识别的品牌直接返回；
        //    若仅为有歧义的裸 `chrome.exe`，返回 Unavailable 让桌面端温和回退。
        if let Some(fallback) = snapshot.fallback_name.as_deref() {
            if let Some(known) = classify_executable_path(fallback) {
                return HostBrowserDetection::Known(known);
            }
            if is_bare_ambiguous_chrome_name(fallback) {
                return HostBrowserDetection::Unavailable;
            }
            return HostBrowserDetection::Unknown;
        }

        return HostBrowserDetection::Unavailable;
    }

    HostBrowserDetection::Unavailable
}

/// 探测当前 `kettu-browser-host` 的宿主浏览器品牌枚举（跨平台入口）。
pub fn detect_host_browser() -> HostBrowserDetection {
    platform::detect_host_browser()
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{
        HostBrowserDetection, ProcessSnapshot, extract_macos_app_bundle_root,
        parse_plist_bundle_id, resolve_browser_from_chain,
    };
    use std::ffi::c_void;
    use std::fs;
    use std::path::Path;

    const PROC_PIDPATHINFO_MAXSIZE: usize = 4 * 1024;
    const PROC_PIDT_SHORTBSDINFO: i32 = 13;
    const MAX_INFO_PLIST_BYTES: u64 = 512 * 1024;

    #[repr(C)]
    struct ProcBsdShortInfo {
        pbsi_pid: u32,
        pbsi_ppid: u32,
        pbsi_pgid: u32,
        pbsi_status: u32,
        pbsi_comm: [u8; 16],
        pbsi_flags: u32,
        pbsi_uid: u32,
        pbsi_gid: u32,
        pbsi_ruid: u32,
        pbsi_rgid: u32,
        pbsi_svuid: u32,
        pbsi_svgid: u32,
        pbsi_rfu: u32,
    }

    unsafe extern "C" {
        fn getppid() -> i32;
        fn proc_pidpath(pid: i32, buffer: *mut c_void, buffersize: u32) -> i32;
        fn proc_pidinfo(
            pid: i32,
            flavor: i32,
            arg: u64,
            buffer: *mut c_void,
            buffersize: i32,
        ) -> i32;
    }

    fn read_pid_path(pid: u32) -> Option<String> {
        let mut buf = [0u8; PROC_PIDPATHINFO_MAXSIZE];
        let ret = unsafe {
            proc_pidpath(
                pid as i32,
                buf.as_mut_ptr().cast::<c_void>(),
                buf.len() as u32,
            )
        };
        if ret <= 0 {
            return None;
        }
        let slice = &buf[..ret as usize];
        let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
        let text = String::from_utf8_lossy(&slice[..end]).trim().to_string();
        if text.is_empty() { None } else { Some(text) }
    }

    fn read_short_bsd_info(pid: u32) -> Option<(Option<u32>, Option<String>)> {
        let mut info = std::mem::MaybeUninit::<ProcBsdShortInfo>::zeroed();
        let expected = std::mem::size_of::<ProcBsdShortInfo>() as i32;
        let ret = unsafe {
            proc_pidinfo(
                pid as i32,
                PROC_PIDT_SHORTBSDINFO,
                0,
                info.as_mut_ptr().cast::<c_void>(),
                expected,
            )
        };
        if ret != expected {
            return None;
        }
        let info = unsafe { info.assume_init() };
        let ppid = if info.pbsi_ppid > 0 {
            Some(info.pbsi_ppid)
        } else {
            None
        };
        let end = info
            .pbsi_comm
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(info.pbsi_comm.len());
        let comm = String::from_utf8_lossy(&info.pbsi_comm[..end])
            .trim()
            .to_string();
        Some((ppid, if comm.is_empty() { None } else { Some(comm) }))
    }

    fn read_bundle_id_for_exe(exe_path: &str) -> Option<String> {
        let app_root = extract_macos_app_bundle_root(exe_path)?;
        let plist_path = Path::new(&app_root).join("Contents").join("Info.plist");
        let meta = fs::metadata(&plist_path).ok()?;
        if !meta.is_file() || meta.len() > MAX_INFO_PLIST_BYTES {
            return None;
        }
        let text = fs::read_to_string(&plist_path).ok()?;
        parse_plist_bundle_id(&text)
    }

    pub fn detect_host_browser() -> HostBrowserDetection {
        let ppid = unsafe { getppid() };
        if ppid <= 1 {
            return HostBrowserDetection::Unavailable;
        }
        resolve_browser_from_chain(ppid as u32, |pid| {
            let exe_path = read_pid_path(pid);
            let (parent_pid, fallback_name) = read_short_bsd_info(pid).unwrap_or((None, None));
            if exe_path.is_none() && fallback_name.is_none() {
                return None;
            }
            let bundle_id = exe_path.as_deref().and_then(read_bundle_id_for_exe);
            Some(ProcessSnapshot {
                parent_pid,
                exe_path,
                fallback_name,
                bundle_id,
            })
        })
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{
        HostBrowserDetection, ProcessSnapshot, parse_linux_cmdline_argv0,
        parse_linux_ppid_from_status, resolve_browser_from_chain,
    };
    use std::fs;

    fn read_ppid(proc_dir: &str) -> Option<u32> {
        let status = fs::read_to_string(format!("{proc_dir}/status")).ok()?;
        parse_linux_ppid_from_status(&status)
    }

    pub fn detect_host_browser() -> HostBrowserDetection {
        let Some(ppid) = read_ppid("/proc/self") else {
            return HostBrowserDetection::Unavailable;
        };
        if ppid <= 1 {
            return HostBrowserDetection::Unavailable;
        }
        resolve_browser_from_chain(ppid, |pid| {
            let dir = format!("/proc/{pid}");
            let parent_pid = read_ppid(&dir);
            let exe_path = fs::read_link(format!("{dir}/exe"))
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
                .filter(|s| !s.trim().is_empty());
            let fallback_name = fs::read(format!("{dir}/cmdline"))
                .ok()
                .and_then(|bytes| parse_linux_cmdline_argv0(&bytes))
                .or_else(|| {
                    fs::read_to_string(format!("{dir}/comm"))
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                });
            if exe_path.is_none() && fallback_name.is_none() {
                return None;
            }
            Some(ProcessSnapshot {
                parent_pid,
                exe_path,
                fallback_name,
                bundle_id: None,
            })
        })
    }
}

#[cfg(windows)]
mod platform {
    use super::{HostBrowserDetection, ProcessSnapshot, resolve_browser_from_chain};
    use std::collections::HashMap;
    use std::ffi::c_void;

    type Handle = *mut c_void;

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcessId() -> u32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> Handle;
        fn Process32FirstW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32)
        -> Handle;
        fn QueryFullProcessImageNameW(
            h_process: Handle,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    fn utf16_cstr_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    fn snapshot_process_table() -> Option<HashMap<u32, (u32, String)>> {
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut table = HashMap::new();
        let mut entry = ProcessEntry32W {
            dw_size: std::mem::size_of::<ProcessEntry32W>() as u32,
            cnt_usage: 0,
            th32_process_id: 0,
            th32_default_heap_id: 0,
            th32_module_id: 0,
            cnt_threads: 0,
            th32_parent_process_id: 0,
            pc_pri_class_base: 0,
            dw_flags: 0,
            sz_exe_file: [0u16; 260],
        };

        let mut ok = unsafe { Process32FirstW(snap, &mut entry) };
        while ok != 0 {
            let exe = utf16_cstr_to_string(&entry.sz_exe_file);
            table.insert(entry.th32_process_id, (entry.th32_parent_process_id, exe));
            ok = unsafe { Process32NextW(snap, &mut entry) };
        }
        unsafe {
            CloseHandle(snap);
        }
        Some(table)
    }

    fn query_full_process_image_name(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 || len == 0 {
            return None;
        }
        let text = String::from_utf16_lossy(&buf[..len as usize])
            .trim()
            .to_string();
        if text.is_empty() { None } else { Some(text) }
    }

    pub fn detect_host_browser() -> HostBrowserDetection {
        let self_pid = unsafe { GetCurrentProcessId() };
        let Some(table) = snapshot_process_table() else {
            return HostBrowserDetection::Unavailable;
        };
        let Some(&(ppid, _)) = table.get(&self_pid) else {
            return HostBrowserDetection::Unavailable;
        };
        if ppid <= 1 {
            return HostBrowserDetection::Unavailable;
        }
        resolve_browser_from_chain(ppid, |pid| {
            let (parent_pid, exe_name) = table.get(&pid)?;
            let exe_path = query_full_process_image_name(pid);
            Some(ProcessSnapshot {
                parent_pid: if *parent_pid > 0 {
                    Some(*parent_pid)
                } else {
                    None
                },
                exe_path,
                fallback_name: if exe_name.trim().is_empty() {
                    None
                } else {
                    Some(exe_name.clone())
                },
                bundle_id: None,
            })
        })
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod platform {
    use super::HostBrowserDetection;

    pub fn detect_host_browser() -> HostBrowserDetection {
        HostBrowserDetection::Unavailable
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn classifies_macos_browser_executable_paths() {
        assert_eq!(
            classify_executable_path("/Applications/Vivaldi.app/Contents/MacOS/Vivaldi"),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Vivaldi.app/Contents/Frameworks/Vivaldi Framework.framework/Versions/7.1/Helpers/Vivaldi Helper.app/Contents/MacOS/Vivaldi Helper"
            ),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Vivaldi Snapshot.app/Contents/MacOS/Vivaldi Snapshot"
            ),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            ),
            Some(BrowserId::Chrome)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"
            ),
            Some(BrowserId::ChromeBeta)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"
            ),
            Some(BrowserId::ChromeCanary)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev"
            ),
            Some(BrowserId::ChromeDev)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
            ),
            Some(BrowserId::Edge)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
            ),
            Some(BrowserId::Brave)
        );
        assert_eq!(
            classify_executable_path("/Applications/Arc.app/Contents/MacOS/Arc"),
            Some(BrowserId::Arc)
        );
        assert_eq!(
            classify_executable_path("/Applications/Dia.app/Contents/MacOS/Dia"),
            Some(BrowserId::Dia)
        );
        assert_eq!(
            classify_executable_path(
                "/Applications/Dia.app/Contents/Frameworks/Dia Framework.framework/Versions/1.61/Helpers/Dia Helper.app/Contents/MacOS/Dia Helper"
            ),
            Some(BrowserId::Dia)
        );
        assert_eq!(
            classify_executable_path("/Applications/Chromium.app/Contents/MacOS/Chromium"),
            Some(BrowserId::Chromium)
        );
        assert_eq!(
            classify_executable_path("/Applications/Opera.app/Contents/MacOS/Opera"),
            Some(BrowserId::Opera)
        );
        assert_eq!(
            classify_executable_path("/Applications/Opera GX.app/Contents/MacOS/Opera GX"),
            Some(BrowserId::Opera)
        );
    }

    #[test]
    fn classifies_linux_browser_executable_paths_and_deleted_suffix() {
        assert_eq!(
            classify_executable_path("/opt/vivaldi/vivaldi-bin"),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path("/opt/vivaldi/vivaldi-bin (deleted)"),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path("/opt/google/chrome/chrome"),
            Some(BrowserId::Chrome)
        );
        assert_eq!(
            classify_executable_path("/usr/bin/google-chrome-stable"),
            Some(BrowserId::Chrome)
        );
        assert_eq!(
            classify_executable_path("/opt/google/chrome-beta/chrome"),
            Some(BrowserId::ChromeBeta)
        );
        assert_eq!(
            classify_executable_path("/opt/google/chrome-unstable/chrome"),
            Some(BrowserId::ChromeDev)
        );
        assert_eq!(
            classify_executable_path("/opt/microsoft/msedge/msedge"),
            Some(BrowserId::Edge)
        );
        assert_eq!(
            classify_executable_path("/opt/brave.com/brave/brave"),
            Some(BrowserId::Brave)
        );
        assert_eq!(
            classify_executable_path("/usr/lib/chromium/chromium"),
            Some(BrowserId::Chromium)
        );
        assert_eq!(
            classify_executable_path("/snap/chromium/2993/usr/lib/chromium-browser/chrome"),
            Some(BrowserId::Chromium)
        );
        assert_eq!(
            classify_executable_path("/usr/lib/x86_64-linux-gnu/opera/opera"),
            Some(BrowserId::Opera)
        );
    }

    #[test]
    fn classifies_windows_browser_paths_and_extended_prefix() {
        assert_eq!(
            classify_executable_path(
                r"C:\Users\alice\AppData\Local\Vivaldi\Application\vivaldi.exe"
            ),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path(
                r"\\?\C:\Users\alice\AppData\Local\Vivaldi\Application\vivaldi.exe"
            ),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
            Some(BrowserId::Chrome)
        );
        assert_eq!(
            classify_executable_path(r"C:\Program Files\Google\Chrome Beta\Application\chrome.exe"),
            Some(BrowserId::ChromeBeta)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Users\alice\AppData\Local\Google\Chrome SxS\Application\chrome.exe"
            ),
            Some(BrowserId::ChromeCanary)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
            ),
            Some(BrowserId::Edge)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
            ),
            Some(BrowserId::Brave)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Users\alice\AppData\Local\Chromium\Application\chrome.exe"
            ),
            Some(BrowserId::Chromium)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Users\alice\AppData\Local\Programs\Opera GX\115.0.0.0\opera.exe"
            ),
            Some(BrowserId::Opera)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Program Files\WindowsApps\TheBrowserCompany.Arc_1.2.3.0_x64__abc\Arc.exe"
            ),
            Some(BrowserId::Arc)
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Program Files\WindowsApps\TheBrowserCompany.Dia_1.61.0.0_x64__abc\Dia.exe"
            ),
            Some(BrowserId::Dia)
        );
    }

    #[test]
    fn resists_username_and_unknown_browser_false_positives() {
        // 用户名含 arc / dia / google / vivaldi 不得误判未知浏览器。
        assert_eq!(
            classify_executable_path("/Users/marcus/Applications/Zen.app/Contents/MacOS/Zen"),
            None
        );
        assert_eq!(
            classify_executable_path(
                "/Users/diana/Applications/Wavebox.app/Contents/MacOS/Wavebox"
            ),
            None
        );
        assert_eq!(
            classify_executable_path("/Applications/Obsidian.app/Contents/MacOS/Obsidian"),
            None
        );
        assert_eq!(
            classify_executable_path("/Applications/MediaPlayer.app/Contents/MacOS/MediaPlayer"),
            None
        );
        assert_eq!(
            classify_executable_path("/Users/google/MyCustomBrowser/chrome"),
            None
        );
        assert_eq!(
            classify_executable_path(
                r"C:\Users\marcus\AppData\Local\Thorium\Application\chrome.exe"
            ),
            None
        );
        assert_eq!(classify_executable_path("chrome.exe"), None);
        assert_eq!(classify_executable_path("/usr/bin/wavebox"), None);

        // 用户名含 arc 时仍正确识别真正的 Vivaldi 与 Dia。
        assert_eq!(
            classify_executable_path(
                "/Users/marcus/Applications/Vivaldi.app/Contents/MacOS/Vivaldi"
            ),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_executable_path("/Users/marcus/Applications/Dia.app/Contents/MacOS/Dia"),
            Some(BrowserId::Dia)
        );
    }

    #[test]
    fn parses_macos_plist_and_bundle_identifiers() {
        let plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Vivaldi</string>
  <key>CFBundleIdentifier</key>
  <string>com.vivaldi.Vivaldi</string>
</dict>
</plist>"#;
        assert_eq!(
            parse_plist_bundle_id(plist).as_deref(),
            Some("com.vivaldi.Vivaldi")
        );
        assert_eq!(
            classify_macos_bundle_id("com.vivaldi.Vivaldi"),
            Some(BrowserId::Vivaldi)
        );
        assert_eq!(
            classify_macos_bundle_id("com.google.Chrome"),
            Some(BrowserId::Chrome)
        );
        assert_eq!(
            classify_macos_bundle_id("com.google.Chrome.beta"),
            Some(BrowserId::ChromeBeta)
        );
        assert_eq!(
            classify_macos_bundle_id("com.google.Chrome.canary"),
            Some(BrowserId::ChromeCanary)
        );
        assert_eq!(
            classify_macos_bundle_id("com.microsoft.edgemac"),
            Some(BrowserId::Edge)
        );
        assert_eq!(
            classify_macos_bundle_id("com.brave.Browser"),
            Some(BrowserId::Brave)
        );
        assert_eq!(
            classify_macos_bundle_id("company.thebrowser.Browser"),
            Some(BrowserId::Arc)
        );
        // Dia 与 Arc 同属 company.thebrowser，各归其类，不得互误或波及未知前缀。
        assert_eq!(
            classify_macos_bundle_id("company.thebrowser.dia"),
            Some(BrowserId::Dia)
        );
        assert_eq!(
            classify_macos_bundle_id("company.thebrowser.dia.helper"),
            Some(BrowserId::Dia)
        );
        assert_eq!(classify_macos_bundle_id("company.thebrowser.other"), None);
        assert_eq!(
            classify_macos_bundle_id("org.chromium.Chromium"),
            Some(BrowserId::Chromium)
        );
        assert_eq!(
            classify_macos_bundle_id("com.operasoftware.OperaGX"),
            Some(BrowserId::Opera)
        );
        assert_eq!(
            extract_macos_app_bundle_root(
                "/Applications/Vivaldi.app/Contents/Frameworks/Vivaldi Framework.framework/Helpers/Vivaldi Helper.app/Contents/MacOS/Vivaldi Helper"
            )
            .as_deref(),
            Some("/Applications/Vivaldi.app")
        );
    }

    #[test]
    fn unwraps_windows_cmd_and_unix_shell_wrappers_in_ancestor_chain() {
        let mut procs: HashMap<u32, ProcessSnapshot> = HashMap::new();
        procs.insert(
            200,
            ProcessSnapshot {
                parent_pid: Some(100),
                exe_path: Some(r"C:\Windows\System32\cmd.exe".to_string()),
                fallback_name: Some("cmd.exe".to_string()),
                bundle_id: None,
            },
        );
        procs.insert(
            100,
            ProcessSnapshot {
                parent_pid: Some(50),
                exe_path: Some(
                    r"C:\Users\alice\AppData\Local\Vivaldi\Application\vivaldi.exe".to_string(),
                ),
                fallback_name: Some("vivaldi.exe".to_string()),
                bundle_id: None,
            },
        );
        assert_eq!(
            resolve_browser_from_chain(200, |pid| procs.get(&pid).cloned()),
            HostBrowserDetection::Known(BrowserId::Vivaldi)
        );

        // 重命名的 macOS 应用包依赖 bundle_id 依然可精准识别。
        let mut renamed: HashMap<u32, ProcessSnapshot> = HashMap::new();
        renamed.insert(
            300,
            ProcessSnapshot {
                parent_pid: Some(1),
                exe_path: Some("/Applications/MyBrowser.app/Contents/MacOS/MyBrowser".to_string()),
                fallback_name: Some("MyBrowser".to_string()),
                bundle_id: Some("com.vivaldi.Vivaldi".to_string()),
            },
        );
        assert_eq!(
            resolve_browser_from_chain(300, |pid| renamed.get(&pid).cloned()),
            HostBrowserDetection::Known(BrowserId::Vivaldi)
        );

        // Dia 进程链准确识别为 Dia，不会误落入 Arc 或 Unknown。
        let mut dia_chain: HashMap<u32, ProcessSnapshot> = HashMap::new();
        dia_chain.insert(
            350,
            ProcessSnapshot {
                parent_pid: Some(1),
                exe_path: Some("/Applications/Dia.app/Contents/MacOS/Dia".to_string()),
                fallback_name: Some("Dia".to_string()),
                bundle_id: Some("company.thebrowser.dia".to_string()),
            },
        );
        assert_eq!(
            resolve_browser_from_chain(350, |pid| dia_chain.get(&pid).cloned()),
            HostBrowserDetection::Known(BrowserId::Dia)
        );

        // 未知浏览器不会越级穿透到上游进程，而是明确返回 Unknown。
        let mut unknown_chain: HashMap<u32, ProcessSnapshot> = HashMap::new();
        unknown_chain.insert(
            400,
            ProcessSnapshot {
                parent_pid: Some(399),
                exe_path: Some("/Applications/Wavebox.app/Contents/MacOS/Wavebox".to_string()),
                fallback_name: Some("Wavebox".to_string()),
                bundle_id: Some("com.bookry.wavebox".to_string()),
            },
        );
        unknown_chain.insert(
            399,
            ProcessSnapshot {
                parent_pid: Some(1),
                exe_path: Some(
                    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string(),
                ),
                fallback_name: Some("Google Chrome".to_string()),
                bundle_id: Some("com.google.Chrome".to_string()),
            },
        );
        assert_eq!(
            resolve_browser_from_chain(400, |pid| unknown_chain.get(&pid).cloned()),
            HostBrowserDetection::Unknown
        );

        // Windows 权限受限拿不到完整路径、仅有裸 `chrome.exe` 时降级为 Unavailable（交由桌面端温和回退）。
        let mut bare_chrome: HashMap<u32, ProcessSnapshot> = HashMap::new();
        bare_chrome.insert(
            500,
            ProcessSnapshot {
                parent_pid: Some(1),
                exe_path: None,
                fallback_name: Some("chrome.exe".to_string()),
                bundle_id: None,
            },
        );
        assert_eq!(
            resolve_browser_from_chain(500, |pid| bare_chrome.get(&pid).cloned()),
            HostBrowserDetection::Unavailable
        );

        // Windows 权限受限拿不到完整路径，但进程短名明确为 `vivaldi.exe` 时仍可直接识别。
        let mut bare_vivaldi: HashMap<u32, ProcessSnapshot> = HashMap::new();
        bare_vivaldi.insert(
            501,
            ProcessSnapshot {
                parent_pid: Some(1),
                exe_path: None,
                fallback_name: Some("vivaldi.exe".to_string()),
                bundle_id: None,
            },
        );
        assert_eq!(
            resolve_browser_from_chain(501, |pid| bare_vivaldi.get(&pid).cloned()),
            HostBrowserDetection::Known(BrowserId::Vivaldi)
        );

        // 防循环 PID 死循环保护。
        let mut loop_chain: HashMap<u32, ProcessSnapshot> = HashMap::new();
        loop_chain.insert(
            600,
            ProcessSnapshot {
                parent_pid: Some(601),
                exe_path: Some("/bin/sh".to_string()),
                fallback_name: Some("sh".to_string()),
                bundle_id: None,
            },
        );
        loop_chain.insert(
            601,
            ProcessSnapshot {
                parent_pid: Some(600),
                exe_path: Some("/bin/bash".to_string()),
                fallback_name: Some("bash".to_string()),
                bundle_id: None,
            },
        );
        assert_eq!(
            resolve_browser_from_chain(600, |pid| loop_chain.get(&pid).cloned()),
            HostBrowserDetection::Unavailable
        );
    }

    #[test]
    fn parses_linux_proc_status_and_cmdline() {
        let status = "Name:\tkettu-browser-h\nState:\tS (sleeping)\nPid:\t1234\nPPid:\t5678\n";
        assert_eq!(parse_linux_ppid_from_status(status), Some(5678));
        assert_eq!(
            parse_linux_cmdline_argv0(b"/opt/vivaldi/vivaldi-bin\0--flag=1\0").as_deref(),
            Some("/opt/vivaldi/vivaldi-bin")
        );
        assert_eq!(parse_linux_cmdline_argv0(b"\0"), None);
    }
}
