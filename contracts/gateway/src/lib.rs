#![no_std]

mod types;
pub use types::*;

use soroban_sdk::{
    contract, contractimpl, panic_with_error, symbol_short, Address, ContractExecutable,
    ContractExecutableRef, Env, Executable, String, Symbol,
};
use GatewayError as Error;

const KEY: Symbol = symbol_short!("gateway");
const KEEP: u32 = 360_000;
const DELAY: u64 = 60;
const LIFETIME: u64 = 86_400;

fn tag(env: &Env) -> String {
    String::from_str(env, "admission")
}

fn code(env: &Env, address: &Address) -> Digest {
    match address.executable() {
        Some(Executable::Wasm(hash)) => hash,
        _ => panic_with_error!(env, Error::Reference),
    }
}

fn state(env: &Env) -> State {
    env.storage().persistent().get(&KEY).unwrap()
}

fn keep(env: &Env, s: &State) {
    env.storage().persistent().extend_ttl(&KEY, KEEP / 2, KEEP);
    env.storage().instance().extend_ttl(KEEP / 2, KEEP);
    // SDK 30 extends the instance, its executable reference and the resolved code together.
    env.deployer().extend_ttl(s.policy.clone(), KEEP / 2, KEEP);
}

fn save(env: &Env, s: &State) {
    env.storage().persistent().set(&KEY, s);
    keep(env, s);
}

fn check_reference(env: &Env, s: &State) {
    if env.executable_refs().get(&tag(env)).as_ref() != Some(&s.active)
        || code(env, &s.policy) != s.active
        || code(env, &s.config.core) != s.core_hash
    {
        panic_with_error!(env, Error::Reference);
    }
}

fn evaluate(env: &Env, s: &State, source: u32, work: u32, file: u32) -> bool {
    check_reference(env, s);
    let allowed = AdmissionClient::new(env, &s.policy).allows(&source, &work, &file);
    check_reference(env, s);
    allowed
}

fn candidate(env: &Env, hash: &Digest, core_hash: &Digest) {
    if hash == core_hash
        || *hash == code(env, &env.current_contract_address())
        || *hash == Digest::from_array(env, &[0; 32])
    {
        panic_with_error!(env, Error::Candidate);
    }
}

// Resolve the new code in the transaction that sets the tag. An ABI mismatch or a
// rejection of standard plans rolls back the update before any sponsor can use it.
fn check_defaults(env: &Env, s: &State) {
    for source in 1..=3 {
        if !evaluate(env, s, source, 600, 300) {
            panic_with_error!(env, Error::Candidate);
        }
    }
}

fn matching(env: &Env, s: &State, next: &Digest, revision: u32) -> Proposal {
    match s.proposal(env) {
        Some(p) if p.revision == revision && p.next == *next => p,
        _ => panic_with_error!(env, Error::Stale),
    }
}

fn increment(env: &Env, n: u32) -> u32 {
    n.checked_add(1)
        .unwrap_or_else(|| panic_with_error!(env, Error::Overflow))
}

/// An opt-in sponsor entry point. Only the stateless admission rule is replaceable.
#[contract]
pub struct Gateway;

#[contractimpl]
impl Gateway {
    pub fn __constructor(
        env: Env,
        core: Address,
        sponsor: Address,
        proposer: Address,
        approver: Address,
        policy_hash: Digest,
    ) {
        let gateway = env.current_contract_address();
        let deployer = env.deployer().with_current_contract([0u8; 32]);
        let child = deployer.deployed_address();
        if proposer == approver
            || core == gateway
            || core == child
            || [&sponsor, &proposer, &approver]
                .iter()
                .any(|&a| *a == gateway || *a == child || *a == core)
        {
            panic_with_error!(&env, Error::Configuration);
        }
        let core_hash = code(&env, &core);
        candidate(&env, &policy_hash, &core_hash);
        let tag = tag(&env);
        env.executable_refs().set(&tag, &policy_hash);
        let policy = deployer.deploy_contract(
            ContractExecutable::ExternalRef(ContractExecutableRef {
                owner: gateway,
                tag,
            }),
            (),
        );
        let s = State {
            config: Config {
                core,
                sponsor,
                proposer,
                approver,
            },
            core_hash,
            policy: policy.clone(),
            active: policy_hash.clone(),
            version: 1,
            revision: 0,
            pending: None,
        };
        check_defaults(&env, &s);
        save(&env, &s);
        Installed {
            policy,
            active: policy_hash,
            version: 1,
        }
        .publish(&env);
    }

    /// The sponsor signs this exact plan and policy hash, the nested settlement call
    /// and its direct sponsor-to-core transfer. The child sees only three integers.
    pub fn fund(env: Env, plan: Plan, expected: Digest) -> Digest {
        let s = state(&env);
        if plan.sponsor != s.config.sponsor {
            panic_with_error!(&env, Error::Sponsor);
        }
        s.config.sponsor.require_auth();
        if expected != s.active {
            panic_with_error!(&env, Error::Reference);
        }
        if plan.operator == s.policy
            || plan.operator == env.current_contract_address()
            || !evaluate(&env, &s, plan.source, plan.work_secs, plan.file_secs)
        {
            panic_with_error!(&env, Error::Denied);
        }
        let id = SettlementClient::new(&env, &s.config.core).fund(&plan);
        keep(&env, &s);
        Admitted {
            id: id.clone(),
            expected,
            version: s.version,
        }
        .publish(&env);
        id
    }

    pub fn config(env: Env) -> Config {
        state(&env).config
    }

    pub fn policy(env: Env) -> Address {
        state(&env).policy
    }

    pub fn active(env: Env) -> Digest {
        let s = state(&env);
        check_reference(&env, &s);
        s.active
    }

    pub fn version(env: Env) -> u32 {
        state(&env).version
    }

    pub fn allows(env: Env, source: u32, work_secs: u32, file_secs: u32) -> bool {
        evaluate(&env, &state(&env), source, work_secs, file_secs)
    }

    /// A proposal stays visible until executed, cancelled or replaced after expiry.
    pub fn pending(env: Env) -> Option<Proposal> {
        state(&env).proposal(&env)
    }

    /// A proposal has a fresh revision even when the same code is proposed again.
    pub fn propose(env: Env, next: Digest) -> u64 {
        let mut s = state(&env);
        s.config.proposer.require_auth();
        let now = env.ledger().timestamp();
        if s.proposal(&env).is_some_and(|p| now < p.expires_at) {
            panic_with_error!(&env, Error::Pending);
        }
        if next == s.active {
            panic_with_error!(&env, Error::Candidate);
        }
        candidate(&env, &next, &s.core_hash);
        let expires_at = now
            .checked_add(LIFETIME)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow));
        let ready_at = now + DELAY;
        s.revision = increment(&env, s.revision);
        s.set_proposal(
            &env,
            Proposal {
                next: next.clone(),
                revision: s.revision,
                ready_at,
                expires_at,
            },
        );
        save(&env, &s);
        Proposed {
            next,
            revision: s.revision,
            ready_at,
            expires_at,
        }
        .publish(&env);
        ready_at
    }

    pub fn cancel(env: Env, next: Digest, revision: u32) {
        let mut s = state(&env);
        s.config.proposer.require_auth();
        matching(&env, &s, &next, revision);
        s.pending = None;
        save(&env, &s);
        Cancelled { revision, next }.publish(&env);
    }

    /// Only the second authority can execute, during [ready_at, expires_at).
    pub fn execute(env: Env, next: Digest, revision: u32) -> u32 {
        let mut s = state(&env);
        s.config.approver.require_auth();
        let proposal = matching(&env, &s, &next, revision);
        let now = env.ledger().timestamp();
        if now < proposal.ready_at {
            panic_with_error!(&env, Error::Early);
        }
        if now >= proposal.expires_at {
            panic_with_error!(&env, Error::Expired);
        }
        check_reference(&env, &s);
        let previous = s.active;
        env.executable_refs().set(&tag(&env), &next);
        s.active = next.clone();
        s.version = increment(&env, s.version);
        s.pending = None;
        check_defaults(&env, &s);
        save(&env, &s);
        Executed {
            revision,
            previous,
            next,
            version: s.version,
        }
        .publish(&env);
        s.version
    }
}

#[cfg(test)]
mod test;
