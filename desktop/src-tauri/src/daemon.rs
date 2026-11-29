use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonEndpoint {
    pub base_url: String,
    pub token: String,
    pub host_label: String,
}

#[derive(Debug, Deserialize)]
struct DiscoveryPayload {
    addr: String,
    token: String,
}

struct ManagedInner {
    local_child: Option<Child>,
    local_endpoint: Option<DaemonEndpoint>,
    ssh_child: Option<Child>,
    active_endpoint: Option<DaemonEndpoint>,
}

pub struct DaemonManager {
    inner: Mutex<ManagedInner>,
}

impl DaemonManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(ManagedInner {
                local_child: None,
                local_endpoint: None,
                ssh_child: None,
                active_endpoint: None,
            }),
        }
    }

    pub fn start_local(&self) -> Result<DaemonEndpoint, String> {
        let bin = resolve_daemon_binary();
        let mut child = Command::new(&bin)
            .args(["--listen", "127.0.0.1:0", "--print-discovery"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| format!("failed to start upi-daemon ({}): {e}", bin.display()))?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "upi-daemon stdout unavailable".to_string())?;
        let mut line = String::new();
        let mut reader = BufReader::new(stdout);
        reader
            .read_line(&mut line)
            .map_err(|e| format!("failed to read upi-daemon discovery JSON: {e}"))?;

        let ep = parse_discovery_line(&line, "Lokal")?;
        let mut guard = self.inner.lock().map_err(|_| "daemon state poisoned")?;
        stop_child(&mut guard.local_child);
        guard.local_child = Some(child);
        guard.local_endpoint = Some(ep.clone());
        guard.active_endpoint = Some(ep.clone());
        Ok(ep)
    }

    pub fn active_endpoint(&self) -> Result<DaemonEndpoint, String> {
        let guard = self.inner.lock().map_err(|_| "daemon state poisoned")?;
        guard
            .active_endpoint
            .clone()
            .ok_or_else(|| "upi-daemon is not running".to_string())
    }

    pub fn connect_local(&self) -> Result<DaemonEndpoint, String> {
        let mut guard = self.inner.lock().map_err(|_| "daemon state poisoned")?;
        stop_child(&mut guard.ssh_child);
        let ep = guard
            .local_endpoint
            .clone()
            .ok_or_else(|| "local upi-daemon is not running".to_string())?;
        guard.active_endpoint = Some(ep.clone());
        Ok(ep)
    }

    /// Bootstraps upi-daemon on an SSH host from ~/.ssh/config and opens a local loopback tunnel.
    pub fn connect_ssh(&self, alias: &str) -> Result<DaemonEndpoint, String> {
        validate_ssh_alias(alias)?;

        let remote_out = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                alias,
                remote_bootstrap_script(),
            ])
            .output()
            .map_err(|e| format!("ssh bootstrap failed: {e}"))?;

        if !remote_out.status.success() {
            let err_text = String::from_utf8_lossy(&remote_out.stderr);
            return Err(format!(
                "remote bootstrap on {alias} failed: {}",
                err_text.trim()
            ));
        }

        let stdout = String::from_utf8_lossy(&remote_out.stdout);
        let last_line = stdout
            .lines()
            .rev()
            .find(|l| l.trim_start().starts_with('{'))
            .ok_or_else(|| "remote upi-daemon did not return discovery JSON".to_string())?;
        let remote: DiscoveryPayload = serde_json::from_str(last_line)
            .map_err(|e| format!("invalid remote discovery JSON: {e}"))?;
        if remote.addr.trim().is_empty() || remote.token.trim().is_empty() {
            return Err("remote discovery payload missing addr or token".to_string());
        }

        let local_port = reserve_loopback_port()?;
        let forward_spec = format!("127.0.0.1:{local_port}:{}", remote.addr.trim());
        let mut tunnel = Command::new("ssh")
            .args([
                "-N",
                "-o",
                "BatchMode=yes",
                "-o",
                "ExitOnForwardFailure=yes",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "-L",
                &forward_spec,
                alias,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("failed to spawn ssh tunnel: {e}"))?;

        if let Err(err) = wait_for_port(local_port, &mut tunnel, Duration::from_secs(6)) {
            stop_child(&mut Some(tunnel));
            return Err(err);
        }

        let ep = DaemonEndpoint {
            base_url: format!("http://127.0.0.1:{local_port}"),
            token: remote.token,
            host_label: format!("ssh: {alias}"),
        };

        let mut guard = self.inner.lock().map_err(|_| "daemon state poisoned")?;
        stop_child(&mut guard.ssh_child);
        guard.ssh_child = Some(tunnel);
        guard.active_endpoint = Some(ep.clone());
        Ok(ep)
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            stop_child(&mut guard.ssh_child);
            stop_child(&mut guard.local_child);
        }
    }
}

impl Drop for DaemonManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn stop_child(slot: &mut Option<Child>) {
    if let Some(mut child) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

pub fn resolve_daemon_binary() -> PathBuf {
    if let Ok(explicit) = std::env::var("UPI_DAEMON_BIN") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("upi-daemon");
            if sibling.is_file() {
                return sibling;
            }
            // Dev fallback: desktop/src-tauri/target/{debug,release}/upi-desktop -> bin/upi-daemon
            for anc in exe.ancestors().skip(1).take(5) {
                let candidate = anc.join("bin").join("upi-daemon");
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }
    PathBuf::from("upi-daemon")
}

pub fn parse_discovery_line(line: &str, host_label: &str) -> Result<DaemonEndpoint, String> {
    let payload: DiscoveryPayload =
        serde_json::from_str(line.trim()).map_err(|e| format!("invalid discovery JSON: {e}"))?;
    if payload.addr.trim().is_empty() || payload.token.trim().is_empty() {
        return Err("discovery JSON missing addr or token".to_string());
    }
    Ok(DaemonEndpoint {
        base_url: format!("http://{}", payload.addr.trim()),
        token: payload.token,
        host_label: host_label.to_string(),
    })
}

pub fn validate_ssh_alias(alias: &str) -> Result<(), String> {
    let trimmed = alias.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("invalid SSH host alias".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err("SSH host alias contains unsupported characters".to_string());
    }
    Ok(())
}

pub fn remote_bootstrap_script() -> &'static str {
    concat!(
        "sh -lc '",
        "DISC=\"$HOME/.micropi/app/remote-daemon.json\"; ",
        "if [ -f \"$DISC\" ]; then ",
        "  PID=$(sed -n \"s/.*\\\"pid\\\"[[:space:]]*:[[:space:]]*\\([0-9]*\\).*/\\1/p\" \"$DISC\" | head -n 1); ",
        "  if [ -n \"$PID\" ] && kill -0 \"$PID\" 2>/dev/null; then cat \"$DISC\"; exit 0; fi; ",
        "fi; ",
        "BIN=$(command -v upi-daemon || true); ",
        "if [ -z \"$BIN\" ] && [ -x \"$HOME/.local/bin/upi-daemon\" ]; then BIN=\"$HOME/.local/bin/upi-daemon\"; fi; ",
        "if [ -z \"$BIN\" ]; then echo \"upi-daemon not found on remote host\" >&2; exit 127; fi; ",
        "rm -f \"$DISC\"; ",
        "nohup \"$BIN\" --listen 127.0.0.1:0 --state-file \"$DISC\" >/dev/null 2>&1 </dev/null & ",
        "i=0; while [ $i -lt 50 ]; do if [ -s \"$DISC\" ]; then cat \"$DISC\"; exit 0; fi; sleep 0.1; i=$((i+1)); done; ",
        "echo \"timed out waiting for remote upi-daemon\" >&2; exit 1'"
    )
}

fn reserve_loopback_port() -> Result<u16, String> {
    let ln = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind loopback port: {e}"))?;
    let port = ln
        .local_addr()
        .map_err(|e| format!("read local port: {e}"))?
        .port();
    Ok(port)
}

fn wait_for_port(port: u16, child: &mut Child, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("ssh tunnel exited early ({status})"));
        }
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Err("timed out waiting for SSH port forward".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_discovery_payload() {
        let ep = parse_discovery_line(
            r#"{"pid":42,"addr":"127.0.0.1:4177","token":"abc123"}"#,
            "Lokal",
        )
        .expect("valid discovery JSON");
        assert_eq!(ep.base_url, "http://127.0.0.1:4177");
        assert_eq!(ep.token, "abc123");
        assert_eq!(ep.host_label, "Lokal");
    }

    #[test]
    fn rejects_unsafe_ssh_aliases() {
        assert!(validate_ssh_alias("gpu-box").is_ok());
        assert!(validate_ssh_alias("dev_1.internal").is_ok());
        assert!(validate_ssh_alias("-oProxyCommand=evil").is_err());
        assert!(validate_ssh_alias("host; rm -rf /").is_err());
        assert!(validate_ssh_alias("").is_err());
    }

    #[test]
    fn bootstrap_script_targets_remote_daemon_json() {
        let s = remote_bootstrap_script();
        assert!(s.contains("remote-daemon.json"));
        assert!(s.contains("--listen 127.0.0.1:0"));
    }
}
