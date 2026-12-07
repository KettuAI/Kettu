// Native Messaging stdio bridge for the Kettu Browser Connector extension (sh.kettu.browser).
// Speaks Chrome's 4-byte little-endian length-prefixed framing on stdin/stdout and relays frames
// verbatim over Kettu desktop's local IPC endpoint. Standard library only.

mod browser_identity;

use browser_identity::{HostBrowserDetection, detect_host_browser};
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
const CONNECT_FILE_ENV: &str = "KETTU_BROWSER_CONNECT_FILE";
const SOCKET_ENV: &str = "KETTU_BROWSER_SOCKET";
const CONNECT_FILE_NAME: &str = "browser-host.txt";
const CONNECT_HEADER: &str = "kettu-browser-host 1";
const CONNECT_LIMIT: u64 = 4 * 1024;
// Chrome Native Messaging caps host -> extension frames at 1 MiB; reject larger payloads.
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
enum Endpoint {
    #[cfg(unix)]
    Unix {
        path: PathBuf,
    },
    Tcp {
        port: u16,
        token: String,
    },
}

impl Endpoint {
    fn display_path(&self) -> String {
        match self {
            #[cfg(unix)]
            Endpoint::Unix { path } => path.display().to_string(),
            Endpoint::Tcp { port, .. } => format!("127.0.0.1:{port}"),
        }
    }
}

/// Stable per-user directory where Kettu copies this binary and writes `browser-host.txt`.
fn default_host_dir() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let home = env::var_os("HOME").map(PathBuf::from)?;
        return Some(
            home.join("Library")
                .join("Application Support")
                .join("Kettu")
                .join("native-host"),
        );
    }
    if cfg!(windows) {
        let local = env::var_os("LOCALAPPDATA")
            .or_else(|| env::var_os("APPDATA"))
            .map(PathBuf::from)?;
        return Some(local.join("Kettu").join("native-host"));
    }
    let data = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .or_else(|| {
            env::var_os("HOME")
                .map(PathBuf::from)
                .map(|home| home.join(".local").join("share"))
        })?;
    Some(data.join("kettu").join("native-host"))
}

#[cfg(unix)]
fn default_unix_socket() -> Option<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| home.join(".kettu").join("browser.sock"))
}

#[cfg(unix)]
fn private_file(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn private_file(_meta: &fs::Metadata) -> bool {
    true
}

fn parse_connect(text: &str) -> Option<Endpoint> {
    let mut lines = text.lines();
    if lines.next()?.trim() != CONNECT_HEADER {
        return None;
    }
    let mut socket: Option<String> = None;
    let mut port: Option<u16> = None;
    let mut token: Option<String> = None;
    for line in lines {
        if let Some(value) = line.strip_prefix("socket=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                socket = Some(trimmed.to_string());
            }
        } else if let Some(value) = line.strip_prefix("port=") {
            port = value.trim().parse::<u16>().ok();
        } else if let Some(value) = line.strip_prefix("token=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                token = Some(trimmed.to_string());
            }
        }
    }
    #[cfg(unix)]
    if let Some(path) = socket {
        return Some(Endpoint::Unix {
            path: PathBuf::from(path),
        });
    }
    #[cfg(not(unix))]
    let _ = socket;
    match (port, token) {
        (Some(port), Some(token)) if port > 0 => Some(Endpoint::Tcp { port, token }),
        _ => None,
    }
}

fn read_connect_file(path: &Path) -> Result<Endpoint, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|err| format!("cannot read {}: {err}", path.display()))?;
    if !meta.is_file() || meta.len() > CONNECT_LIMIT {
        return Err(format!("{} is not a valid connect file", path.display()));
    }
    if !private_file(&meta) {
        return Err(format!(
            "{} is readable by other users and was ignored",
            path.display()
        ));
    }
    let text =
        fs::read_to_string(path).map_err(|err| format!("cannot read {}: {err}", path.display()))?;
    parse_connect(&text).ok_or_else(|| format!("{} is malformed", path.display()))
}

fn resolve_endpoint() -> Result<Endpoint, (String, String)> {
    #[cfg(unix)]
    if let Ok(sock) = env::var(SOCKET_ENV)
        && !sock.trim().is_empty()
    {
        return Ok(Endpoint::Unix {
            path: PathBuf::from(sock.trim()),
        });
    }

    let connect_path = env::var_os(CONNECT_FILE_ENV)
        .map(PathBuf::from)
        .or_else(|| {
            // Check sibling directory of this executable first, then the platform default.
            env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.join(CONNECT_FILE_NAME)))
                .filter(|p| p.exists())
        })
        .or_else(|| default_host_dir().map(|dir| dir.join(CONNECT_FILE_NAME)));

    if let Some(path) = connect_path
        && path.exists()
    {
        return read_connect_file(&path).map_err(|err| (path.display().to_string(), err));
    }

    #[cfg(unix)]
    if let Some(sock) = default_unix_socket() {
        return Ok(Endpoint::Unix { path: sock });
    }

    Err((
        "local-ipc".to_string(),
        "Kettu desktop is not running".to_string(),
    ))
}

fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    match reader.read_exact(&mut header) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(header) as usize;
    if len == 0 {
        return Ok(Some(Vec::new()));
    }
    if len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame length {len} exceeds 1 MiB Native Messaging limit"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "outbound frame exceeds 1 MiB Native Messaging limit",
        ));
    }
    let len = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len)?;
    writer.write_all(payload)?;
    writer.flush()
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn build_host_info_frame(detection: HostBrowserDetection) -> String {
    match detection.wire_browser_id() {
        Some(browser_id) => format!(
            r#"{{"type":"hostInfo","hostVersion":"{}","hostBrowserId":"{}"}}"#,
            json_escape(HOST_VERSION),
            json_escape(browser_id),
        ),
        None => format!(
            r#"{{"type":"hostInfo","hostVersion":"{}"}}"#,
            json_escape(HOST_VERSION),
        ),
    }
}

fn emit_offline(ipc_path: &str, error: &str) {
    let msg = format!(
        r#"{{"type":"host_offline","hostVersion":"{}","ipcPath":"{}","error":"{}"}}"#,
        json_escape(HOST_VERSION),
        json_escape(ipc_path),
        json_escape(error),
    );
    let mut stdout = io::stdout().lock();
    let _ = write_frame(&mut stdout, msg.as_bytes());
}

fn relay_frames<R, W>(mut rx: R, mut tx: W) -> io::Result<()>
where
    R: Read,
    W: Write,
{
    while let Some(frame) = read_frame(&mut rx)? {
        if frame.is_empty() {
            continue;
        }
        write_frame(&mut tx, &frame)?;
    }
    Ok(())
}

fn relay_bidirectional<R, W, F>(
    reader_stream: R,
    writer_stream: W,
    shutdown_stream: F,
    ipc_label: &str,
) -> Result<(), String>
where
    R: Read + Send + 'static,
    W: Write,
    F: FnOnce(),
{
    // 区分“浏览器主动关闭 stdin”与“Kettu 服务端断开 IPC socket”，确保仅有一侧触发 host_offline。
    let shutdown_claimed = Arc::new(AtomicBool::new(false));
    let reader_claimed = Arc::clone(&shutdown_claimed);
    let label = ipc_label.to_string();

    let to_stdout = thread::spawn(move || {
        let sock_res = {
            let stdout = io::stdout();
            relay_frames(reader_stream, stdout.lock())
        };
        if !reader_claimed.swap(true, Ordering::AcqRel) {
            // Kettu 服务端先断开连接时，主线程可能仍阻塞在 stdin.read_exact() 上：
            // 立即写入 host_offline 并退出进程，让扩展触发 onDisconnect 并释放 Windows 文件锁。
            let reason = match sock_res {
                Ok(()) => "Kettu desktop closed the IPC connection".to_string(),
                Err(err) => format!("Kettu desktop IPC connection closed: {err}"),
            };
            emit_offline(&label, &reason);
            std::process::exit(0);
        }
    });

    let stdin = io::stdin();
    let stdin_res = relay_frames(stdin.lock(), writer_stream);
    let claimed = !shutdown_claimed.swap(true, Ordering::AcqRel);
    shutdown_stream();
    let _ = to_stdout.join();

    if claimed {
        if let Err(err) = stdin_res {
            return Err(format!("Kettu desktop IPC connection closed: {err}"));
        }
    }
    Ok(())
}

fn run_tcp(
    port: u16,
    token: &str,
    ipc_label: &str,
    host_browser: HostBrowserDetection,
) -> Result<(), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut writer_stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .map_err(|err| format!("cannot connect to Kettu desktop: {err}"))?;
    let _ = writer_stream.set_nodelay(true);

    // 首帧携带 token 完成本地桥接进程向 Kettu 桌面端的鉴权握手。
    let auth = format!(r#"{{"type":"auth","token":"{}"}}"#, json_escape(token));
    write_frame(&mut writer_stream, auth.as_bytes())
        .map_err(|err| format!("auth handshake failed: {err}"))?;

    // 上报本地规范化后的宿主浏览器枚举标识（向后兼容旧版桌面端，不包含本机路径）。
    let host_info = build_host_info_frame(host_browser);
    write_frame(&mut writer_stream, host_info.as_bytes())
        .map_err(|err| format!("hostInfo handshake failed: {err}"))?;

    let reader_stream = writer_stream
        .try_clone()
        .map_err(|err| format!("clone tcp stream failed: {err}"))?;
    let shutdown_handle = writer_stream.try_clone().ok();

    relay_bidirectional(
        reader_stream,
        writer_stream,
        move || {
            if let Some(handle) = shutdown_handle {
                let _ = handle.shutdown(Shutdown::Both);
            }
        },
        ipc_label,
    )
}

#[cfg(unix)]
fn run_unix(
    path: &Path,
    ipc_label: &str,
    host_browser: HostBrowserDetection,
) -> Result<(), String> {
    let mut writer_stream = UnixStream::connect(path)
        .map_err(|err| format!("cannot connect to Kettu desktop: {err}"))?;

    // 上报本地规范化后的宿主浏览器枚举标识（向后兼容旧版桌面端，不包含本机路径）。
    let host_info = build_host_info_frame(host_browser);
    write_frame(&mut writer_stream, host_info.as_bytes())
        .map_err(|err| format!("hostInfo handshake failed: {err}"))?;

    let reader_stream = writer_stream
        .try_clone()
        .map_err(|err| format!("clone unix stream failed: {err}"))?;
    let shutdown_handle = writer_stream.try_clone().ok();

    relay_bidirectional(
        reader_stream,
        writer_stream,
        move || {
            if let Some(handle) = shutdown_handle {
                let _ = handle.shutdown(Shutdown::Both);
            }
        },
        ipc_label,
    )
}

fn main() -> ExitCode {
    let host_browser = detect_host_browser();
    let endpoint = match resolve_endpoint() {
        Ok(ep) => ep,
        Err((ipc_path, err)) => {
            emit_offline(&ipc_path, &err);
            return ExitCode::SUCCESS;
        }
    };

    let ipc_label = endpoint.display_path();
    let res = match endpoint {
        #[cfg(unix)]
        Endpoint::Unix { path } => run_unix(&path, &ipc_label, host_browser),
        Endpoint::Tcp { port, token } => run_tcp(port, &token, &ipc_label, host_browser),
    };

    if let Err(err) = res {
        emit_offline(&ipc_label, &err);
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::net::TcpListener;

    #[test]
    fn parses_unix_and_tcp_connect_files() {
        #[cfg(unix)]
        {
            let ep = parse_connect("kettu-browser-host 1\nsocket=/tmp/kettu.sock\n");
            assert_eq!(
                ep,
                Some(Endpoint::Unix {
                    path: PathBuf::from("/tmp/kettu.sock")
                })
            );
        }
        let tcp = parse_connect("kettu-browser-host 1\nport=41234\ntoken=abc123\n");
        assert_eq!(
            tcp,
            Some(Endpoint::Tcp {
                port: 41234,
                token: "abc123".to_string()
            })
        );
        assert_eq!(parse_connect("wrong-header\nport=41234\ntoken=abc\n"), None);
    }

    #[test]
    fn roundtrips_native_messaging_frames_and_rejects_oversize() {
        let mut buf = Vec::new();
        write_frame(&mut buf, br#"{"type":"ping","ts":42}"#).unwrap();
        let mut cursor = Cursor::new(buf);
        let decoded = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, br#"{"type":"ping","ts":42}"#);
        assert_eq!(read_frame(&mut cursor).unwrap(), None);

        let too_big = ((MAX_FRAME_BYTES as u32) + 1).to_le_bytes();
        let mut bad = Cursor::new(too_big.to_vec());
        assert!(read_frame(&mut bad).is_err());
    }

    #[test]
    fn builds_sanitized_host_info_frames() {
        assert_eq!(
            build_host_info_frame(HostBrowserDetection::Known(
                browser_identity::BrowserId::Vivaldi
            )),
            format!(
                r#"{{"type":"hostInfo","hostVersion":"{HOST_VERSION}","hostBrowserId":"vivaldi"}}"#
            )
        );
        assert_eq!(
            build_host_info_frame(HostBrowserDetection::Unknown),
            format!(
                r#"{{"type":"hostInfo","hostVersion":"{HOST_VERSION}","hostBrowserId":"unknown"}}"#
            )
        );
        assert_eq!(
            build_host_info_frame(HostBrowserDetection::Unavailable),
            format!(r#"{{"type":"hostInfo","hostVersion":"{HOST_VERSION}"}}"#)
        );
    }

    #[test]
    fn authenticates_and_relays_frames_over_loopback_tcp() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let auth = read_frame(&mut conn).unwrap().unwrap();
            assert_eq!(auth, br#"{"type":"auth","token":"secret-tok"}"#);
            let req = read_frame(&mut conn).unwrap().unwrap();
            assert_eq!(req, br#"{"type":"hello"}"#);
            write_frame(&mut conn, br#"{"type":"welcome"}"#).unwrap();
        });

        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write_frame(&mut client, br#"{"type":"auth","token":"secret-tok"}"#).unwrap();
        write_frame(&mut client, br#"{"type":"hello"}"#).unwrap();
        let reply = read_frame(&mut client).unwrap().unwrap();
        assert_eq!(reply, br#"{"type":"welcome"}"#);
        server.join().unwrap();
    }
}
