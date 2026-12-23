use soroban_sdk::{
    contractclient, contracterror, contractevent, contracttype, Address, BytesN, Env, Vec,
};

pub type Digest = BytesN<32>;
pub type Signature = BytesN<64>;

pub const FLIGHT: u32 = 1;
pub const BOOK: u32 = 2;
pub const OBSERVED: u32 = 3;

#[contracttype]
#[derive(Clone)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contractclient(name = "VerifierClient")]
pub trait Verifier {
    fn verify(env: Env, proof: Proof, signals: Vec<Digest>) -> bool;
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub asset: Address,
    pub flight: Address,
    pub payments: Address,
    pub sensor: Digest,
    pub dock: Digest,
    pub observer: Digest,
}

/// Fee schedule and payment sizes are fixed in the immutable contract code.
/// All four tickets commit to exact recipients before the first debit.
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

#[contracttype]
#[derive(Clone)]
pub struct Job {
    pub plan: Plan,
    pub terms: Digest,
    pub opened: u64,
    pub work_end: u64,
    pub claim_end: u64,
    pub revision: u32,
    pub paid: i128,
    pub returned: i128,
    pub mask: u32,
    pub count: u32,
    pub root: Digest,
    pub attestation: Digest,
    pub observed: u64,
    pub revoked: bool,
    pub revoked_at: u64,
    pub closed: bool,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ResultRow {
    pub at: u64,
    pub revision: u32,
    pub context: Digest,
    pub root: Digest,
    pub count: u32,
    pub outcome: u32,
    pub paid: i128,
    pub delta: i128,
    pub refunded: i128,
    pub principal: i128,
    pub principal_back: i128,
    pub closed: bool,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Config,
    Job(Digest),
    Receipt(Digest, u32),
    Approval(Address, Digest),
}

#[contractevent]
pub struct Funded {
    #[topic]
    pub id: Digest,
    pub terms: Digest,
    pub fees: i128,
    pub principal: i128,
}

#[contractevent]
pub struct Recorded {
    #[topic]
    pub id: Digest,
    pub root: Digest,
    pub count: u32,
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub id: Digest,
    #[topic]
    pub revision: u32,
    pub row: ResultRow,
}

#[contractevent]
pub struct Revoked {
    #[topic]
    pub id: Digest,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    Unknown = 1,
    Terms = 2,
    Duplicate = 3,
    Expired = 4,
    Revoked = 5,
    Incomplete = 6,
    Evidence = 7,
    InvalidProof = 8,
    Stale = 9,
    NoIncrease = 10,
    Early = 11,
    Source = 12,
    NoApproval = 13,
    Closed = 14,
}
