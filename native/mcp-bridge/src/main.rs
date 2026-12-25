// Carries a stdio MCP client to a server Kettu runs: one HTTP upgrade on Kettu's loopback
// service, then the client's lines both ways, unchanged. `agents` runs the app's own command line
// instead, on the app's Node.js. Standard library only.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::thread;
use std::time::{Duration, Instant};

const URL_ENV: &str = "KETTU_MCP_URL";
const TOKEN_ENV: &str = "KETTU_MCP_TOKEN";
/// Set in the processes of Kettu's own sessions, so an entry Kettu wrote into an agent's file is
/// not run a second time beside the copy the session was handed.
const SESSION_ENV: &str = "KETTU_MCP_SESSION";
/// What Kettu writes into its data folder each time it starts, for the entries in agents' files.
const CONNECT_FILE: &str = "mcp-bridge.txt";
const CONNECT_HEADER: &str = "kettu-mcp-bridge 1";
const CONNECT_LIMIT: u64 = 4 * 1024;
const NOT_RUNNING: &str = "Kettu is not running. Open Kettu, then reconnect this server.";
const UPGRADE: &str = "kettu-mcp";
const NOTE_HEADER: &str = "kettu-note";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const HEAD_LIMIT: usize = 16 * 1024;
const BODY_LIMIT: usize = 4 * 1024;

const USAGE: &str =
    "Usage: kettu-mcp-bridge mcp connect <server> [--agent <agent>] [--data <folder>]
       kettu-mcp-bridge agents <subcommand> [options]

Connects an MCP client that speaks stdio to a server Kettu runs. Kettu writes this command into
the client's configuration. Its own sessions start it with KETTU_MCP_URL and KETTU_MCP_TOKEN; a
terminal connects to the Kettu that runs, the desktop app before the daemon.

Options of `mcp connect`:
  --agent <agent>   The agent that connects, as Kettu names it
  --data <folder>   Use only the Kettu that keeps its data in this folder
  -h, --help        Show this help

`agents` starts and follows agent sessions from a terminal, once Command line is on in Kettu; see
`agents --help`.";

struct Args {
    server: String,
    agent: Option<String>,
    data: Option<PathBuf>,
}

fn parse(args: &[String]) -> Result<Option<Args>, String> {
    match args.first().map(String::as_str) {
        Some("-h") | Some("--help") => return Ok(None),
        Some("mcp") => {}
        _ => return Err("expected `mcp connect <server>`".into()),
    }
    if args.get(1).map(String::as_str) != Some("connect") {
        return Err("expected `mcp connect <server>`".into());
    }
    let mut server = None;
    let mut agent = None;
    let mut data = None;
    let mut rest = args[2..].iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--agent" => agent = Some(rest.next().ok_or("--agent needs a value")?.clone()),
            "--data" => data = Some(PathBuf::from(rest.next().ok_or("--data needs a value")?)),
            "-h" | "--help" => return Ok(None),
            other if other.starts_with('-') => return Err(format!("unknown option {other}")),
            other if server.is_none() => server = Some(other.to_string()),
            other => return Err(format!("unexpected argument {other}")),
        }
    }
    let server = server.ok_or("no server named")?;
    Ok(Some(Args {
        server,
        agent,
        data,
    }))
}

/// Where the desktop app keeps its data by default, as Electron names its folder.
fn default_data() -> Option<PathBuf> {
    let home = env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        return home.map(|home| {
            home.join("Library")
                .join("Application Support")
                .join("Kettu")
        });
    }
    if cfg!(windows) {
        return env::var_os("APPDATA").map(|dir| PathBuf::from(dir).join("Kettu"));
    }
    let config = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .or_else(|| home.map(|home| home.join(".config")))?;
    Some(config.join("Kettu"))
}

/// Names the daemon's data folder in place of the default.
const DAEMON_DATA_ENV: &str = "KETTU_DAEMON_DATA";

/// Trims UTF-8 values and treats empty or whitespace-only overrides as unset.
fn non_empty_env(value: Option<OsString>) -> Option<PathBuf> {
    let value = value?;
    match value.to_str() {
        Some(text) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
        }
        None => (!value.is_empty()).then(|| PathBuf::from(value)),
    }
}

/// Where the daemon keeps its data, by the rules of `dataPath` in src/daemon/paths.ts; it does not
/// run on Windows.
fn daemon_data(
    home: Option<PathBuf>,
    xdg: Option<OsString>,
    named: Option<OsString>,
) -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    if let Some(named) = non_empty_env(named) {
        return Some(named);
    }
    if cfg!(target_os = "macos") {
        return home.map(|home| {
            home.join("Library")
                .join("Application Support")
                .join("Kettu Daemon")
        });
    }
    let share = xdg
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .or_else(|| home.map(|home| home.join(".local").join("share")))?;
    Some(share.join("kettu"))
}

/// The folders to look in, in order: `--data` alone, else `KETTU_DAEMON_DATA` on Unix, else the
/// desktop app's default and then the daemon's, matching `kettu agents`.
fn data_folders_from(
    named: Option<&Path>,
    default: Option<PathBuf>,
    home: Option<PathBuf>,
    xdg: Option<OsString>,
    daemon_env: Option<OsString>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    if let Some(named) = named {
        return vec![named.to_path_buf()];
    }
    if !cfg!(windows) {
        if let Some(dir) = non_empty_env(daemon_env) {
            let resolved = if dir.is_relative() {
                cwd.map_or_else(|| dir.clone(), |base| base.join(&dir))
            } else {
                dir
            };
            return vec![resolved];
        }
    }
    default
        .into_iter()
        .chain(daemon_data(home, xdg, None))
        .collect()
}

fn data_folders(named: Option<&Path>) -> Vec<PathBuf> {
    data_folders_from(
        named,
        default_data(),
        env::var_os("HOME").map(PathBuf::from),
        env::var_os("XDG_DATA_HOME"),
        env::var_os(DAEMON_DATA_ENV),
        env::current_dir().ok().as_deref(),
    )
}

fn not_running(folders: &[PathBuf]) -> String {
    let names: Vec<String> = folders
        .iter()
        .map(|folder| folder.display().to_string())
        .collect();
    let start = if cfg!(windows) {
        "Open Kettu"
    } else {
        "Open Kettu or start the daemon"
    };
    format!(
        "No running Kettu was found in {}. {start}, then reconnect this server.",
        names.join(" or ")
    )
}

/// Where a terminal connects: the URL and key Kettu wrote at its start.
struct Target {
    url: String,
    key: String,
}

/// The connect file's text: a header line, then `url=` and `key=` lines.
fn parse_connect(text: &str) -> Option<Target> {
    let mut lines = text.lines();
    if lines.next()? != CONNECT_HEADER {
        return None;
    }
    let mut url = None;
    let mut key = None;
    for line in lines {
        if let Some(value) = line.strip_prefix("url=") {
            url = Some(value.to_string());
        } else if let Some(value) = line.strip_prefix("key=") {
            key = Some(value.to_string());
        }
    }
    Some(Target {
        url: url?,
        key: key?,
    })
}

/// A file only its owner may read and write; a key others can read is no key.
#[cfg(unix)]
fn private_file(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn private_file(_meta: &fs::Metadata) -> bool {
    true
}

/// The connect file, or none when Kettu has not started since it was installed.
fn read_connect(folder: &Path) -> Result<Option<Target>, String> {
    let file = folder.join(CONNECT_FILE);
    let meta = match fs::symlink_metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("cannot read {}: {error}", file.display())),
    };
    if !meta.is_file() || meta.len() > CONNECT_LIMIT {
        return Err(format!("{} is not Kettu's file", file.display()));
    }
    if !private_file(&meta) {
        return Err(format!(
            "{} can be read by others, so it is not used",
            file.display()
        ));
    }
    let text = fs::read_to_string(&file)
        .map_err(|error| format!("cannot read {}: {error}", file.display()))?;
    parse_connect(&text)
        .map(Some)
        .ok_or_else(|| format!("{} is not Kettu's file", file.display()))
}

/// The port of a loopback `http://` URL; the token never goes anywhere else.
fn loopback_port(url: &str) -> Result<u16, String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or("Kettu's URL must be an http:// URL")?;
    let authority = rest.split('/').next().unwrap_or("");
    let (host, port) = authority
        .rsplit_once(':')
        .ok_or("Kettu's URL has no port")?;
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return Err("Kettu's URL must be on this computer".into());
    }
    port.parse::<u16>()
        .map_err(|_| "Kettu's URL has no valid port".to_string())
}

/// Percent-encoding of everything but the unreserved characters, for a path or a header.
fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// What `encode` made, read back; on one line, whatever it holds.
fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let hex = (bytes[at] == b'%')
            .then(|| bytes.get(at + 1..at + 3))
            .flatten()
            .and_then(|pair| std::str::from_utf8(pair).ok())
            .and_then(|pair| u8::from_str_radix(pair, 16).ok());
        out.push(hex.unwrap_or(bytes[at]));
        at += if hex.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// A header value without anything that could end the header.
fn header_safe(text: &str) -> bool {
    !text
        .bytes()
        .any(|byte| byte == b'\r' || byte == b'\n' || byte == 0)
}

fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    )
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "timed out during handshake"))
}

/// Clamps non-zero remaining time to 1 ms so SO_RCVTIMEO/SO_SNDTIMEO never rounds down to 0
/// (infinite timeout).
fn socket_timeout(left: Duration) -> Duration {
    left.max(Duration::from_millis(1))
}

fn write_all_deadline(
    stream: &mut TcpStream,
    mut data: &[u8],
    deadline: Instant,
) -> io::Result<()> {
    while !data.is_empty() {
        let left = remaining(deadline)?;
        stream.set_write_timeout(Some(socket_timeout(left)))?;
        match stream.write(data) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "Kettu closed the connection",
                ));
            }
            Ok(written) => data = &data[written..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if is_timeout(&error) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out during handshake",
                ));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Reads the answer's head a byte at a time, so nothing after it is taken from the stream.
fn read_head(stream: &mut TcpStream, deadline: Instant) -> io::Result<String> {
    let mut head = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= HEAD_LIMIT {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the answer's head is too long",
            ));
        }
        let left = remaining(deadline)?;
        stream.set_read_timeout(Some(socket_timeout(left)))?;
        match stream.read(&mut byte) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Kettu closed the connection",
                ));
            }
            Ok(_) => head.push(byte[0]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if is_timeout(&error) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out during handshake",
                ));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

fn header_of<'a>(head: &'a str, wanted: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case(wanted)
            .then(|| value.trim())
    })
}

/// The refusal's text, which Kettu keeps to one short line.
fn read_reason(stream: &mut TcpStream, head: &str, deadline: Instant) -> String {
    let length = header_of(head, "content-length")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0usize)
        .min(BODY_LIMIT);
    let mut body = Vec::with_capacity(length);
    let mut chunk = [0u8; 512];
    while body.len() < length {
        let Ok(left) = remaining(deadline) else {
            break;
        };
        if stream.set_read_timeout(Some(socket_timeout(left))).is_err() {
            break;
        }
        let want = (length - body.len()).min(chunk.len());
        match stream.read(&mut chunk[..want]) {
            Ok(0) => break,
            Ok(read) => body.extend_from_slice(&chunk[..read]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&body).trim().to_string()
}

fn status_of(head: &str) -> Option<u16> {
    head.split_whitespace().nth(1)?.parse().ok()
}

/// An open connection to Kettu, and what the request on it needs.
struct Dialed {
    stream: TcpStream,
    port: u16,
    token: String,
}

/// Connects to the target, or gives none when nothing listens there.
fn dial(Target { url, key: token }: Target) -> Result<Option<Dialed>, String> {
    let port = loopback_port(&url)?;
    if !header_safe(&token) || token.is_empty() {
        return Err("Kettu's key is not a token".into());
    }
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
        Ok(stream) => Ok(Some(Dialed {
            stream,
            port,
            token,
        })),
        Err(error) => match error.kind() {
            io::ErrorKind::ConnectionRefused | io::ErrorKind::TimedOut => Ok(None),
            _ => Err(format!("cannot reach Kettu: {error}")),
        },
    }
}

enum HandshakeError {
    /// Transport failure (timeout, closed connection, invalid head): a folder search can fall back
    /// to the next candidate.
    Transport(String),
    /// The peer answered with a non-101 HTTP status.
    Refused(String),
}

impl HandshakeError {
    fn into_message(self) -> String {
        match self {
            Self::Transport(message) | Self::Refused(message) => message,
        }
    }
}

fn handshake(
    dialed: Dialed,
    args: &Args,
    terminal: bool,
    timeout: Duration,
) -> Result<TcpStream, HandshakeError> {
    let Dialed {
        mut stream,
        port,
        token,
    } = dialed;
    let _ = stream.set_nodelay(true);
    let cwd = env::current_dir()
        .map(|dir| dir.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut request = format!(
        "GET /bridge/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: Upgrade\r\n\
         Upgrade: {UPGRADE}\r\nAuthorization: Bearer {token}\r\nKettu-Cwd: {}\r\n",
        encode(&args.server),
        encode(&cwd),
    );
    if let Some(agent) = &args.agent {
        request.push_str(&format!("Kettu-Agent: {}\r\n", encode(agent)));
    }
    if terminal && env::var_os(SESSION_ENV).is_some() {
        request.push_str("Kettu-Session: 1\r\n");
    }
    request.push_str("\r\n");
    let deadline = Instant::now() + timeout;
    write_all_deadline(&mut stream, request.as_bytes(), deadline)
        .map_err(|error| HandshakeError::Transport(format!("cannot reach Kettu: {error}")))?;
    let head = read_head(&mut stream, deadline)
        .map_err(|error| HandshakeError::Transport(format!("cannot reach Kettu: {error}")))?;
    match status_of(&head) {
        Some(101) => {
            stream
                .set_read_timeout(None)
                .and_then(|()| stream.set_write_timeout(None))
                .map_err(|error| {
                    HandshakeError::Transport(format!("cannot reach Kettu: {error}"))
                })?;
            // Connected, to a server without tools: Kettu says why.
            if let Some(note) = header_of(&head, NOTE_HEADER) {
                eprintln!("kettu-mcp-bridge: {}", decode(note));
            }
            Ok(stream)
        }
        status => {
            let reason = read_reason(&mut stream, &head, deadline);
            let reason = if reason.is_empty() {
                format!(
                    "status {}",
                    status.map(|s| s.to_string()).unwrap_or_default()
                )
            } else {
                reason
            };
            Err(HandshakeError::Refused(format!(
                "Kettu refused the connection to {:?}: {reason}",
                args.server
            )))
        }
    }
}

/// Connects to the first folder's Kettu that completes the upgrade handshake. A file that cannot
/// be used, or a peer that stops answering during the handshake, does not hide a Kettu that runs
/// from another folder, and is what the user hears of when there is none.
fn dial_folders(folders: &[PathBuf], args: &Args, timeout: Duration) -> Result<TcpStream, String> {
    if folders.is_empty() {
        return Err("cannot tell where Kettu keeps its data; pass --data".into());
    }
    let mut problem = None;
    for folder in folders {
        let dialed = match read_connect(folder).and_then(|target| target.map_or(Ok(None), dial)) {
            Ok(Some(dialed)) => dialed,
            Ok(None) => continue,
            Err(error) => {
                problem = problem.or(Some(error));
                continue;
            }
        };
        match handshake(dialed, args, true, timeout) {
            Ok(stream) => return Ok(stream),
            Err(HandshakeError::Transport(error)) => problem = problem.or(Some(error)),
            Err(HandshakeError::Refused(error)) => return Err(error),
        }
    }
    Err(problem.unwrap_or_else(|| not_running(folders)))
}

fn connect_target(
    url: String,
    key: String,
    args: &Args,
    timeout: Duration,
) -> Result<TcpStream, String> {
    let dialed = dial(Target { url, key })?.ok_or(NOT_RUNNING)?;
    handshake(dialed, args, false, timeout).map_err(HandshakeError::into_message)
}

fn connect_with_timeout(args: &Args, timeout: Duration) -> Result<TcpStream, String> {
    match (env::var(URL_ENV), env::var(TOKEN_ENV)) {
        (Ok(url), Ok(key)) => connect_target(url, key, args, timeout),
        (Ok(_), Err(_)) => Err(format!(
            "{TOKEN_ENV} is not set; Kettu starts this command with it"
        )),
        (Err(_), Ok(_)) => Err(format!(
            "{URL_ENV} is not set; Kettu starts this command with it"
        )),
        (Err(_), Err(_)) => dial_folders(&data_folders(args.data.as_deref()), args, timeout),
    }
}

fn connect(args: &Args) -> Result<TcpStream, String> {
    connect_with_timeout(args, HANDSHAKE_TIMEOUT)
}

/// Copies from `from` to `to`, flushing each read so a line is never held back.
fn pump(mut from: impl Read, mut to: impl Write) -> io::Result<()> {
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = match from.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        to.write_all(&buffer[..read])?;
        to.flush()?;
    }
}

/// Electron's binary that runs the app's scripts as Node.js, and the script of `kettu agents`.
struct AgentsCli {
    runtime: PathBuf,
    script: PathBuf,
}

/// The app this helper ships in, or the checkout it was built in: `folder` is the helper's own.
fn find_agents_cli(folder: &Path) -> Option<AgentsCli> {
    let resources = folder.parent()?;
    let archive = resources.join("app.asar");
    if archive.is_file() {
        let app = resources.parent()?;
        let names: &[&str] = if cfg!(target_os = "macos") {
            // The helper app first: the main binary would show in the Dock.
            &[
                "Frameworks/Kettu Helper.app/Contents/MacOS/Kettu Helper",
                "MacOS/Kettu",
            ]
        } else if cfg!(windows) {
            &["Kettu.exe"]
        } else {
            &["kettu"]
        };
        return Some(AgentsCli {
            runtime: names
                .iter()
                .map(|name| app.join(name))
                .find(|file| file.is_file())?,
            script: archive.join("out").join("main").join("agents-cli.js"),
        });
    }
    let script = resources.join("main").join("agents-cli.js");
    let electron = resources.parent()?.join("node_modules").join("electron");
    let binary = fs::read_to_string(electron.join("path.txt")).ok()?;
    let runtime = electron.join("dist").join(binary.trim());
    (script.is_file() && runtime.is_file()).then_some(AgentsCli { runtime, script })
}

/// The folder this program is in, through a link a user may have made to it.
fn own_folder() -> Option<PathBuf> {
    let file = env::current_exe().ok()?;
    // Windows answers with a `\\?\` path, which Electron does not open archives by.
    let file = if cfg!(windows) {
        file
    } else {
        fs::canonicalize(file).ok()?
    };
    file.parent().map(Path::to_path_buf)
}

#[cfg(unix)]
fn run(mut command: Command) -> io::Result<ExitCode> {
    use std::os::unix::process::CommandExt;
    Err(command.exec())
}

/// Electron is no console program on Windows, so its output comes through pipes, and a console it
/// could not read is no input.
#[cfg(not(unix))]
fn run(mut command: Command) -> io::Result<ExitCode> {
    use std::io::IsTerminal;
    use std::process::Stdio;
    if io::stdin().is_terminal() {
        command.stdin(Stdio::null());
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let errors = child.stderr.take();
    let relay = thread::spawn(move || errors.map(|from| pump(from, io::stderr())));
    if let Some(output) = child.stdout.take() {
        let _ = pump(output, io::stdout().lock());
    }
    let _ = relay.join();
    let code = child.wait()?.code().unwrap_or(1);
    Ok(ExitCode::from(u8::try_from(code).unwrap_or(1)))
}

/// `kettu agents` as the app ships it, with the user's arguments unchanged.
fn agents(args: impl Iterator<Item = OsString>) -> ExitCode {
    let Some(cli) = own_folder().and_then(|folder| find_agents_cli(&folder)) else {
        eprintln!(
            "kettu agents: this program is not inside the Kettu app; copy the command again from Kettu."
        );
        return ExitCode::from(1);
    };
    let mut command = Command::new(cli.runtime);
    command
        .arg(cli.script)
        .args(args)
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env_remove("NODE_OPTIONS");
    match run(command) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("kettu agents: cannot start: {error}");
            ExitCode::from(1)
        }
    }
}

fn main() -> ExitCode {
    // Before the arguments are read as text: a path among them may not be Unicode.
    if env::args_os().nth(1).is_some_and(|arg| arg == "agents") {
        return agents(env::args_os().skip(1));
    }
    let args: Vec<String> = env::args().skip(1).collect();
    let args = match parse(&args) {
        Ok(Some(args)) => args,
        Ok(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(message) => {
            eprintln!("kettu-mcp-bridge: {message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let stream = match connect(&args) {
        Ok(stream) => stream,
        Err(message) => {
            eprintln!("kettu-mcp-bridge: {message}");
            return ExitCode::from(1);
        }
    };
    let upstream = match stream.try_clone() {
        Ok(clone) => clone,
        Err(error) => {
            eprintln!("kettu-mcp-bridge: {error}");
            return ExitCode::from(1);
        }
    };
    // The client's lines to Kettu; when the client closes stdin, Kettu hears the end.
    thread::spawn(move || {
        let _ = pump(io::stdin().lock(), &upstream);
        let _ = upstream.shutdown(Shutdown::Write);
    });
    // Kettu's lines to the client; the bridge ends when Kettu closes the connection.
    match pump(&stream, io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("kettu-mcp-bridge: the connection to Kettu ended: {error}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn reads_the_command_kettu_writes() {
        let args = parse(&strings(&["mcp", "connect", "github", "--agent", "codex"])).unwrap();
        let args = args.unwrap();
        assert_eq!(args.server, "github");
        assert_eq!(args.agent.as_deref(), Some("codex"));
        assert!(args.data.is_none());
        let args = parse(&strings(&["mcp", "connect", "a", "--data", "/tmp/k"]))
            .unwrap()
            .unwrap();
        assert_eq!(args.data.as_deref(), Some(Path::new("/tmp/k")));
        assert!(parse(&strings(&["mcp", "connect", "a", "--data"])).is_err());
        assert!(parse(&strings(&["mcp", "list"])).is_err());
        assert!(parse(&strings(&["mcp", "connect"])).is_err());
        assert!(parse(&strings(&["mcp", "connect", "a", "b"])).is_err());
    }

    #[test]
    fn connects_only_to_this_computer() {
        assert_eq!(loopback_port("http://127.0.0.1:4100").unwrap(), 4100);
        assert_eq!(loopback_port("http://localhost:4100/").unwrap(), 4100);
        assert!(loopback_port("http://example.com:4100").is_err());
        assert!(loopback_port("https://127.0.0.1:4100").is_err());
        assert!(loopback_port("http://127.0.0.1.example.com:80").is_err());
    }

    #[test]
    fn reads_the_connect_file() {
        let target = parse_connect("kettu-mcp-bridge 1\nurl=http://127.0.0.1:4100\nkey=abc\n");
        let target = target.unwrap();
        assert_eq!(target.url, "http://127.0.0.1:4100");
        assert_eq!(target.key, "abc");
        assert!(parse_connect("url=http://127.0.0.1:4100\nkey=abc\n").is_none());
        assert!(parse_connect("kettu-mcp-bridge 1\nurl=http://127.0.0.1:4100\n").is_none());
    }

    fn folder(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("kettu-bridge-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Writes a folder's connect file as Kettu does.
    fn write_connect(dir: &Path, port: u16, key: &str) {
        let file = dir.join(CONNECT_FILE);
        let text = format!("{CONNECT_HEADER}\nurl=http://127.0.0.1:{port}\nkey={key}\n");
        fs::write(&file, text).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        }
    }

    fn sample_args(server: &str) -> Args {
        Args {
            server: server.into(),
            agent: None,
            data: None,
        }
    }

    fn read_request_head(stream: &mut TcpStream) -> String {
        let mut buf = Vec::with_capacity(512);
        let mut byte = [0u8; 1];
        while !buf.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).unwrap_or(0) == 0 {
                break;
            }
            buf.push(byte[0]);
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn spawn_upgrade_server(
        count: usize,
    ) -> (
        u16,
        std::sync::mpsc::Receiver<String>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = thread::spawn(move || {
            for _ in 0..count {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request_head(&mut stream);
                let _ = tx.send(req);
                let _ = stream.write_all(
                    b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: kettu-mcp\r\nConnection: Upgrade\r\n\r\n",
                );
            }
        });
        (port, rx, handle)
    }

    fn bearer_of(req: &str) -> Option<String> {
        header_of(req, "authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .map(ToString::to_string)
    }

    #[test]
    fn finds_the_kettu_that_runs() {
        let (app, daemon) = (folder("app-data"), folder("daemon-data"));
        let both = [app.clone(), daemon.clone()];
        let args = sample_args("github");

        // Neither runs: the error names both folders.
        let error = dial_folders(&both, &args, HANDSHAKE_TIMEOUT).unwrap_err();
        for part in [
            app.to_str().unwrap(),
            daemon.to_str().unwrap(),
            "Open Kettu",
        ] {
            assert!(error.contains(part), "{error}");
        }

        // The daemon alone, without the app's file and with one of an app that has quit.
        let (port, seen, server) = spawn_upgrade_server(4);
        write_connect(&daemon, port, "daemon");
        let _ = dial_folders(&both, &args, HANDSHAKE_TIMEOUT).unwrap();
        assert_eq!(bearer_of(&seen.recv().unwrap()).as_deref(), Some("daemon"));
        let quit = TcpListener::bind("127.0.0.1:0").unwrap();
        write_connect(&app, quit.local_addr().unwrap().port(), "app");
        drop(quit);
        let _ = dial_folders(&both, &args, HANDSHAKE_TIMEOUT).unwrap();
        assert_eq!(bearer_of(&seen.recv().unwrap()).as_deref(), Some("daemon"));

        // Both run: the app wins. A folder the user names is the only one looked in.
        write_connect(&app, port, "app");
        let _ = dial_folders(&both, &args, HANDSHAKE_TIMEOUT).unwrap();
        assert_eq!(bearer_of(&seen.recv().unwrap()).as_deref(), Some("app"));
        assert_eq!(data_folders(Some(&daemon)), vec![daemon.clone()]);

        // A file that cannot be used is passed over, and told when nothing else runs.
        fs::write(app.join(CONNECT_FILE), "x").unwrap();
        let _ = dial_folders(&both, &args, HANDSHAKE_TIMEOUT).unwrap();
        assert_eq!(bearer_of(&seen.recv().unwrap()).as_deref(), Some("daemon"));
        server.join().unwrap();

        fs::remove_file(daemon.join(CONNECT_FILE)).unwrap();
        assert!(
            dial_folders(&both, &args, HANDSHAKE_TIMEOUT)
                .unwrap_err()
                .contains("is not Kettu's file")
        );
        fs::remove_dir_all(app).unwrap();
        fs::remove_dir_all(daemon).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn knows_the_daemons_folder() {
        let at = |xdg: Option<&str>, named: Option<&str>| {
            daemon_data(
                Some("/home/lin".into()),
                xdg.map(Into::into),
                named.map(Into::into),
            )
            .unwrap()
        };
        assert_eq!(at(Some("/x"), Some("/named")), Path::new("/named"));
        if cfg!(target_os = "macos") {
            let folder = "/home/lin/Library/Application Support/Kettu Daemon";
            assert_eq!(at(None, None), Path::new(folder));
        } else {
            assert_eq!(at(None, None), Path::new("/home/lin/.local/share/kettu"));
            assert_eq!(at(Some("/x"), None), Path::new("/x/kettu"));
            assert_eq!(
                at(Some("x"), None),
                Path::new("/home/lin/.local/share/kettu")
            );
        }
    }

    #[test]
    fn lists_the_data_option() {
        assert!(USAGE.contains("\n  --data <folder>"));
    }

    #[cfg(unix)]
    #[test]
    fn uses_the_file_only_when_others_cannot_read_it() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = folder("modes");
        let file = dir.join(CONNECT_FILE);
        fs::write(
            &file,
            "kettu-mcp-bridge 1\nurl=http://127.0.0.1:4100\nkey=abc\n",
        )
        .unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_connect(&dir).is_err());
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(read_connect(&dir).unwrap().unwrap().key, "abc");
        let other = folder("link");
        symlink(&file, other.join(CONNECT_FILE)).unwrap();
        assert!(read_connect(&other).is_err());
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(other).unwrap();
    }

    #[test]
    fn finds_the_command_line_in_the_app_only() {
        let app = folder("app").join("Kettu \u{5e94}\u{7528}");
        let resources = app.join("resources");
        let helpers = resources.join("helpers");
        fs::create_dir_all(&helpers).unwrap();
        assert!(find_agents_cli(&helpers).is_none());
        fs::write(resources.join("app.asar"), "").unwrap();
        assert!(find_agents_cli(&helpers).is_none());
        let runtime = app.join(if cfg!(target_os = "macos") {
            "MacOS/Kettu"
        } else if cfg!(windows) {
            "Kettu.exe"
        } else {
            "kettu"
        });
        fs::create_dir_all(runtime.parent().unwrap()).unwrap();
        fs::write(&runtime, "").unwrap();
        let cli = find_agents_cli(&helpers).unwrap();
        assert_eq!(cli.runtime, runtime);
        assert!(cli.script.starts_with(resources.join("app.asar")));
        fs::remove_dir_all(app.parent().unwrap()).unwrap();
    }

    #[test]
    fn reads_why_a_server_has_no_tools() {
        let head = "HTTP/1.1 101 Switching Protocols\r\nKettu-Note: No%20%22a%22%2C%20%E4%BD%A0%1b%0a!%4\r\n\r\n";
        let note = header_of(head, NOTE_HEADER).unwrap();
        assert_eq!(decode(note), "No \"a\", \u{4f60}  !%4");
        assert!(header_of("HTTP/1.1 101 Switching Protocols\r\n\r\n", NOTE_HEADER).is_none());
    }

    #[test]
    fn encodes_what_could_break_the_request() {
        assert_eq!(encode("my server/../x"), "my%20server%2F..%2Fx");
        assert_eq!(encode("/Users/a b"), "%2FUsers%2Fa%20b");
        assert!(!header_safe("a\r\nX-Evil: 1"));
    }

    #[cfg(unix)]
    #[test]
    fn honors_daemon_data_env_with_data_flag_taking_precedence() {
        let desktop = Some(PathBuf::from(
            "/Users/lin/Library/Application Support/Kettu",
        ));
        let home = Some(PathBuf::from("/Users/lin"));
        let cwd = Path::new("/tmp/work");

        // Explicit --data always wins over KETTU_DAEMON_DATA.
        assert_eq!(
            data_folders_from(
                Some(Path::new("/tmp/from flag")),
                desktop.clone(),
                home.clone(),
                None,
                Some(OsString::from("/tmp/from env")),
                Some(cwd),
            ),
            vec![PathBuf::from("/tmp/from flag")],
        );

        // Explicit KETTU_DAEMON_DATA targets only that folder (does not fall through to desktop).
        let from_env = data_folders_from(
            None,
            desktop.clone(),
            home.clone(),
            None,
            Some(OsString::from("/tmp/k0840/data dir")),
            Some(cwd),
        );
        assert_eq!(from_env, vec![PathBuf::from("/tmp/k0840/data dir")]);
        let msg = not_running(&from_env);
        assert!(msg.contains("/tmp/k0840/data dir"), "{msg}");
        assert!(!msg.contains("Application Support/Kettu"), "{msg}");

        // Relative KETTU_DAEMON_DATA resolves against cwd.
        assert_eq!(
            data_folders_from(
                None,
                desktop.clone(),
                home.clone(),
                None,
                Some(OsString::from("relative dir")),
                Some(cwd),
            ),
            vec![PathBuf::from("/tmp/work/relative dir")],
        );

        // Whitespace-only KETTU_DAEMON_DATA is ignored, falling back to desktop + default daemon.
        let fallback = data_folders_from(
            None,
            desktop.clone(),
            home.clone(),
            None,
            Some(OsString::from("   ")),
            Some(cwd),
        );
        assert_eq!(fallback.len(), 2);
        assert_eq!(fallback[0], desktop.unwrap());

        // Real loopback dial with spaces in KETTU_DAEMON_DATA ignores a running desktop app.
        let desktop_dir = folder("env-desktop");
        let daemon_dir = folder("env daemon dir");
        let desktop_srv = TcpListener::bind("127.0.0.1:0").unwrap();
        let (daemon_port, seen, daemon_srv) = spawn_upgrade_server(1);
        write_connect(
            &desktop_dir,
            desktop_srv.local_addr().unwrap().port(),
            "desktop-key",
        );
        write_connect(&daemon_dir, daemon_port, "daemon-key");
        let folders = data_folders_from(
            None,
            Some(desktop_dir.clone()),
            home,
            None,
            Some(daemon_dir.as_os_str().to_os_string()),
            Some(cwd),
        );
        let _ = dial_folders(&folders, &sample_args("github"), HANDSHAKE_TIMEOUT).unwrap();
        assert_eq!(
            bearer_of(&seen.recv().unwrap()).as_deref(),
            Some("daemon-key")
        );
        daemon_srv.join().unwrap();
        fs::remove_dir_all(desktop_dir).unwrap();
        fs::remove_dir_all(daemon_dir).unwrap();
    }

    #[test]
    fn handshake_timeout_defaults_to_five_seconds() {
        assert_eq!(HANDSHAKE_TIMEOUT, Duration::from_secs(5));
    }

    #[test]
    fn times_out_when_peer_accepts_and_stays_silent() {
        use std::sync::mpsc;

        let silent = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = silent.local_addr().unwrap().port();
        let dir = folder("silent-peer");
        write_connect(&dir, port, "silent-key");

        let (hold_tx, hold_rx) = mpsc::channel();
        let accept_thread = thread::spawn(move || {
            let mut held = Vec::new();
            for _ in 0..2 {
                let (conn, _) = silent.accept().unwrap();
                held.push(conn);
            }
            let _ = hold_rx.recv();
            drop(held);
        });

        let args = sample_args("kettu");
        let started = Instant::now();
        let folder_err =
            dial_folders(&[dir.clone()], &args, Duration::from_millis(150)).unwrap_err();
        let folder_elapsed = started.elapsed();

        let env_started = Instant::now();
        let env_err = connect_target(
            format!("http://127.0.0.1:{port}"),
            "session-key".into(),
            &args,
            Duration::from_millis(150),
        )
        .unwrap_err();
        let env_elapsed = env_started.elapsed();

        let _ = hold_tx.send(());
        accept_thread.join().unwrap();
        fs::remove_dir_all(dir).unwrap();

        for (err, elapsed) in [(folder_err, folder_elapsed), (env_err, env_elapsed)] {
            assert!(err.contains("timed out"), "{err}");
            assert!(elapsed >= Duration::from_millis(120), "{elapsed:?}");
            assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
        }
    }

    #[test]
    fn cuts_off_slowly_trickled_response_headers_at_total_deadline() {
        use std::sync::mpsc;

        let trickle = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = trickle.local_addr().unwrap().port();
        let (stop_tx, stop_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut conn, _) = trickle.accept().unwrap();
            let _ = read_request_head(&mut conn);
            // Send 1 byte every 25ms (well below the 150ms total deadline per read) without
            // finishing \r\n\r\n, so only a total deadline cuts it off.
            for byte in b"HTTP/1.1 101 Switching Protocols\r\nX-Slow: aaaaaaaaaaaaaaaaaa" {
                if stop_rx.try_recv().is_ok() || conn.write_all(&[*byte]).is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
        });

        let started = Instant::now();
        let err = connect_target(
            format!("http://127.0.0.1:{port}"),
            "session-tok".into(),
            &sample_args("kettu"),
            Duration::from_millis(150),
        )
        .unwrap_err();
        let elapsed = started.elapsed();

        let _ = stop_tx.send(());
        server.join().unwrap();

        assert!(err.contains("timed out"), "{err}");
        assert!(elapsed >= Duration::from_millis(120), "{elapsed:?}");
        assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
    }

    #[test]
    fn bounds_non_101_reason_body_by_same_handshake_deadline() {
        use std::sync::mpsc;

        let slow_refusal = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = slow_refusal.local_addr().unwrap().port();
        let (hold_tx, hold_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut conn, _) = slow_refusal.accept().unwrap();
            let _ = read_request_head(&mut conn);
            // Claims 100-byte reason body, sends only a partial prefix and stalls.
            let _ = conn.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\n");
            let _ = conn.write_all(b"partial");
            let _ = hold_rx.recv();
        });

        let started = Instant::now();
        let err = connect_target(
            format!("http://127.0.0.1:{port}"),
            "session-tok".into(),
            &sample_args("kettu"),
            Duration::from_millis(150),
        )
        .unwrap_err();
        let elapsed = started.elapsed();

        let _ = hold_tx.send(());
        server.join().unwrap();

        assert!(err.contains("Kettu refused"), "{err}");
        assert!(err.contains("partial"), "{err}");
        assert!(elapsed >= Duration::from_millis(120), "{elapsed:?}");
        assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
    }

    #[test]
    fn falls_back_to_daemon_folder_after_desktop_handshake_timeout() {
        use std::sync::mpsc;

        let app = folder("fallback-app");
        let daemon = folder("fallback-daemon");

        let silent = TcpListener::bind("127.0.0.1:0").unwrap();
        let silent_port = silent.local_addr().unwrap().port();
        let (hold_tx, hold_rx) = mpsc::channel();
        let silent_thread = thread::spawn(move || {
            let (conn, _) = silent.accept().unwrap();
            let _ = hold_rx.recv();
            drop(conn);
        });

        let (daemon_port, seen, daemon_thread) = spawn_upgrade_server(1);
        write_connect(&app, silent_port, "app-key");
        write_connect(&daemon, daemon_port, "daemon-key");

        let _stream = dial_folders(
            &[app.clone(), daemon.clone()],
            &sample_args("github"),
            Duration::from_millis(150),
        )
        .unwrap();
        assert_eq!(
            bearer_of(&seen.recv().unwrap()).as_deref(),
            Some("daemon-key")
        );

        let _ = hold_tx.send(());
        silent_thread.join().unwrap();
        daemon_thread.join().unwrap();
        fs::remove_dir_all(app).unwrap();
        fs::remove_dir_all(daemon).unwrap();
    }

    #[test]
    fn clears_timeouts_after_101_for_long_lived_session_bridge_stream() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let req = read_request_head(&mut conn);
            assert!(req.starts_with("GET /bridge/kettu HTTP/1.1\r\n"), "{req}");
            assert_eq!(bearer_of(&req).as_deref(), Some("session-grant"));
            assert!(header_of(&req, "kettu-agent").is_none(), "{req}");
            assert!(header_of(&req, "kettu-session").is_none(), "{req}");
            conn.write_all(
                b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: kettu-mcp\r\nConnection: Upgrade\r\n\r\n",
            )
            .unwrap();
            // Wait longer than the 100ms handshake timeout before replying on the upgraded stream.
            thread::sleep(Duration::from_millis(220));
            conn.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n")
                .unwrap();
        });

        let mut stream = connect_target(
            format!("http://127.0.0.1:{port}"),
            "session-grant".into(),
            &sample_args("kettu"),
            Duration::from_millis(100),
        )
        .unwrap();
        assert!(stream.read_timeout().unwrap().is_none());
        assert!(stream.write_timeout().unwrap().is_none());

        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        server.join().unwrap();
        assert_eq!(reply, "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n");
    }
}
