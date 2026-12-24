use soroban_sdk::{
    contractclient, contracterror, contractevent, contracttype, Address, BytesN, Env, Vec,
};

pub type Digest = BytesN<32>;

// The v1 wire types stay local so a release build does not link a second settlement contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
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

#[contracttype]
#[derive(Clone)]
pub struct CoreConfig {
    pub asset: Address,
    pub flight: Address,
    pub payments: Address,
    pub sensor: Digest,
    pub dock: Digest,
    pub observer: Digest,
}

#[contractclient(name = "CoreClient")]
pub trait Core {
    fn config(env: Env) -> CoreConfig;
    fn fund(env: Env, plan: Plan) -> Digest;
    fn revoke(env: Env, id: Digest);
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub core: Address,
    pub owner: Address,
    pub asset: Address,
}

#[contracttype]
#[derive(Clone)]
pub(crate) struct Grant {
    pub generation: u32,
    pub dispatcher: Address,
    pub expires_at: u64,
    pub cap: i128,
    pub committed: i128,
    pub used: u32,
    pub cancelled: bool,
    pub plans: Vec<Plan>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Status {
    pub generation: u32,
    pub dispatcher: Address,
    pub expires_at: u64,
    pub cap: i128,
    pub committed: i128,
    pub used: u32,
    pub count: u32,
    pub cancelled: bool,
    pub active: bool,
    pub balance: i128,
}

#[contractevent]
pub struct Granted {
    #[topic]
    pub generation: u32,
    #[topic]
    pub dispatcher: Address,
    pub expires_at: u64,
    pub cap: i128,
    pub count: u32,
}

#[contractevent]
pub struct Launched {
    #[topic]
    pub generation: u32,
    #[topic]
    pub slot: u32,
    pub id: Digest,
    pub reserve: i128,
}

#[contractevent]
pub struct Cancelled {
    #[topic]
    pub generation: u32,
}

#[contractevent]
pub struct Stopped {
    #[topic]
    pub id: Digest,
}

#[contractevent]
pub struct Withdrawn {
    #[topic]
    pub generation: u32,
    #[topic]
    pub owner: Address,
    pub amount: i128,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum DispatchError {
    Configuration = 201,
    Terms = 202,
    Stale = 203,
    Active = 204,
    Expired = 205,
    Cancelled = 206,
    Slot = 207,
    Used = 208,
    Limit = 209,
    Balance = 210,
    Inactive = 211,
    Overflow = 212,
}
