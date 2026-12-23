use crate::PAYMENT_FILING_MIN;
use soroban_sdk::{contract, contractimpl};

/// A funding-time rule. No identity, asset, amount or evidence crosses this boundary.
#[contract]
pub struct Admission;

#[contractimpl]
impl Admission {
    pub fn allows(source: u32, work_secs: u32, file_secs: u32) -> bool {
        let min = match source {
            1 => 10,
            2 | 3 => PAYMENT_FILING_MIN,
            _ => return false,
        };
        (10..=600).contains(&work_secs) && (min..=300).contains(&file_secs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_are_inclusive() {
        for source in [1, 2, 3] {
            let min = if source == 1 { 10 } else { PAYMENT_FILING_MIN };
            assert!(Admission::allows(source, 10, min));
            assert!(Admission::allows(source, 600, 300));
            assert!(!Admission::allows(source, 9, 300));
            assert!(!Admission::allows(source, 601, 300));
            assert!(!Admission::allows(source, 600, min - 1));
            assert!(!Admission::allows(source, 600, 301));
        }
        assert!(!Admission::allows(0, 600, 300));
        assert!(!Admission::allows(4, 600, 300));
    }
}
