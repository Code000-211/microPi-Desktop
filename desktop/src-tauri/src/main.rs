#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;

use daemon::{DaemonEndpoint, DaemonManager};
use tauri::{Manager, RunEvent, State};

#[tauri::command]
fn get_daemon_endpoint(state: State<'_, DaemonManager>) -> Result<DaemonEndpoint, String> {
    state.active_endpoint()
}

#[tauri::command]
fn connect_local(state: State<'_, DaemonManager>) -> Result<DaemonEndpoint, String> {
    state.connect_local()
}

#[tauri::command]
async fn connect_ssh(
    alias: String,
    state: State<'_, DaemonManager>,
) -> Result<DaemonEndpoint, String> {
    state.connect_ssh(&alias)
}

#[tauri::command]
fn send_notification(title: String, body: String) -> Result<(), String> {
    notify_rust::Notification::new()
        .summary(&title)
        .body(&body)
        .appname("microPi")
        .show()
        .map(|_| ())
        .map_err(|e| format!("notification failed: {e}"))
}

fn main() {
    let manager = DaemonManager::new();
    let app = tauri::Builder::default()
        .manage(manager)
        .invoke_handler(tauri::generate_handler![
            get_daemon_endpoint,
            connect_local,
            connect_ssh,
            send_notification,
        ])
        .setup(|app| {
            let mgr = app.state::<DaemonManager>();
            if let Err(err) = mgr.start_local() {
                eprintln!("upi-desktop: {err}");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error building upi-desktop");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            app_handle.state::<DaemonManager>().shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    // Guards that plain `cargo build --release` embeds frontendDist instead of loading devUrl.
    #[test]
    fn embeds_frontend_assets_by_default() {
        assert!(!tauri::is_dev());
    }
}
