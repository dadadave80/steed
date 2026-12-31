use soroban_sdk::{
    contractclient, contracterror, contractevent, contracttype, Address, BytesN, Env, Vec,
};

pub type Digest = BytesN<32>;

/// Same wire shape as the deployed verifier. It stays local so a release build
/// does not link a second contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contractclient(name = "VerifierClient")]
pub trait Verifier {
    fn verify(env: Env, proof: Proof, signals: Vec<Digest>) -> bool;
}

/// Fixed when the contract is created. None of these is ever a term.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub asset: Address,
    pub verifier: Address,
    pub policy: Digest,
}

/// Everything the sponsor signs. The waybill id is a hash over all of it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub nonce: Digest,
    pub sponsor: Address,
    pub carrier: Address,
    pub giver: Address,
    pub receiver: Address,
    pub logger: Digest,
    /// Smallest unit of the asset. For XLM that is one stroop.
    pub pickup_fee: u64,
    pub delivery_fee: u64,
    pub bonus: u64,
    /// Unix seconds. The step must land before this moment.
    pub pickup_by: u64,
    pub deliver_by: u64,
    /// How long a proof is accepted after the delivery.
    pub prove_secs: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum State {
    Open = 0,
    Moving = 1,
    Delivered = 2,
    /// The proof showed all sixteen readings in range. The carrier has the bonus.
    Cold = 3,
    /// The proof showed at least one reading out of range. The sponsor has the bonus.
    Warm = 4,
    /// A deadline passed, or the sponsor withdrew before pickup. The sponsor has everything
    /// that was still held.
    Refunded = 5,
}

/// What the logger hands over: the commitment to its readings and its signature.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Record {
    pub root: Digest,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Waybill {
    pub terms: Terms,
    pub state: State,
    /// Ledger time of each step. Zero until it happens.
    pub picked_at: u64,
    pub delivered_at: u64,
    pub closed_at: u64,
    /// The record whose proof settled the bonus.
    pub root: Option<Digest>,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Config,
    Waybill(Digest),
}

#[contractevent]
pub struct Opened {
    #[topic]
    pub id: Digest,
    #[topic]
    pub sponsor: Address,
    #[topic]
    pub carrier: Address,
    pub total: i128,
}

/// Every change after opening emits exactly one of these, because every change
/// pays exactly one party.
#[contractevent]
pub struct Paid {
    #[topic]
    pub id: Digest,
    #[topic]
    pub to: Address,
    pub state: State,
    pub amount: i128,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum WaybillError {
    Terms = 301,
    Exists = 302,
    Unknown = 303,
    State = 304,
    Late = 305,
    Early = 306,
    Proof = 307,
}
