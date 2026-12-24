#![no_std]

mod types;
pub use types::*;

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    bytesn, contract, contractimpl, symbol_short,
    token::TokenClient,
    vec, Address, Bytes, Env, Executable, IntoVal, Symbol, Vec,
};
use DispatchError as Error;

const CONFIG: Symbol = symbol_short!("config");
const GRANT: Symbol = symbol_short!("grant");
const KEEP: u32 = 360_000;
const DAY: u64 = 86_400;
const XLM: i128 = 10_000_000;

fn config(env: &Env) -> Config {
    env.storage().instance().get(&CONFIG).unwrap()
}

fn grant(env: &Env) -> Grant {
    env.storage().instance().get(&GRANT).unwrap()
}

fn save(env: &Env, g: &Grant) {
    env.storage().instance().set(&GRANT, g);
    env.storage().instance().extend_ttl(KEEP / 2, KEEP);
}

// The reserve schedule and the contract's authority to stop work both depend on
// this exact immutable v1. The owner can still withdraw if the core is unavailable.
fn check_core(env: &Env, core: &Address) -> Result<(), Error> {
    let expected = bytesn!(
        env,
        0x9e700c8bbddbb124ce5aa2e46aa093732b7f7b906eeeee27c25b2f4cc042c0cd
    );
    match core.executable() {
        Some(Executable::Wasm(actual)) if actual == expected => Ok(()),
        _ => Err(Error::Configuration),
    }
}

fn balance(env: &Env, c: &Config) -> i128 {
    TokenClient::new(env, &c.asset).balance(&env.current_contract_address())
}

fn reserved(c: &Config, budget: &Address, actor: &Address) -> bool {
    actor == budget || actor == &c.core || actor == &c.asset
}

fn reserve(p: &Plan) -> i128 {
    match p.source {
        1 => 100 * XLM,
        2 => 44 * XLM,
        _ => 0,
    }
}

fn validate(env: &Env, c: &Config, plans: &Vec<Plan>, cap: i128) -> Result<(), Error> {
    if !(1..=4).contains(&plans.len()) {
        return Err(Error::Terms);
    }
    let budget = env.current_contract_address();
    let zero = Digest::from_array(env, &[0; 32]);
    let modulus = bytesn!(
        env,
        0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001
    );
    let mut total = 0;
    let mut largest = 0;
    for (i, plan) in plans.iter().enumerate() {
        if plan.sponsor != budget
            || plan.owner != budget
            || plan.operator == plan.worker
            || reserved(c, &budget, &plan.operator)
            || reserved(c, &budget, &plan.worker)
            || plan.nonce == zero
            || plans.iter().take(i).any(|p| p.nonce == plan.nonce)
            || plan.policy == zero
            || plan.policy >= modulus
            || !(10..=600).contains(&plan.work_secs)
            || !(10..=300).contains(&plan.file_secs)
            || !matches!((plan.source, plan.tickets.len()), (1, 0) | (2, 4))
        {
            return Err(Error::Terms);
        }
        for (j, ticket) in plan.tickets.iter().enumerate() {
            if ticket == zero || plan.tickets.iter().take(j).any(|t| t == ticket) {
                return Err(Error::Terms);
            }
        }
        total += reserve(&plan);
        largest = largest.max(reserve(&plan));
    }
    if cap < largest || cap > total {
        return Err(Error::Limit);
    }
    Ok(())
}

impl Grant {
    fn check(&self, generation: u32) -> Result<(), Error> {
        if generation != self.generation {
            return Err(Error::Stale);
        }
        Ok(())
    }

    // A temporarily empty account still has a live delegation. Neither deposits
    // nor core refunds can change the generation's gross commitment.
    fn active(&self, now: u64) -> bool {
        !self.cancelled
            && now < self.expires_at
            && self.plans.iter().enumerate().any(|(slot, plan)| {
                self.used & (1 << slot) == 0 && reserve(&plan) <= self.cap - self.committed
            })
    }
}

#[contract]
pub struct Dispatch;

#[contractimpl]
impl Dispatch {
    pub fn __constructor(env: Env, core: Address, owner: Address) {
        let asset = env
            .deployer()
            .with_stellar_asset(Bytes::from_array(&env, &[0; 4]))
            .deployed_address();
        let c = Config { core, owner, asset };
        if reserved(&c, &env.current_contract_address(), &c.owner)
            || check_core(&env, &c.core).is_err()
            || CoreClient::new(&env, &c.core).config().asset != c.asset
        {
            soroban_sdk::panic_with_error!(&env, Error::Configuration);
        }
        env.storage().instance().set(&CONFIG, &c);
        save(
            &env,
            &Grant {
                generation: 0,
                dispatcher: c.owner,
                expires_at: 0,
                cap: 0,
                committed: 0,
                used: 0,
                cancelled: false,
                plans: Vec::new(&env),
            },
        );
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn status(env: Env) -> Status {
        let g = grant(&env);
        Status {
            active: g.active(env.ledger().timestamp()),
            generation: g.generation,
            dispatcher: g.dispatcher,
            expires_at: g.expires_at,
            cap: g.cap,
            committed: g.committed,
            used: g.used,
            count: g.plans.len(),
            cancelled: g.cancelled,
            balance: balance(&env, &config(&env)),
        }
    }

    pub fn plan(env: Env, slot: u32) -> Result<Plan, Error> {
        grant(&env).plans.get(slot).ok_or(Error::Slot)
    }

    /// The owner signs the complete plan list, inclusive gross cap and exclusive deadline.
    pub fn grant(
        env: Env,
        expected: u32,
        dispatcher: Address,
        expires_at: u64,
        cap: i128,
        plans: Vec<Plan>,
    ) -> Result<u32, Error> {
        let c = config(&env);
        c.owner.require_auth();
        let prior = grant(&env);
        prior.check(expected)?;
        let now = env.ledger().timestamp();
        if prior.active(now) {
            return Err(Error::Active);
        }
        if expires_at <= now || expires_at - now > DAY {
            return Err(Error::Expired);
        }
        if reserved(&c, &env.current_contract_address(), &dispatcher) {
            return Err(Error::Terms);
        }
        validate(&env, &c, &plans, cap)?;
        let generation = expected.checked_add(1).ok_or(Error::Overflow)?;
        let count = plans.len();
        save(
            &env,
            &Grant {
                generation,
                dispatcher: dispatcher.clone(),
                expires_at,
                cap,
                committed: 0,
                used: 0,
                cancelled: false,
                plans,
            },
        );
        Granted {
            generation,
            dispatcher,
            expires_at,
            cap,
            count,
        }
        .publish(&env);
        Ok(generation)
    }

    /// A dispatcher selects a slot. Its terms and reserve are entirely owner-bound.
    pub fn launch(env: Env, generation: u32, slot: u32) -> Result<Digest, Error> {
        let mut g = grant(&env);
        g.check(generation)?;
        g.dispatcher.require_auth();
        if g.cancelled {
            return Err(Error::Cancelled);
        }
        if env.ledger().timestamp() >= g.expires_at {
            return Err(Error::Expired);
        }
        let plan = g.plans.get(slot).ok_or(Error::Slot)?;
        if g.used & (1 << slot) != 0 {
            return Err(Error::Used);
        }
        let reserve = reserve(&plan);
        if reserve > g.cap - g.committed {
            return Err(Error::Limit);
        }
        let c = config(&env);
        check_core(&env, &c.core)?;
        if reserve > balance(&env, &c) {
            return Err(Error::Balance);
        }
        g.committed += reserve;
        g.used |= 1 << slot;
        save(&env, &g);
        // The direct fund call has invoker authority. Grant exactly its one nested
        // native transfer, with no descendants. A failed fund rolls back the slot.
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: c.asset,
                    fn_name: symbol_short!("transfer"),
                    args: (env.current_contract_address(), &c.core, reserve).into_val(&env),
                },
                sub_invocations: Vec::new(&env),
            }),
        ]);
        let id = CoreClient::new(&env, &c.core).fund(&plan);
        Launched {
            generation,
            slot,
            id: id.clone(),
            reserve,
        }
        .publish(&env);
        Ok(id)
    }

    pub fn cancel(env: Env, generation: u32) -> Result<(), Error> {
        config(&env).owner.require_auth();
        let mut g = grant(&env);
        g.check(generation)?;
        if !g.active(env.ledger().timestamp()) {
            return Err(Error::Inactive);
        }
        g.cancelled = true;
        save(&env, &g);
        Cancelled { generation }.publish(&env);
        Ok(())
    }

    /// v1 enforces job ownership, including for jobs from earlier generations.
    pub fn stop(env: Env, id: Digest) -> Result<(), Error> {
        let c = config(&env);
        c.owner.require_auth();
        check_core(&env, &c.core)?;
        CoreClient::new(&env, &c.core).revoke(&id);
        Stopped { id }.publish(&env);
        Ok(())
    }

    /// Withdraw only native funds currently held here. v1 keeps all funded reserves.
    pub fn withdraw(env: Env, generation: u32, amount: i128) -> Result<(), Error> {
        let c = config(&env);
        c.owner.require_auth();
        let g = grant(&env);
        g.check(generation)?;
        if g.active(env.ledger().timestamp()) {
            return Err(Error::Active);
        }
        if amount <= 0 || amount > balance(&env, &c) {
            return Err(Error::Balance);
        }
        TokenClient::new(&env, &c.asset).transfer(
            &env.current_contract_address(),
            &c.owner,
            &amount,
        );
        Withdrawn {
            generation,
            owner: c.owner,
            amount,
        }
        .publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
