//! JavaScript execution: a V8 isolate per connection running the shared
//! TypeScript engine, with the driver's server access provided by Rust.
mod host;
mod ops;
#[cfg(test)]
mod tests;

pub use host::{HostConfig, ScriptHost};
pub use ops::DriverOps;
