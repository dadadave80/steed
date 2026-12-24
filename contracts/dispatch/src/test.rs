extern crate std;
use super::*;
use serde_json::Value;
use soroban_sdk::{
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, EnvTestConfig, Events, Ledger,
        MockAuth, MockAuthInvoke,
    },
    xdr, BytesN, Event, Val,
};
use steed_settlement::{Config as V1, Proof, SteedClient};
use steed_verifier::VerificationKey;

fn env() -> Env {
    let e = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let network = bytesn!(
        &e,
        0xcee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472
    );
    e.ledger().set_network_id(network.to_array());
    e.ledger().set_timestamp(NOW);
    e
}

const NOW: u64 = 1_800_000_000;

fn flight(e: &Env, budget: &Address, nonce: u8) -> Plan {
    Plan {
        nonce: Digest::from_array(e, &[nonce; 32]),
        owner: budget.clone(),
        sponsor: budget.clone(),
        operator: Address::generate(e),
        worker: Address::generate(e),
        tickets: Vec::new(e),
        policy: Digest::from_array(e, &[5; 32]),
        source: 1,
        work_secs: 600,
        file_secs: 300,
    }
}

#[test]
fn no_authority_without_an_affordable_slot() {
    let e = env();
    let budget = Address::generate(&e);
    let mut g = Grant {
        generation: 1,
        dispatcher: Address::generate(&e),
        expires_at: NOW + 1,
        cap: 199 * XLM,
        committed: 0,
        used: 0,
        cancelled: false,
        plans: vec![&e, flight(&e, &budget, 1), flight(&e, &budget, 2)],
    };
    assert!(g.active(NOW));
    assert!(!g.active(NOW + 1));
    g.used = 1;
    g.committed = 100 * XLM;
    assert!(!g.active(NOW));
    g.cap += XLM;
    assert!(g.active(NOW));
    g.cancelled = true;
    assert!(!g.active(NOW));
}

#[contract]
struct ValidationHost;

#[contractimpl]
impl ValidationHost {
    pub fn check(e: Env, config: Config, plans: Vec<Plan>, cap: i128) -> Result<(), Error> {
        validate(&e, &config, &plans, cap)
    }
}

#[test]
fn validate_exact_reserves_and_bounded_plans() {
    let e = env();
    let budget = e.register(ValidationHost, ());
    let config = Config {
        core: Address::generate(&e),
        owner: Address::generate(&e),
        asset: Address::generate(&e),
    };
    let p = flight(&e, &budget, 1);
    let cap = 100 * XLM;
    {
        let checker = ValidationHostClient::new(&e, &budget);
        let check = |plans: &Vec<Plan>, limit| match checker.try_check(&config, plans, &limit) {
            Ok(Ok(())) => Ok(()),
            Err(Ok(error)) => Err(error),
            _ => panic!("unexpected host error"),
        };
        let single = vec![&e, p.clone()];
        assert_eq!(check(&single, cap), Ok(()));
        for limit in [-1, 0, cap - 1, cap + 1, i128::MAX] {
            assert_eq!(check(&single, limit), Err(Error::Limit));
        }
        assert_eq!(check(&Vec::new(&e), cap), Err(Error::Terms));
        assert_eq!(
            check(&vec![&e, p.clone(), p.clone()], cap),
            Err(Error::Terms)
        );
        let mut plans = Vec::new(&e);
        for i in 1..=4 {
            plans.push_back(flight(&e, &budget, i));
        }
        assert_eq!(check(&plans, cap), Ok(()));
        assert_eq!(check(&plans, 4 * cap), Ok(()));
        plans.push_back(flight(&e, &budget, 5));
        assert_eq!(check(&plans, 5 * cap), Err(Error::Terms));
        let zero = Digest::from_array(&e, &[0; 32]);
        for invalid in [
            Plan {
                sponsor: config.owner.clone(),
                ..p.clone()
            },
            Plan {
                owner: config.owner.clone(),
                ..p.clone()
            },
            Plan {
                operator: p.worker.clone(),
                ..p.clone()
            },
            Plan {
                operator: config.asset.clone(),
                ..p.clone()
            },
            Plan {
                worker: budget.clone(),
                ..p.clone()
            },
            Plan {
                source: 2,
                ..p.clone()
            },
            Plan {
                source: 3,
                ..p.clone()
            },
            Plan {
                nonce: zero.clone(),
                ..p.clone()
            },
            Plan {
                policy: zero,
                ..p.clone()
            },
            Plan {
                policy: Digest::from_array(&e, &[255; 32]),
                ..p.clone()
            },
            Plan {
                work_secs: 9,
                ..p.clone()
            },
            Plan {
                work_secs: 601,
                ..p.clone()
            },
            Plan {
                file_secs: 9,
                ..p.clone()
            },
            Plan {
                file_secs: 301,
                ..p.clone()
            },
        ] {
            assert_eq!(check(&vec![&e, invalid], cap), Err(Error::Terms));
        }
        let mut book = Plan {
            source: 2,
            ..p.clone()
        };
        for i in 1..=4 {
            book.tickets.push_back(Digest::from_array(&e, &[i; 32]));
        }
        assert_eq!(check(&vec![&e, book.clone()], 44 * XLM), Ok(()));
        for i in [0, 1] {
            book.tickets.set(3, Digest::from_array(&e, &[i; 32]));
            assert_eq!(check(&vec![&e, book.clone()], 44 * XLM), Err(Error::Terms));
        }
    }
}

fn wasm(name: &str) -> std::vec::Vec<u8> {
    std::fs::read(std::format!(
        "../../target/wasm32v1-none/release/steed_{name}.wasm"
    ))
    .expect("run stellar contract build --locked first")
}

fn digest(e: &Env, value: &Value) -> Digest {
    let mut bytes = [0; 32];
    hex::decode_to_slice(value.as_str().unwrap(), &mut bytes).unwrap();
    Digest::from_array(e, &bytes)
}

// Public fixture uses three openings from this contract's exact four-ticket
// plan at NOW and the pinned payments release. The proof is for revision zero.
fn vector(e: &Env, data: &Value) -> (VerificationKey, Proof, Vec<Digest>) {
    fn take<const N: usize>(e: &Env, src: &mut &[u8]) -> BytesN<N> {
        let (part, rest) = src.split_at(N);
        *src = rest;
        BytesN::from_array(e, part.try_into().unwrap())
    }
    let bytes = hex::decode(data["vector"].as_str().unwrap()).unwrap();
    let mut src = bytes.as_slice();
    let key = VerificationKey {
        alpha: take(e, &mut src),
        beta: take(e, &mut src),
        gamma: take(e, &mut src),
        delta: take(e, &mut src),
        ic: Vec::from_array(e, core::array::from_fn::<_, 7, _>(|_| take(e, &mut src))),
    };
    let proof = Proof {
        a: take(e, &mut src),
        b: take(e, &mut src),
        c: take(e, &mut src),
    };
    let signals = Vec::from_array(e, core::array::from_fn::<_, 6, _>(|_| take(e, &mut src)));
    assert!(src.is_empty());
    (key, proof, signals)
}

fn seed(e: &Env) -> Address {
    use std::rc::Rc;
    let sender = Address::from_str(
        e,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    );
    let xdr::ScAddress::Account(account_id) = xdr::ScAddress::from(&sender) else {
        panic!()
    };
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id,
            balance: 1000 * XLM as i64,
            flags: 0,
            home_domain: Default::default(),
            inflation_dest: None,
            num_sub_entries: 0,
            seq_num: xdr::SequenceNumber(0),
            thresholds: xdr::Thresholds([1; 4]),
            signers: xdr::VecM::default(),
            ext: xdr::AccountEntryExt::V0,
        }),
        last_modified_ledger_seq: 0,
        ext: xdr::LedgerEntryExt::V0,
    });
    e.host().add_ledger_entry(&key, &entry, None).unwrap();
    sender
}

struct Host {
    e: Env,
    data: Value,
    budget: Address,
    dispatcher: Address,
    owner: Address,
    sender: Address,
    core: Address,
    asset: Address,
}

impl Host {
    fn new(compiled: bool) -> Self {
        let e = env();
        let data: Value = serde_json::from_str(include_str!("../fixtures/three.json")).unwrap();
        let address = |k: &str| Address::from_str(&e, data[k].as_str().unwrap());
        let core = address("core");
        let budget = address("budget");
        let owner = Address::generate(&e);
        let dispatcher = Address::generate(&e);
        let sender = seed(&e);
        let asset = e
            .deployer()
            .with_stellar_asset(Bytes::from_array(&e, &[0; 4]))
            .deploy();
        let (key, _, _) = vector(&e, &data);
        let payments = e.register(wasm("verifier").as_slice(), (key,));
        let v1 = V1 {
            asset: asset.clone(),
            flight: Address::generate(&e),
            payments,
            sensor: Digest::from_array(&e, &[1; 32]),
            dock: Digest::from_array(&e, &[2; 32]),
            observer: Digest::from_array(&e, &[3; 32]),
        };
        // The real v1 bytes must be present even in a native Dispatch test.
        e.register_at(&core, wasm("settlement").as_slice(), (v1,));
        if compiled {
            e.register_at(&budget, wasm("dispatch").as_slice(), (&core, &owner));
        } else {
            e.register_at(&budget, Dispatch, (&core, &owner));
        }
        e.set_auths(&[]);
        Self {
            e,
            data,
            budget,
            dispatcher,
            owner,
            sender,
            core,
            asset,
        }
    }

    fn c(&self) -> DispatchClient<'_> {
        DispatchClient::new(&self.e, &self.budget)
    }

    fn v1(&self) -> SteedClient<'_> {
        SteedClient::new(&self.e, &self.core)
    }

    fn book(&self) -> Plan {
        let value = &self.data;
        let addr = |k: &str| Address::from_str(&self.e, value[k].as_str().unwrap());
        let mut tickets = Vec::new(&self.e);
        for t in value["tickets"].as_array().unwrap() {
            tickets.push_back(digest(&self.e, t));
        }
        Plan {
            sponsor: self.budget.clone(),
            owner: self.budget.clone(),
            source: 2,
            operator: addr("operator"),
            worker: addr("worker"),
            nonce: digest(&self.e, &value["nonce"]),
            policy: digest(&self.e, &value["policy"]),
            tickets,
            work_secs: 600,
            file_secs: 300,
        }
    }

    fn top_up(&self, amount: i128) {
        TokenClient::new(&self.e, &self.asset)
            .mock_all_auths()
            .transfer(&self.sender, &self.budget, &amount);
        assert_eq!(
            self.e.auths(),
            std::vec![(
                self.sender.clone(),
                AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        self.asset.clone(),
                        symbol_short!("transfer"),
                        (&self.sender, &self.budget, amount).into_val(&self.e)
                    )),
                    sub_invocations: std::vec![],
                }
            )]
        );
        self.e.set_auths(&[]);
    }

    fn balance(&self, address: &Address) -> i128 {
        TokenClient::new(&self.e, &self.asset).balance(address)
    }

    fn authorize(&self, who: &Address, method: &'static str, args: Vec<Val>) {
        self.e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &self.budget,
                fn_name: method,
                args,
                sub_invokes: &[],
            },
        }]);
    }

    fn grant(&self, expected: u32, cap: i128, plans: &Vec<Plan>) -> u32 {
        let expiry = NOW + DAY;
        let args = (expected, &self.dispatcher, expiry, cap, plans).into_val(&self.e);
        self.authorize(&self.owner, "grant", args);
        let generation = self
            .c()
            .grant(&expected, &self.dispatcher, &expiry, &cap, plans);
        self.event(Granted {
            generation,
            dispatcher: self.dispatcher.clone(),
            expires_at: expiry,
            cap,
            count: plans.len(),
        });
        generation
    }

    fn launch_auth(&self, generation: u32, slot: u32) {
        self.authorize(
            &self.dispatcher,
            "launch",
            (generation, slot).into_val(&self.e),
        );
    }

    fn event(&self, event: impl Event) {
        assert_eq!(
            self.e.events().all().filter_by_contract(&self.budget),
            [event.to_xdr(&self.e, &self.budget)]
        );
    }
}

macro_rules! paired {
    ($($case:ident),+ $(,)?) => {
        mod native {
            $(
                #[test]
                #[ignore = "requires the pinned settlement and verifier Wasm"]
                fn $case() { super::$case(&super::Host::new(false)); }
            )+
        }
        mod wasm {
            $(
                #[test]
                #[ignore = "requires stellar contract build --locked"]
                fn $case() { super::$case(&super::Host::new(true)); }
            )+
        }
    };
}

paired!(
    only_the_signed_plan_is_launchable,
    deadlines_and_cancellation_retire_prior_authority,
    failed_funding_rolls_back_every_slot_write,
    refunds_cannot_reopen_spending_authority,
    stopping_an_earlier_job_preserves_earned_fees,
);

fn only_the_signed_plan_is_launchable(h: &Host) {
    let c = h.c();
    let e = &h.e;
    assert_eq!(
        c.config(),
        Config {
            core: h.core.clone(),
            owner: h.owner.clone(),
            asset: h.asset.clone()
        }
    );
    let initial = c.status();
    assert!(!initial.active && !initial.cancelled);
    assert_eq!(
        (initial.generation, initial.count, initial.balance),
        (0, 0, 0)
    );
    assert_eq!(initial.dispatcher, h.owner);
    assert_eq!(c.try_plan(&0), Err(Ok(Error::Slot)));
    let p = flight(e, &h.budget, 1);
    let plans = vec![e, p.clone(), h.book()];
    let cap = 144 * XLM;
    let expiry = NOW + DAY;
    h.top_up(cap);
    let args: Vec<Val> = (0u32, &h.dispatcher, expiry, cap, &plans).into_val(e);
    h.authorize(&h.dispatcher, "grant", args.clone());
    assert!(c
        .try_grant(&0, &h.dispatcher, &expiry, &cap, &plans)
        .is_err());
    h.authorize(&h.owner, "grant", args.clone());
    assert!(c
        .try_grant(&0, &h.dispatcher, &expiry, &(cap - 1), &plans)
        .is_err());
    let mut changed = p.clone();
    changed.operator = Address::generate(e);
    h.authorize(&h.owner, "grant", args);
    assert!(c
        .try_grant(
            &0,
            &h.dispatcher,
            &expiry,
            &cap,
            &vec![e, changed, h.book()]
        )
        .is_err());
    assert_eq!(c.status().generation, 0);
    assert_eq!(h.grant(0, cap, &plans), 1);
    assert_eq!(c.plan(&0), p);
    assert_eq!(c.plan(&1), h.book());
    h.launch_auth(1, 0);
    assert!(c.try_launch(&1, &1).is_err());
    h.authorize(&h.owner, "launch", (1u32, 0u32).into_val(e));
    assert!(c.try_launch(&1, &0).is_err());
    h.launch_auth(1, u32::MAX);
    assert_eq!(c.try_launch(&1, &u32::MAX), Err(Ok(Error::Slot)));
    assert_eq!(h.balance(&h.budget), cap);
    h.launch_auth(1, 0);
    let id = c.launch(&1, &0);
    h.event(Launched {
        generation: 1,
        slot: 0,
        id: id.clone(),
        reserve: 100 * XLM,
    });
    assert_eq!(h.balance(&h.budget), 44 * XLM);
    assert_eq!(h.balance(&h.core), 100 * XLM);
    let job = h.v1().get(&id);
    assert_eq!(job.plan.sponsor, h.budget);
    assert_eq!(job.plan.owner, h.budget);
    assert_eq!(job.plan.operator, p.operator);
    let first = c.status();
    assert!(first.active);
    assert_eq!((first.committed, first.used), (100 * XLM, 1));
    h.launch_auth(1, 0);
    assert_eq!(c.try_launch(&1, &0), Err(Ok(Error::Used)));
    assert_eq!(c.status(), first);
}

fn deadlines_and_cancellation_retire_prior_authority(h: &Host) {
    let c = h.c();
    let e = &h.e;
    let cap = 100 * XLM;
    let plans = vec![e, flight(e, &h.budget, 2)];
    let expiry = NOW + DAY;
    h.top_up(cap);
    let request = |generation: u32, end: u64| {
        h.authorize(
            &h.owner,
            "grant",
            (generation, &h.dispatcher, end, cap, &plans).into_val(e),
        );
        c.try_grant(&generation, &h.dispatcher, &end, &cap, &plans)
    };
    assert_eq!(request(0, NOW), Err(Ok(Error::Expired)));
    assert_eq!(request(0, expiry + 1), Err(Ok(Error::Expired)));
    assert_eq!(request(0, expiry), Ok(Ok(1)));
    assert_eq!(request(1, expiry), Err(Ok(Error::Active)));
    h.authorize(&h.dispatcher, "cancel", (1u32,).into_val(e));
    assert!(c.try_cancel(&1).is_err());
    h.authorize(&h.owner, "cancel", (1u32,).into_val(e));
    c.cancel(&1);
    h.event(Cancelled { generation: 1 });
    assert!(c.status().cancelled);
    h.launch_auth(1, 0);
    assert_eq!(c.try_launch(&1, &0), Err(Ok(Error::Cancelled)));
    assert_eq!(request(0, expiry), Err(Ok(Error::Stale)));
    assert_eq!(request(1, expiry), Ok(Ok(2)));
    h.launch_auth(1, 0);
    assert_eq!(c.try_launch(&1, &0), Err(Ok(Error::Stale)));
    h.authorize(&h.owner, "cancel", (1u32,).into_val(e));
    assert_eq!(c.try_cancel(&1), Err(Ok(Error::Stale)));
    e.ledger().set_timestamp(expiry - 1);
    assert!(c.status().active);
    h.authorize(&h.owner, "withdraw", (2u32, cap).into_val(e));
    assert_eq!(c.try_withdraw(&2, &cap), Err(Ok(Error::Active)));
    e.ledger().set_timestamp(expiry);
    assert!(!c.status().active);
    h.launch_auth(2, 0);
    assert_eq!(c.try_launch(&2, &0), Err(Ok(Error::Expired)));
    h.authorize(&h.owner, "withdraw", (1u32, cap).into_val(e));
    assert_eq!(c.try_withdraw(&1, &cap), Err(Ok(Error::Stale)));
    h.authorize(&h.owner, "withdraw", (2u32, cap).into_val(e));
    c.withdraw(&2, &cap);
    assert_eq!(h.balance(&h.owner), cap);
    assert_eq!(h.balance(&h.budget), 0);
}

fn failed_funding_rolls_back_every_slot_write(h: &Host) {
    let c = h.c();
    let e = &h.e;
    let cap = 100 * XLM;
    let plans = vec![e, flight(e, &h.budget, 3)];
    h.grant(0, cap, &plans);
    h.top_up(cap - 1);
    let before = c.status();
    h.launch_auth(1, 0);
    assert_eq!(c.try_launch(&1, &0), Err(Ok(Error::Balance)));
    assert_eq!(c.status(), before);
    h.top_up(1);
    h.launch_auth(1, 0);
    let id = c.launch(&1, &0);
    h.top_up(cap);
    // A later grant cannot reuse an existing v1 job nonce. This fails in
    // the nested call, after Dispatch has tentatively reserved the slot.
    h.grant(1, cap, &plans);
    let second = c.status();
    h.launch_auth(2, 0);
    let rejected = c.try_launch(&2, &0);
    assert!(rejected.is_err());
    assert!(e.events().all().events().is_empty());
    assert_eq!(c.status(), second);
    assert_eq!(h.balance(&h.core), cap);
    assert_eq!(h.v1().get(&id).revision, 0);
}

fn refunds_cannot_reopen_spending_authority(h: &Host) {
    let c = h.c();
    let e = &h.e;
    let cap = 100 * XLM;
    h.top_up(cap);
    h.grant(
        0,
        cap,
        &vec![e, flight(e, &h.budget, 6), flight(e, &h.budget, 7)],
    );
    h.launch_auth(1, 1);
    let id = c.launch(&1, &1);
    let used = c.status();
    assert_eq!(
        (used.used, used.committed, used.active, used.balance),
        (2, cap, false, 0)
    );
    e.set_auths(&[]);
    e.ledger().set_timestamp(NOW + 900);
    let refund = h.v1().close(&id);
    assert_eq!((refund.refunded, refund.principal_back), (cap, 0));
    assert_eq!(
        c.status(),
        Status {
            balance: cap,
            ..used
        }
    );
    h.launch_auth(1, 0);
    assert_eq!(c.try_launch(&1, &0), Err(Ok(Error::Limit)));
    assert_eq!(h.balance(&h.core), 0);
    // Neither the third-party depositor nor the dispatcher can redirect an exit.
    h.authorize(&h.dispatcher, "withdraw", (1u32, cap).into_val(e));
    assert!(c.try_withdraw(&1, &cap).is_err());
    h.authorize(&h.owner, "withdraw", (1u32, cap - 1).into_val(e));
    assert!(c.try_withdraw(&1, &cap).is_err());
    for amount in [-1, 0, cap + 1] {
        h.authorize(&h.owner, "withdraw", (1u32, amount).into_val(e));
        assert_eq!(c.try_withdraw(&1, &amount), Err(Ok(Error::Balance)));
    }
    h.authorize(&h.owner, "withdraw", (1u32, cap).into_val(e));
    c.withdraw(&1, &cap);
    h.event(Withdrawn {
        generation: 1,
        owner: h.owner.clone(),
        amount: cap,
    });
    assert_eq!(h.balance(&h.owner), cap);
    assert_eq!(h.balance(&h.sender), 900 * XLM);
    assert_eq!(h.balance(&h.dispatcher), 0);
    assert_eq!(h.balance(&h.budget), 0);
}

fn stopping_an_earlier_job_preserves_earned_fees(h: &Host) {
    let c = h.c();
    let e = &h.e;
    let v1 = h.v1();
    let p = h.book();
    let cap = 144 * XLM;
    h.top_up(cap);
    h.grant(0, cap, &vec![e, p.clone(), flight(e, &h.budget, 9)]);
    h.launch_auth(1, 0);
    let id = c.launch(&1, &0);
    assert_eq!(id, digest(e, &h.data["id"]));
    assert_eq!(v1.get(&id).terms, digest(e, &h.data["terms"]));
    let pay = |index: u32| {
        let recipient = &h.data["recipients"][index as usize];
        let to = Address::from_str(e, recipient["to"].as_str().unwrap());
        let salt = digest(e, &recipient["salt"]);
        e.mock_auths(&[MockAuth {
            address: &p.worker,
            invoke: &MockAuthInvoke {
                contract: &h.core,
                fn_name: "pay_once",
                args: (&id, index, &to, &salt).into_val(e),
                sub_invokes: &[],
            },
        }]);
        let result = v1.try_pay_once(&id, &index, &to, &salt);
        assert_eq!(h.balance(&to), if index == 3 { 0 } else { 10 * XLM });
        result
    };
    for index in 0..3 {
        pay(index).unwrap().unwrap();
    }
    h.authorize(&h.owner, "cancel", (1u32,).into_val(e));
    c.cancel(&1);
    assert!(!v1.get(&id).revoked);
    h.grant(1, 100 * XLM, &vec![e, flight(e, &h.budget, 10)]);
    h.authorize(&h.dispatcher, "stop", (&id,).into_val(e));
    assert!(c.try_stop(&id).is_err());
    assert!(!v1.get(&id).revoked);
    e.ledger().set_timestamp(NOW + 1);
    h.authorize(&h.owner, "stop", (&id,).into_val(e));
    c.stop(&id);
    h.event(Stopped { id: id.clone() });
    assert_eq!(v1.get(&id).revoked_at, NOW + 1);
    assert_eq!(pay(3), Err(Ok(steed_settlement::Error::Revoked)));
    e.set_auths(&[]);
    let (_, proof, signals) = vector(e, &h.data);
    let mut wrong = signals.clone();
    wrong.set(0, Digest::from_array(e, &[0; 32]));
    assert!(v1.try_claim(&id, &0, &proof, &wrong).is_err());
    assert_eq!(h.balance(&p.operator), 0);
    let row = v1.claim(&id, &0, &proof, &signals);
    assert_eq!(
        (row.paid, row.principal, row.closed),
        (3 * XLM, 30 * XLM, false)
    );
    assert_eq!(h.balance(&p.operator), 3 * XLM);
    assert_eq!(h.balance(&h.core), 11 * XLM);
    assert_eq!(h.balance(&h.budget), 100 * XLM);
    e.ledger().set_timestamp(NOW + 900);
    let refund = v1.close(&id);
    assert_eq!((refund.refunded, refund.principal_back), (XLM, 10 * XLM));
    assert_eq!(h.balance(&h.core), 0);
    assert_eq!(h.balance(&h.budget), 111 * XLM);
    assert_eq!(h.balance(&p.operator), 3 * XLM);
    assert_eq!(v1.receipt(&id, &1), row);
    assert_eq!(v1.try_close(&id), Err(Ok(steed_settlement::Error::Closed)));
    let next = c.status();
    assert!(next.active);
    assert_eq!((next.generation, next.committed, next.used), (2, 0, 0));
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn classic_owner_can_dispatch_directly_and_no_other_budget_can_stop_the_job() {
    let h = Host::new(true);
    let e = &h.e;
    let owner = &h.sender;
    let code = wasm("dispatch");
    let budget = e.register(code.as_slice(), (&h.core, owner));
    let c = DispatchClient::new(e, &budget);
    let amount = 100 * XLM;
    let expires = NOW + 60;
    let plans = vec![e, flight(e, &budget, 42)];
    let check_auth = |name: Symbol, args: Vec<Val>| {
        assert_eq!(
            e.auths(),
            std::vec![(
                owner.clone(),
                AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((budget.clone(), name, args)),
                    sub_invocations: std::vec![],
                }
            )]
        );
    };
    TokenClient::new(e, &h.asset)
        .mock_all_auths()
        .transfer(owner, &budget, &amount);
    assert_eq!(
        c.mock_all_auths()
            .grant(&0, owner, &expires, &amount, &plans),
        1
    );
    check_auth(
        symbol_short!("grant"),
        (0u32, owner, expires, amount, &plans).into_val(e),
    );
    let id = c.mock_all_auths().launch(&1, &0);
    check_auth(symbol_short!("launch"), (1u32, 0u32).into_val(e));
    h.authorize(&h.owner, "stop", (&id,).into_val(e));
    assert!(h.c().try_stop(&id).is_err());
    assert!(!h.v1().get(&id).revoked);
    c.mock_all_auths().stop(&id);
    check_auth(symbol_short!("stop"), (&id,).into_val(e));
    assert!(h.v1().get(&id).revoked);
    e.set_auths(&[]);
    e.ledger().set_timestamp(NOW + 900);
    h.v1().close(&id);
    c.mock_all_auths().withdraw(&1, &amount);
    check_auth(symbol_short!("withdraw"), (1u32, amount).into_val(e));
    assert_eq!(h.balance(owner), 1000 * XLM);
    assert_eq!(h.balance(&budget), 0);
}

#[test]
#[ignore = "requires stellar contract build --locked"]
#[should_panic(expected = "Error(Contract, #201)")]
fn refuses_an_unrelated_executable() {
    let h = Host::new(true);
    h.e.register(wasm("dispatch").as_slice(), (&h.budget, &h.owner));
}

#[test]
#[ignore = "requires stellar contract build --locked"]
#[should_panic(expected = "Error(Contract, #201)")]
fn refuses_the_correct_core_with_a_different_asset() {
    let h = Host::new(true);
    let mut config = h.v1().config();
    config.asset = Address::generate(&h.e);
    let other = h.e.register(wasm("settlement").as_slice(), (config,));
    h.e.register(wasm("dispatch").as_slice(), (other, &h.owner));
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn restoring_a_budget_preserves_its_generation_and_refund_rights() {
    use soroban_sdk::testutils::storage::Instance;
    let h = Host::new(true);
    let cap = 100 * XLM;
    h.top_up(cap);
    h.grant(0, cap, &vec![&h.e, flight(&h.e, &h.budget, 8)]);
    h.launch_auth(1, 0);
    let id = h.c().launch(&1, &0).to_array();
    let ttl =
        h.e.as_contract(&h.budget, || h.e.storage().instance().get_ttl());
    assert!(ttl >= KEEP / 2);
    // Preserve the SDK's mock signer nonce sequence across the host restart.
    let mut snapshot = h.e.to_snapshot();
    snapshot.ledger.sequence_number += ttl + 1;
    snapshot.ledger.timestamp += 5 * u64::from(ttl + 1);
    let mut e = Env::from_snapshot(snapshot);
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.set_auths(&[]);
    let budget = Address::from_str(&e, h.data["budget"].as_str().unwrap());
    let c = DispatchClient::new(&e, &budget);
    let status = c.status();
    assert_eq!(
        (status.generation, status.used, status.committed),
        (1, 1, cap)
    );
    assert!(!status.active);
    let config = c.config();
    let v1 = SteedClient::new(&e, &config.core);
    let id = Digest::from_array(&e, &id);
    assert_eq!(v1.close(&id).refunded, cap);
    assert_eq!(
        c.status(),
        Status {
            balance: cap,
            ..status
        }
    );
    e.mock_auths(&[MockAuth {
        address: &config.owner,
        invoke: &MockAuthInvoke {
            contract: &budget,
            fn_name: "withdraw",
            args: (1u32, cap).into_val(&e),
            sub_invokes: &[],
        },
    }]);
    c.withdraw(&1, &cap);
    assert_eq!(
        TokenClient::new(&e, &config.asset).balance(&config.owner),
        cap
    );
    assert_eq!(c.status().balance, 0);
}
