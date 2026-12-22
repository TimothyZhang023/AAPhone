mod requests;
mod server;

use aaphone_core::Host;
use rmcp::{ServiceExt, transport::stdio};
use server::PhoneServer;

#[tokio::main(worker_threads = 3)]
async fn main() -> anyhow::Result<()> {
    let host = Host::local()?;
    let receiver = host.start_monitor();
    let server = PhoneServer::new(host).serve(stdio()).await?;
    server.waiting().await?;
    receiver.abort();
    let _ = receiver.await;
    Ok(())
}
