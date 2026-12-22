mod requests;
mod server;

use aaphone_core::Host;
use rmcp::{ServiceExt, transport::stdio};
use server::PhoneServer;

/// A Windows MCP host passes inheritable pipe handles. A cold-started adb daemon
/// can otherwise keep the protocol pipes open long after the MCP process exits.
#[cfg(windows)]
fn isolate_stdio() -> std::io::Result<()> {
    use std::{io, os::windows::io::AsRawHandle};
    use windows_sys::Win32::Foundation::{
        GetHandleInformation, HANDLE_FLAG_INHERIT, SetHandleInformation,
    };
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        let mut flags = 0;
        // SAFETY: these are borrowed standard handles. Only the inheritance bit is
        // changed in this process, before starting any child. No handles are closed.
        unsafe {
            if GetHandleInformation(handle, &mut flags) != 0
                && flags & HANDLE_FLAG_INHERIT != 0
                && SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

#[tokio::main(worker_threads = 3)]
async fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    isolate_stdio()?;
    let host = Host::local()?;
    let receiver = host.start_monitor();
    let server = PhoneServer::new(host).serve(stdio()).await?;
    server.waiting().await?;
    receiver.abort();
    let _ = receiver.await;
    Ok(())
}
