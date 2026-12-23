#![no_std]

const PAYMENT_FILING_MIN: u32 = 60;
#[path = "../../admission/src/policy.rs"]
mod policy;
pub use policy::*;
