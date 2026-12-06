// 验证 Kettu 桌面端主动关闭 IPC socket 时，kettu-browser-host 不会阻塞在空闲 stdin 上，
// 而是立即发送 host_offline 帧并主动退出进程。

use std::fs;
use std::io::Read;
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
        // 鉴权完成后立即关闭连接，模拟 Kettu 桌面端退出或更新重启。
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
        let (conn, _) = listener.accept().expect("accept unix bridge");
        // 接受连接后立即断开，模拟 Kettu 桌面端退出。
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
