#![no_std]
//! A signature pays for the handoff. A proof decides the bonus.

mod types;
pub use types::*;

use soroban_sdk::{
    contract, contractimpl, token::TokenClient, vec, xdr::ToXdr, Address, Bytes, Env,
};
use WaybillError as Error;

const DAY: u64 = 86_400;
/// Sixteen readings have fifteen gaps. A journey lasts at least fifteen seconds, so that a logger
/// that reads once a second has something to say about each gap.
const GAPS: u64 = 15;
/// Shortest time between the two deadlines. A pickup in the last second can still be delivered.
const TRIP: u64 = 60;
/// Ledgers of life the deployer buys for the contract: about 60 days.
const DEPLOYED: u32 = 1_036_800;
/// 30 days of five-second ledgers. A settled waybill stays readable at least this long.
const RECEIPT: u32 = 518_400;
/// The verifier tops itself up, at the caller's cost, once it has fewer ledgers left than this.
const VERIFIER_FLOOR: u32 = 180_000;

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn load(env: &Env, id: &Digest) -> Result<Waybill, Error> {
    env.storage()
        .persistent()
        .get(&Key::Waybill(id.clone()))
        .ok_or(Error::Unknown)
}

fn at(env: &Env, id: &Digest, state: State) -> Result<Waybill, Error> {
    let w = load(env, id)?;
    if w.state != state {
        return Err(Error::State);
    }
    Ok(w)
}

fn save(env: &Env, id: &Digest, w: &Waybill) {
    env.storage().persistent().set(&Key::Waybill(id.clone()), w);
}

/// The sponsor buys every lifetime when the waybill opens, and no later call extends any. Rent on
/// contract code is large enough to swallow a bonus. A proof pays a little for the root it stores.
fn prepay(env: &Env, id: &Digest, t: &Terms, now: u64) {
    // Four seconds a ledger leaves a margin under today's five.
    let life = ((t.deliver_by - now + u64::from(t.prove_secs)) / 4) as u32;
    let receipt = life + RECEIPT;
    env.storage()
        .persistent()
        .extend_ttl(&Key::Waybill(id.clone()), receipt, receipt);
    env.storage().instance().extend_ttl(life, life);
    let floor = life + VERIFIER_FLOOR;
    env.deployer()
        .extend_ttl(config(env).verifier, floor, floor);
}

/// What the contract still holds for one waybill.
pub fn held(t: &Terms, state: State) -> i128 {
    let [pickup, delivery, bonus] = [t.pickup_fee, t.delivery_fee, t.bonus].map(i128::from);
    match state {
        State::Open => pickup + delivery + bonus,
        State::Moving => delivery + bonus,
        State::Delivered => bonus,
        State::Cold | State::Warm | State::Refunded => 0,
    }
}

/// The only way money leaves. The amount is the drop in what is held, so no call can
/// name one, and one call pays one party.
fn advance(env: &Env, id: Digest, mut w: Waybill, next: State, to: Address) {
    let amount = held(&w.terms, w.state) - held(&w.terms, next);
    w.state = next;
    if held(&w.terms, next) == 0 {
        w.closed_at = env.ledger().timestamp();
    }
    save(env, &id, &w);
    TokenClient::new(env, &config(env).asset).transfer(
        &env.current_contract_address(),
        &to,
        &amount,
    );
    Paid {
        id,
        to,
        state: next,
        amount,
    }
    .publish(env);
}

fn valid(t: &Terms, now: u64) -> bool {
    t.delivery_fee > 0
        && t.bonus > 0
        && t.carrier != t.sponsor
        && t.carrier != t.giver
        && t.carrier != t.receiver
        && now < t.pickup_by
        && t.pickup_by < t.deliver_by
        && t.deliver_by - now <= 14 * DAY
        && t.deliver_by - t.pickup_by >= TRIP
        && (60..=DAY as u32).contains(&t.prove_secs)
}

pub fn waybill_id(env: &Env, t: &Terms) -> Digest {
    let mut b = Bytes::from_slice(env, b"steed/waybill/1");
    b.append(env.ledger().network_id().as_ref());
    b.append(&env.current_contract_address().to_xdr(env));
    b.append(&t.clone().to_xdr(env));
    env.crypto().sha256(&b).to_bytes()
}

/// The ledger picks the reading times. The first reading is at `first`, in Unix seconds, and each
/// later one is `step` milliseconds after the one before. The last is within 14 milliseconds of
/// the delivery.
pub fn grid(w: &Waybill) -> (u64, u64) {
    (w.picked_at, (w.delivered_at - w.picked_at) * 1000 / GAPS)
}

/// The exact bytes the logger signs. The proof is bound to their SHA-256.
pub fn record_message(env: &Env, id: &Digest, root: &Digest, first: u64, step: u64) -> Bytes {
    let mut b = Bytes::from_slice(env, b"steed/waybill/record/1");
    b.append(id.as_ref());
    b.append(root.as_ref());
    b.extend_from_array(&first.to_be_bytes());
    b.extend_from_array(&step.to_be_bytes());
    b
}

fn limbs(env: &Env, value: &Digest) -> (Digest, Digest) {
    let raw = value.to_array();
    let (mut hi, mut lo) = ([0u8; 32], [0u8; 32]);
    hi[16..].copy_from_slice(&raw[..16]);
    lo[16..].copy_from_slice(&raw[16..]);
    (Digest::from_array(env, &hi), Digest::from_array(env, &lo))
}

fn bit(env: &Env, on: bool) -> Digest {
    let mut b = [0u8; 32];
    b[31] = on.into();
    Digest::from_array(env, &b)
}

#[contract]
pub struct Waybills;

#[contractimpl]
impl Waybills {
    pub fn __constructor(env: Env, config: Config) {
        env.storage().instance().set(&Key::Config, &config);
        env.storage().instance().extend_ttl(DEPLOYED, DEPLOYED);
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn get(env: Env, id: Digest) -> Result<Waybill, Error> {
        load(&env, &id)
    }

    /// The sponsor signs every term and locks the full amount.
    pub fn open(env: Env, terms: Terms) -> Result<Digest, Error> {
        terms.sponsor.require_auth();
        let now = env.ledger().timestamp();
        if !valid(&terms, now) {
            return Err(Error::Terms);
        }
        let id = waybill_id(&env, &terms);
        if env.storage().persistent().has(&Key::Waybill(id.clone())) {
            return Err(Error::Exists);
        }
        let w = Waybill {
            terms,
            state: State::Open,
            picked_at: 0,
            delivered_at: 0,
            closed_at: 0,
            root: None,
        };
        save(&env, &id, &w);
        prepay(&env, &id, &w.terms, now);
        let total = held(&w.terms, State::Open);
        TokenClient::new(&env, &config(&env).asset).transfer(
            &w.terms.sponsor,
            env.current_contract_address(),
            &total,
        );
        Opened {
            id: id.clone(),
            sponsor: w.terms.sponsor,
            carrier: w.terms.carrier,
            total,
        }
        .publish(&env);
        Ok(id)
    }

    /// Giver and carrier both sign. This is where the carrier accepts the terms.
    pub fn pickup(env: Env, id: Digest) -> Result<(), Error> {
        let mut w = at(&env, &id, State::Open)?;
        w.terms.giver.require_auth();
        w.terms.carrier.require_auth();
        let now = env.ledger().timestamp();
        if now >= w.terms.pickup_by {
            return Err(Error::Late);
        }
        w.picked_at = now;
        let to = w.terms.carrier.clone();
        advance(&env, id, w, State::Moving, to);
        Ok(())
    }

    /// The receiver signs for the box and nothing else. The bonus is out of reach here.
    pub fn deliver(env: Env, id: Digest) -> Result<(), Error> {
        let mut w = at(&env, &id, State::Moving)?;
        w.terms.receiver.require_auth();
        let now = env.ledger().timestamp();
        if now >= w.terms.deliver_by {
            return Err(Error::Late);
        }
        if now < w.picked_at + GAPS {
            return Err(Error::Early);
        }
        w.delivered_at = now;
        let to = w.terms.carrier.clone();
        advance(&env, id, w, State::Delivered, to);
        Ok(())
    }

    /// Anyone may file. The contract assembles the six signals: the caller claims a result, the
    /// logger vouches for the root, and only a proof of both is accepted. A bad logger signature
    /// traps in the host.
    pub fn prove(
        env: Env,
        id: Digest,
        record: Record,
        cold: bool,
        binding: Digest,
        proof: Proof,
    ) -> Result<(), Error> {
        let mut w = at(&env, &id, State::Delivered)?;
        if env.ledger().timestamp() >= w.delivered_at + u64::from(w.terms.prove_secs) {
            return Err(Error::Late);
        }
        let (first, step) = grid(&w);
        let message = record_message(&env, &id, &record.root, first, step);
        env.crypto()
            .ed25519_verify(&w.terms.logger, &message, &record.signature);
        let c = config(&env);
        let (hi, lo) = limbs(&env, &env.crypto().sha256(&message).to_bytes());
        let signals = vec![
            &env,
            bit(&env, cold),
            c.policy,
            record.root.clone(),
            binding,
            hi,
            lo,
        ];
        if !VerifierClient::new(&env, &c.verifier).verify(&proof, &signals) {
            return Err(Error::Proof);
        }
        w.root = Some(record.root);
        let (next, to) = if cold {
            (State::Cold, w.terms.carrier.clone())
        } else {
            (State::Warm, w.terms.sponsor.clone())
        };
        advance(&env, id, w, next, to);
        Ok(())
    }

    /// Everything not yet paid goes back to the sponsor. Anyone may call this once the current
    /// deadline has passed. Before pickup the sponsor may call it at any time.
    pub fn refund(env: Env, id: Digest) -> Result<(), Error> {
        let w = load(&env, &id)?;
        let due = match w.state {
            State::Open => w.terms.pickup_by,
            State::Moving => w.terms.deliver_by,
            State::Delivered => w.delivered_at + u64::from(w.terms.prove_secs),
            _ => return Err(Error::State),
        };
        if env.ledger().timestamp() < due {
            if w.state != State::Open {
                return Err(Error::Early);
            }
            w.terms.sponsor.require_auth();
        }
        let to = w.terms.sponsor.clone();
        advance(&env, id, w, State::Refunded, to);
        Ok(())
    }
}

#[cfg(test)]
mod test;
