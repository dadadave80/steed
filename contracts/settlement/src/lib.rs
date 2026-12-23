#![no_std]

pub const STROOPS: i128 = 10_000_000;
pub const DELIVERY: i128 = 75 * STROOPS;
pub const ROUTE_BONUS: i128 = 25 * STROOPS;
pub const PAYOUT: i128 = 10 * STROOPS;
pub const COMMISSION: i128 = STROOPS;

mod encoding;
mod types;
use soroban_poseidon::Field;
use soroban_sdk::{
    contract, contractimpl, crypto::bn254::Bn254Fr, token::TokenClient, Address, Env, Vec, U256,
};
pub use types::*;

const KEEP: u32 = 360_000;
fn zero(env: &Env) -> Digest {
    Digest::from_array(env, &[0; 32])
}
fn fees(source: u32) -> i128 {
    if source == FLIGHT {
        DELIVERY + ROUTE_BONUS
    } else {
        COMMISSION * 4
    }
}
fn principal(source: u32) -> i128 {
    if source == BOOK {
        4 * PAYOUT
    } else {
        0
    }
}
fn invalid_field(env: &Env, f: &Digest) -> bool {
    U256::from_be_bytes(env, f.as_ref()) >= <Bn254Fr as Field>::modulus(env)
}
fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}
fn job(env: &Env, id: &Digest) -> Result<Job, Error> {
    env.storage()
        .persistent()
        .get(&Key::Job(id.clone()))
        .ok_or(Error::Unknown)
}
fn keep(env: &Env, key: &Key) {
    env.storage().persistent().extend_ttl(key, KEEP / 2, KEEP);
    env.storage().instance().extend_ttl(KEEP / 2, KEEP);
}
fn save(env: &Env, id: &Digest, j: &Job) {
    let key = Key::Job(id.clone());
    env.storage().persistent().set(&key, j);
    keep(env, &key);
}
fn release(env: &Env, c: &Config, payee: &Address, value: i128) {
    if value > 0 {
        TokenClient::new(env, &c.asset).transfer(&env.current_contract_address(), payee, &value);
    }
}
fn evidence(env: &Env, id: &Digest, j: &Job) {
    save(env, id, j);
    Recorded {
        id: id.clone(),
        root: j.root.clone(),
        count: j.count,
    }
    .publish(env);
}

fn require_time(env: &Env, j: &Job, at: u64) -> Result<(), Error> {
    if j.closed {
        return Err(Error::Closed);
    }
    if env.ledger().timestamp() >= j.claim_end || at >= j.work_end {
        return Err(Error::Expired);
    }
    if j.revoked && at >= j.revoked_at {
        return Err(Error::Revoked);
    }
    if at < j.opened || at > env.ledger().timestamp() || at < j.observed {
        return Err(Error::Evidence);
    }
    Ok(())
}

fn record(
    env: &Env,
    id: Digest,
    j: &mut Job,
    context: Digest,
    outcome: u32,
    delta: i128,
) -> ResultRow {
    j.revision += 1;
    let delivered = if j.plan.source == BOOK {
        PAYOUT * i128::from(j.count)
    } else {
        0
    };
    let row = ResultRow {
        at: env.ledger().timestamp(),
        revision: j.revision,
        context,
        root: j.root.clone(),
        count: j.count,
        outcome,
        paid: j.paid,
        delta,
        refunded: j.returned,
        principal: delivered,
        principal_back: if j.closed {
            principal(j.plan.source) - delivered
        } else {
            0
        },
        closed: j.closed,
    };
    let key = Key::Receipt(id.clone(), j.revision);
    env.storage().persistent().set(&key, &row);
    keep(env, &key);
    save(env, &id, j);
    Settled {
        id,
        revision: j.revision,
        row: row.clone(),
    }
    .publish(env);
    row
}

#[contract]
pub struct Steed;

#[contractimpl]
impl Steed {
    /// Asset, evidence authorities and both policy verifiers are immutable per deployment.
    pub fn __constructor(env: Env, settings: Config) {
        assert!(
            settings.flight != settings.payments
                && settings.dock != settings.sensor
                && settings.observer != settings.dock
                && settings.observer != settings.sensor
        );
        env.storage().instance().set(&Key::Config, &settings);
        env.storage().instance().extend_ttl(KEEP / 2, KEEP);
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    /// Authorize exactly one sponsored plan. No token movement or arbitrary subcall.
    pub fn approve(env: Env, owner: Address, mandate: Digest, expires: u64) -> Result<(), Error> {
        owner.require_auth();
        let now = env.ledger().timestamp();
        if expires <= now || expires > now + 900 {
            return Err(Error::Expired);
        }
        let key = Key::Approval(owner, mandate);
        env.storage().temporary().set(&key, &expires);
        env.storage().temporary().extend_ttl(&key, 500, 1000);
        Ok(())
    }

    pub fn fund(env: Env, plan: Plan) -> Result<Digest, Error> {
        plan.sponsor.require_auth();
        let id = encoding::id(&env, &plan);
        if env.storage().persistent().has(&Key::Job(id.clone())) {
            return Err(Error::Duplicate);
        }
        if !matches!(plan.source, FLIGHT | BOOK | OBSERVED)
            || plan.work_secs < 10
            || plan.work_secs > 600
            || plan.file_secs < 10
            || plan.file_secs > 300
            || plan.operator == env.current_contract_address()
            || plan.sponsor == plan.operator
            || plan.worker == plan.operator
            || invalid_field(&env, &plan.policy)
            || plan.policy == zero(&env)
            || plan.nonce == zero(&env)
        {
            return Err(Error::Terms);
        }
        if (plan.source == FLIGHT && !plan.tickets.is_empty())
            || (plan.source != FLIGHT && plan.tickets.len() != 4)
        {
            return Err(Error::Terms);
        }
        for i in 0..plan.tickets.len() {
            let ticket = plan.tickets.get_unchecked(i);
            if ticket == zero(&env) {
                return Err(Error::Terms);
            }
            for k in 0..i {
                if plan.tickets.get_unchecked(k) == ticket {
                    return Err(Error::Terms);
                }
            }
        }
        let terms = encoding::terms(&env, &id, &plan);
        let now = env.ledger().timestamp();
        if plan.owner != plan.sponsor {
            let key = Key::Approval(plan.owner.clone(), terms.clone());
            let expiry: u64 = env
                .storage()
                .temporary()
                .get(&key)
                .ok_or(Error::NoApproval)?;
            if now >= expiry {
                return Err(Error::Expired);
            }
            env.storage().temporary().remove(&key);
        }
        let cap = fees(plan.source);
        let fund = principal(plan.source);
        let c = config(&env);
        let end = now + u64::from(plan.work_secs);
        let j = Job {
            terms: terms.clone(),
            opened: now,
            work_end: end,
            claim_end: end + u64::from(plan.file_secs),
            revision: 0,
            paid: 0,
            returned: 0,
            mask: 0,
            count: 0,
            root: zero(&env),
            attestation: zero(&env),
            observed: 0,
            revoked: false,
            revoked_at: 0,
            closed: false,
            plan,
        };
        save(&env, &id, &j);
        let token = TokenClient::new(&env, &c.asset);
        let destination = &env.current_contract_address();
        token.transfer(&j.plan.sponsor, destination, &(cap + fund));
        Funded {
            id: id.clone(),
            terms,
            fees: cap,
            principal: fund,
        }
        .publish(&env);
        Ok(id)
    }

    /// The signed dock and device records name the same immutable flight.
    pub fn seal(
        env: Env,
        id: Digest,
        root: Digest,
        at: u64,
        sensor: Signature,
        dock: Signature,
    ) -> Result<(), Error> {
        let mut j = job(&env, &id)?;
        if j.plan.source != FLIGHT {
            return Err(Error::Source);
        }
        if j.count != 0 {
            return Err(Error::Duplicate);
        }
        require_time(&env, &j, at)?;
        if invalid_field(&env, &root) {
            return Err(Error::Evidence);
        }
        let c = config(&env);
        j.count = 1;
        j.root = root;
        j.observed = at;
        let flight = encoding::attest(&env, b"steed/flight/1", &id, &j);
        let handoff = encoding::attest(&env, b"steed/dock/1", &id, &j);
        env.crypto()
            .ed25519_verify(&c.sensor, flight.as_ref(), &sensor);
        env.crypto()
            .ed25519_verify(&c.dock, handoff.as_ref(), &dock);
        j.attestation = handoff;
        evidence(&env, &id, &j);
        Ok(())
    }

    /// Spend one funded ticket and extend the authoritative record in the same invocation.
    pub fn pay_once(
        env: Env,
        id: Digest,
        index: u32,
        to: Address,
        salt: Digest,
    ) -> Result<Digest, Error> {
        let mut j = job(&env, &id)?;
        if j.plan.source != BOOK {
            return Err(Error::Source);
        }
        j.plan.worker.require_auth();
        if j.revoked {
            return Err(Error::Revoked);
        }
        let now = env.ledger().timestamp();
        require_time(&env, &j, now)?;
        if index >= 4 || to == env.current_contract_address() {
            return Err(Error::Terms);
        }
        if j.mask & (1 << index) != 0 {
            return Err(Error::Duplicate);
        }
        let ticket = encoding::ticket(&env, &id, index, &to, &salt);
        if j.plan.tickets.get_unchecked(index) != ticket {
            return Err(Error::Evidence);
        }
        j.mask |= 1 << index;
        j.count += 1;
        j.observed = now;
        j.root = encoding::append(&env, &j.root, &ticket);
        j.attestation = encoding::attest(&env, b"steed/book/1", &id, &j);
        evidence(&env, &id, &j);
        release(&env, &config(&env), &to, PAYOUT);
        Ok(j.root)
    }

    /// The independent observer signs cumulative, confirmed classic-payment snapshots.
    pub fn observe(
        env: Env,
        id: Digest,
        root: Digest,
        count: u32,
        at: u64,
        signature: Signature,
    ) -> Result<(), Error> {
        let mut j = job(&env, &id)?;
        if j.plan.source != OBSERVED {
            return Err(Error::Source);
        }
        require_time(&env, &j, at)?;
        if count <= j.count || count > 8 || invalid_field(&env, &root) {
            return Err(Error::Evidence);
        }
        j.count = count;
        j.observed = at;
        j.root = root;
        j.attestation = encoding::attest(&env, b"steed/observer/1", &id, &j);
        env.crypto()
            .ed25519_verify(&config(&env).observer, j.attestation.as_ref(), &signature);
        evidence(&env, &id, &j);
        Ok(())
    }

    pub fn revoke(env: Env, id: Digest) -> Result<(), Error> {
        let mut j = job(&env, &id)?;
        j.plan.owner.require_auth();
        if j.closed {
            return Err(Error::Closed);
        }
        if j.revoked {
            return Err(Error::Revoked);
        }
        j.revoked = true;
        j.revoked_at = env.ledger().timestamp();
        save(&env, &id, &j);
        Revoked { id }.publish(&env);
        Ok(())
    }

    /// Cumulative entitlement is calculated here. Submitters cannot supply a payment amount.
    pub fn claim(
        env: Env,
        id: Digest,
        prior: u32,
        proof: Proof,
        signals: Vec<Digest>,
    ) -> Result<ResultRow, Error> {
        let mut j = job(&env, &id)?;
        if j.revision != prior {
            return Err(Error::Stale);
        }
        if j.closed {
            return Err(Error::Closed);
        }
        if env.ledger().timestamp() >= j.claim_end {
            return Err(Error::Expired);
        }
        if j.count == 0 {
            return Err(Error::Incomplete);
        }
        let context = encoding::context(&env, &id, &j);
        let (hi, lo) = encoding::split(&env, &context);
        if signals.len() != 6
            || signals.get_unchecked(1) != j.plan.policy
            || signals.get_unchecked(2) != j.root
            || signals.get_unchecked(4) != hi
            || signals.get_unchecked(5) != lo
        {
            return Err(Error::Evidence);
        }
        let raw = U256::from_be_bytes(&env, signals.get_unchecked(0).as_ref());
        let outcome: u32 = raw
            .to_u128()
            .and_then(|n| n.try_into().ok())
            .ok_or(Error::Evidence)?;
        let c = config(&env);
        let (verifier, earned) = match j.plan.source {
            FLIGHT if outcome <= 1 => (&c.flight, DELIVERY + i128::from(outcome) * ROUTE_BONUS),
            BOOK | OBSERVED if outcome <= 4 && outcome <= j.count => {
                (&c.payments, i128::from(outcome) * COMMISSION)
            }
            _ => return Err(Error::Evidence),
        };
        let delta = earned - j.paid;
        if delta <= 0 {
            return Err(Error::NoIncrease);
        }
        if !VerifierClient::new(&env, verifier).verify(&proof, &signals) {
            return Err(Error::InvalidProof);
        }
        j.paid = earned;
        j.closed = earned == fees(j.plan.source);
        release(&env, &c, &j.plan.operator, delta);
        Ok(record(&env, id, &mut j, context, outcome, delta))
    }

    /// Permissionless and fixed-recipient. This operation also returns any unspent principal.
    pub fn close(env: Env, id: Digest) -> Result<ResultRow, Error> {
        let mut j = job(&env, &id)?;
        if j.closed {
            return Err(Error::Closed);
        }
        if env.ledger().timestamp() < j.claim_end {
            return Err(Error::Early);
        }
        let context = encoding::context(&env, &id, &j);
        j.closed = true;
        j.returned = fees(j.plan.source) - j.paid;
        let unused = if j.plan.source == BOOK {
            (4 - i128::from(j.count)) * PAYOUT
        } else {
            0
        };
        release(&env, &config(&env), &j.plan.sponsor, j.returned + unused);
        Ok(record(&env, id, &mut j, context, 0, 0))
    }

    pub fn get(env: Env, id: Digest) -> Result<Job, Error> {
        job(&env, &id)
    }
    pub fn receipt(env: Env, id: Digest, revision: u32) -> Result<ResultRow, Error> {
        env.storage()
            .persistent()
            .get(&Key::Receipt(id, revision))
            .ok_or(Error::Unknown)
    }
}

#[cfg(test)]
mod test;
