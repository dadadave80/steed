use soroban_sdk::{
    contractclient, contracterror, contractevent, contracttype, Address, BytesN, Env, IntoVal, Map,
    Symbol, TryFromVal, Val, Vec,
};

pub type Digest = BytesN<32>;

// Keep the settlement wire type identical without linking settlement code into the gateway.
#[contracttype]
#[derive(Clone)]
pub struct Plan {
    pub nonce: Digest,
    pub sponsor: Address,
    pub owner: Address,
    pub operator: Address,
    pub worker: Address,
    pub source: u32,
    pub policy: Digest,
    pub tickets: Vec<Digest>,
    pub work_secs: u32,
    pub file_secs: u32,
}

#[contractclient(name = "SettlementClient")]
pub trait Settlement {
    fn fund(env: Env, plan: Plan) -> Digest;
}

#[contractclient(name = "AdmissionClient")]
pub trait Admission {
    fn allows(env: Env, source: u32, work_secs: u32, file_secs: u32) -> bool;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub core: Address,
    pub sponsor: Address,
    pub proposer: Address,
    pub approver: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposal {
    pub next: Digest,
    /// Unique across proposals, including cancelled and expired ones.
    pub revision: u32,
    pub ready_at: u64,
    pub expires_at: u64,
}

#[contracttype]
pub(crate) struct State {
    pub config: Config,
    pub core_hash: Digest,
    pub policy: Address,
    pub active: Digest,
    pub version: u32,
    pub revision: u32,
    // SDK 30 testutils cannot derive XDR conversion for Option<user-defined type>.
    // Keep the exact optional Proposal map on the wire, and only decode as Proposal.
    pub pending: Option<Map<Symbol, Val>>,
}

impl State {
    pub fn proposal(&self, env: &Env) -> Option<Proposal> {
        self.pending
            .as_ref()
            .map(|m| Proposal::try_from_val(env, &m.to_val()).unwrap())
    }

    pub fn set_proposal(&mut self, env: &Env, proposal: Proposal) {
        let wire: Val = proposal.into_val(env);
        self.pending = Some(Map::try_from_val(env, &wire).unwrap());
    }
}

#[contractevent]
pub struct Installed {
    #[topic]
    pub policy: Address,
    pub active: Digest,
    pub version: u32,
}

#[contractevent]
pub struct Proposed {
    #[topic]
    pub revision: u32,
    pub next: Digest,
    pub ready_at: u64,
    pub expires_at: u64,
}

#[contractevent]
pub struct Cancelled {
    #[topic]
    pub revision: u32,
    pub next: Digest,
}

#[contractevent]
pub struct Executed {
    #[topic]
    pub revision: u32,
    pub previous: Digest,
    pub next: Digest,
    pub version: u32,
}

#[contractevent]
pub struct Admitted {
    #[topic]
    pub id: Digest,
    pub expected: Digest,
    pub version: u32,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GatewayError {
    Configuration = 101,
    Sponsor = 102,
    Reference = 103,
    Denied = 104,
    Candidate = 105,
    Pending = 106,
    Stale = 107,
    Early = 108,
    Expired = 109,
    Overflow = 110,
}
