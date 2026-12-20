// 验证 Kettu 桌面端主动关闭 IPC socket 时，kettu-browser-host 不会阻塞在空闲 stdin 上，
// 而是立即发送 host_offline 帧并主动退出进程。

use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::UnixListener;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn read_frame<R: Read>(reader: &mut R) -> Option<Vec<u8>> {
    let mut header = [0u8; 4];
    reader.read_exact(&mut header).ok()?;
    let len = u32::from_le_bytes(header) as usize;
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).ok()?;
    Some(payload)
}

fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) {
    let len = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len).expect("write length");
    writer.write_all(payload).expect("write payload");
    writer.flush().expect("flush frame");
}

fn wait_for_exit(child: &mut Child, timeout: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().expect("poll child status") {
            return status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("kettu-browser-host did not exit within {timeout:?} after server closed socket");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn unique_temp_path(name: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!(
        "kettu-browser-host-test-{}-{nanos}-{name}",
        std::process::id()
    ))
}

#[test]
fn exits_and_emits_offline_when_tcp_server_closes_while_stdin_stays_open() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback tcp");
    let port = listener.local_addr().unwrap().port();
    let connect_file = unique_temp_path("connect.txt");
    fs::write(
        &connect_file,
        format!("kettu-browser-host 1\nport={port}\ntoken=test-token\n"),
    )
    .expect("write connect file");
    #[cfg(unix)]
    fs::set_permissions(&connect_file, fs::Permissions::from_mode(0o600)).expect("chmod 600");

    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().expect("accept bridge");
        let auth = read_frame(&mut conn).expect("read auth frame");
        assert_eq!(auth, br#"{"type":"auth","token":"test-token"}"#);
        let host_info = read_frame(&mut conn).expect("read hostInfo frame");
        let host_info_text = String::from_utf8(host_info).expect("utf-8 hostInfo frame");
        assert!(
            host_info_text.contains(r#""type":"hostInfo""#),
            "unexpected hostInfo frame: {host_info_text}"
        );
        // 严禁泄露任何本机路径分隔符或可执行路径。
        assert!(
            !host_info_text.contains('/') && !host_info_text.contains('\\'),
            "hostInfo frame leaked local path: {host_info_text}"
        );
        // 鉴权与宿主标识上报完成后立即关闭连接，模拟 Kettu 桌面端退出或更新重启。
        drop(conn);
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_kettu-browser-host"))
        .env("KETTU_BROWSER_CONNECT_FILE", &connect_file)
        .env_remove("KETTU_BROWSER_SOCKET")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn kettu-browser-host");

    // 刻意保持 stdin 管道打开且不写入任何字节，模拟 Chrome 空闲 Port。
    let _keep_stdin_open = child.stdin.take().expect("take stdin");
    let mut stdout = child.stdout.take().expect("take stdout");

    server.join().expect("server thread");
    let status = wait_for_exit(&mut child, Duration::from_secs(1));
    assert!(status.success(), "expected exit 0, got {status}");

    let frame = read_frame(&mut stdout).expect("expected host_offline frame on stdout");
    let text = String::from_utf8(frame).expect("utf-8 frame");
    assert!(
        text.contains(r#""type":"host_offline""#),
        "unexpected stdout frame: {text}"
    );
    assert!(
        text.contains(r#""initiator":"desktop""#)
            && text.contains(r#""reason":"desktop_ipc_eof""#)
            && text.contains(r#""exitCode":0"#),
        "expected desktop disconnect attribution in host_offline frame: {text}"
    );
    let _ = fs::remove_file(&connect_file);
}

#[cfg(unix)]
#[test]
fn exits_and_emits_offline_when_unix_server_closes_while_stdin_stays_open() {
    // macOS 下 temp_dir 路径较长，直接放入 /tmp 以避免超出 Unix socket 的 SUN_LEN 长度限制。
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        % 1_000_000_000;
    let sock_path =
        std::path::PathBuf::from(format!("/tmp/kbh-{}-{nanos}.sock", std::process::id()));
    let listener = UnixListener::bind(&sock_path).expect("bind unix socket");

    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().expect("accept unix bridge");
        let host_info = read_frame(&mut conn).expect("read unix hostInfo frame");
        let host_info_text = String::from_utf8(host_info).expect("utf-8 unix hostInfo frame");
        assert!(
            host_info_text.contains(r#""type":"hostInfo""#),
            "unexpected unix hostInfo frame: {host_info_text}"
        );
        assert!(
            !host_info_text.contains('/') && !host_info_text.contains('\\'),
            "unix hostInfo frame leaked local path: {host_info_text}"
        );
        // 读取宿主标识帧后立即断开，模拟 Kettu 桌面端退出。
        drop(conn);
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_kettu-browser-host"))
        .env("KETTU_BROWSER_SOCKET", &sock_path)
        .env_remove("KETTU_BROWSER_CONNECT_FILE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn kettu-browser-host");

    let _keep_stdin_open = child.stdin.take().expect("take stdin");
    let mut stdout = child.stdout.take().expect("take stdout");

    server.join().expect("server thread");
    let status = wait_for_exit(&mut child, Duration::from_secs(1));
    assert!(status.success(), "expected exit 0, got {status}");

    let frame = read_frame(&mut stdout).expect("expected host_offline frame on stdout");
    let text = String::from_utf8(frame).expect("utf-8 frame");
    assert!(
        text.contains(r#""type":"host_offline""#),
        "unexpected stdout frame: {text}"
    );
    let _ = fs::remove_file(&sock_path);
}

#[test]
fn sends_host_info_before_relaying_hello_and_welcome_frames() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback tcp");
    let port = listener.local_addr().unwrap().port();
    let connect_file = unique_temp_path("relay-connect.txt");
    fs::write(
        &connect_file,
        format!("kettu-browser-host 1\nport={port}\ntoken=relay-token\n"),
    )
    .expect("write connect file");
    #[cfg(unix)]
    fs::set_permissions(&connect_file, fs::Permissions::from_mode(0o600)).expect("chmod 600");

    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().expect("accept bridge");
        let auth = read_frame(&mut conn).expect("read auth");
        assert_eq!(auth, br#"{"type":"auth","token":"relay-token"}"#);

        let host_info = read_frame(&mut conn).expect("read hostInfo");
        let host_info_text = String::from_utf8(host_info).expect("utf-8 hostInfo");
        assert!(host_info_text.contains(r#""type":"hostInfo""#));
        assert!(!host_info_text.contains('/') && !host_info_text.contains('\\'));

        let hello = read_frame(&mut conn).expect("read hello");
        assert_eq!(hello, br#"{"type":"hello","instanceId":"inst-1"}"#);

        write_frame(&mut conn, br#"{"type":"welcome","appVersion":"0.1.55"}"#);
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_kettu-browser-host"))
        .env("KETTU_BROWSER_CONNECT_FILE", &connect_file)
        .env_remove("KETTU_BROWSER_SOCKET")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn kettu-browser-host");

    let mut stdin = child.stdin.take().expect("take stdin");
    let mut stdout = child.stdout.take().expect("take stdout");

    write_frame(&mut stdin, br#"{"type":"hello","instanceId":"inst-1"}"#);
    let welcome = read_frame(&mut stdout).expect("read welcome");
    assert_eq!(welcome, br#"{"type":"welcome","appVersion":"0.1.55"}"#);

    drop(stdin);
    server.join().expect("server thread");
    let status = wait_for_exit(&mut child, Duration::from_secs(1));
    assert!(status.success(), "expected exit 0, got {status}");
    let _ = fs::remove_file(&connect_file);
}

#[test]
fn notifies_desktop_with_host_closing_and_logs_stderr_when_browser_closes_stdin() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback tcp");
    let port = listener.local_addr().unwrap().port();
    let connect_file = unique_temp_path("browser-eof-connect.txt");
    fs::write(
        &connect_file,
        format!("kettu-browser-host 1\nport={port}\ntoken=eof-token\n"),
    )
    .expect("write connect file");
    #[cfg(unix)]
    fs::set_permissions(&connect_file, fs::Permissions::from_mode(0o600)).expect("chmod 600");

    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().expect("accept bridge");
        let auth = read_frame(&mut conn).expect("read auth");
        assert_eq!(auth, br#"{"type":"auth","token":"eof-token"}"#);

        let host_info = read_frame(&mut conn).expect("read hostInfo");
        let host_info_text = String::from_utf8(host_info).expect("utf-8 hostInfo");
        assert!(host_info_text.contains(r#""type":"hostInfo""#));
        assert!(host_info_text.contains(r#""pid":"#));
        assert!(!host_info_text.contains('/') && !host_info_text.contains('\\'));

        let hello = read_frame(&mut conn).expect("read hello");
        assert_eq!(hello, br#"{"type":"hello","instanceId":"inst-eof"}"#);
        write_frame(&mut conn, br#"{"type":"welcome","appVersion":"0.1.88"}"#);

        // Keep desktop IPC open until the browser closes stdin; expect hostClosing diagnostic frame.
        let closing = read_frame(&mut conn).expect("read hostClosing frame");
        let closing_text = String::from_utf8(closing).expect("utf-8 hostClosing");
        assert!(
            closing_text.contains(r#""type":"hostClosing""#)
                && closing_text.contains(r#""initiator":"browser""#)
                && closing_text.contains(r#""reason":"browser_stdin_eof""#)
                && closing_text.contains(r#""exitCode":0"#),
            "unexpected hostClosing frame: {closing_text}"
        );
        assert!(
            !closing_text.contains('/') && !closing_text.contains('\\'),
            "hostClosing frame leaked local path: {closing_text}"
        );
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_kettu-browser-host"))
        .env("KETTU_BROWSER_CONNECT_FILE", &connect_file)
        .env_remove("KETTU_BROWSER_SOCKET")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn kettu-browser-host");

    let mut stdin = child.stdin.take().expect("take stdin");
    let mut stdout = child.stdout.take().expect("take stdout");
    let mut stderr = child.stderr.take().expect("take stderr");

    write_frame(&mut stdin, br#"{"type":"hello","instanceId":"inst-eof"}"#);
    let welcome = read_frame(&mut stdout).expect("read welcome");
    assert_eq!(welcome, br#"{"type":"welcome","appVersion":"0.1.88"}"#);

    // Simulate Edge/Chrome closing the Native Messaging port when the MV3 SW stops.
    drop(stdin);
    server.join().expect("server thread");
    let status = wait_for_exit(&mut child, Duration::from_secs(1));
    assert!(status.success(), "expected exit 0, got {status}");

    let mut stderr_text = String::new();
    stderr.read_to_string(&mut stderr_text).expect("read stderr");
    assert!(
        stderr_text.contains("initiator=browser")
            && stderr_text.contains("reason=browser_stdin_eof")
            && stderr_text.contains("exit_code=0"),
        "unexpected stderr diagnostic: {stderr_text}"
    );
    assert!(
        !stderr_text.contains('/') && !stderr_text.contains('\\'),
        "stderr leaked local path: {stderr_text}"
    );
    let _ = fs::remove_file(&connect_file);
}
