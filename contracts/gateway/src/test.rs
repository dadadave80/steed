extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{
        storage::{Instance, Persistent},
        Address as _, AuthorizedFunction, AuthorizedInvocation, EnvTestConfig, Events, Ledger,
        MockAuth, MockAuthInvoke,
    },
    token::TokenClient,
    xdr, Bytes, Event, IntoVal, Map, Val, Vec,
};
use std::rc::Rc;
use steed_settlement::{Config as CoreConfig, SteedClient, STROOPS};

const START: u64 = 1_800_000_000;
const FUNDS: i128 = 1_000 * STROOPS;

fn wasm(name: &str) -> std::vec::Vec<u8> {
    std::fs::read(std::format!(
        "../../target/wasm32v1-none/release/steed_{name}.wasm"
    ))
    .expect("run stellar contract build --locked first")
}

// Seed one synthetic ledger account to exercise the actual native SAC and
// its nested authorizations, without creating any keypairs or network clients.
fn native_asset(env: &Env, sponsor: &Address) -> Address {
    let source = Address::from_str(
        env,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    );
    let xdr::ScAddress::Account(account_id) = xdr::ScAddress::from(&source) else {
        panic!()
    };
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id,
            balance: (FUNDS + 10 * STROOPS) as i64,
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
    env.host().add_ledger_entry(&key, &entry, None).unwrap();
    let asset = env
        .deployer()
        .with_stellar_asset(Bytes::from_array(env, &[0; 4]))
        .deploy();
    TokenClient::new(env, &asset)
        .mock_all_auths()
        .transfer(&source, sponsor, &FUNDS);
    asset
}

struct Host {
    env: Env,
    config: Config,
    gateway: Address,
    asset: Address,
    v1: Digest,
    v2: Digest,
}

impl Host {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(START);
        let addr = || Address::generate(&env);
        let digest = |n| Digest::from_array(&env, &[n; 32]);
        let sponsor = addr();
        let asset = native_asset(&env, &sponsor);
        let core = env.register(
            wasm("settlement").as_slice(),
            (CoreConfig {
                asset: asset.clone(),
                flight: addr(),
                payments: addr(),
                sensor: digest(1),
                dock: digest(2),
                observer: digest(3),
            },),
        );
        let config = Config {
            core,
            sponsor,
            proposer: addr(),
            approver: addr(),
        };
        let v1 = env
            .deployer()
            .upload_contract_wasm(wasm("admission").as_slice());
        let v2 = env
            .deployer()
            .upload_contract_wasm(wasm("admission_v2").as_slice());
        let gateway = env.register(
            wasm("gateway").as_slice(),
            (
                &config.core,
                &config.sponsor,
                &config.proposer,
                &config.approver,
                &v1,
            ),
        );
        env.set_auths(&[]);
        Self {
            env,
            config,
            gateway,
            asset,
            v1,
            v2,
        }
    }

    fn client(&self) -> GatewayClient<'_> {
        GatewayClient::new(&self.env, &self.gateway)
    }

    fn core(&self) -> SteedClient<'_> {
        SteedClient::new(&self.env, &self.config.core)
    }

    fn plan(&self, source: u32, file_secs: u32) -> Plan {
        let digest = |n| Digest::from_array(&self.env, &[n; 32]);
        let mut tickets = Vec::new(&self.env);
        if source != 1 {
            for n in 1..=4 {
                tickets.push_back(digest(n));
            }
        }
        Plan {
            nonce: digest(source as u8),
            sponsor: self.config.sponsor.clone(),
            owner: self.config.sponsor.clone(),
            operator: Address::generate(&self.env),
            worker: Address::generate(&self.env),
            source,
            policy: digest(5),
            tickets,
            work_secs: 600,
            file_secs,
        }
    }

    fn event(&self, event: impl Event) {
        assert_eq!(
            self.env.events().all().filter_by_contract(&self.gateway),
            [event.to_xdr(&self.env, &self.gateway)]
        );
    }

    fn balances(&self, held: i128) {
        let token = TokenClient::new(&self.env, &self.asset);
        assert_eq!(token.balance(&self.config.sponsor), FUNDS - held);
        assert_eq!(token.balance(&self.config.core), held);
        assert_eq!(token.balance(&self.gateway), 0);
        assert_eq!(token.balance(&self.client().policy()), 0);
    }

    fn installed(&self, active: &Digest, version: u32) {
        let c = self.client();
        assert_eq!(c.config(), self.config);
        assert_eq!(c.active(), *active);
        assert_eq!(c.version(), version);
        let child = c.policy();
        assert_eq!(
            child,
            self.env
                .deployer()
                .with_address(self.gateway.clone(), [0u8; 32])
                .deployed_address()
        );
        assert_eq!(child.executable(), Some(Executable::Wasm(active.clone())));
        self.env.as_contract(&self.gateway, || {
            assert_eq!(
                self.env.executable_refs().get(&tag(&self.env)),
                Some(active.clone())
            );
            let s = state(&self.env);
            assert_eq!(s.policy, child);
            assert_eq!(s.core_hash, code(&self.env, &self.config.core));
        });
        for source in 1..=3 {
            assert!(c.allows(&source, &600, &300));
        }
    }
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_upgrade_preserves_state_and_existing_funds() {
    let h = Host::new();
    let c = h.client();
    h.installed(&h.v1, 1);
    assert_eq!(c.pending(), None);
    let child = c.policy();
    for source in 1..=3 {
        assert!(c.allows(&source, &10, &10));
    }
    let p = h.plan(2, 59);
    let id = c.mock_all_auths().fund(&p, &h.v1);
    let job = h.core().get(&id);
    assert_eq!(job.plan.file_secs, 59);
    h.balances(44 * STROOPS);
    let ready = c.mock_all_auths().propose(&h.v2);
    assert_eq!(ready, START + 60);
    assert_eq!(
        c.pending(),
        Some(Proposal {
            next: h.v2.clone(),
            revision: 1,
            ready_at: ready,
            expires_at: START + 86_400
        })
    );
    h.installed(&h.v1, 1);
    h.env.ledger().set_timestamp(ready);
    assert_eq!(c.mock_all_auths().execute(&h.v2, &1), 2);
    h.event(Executed {
        revision: 1,
        previous: h.v1.clone(),
        next: h.v2.clone(),
        version: 2,
    });
    assert_eq!(c.pending(), None);
    assert_eq!(c.policy(), child);
    h.installed(&h.v2, 2);
    assert!(c.allows(&1, &10, &10));
    for source in [2, 3] {
        assert!(!c.allows(&source, &600, &59));
        assert!(c.allows(&source, &600, &60));
    }
    assert_eq!(h.core().get(&id).terms, job.terms);
    assert_eq!(h.core().get(&id).claim_end, job.claim_end);
    h.balances(44 * STROOPS);
    h.env.ledger().set_timestamp(job.claim_end);
    let row = h.core().close(&id);
    assert!(row.closed);
    h.balances(0);
}

fn rejected(error: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(error as u32)
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_exact_sponsor_tree_for_all_three_sources() {
    let h = Host::new();
    let env = &h.env;
    let c = h.client();
    let mut held = 0;
    for (source, xlm) in [(1, 100), (2, 44), (3, 4)] {
        let p = h.plan(source, 300);
        let amount = xlm * STROOPS;
        let sponsor = &h.config.sponsor;
        let core = &h.config.core;
        let root_args: Vec<Val> = (p.clone(), h.v1.clone()).into_val(env);
        let core_args: Vec<Val> = (p.clone(),).into_val(env);
        let transfer_args = (sponsor.clone(), core.clone(), amount).into_val(env);
        assert!(c.try_fund(&p, &h.v1).is_err());
        let missing_transfer = MockAuth {
            address: sponsor,
            invoke: &MockAuthInvoke {
                contract: &h.gateway,
                fn_name: "fund",
                args: root_args.clone(),
                sub_invokes: &[MockAuthInvoke {
                    contract: core,
                    fn_name: "fund",
                    args: core_args.clone(),
                    sub_invokes: &[],
                }],
            },
        };
        assert!(c
            .mock_auths(&[missing_transfer])
            .try_fund(&p, &h.v1)
            .is_err());
        h.balances(held);

        let id = c.mock_all_auths().fund(&p, &h.v1);
        let expected = AuthorizedInvocation {
            function: AuthorizedFunction::Contract((
                h.gateway.clone(),
                symbol_short!("fund"),
                root_args,
            )),
            sub_invocations: std::vec![AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    core.clone(),
                    symbol_short!("fund"),
                    core_args
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        h.asset.clone(),
                        symbol_short!("transfer"),
                        transfer_args
                    )),
                    sub_invocations: std::vec![],
                }],
            }],
        };
        assert_eq!(env.auths(), std::vec![(sponsor.clone(), expected)]);
        h.event(Admitted {
            id: id.clone(),
            expected: h.v1.clone(),
            version: 1,
        });
        let job = h.core().get(&id);
        assert_eq!(job.plan.source, source);
        assert_eq!(job.plan.sponsor, *sponsor);
        assert_eq!(job.plan.tickets, p.tickets);
        held += amount;
        assert!(c.mock_all_auths().try_fund(&p, &h.v1).is_err());
        h.balances(held);
    }
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_wrong_sponsor_wrong_hash_and_denials_never_debit() {
    let h = Host::new();
    let c = h.client().mock_all_auths();
    let p = h.plan(3, 59);
    let mut wrong = p.clone();
    wrong.sponsor = Address::generate(&h.env);
    assert_eq!(c.try_fund(&wrong, &h.v1), Err(Ok(rejected(Error::Sponsor))));
    wrong = p.clone();
    wrong.owner = Address::generate(&h.env);
    assert_eq!(
        c.try_fund(&wrong, &h.v1),
        Err(Ok(soroban_sdk::Error::from_contract_error(
            steed_settlement::Error::NoApproval as u32
        )))
    );
    wrong = p.clone();
    wrong.operator = c.policy();
    assert_eq!(c.try_fund(&wrong, &h.v1), Err(Ok(rejected(Error::Denied))));
    assert_eq!(c.try_fund(&p, &h.v2), Err(Ok(rejected(Error::Reference))));
    let ready = c.propose(&h.v2);
    h.env.ledger().set_timestamp(ready);
    c.execute(&h.v2, &1);
    assert_eq!(c.try_fund(&p, &h.v1), Err(Ok(rejected(Error::Reference))));
    assert_eq!(c.try_fund(&p, &h.v2), Err(Ok(rejected(Error::Denied))));
    h.balances(0);
    let mut permitted = p;
    permitted.file_secs = 60;
    c.fund(&permitted, &h.v2);
    h.balances(4 * STROOPS);
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_distinct_governance_roles_and_timelock() {
    let h = Host::new();
    let c = h.client();
    let next = &h.v2;
    let proposer = &h.config.proposer;
    let approver = &h.config.approver;
    assert!(c.try_propose(next).is_err());
    assert!(c
        .mock_auths(&[MockAuth {
            address: approver,
            invoke: &MockAuthInvoke {
                contract: &h.gateway,
                fn_name: "propose",
                args: (next,).into_val(&h.env),
                sub_invokes: &[]
            },
        }])
        .try_propose(next)
        .is_err());
    let ready = c.mock_all_auths().propose(next);
    assert_eq!(h.env.auths()[0].0, *proposer);
    assert_eq!(
        c.mock_all_auths().try_propose(next),
        Err(Ok(rejected(Error::Pending)))
    );
    assert!(c.try_cancel(next, &1).is_err());
    h.env.ledger().set_timestamp(ready - 1);
    assert_eq!(
        c.mock_all_auths().try_execute(next, &1),
        Err(Ok(rejected(Error::Early)))
    );
    h.env.ledger().set_timestamp(ready);
    assert!(c.try_execute(next, &1).is_err());
    assert!(c
        .mock_auths(&[MockAuth {
            address: proposer,
            invoke: &MockAuthInvoke {
                contract: &h.gateway,
                fn_name: "execute",
                args: (next, 1u32).into_val(&h.env),
                sub_invokes: &[]
            },
        }])
        .try_execute(next, &1)
        .is_err());
    assert_eq!(
        c.mock_all_auths().try_execute(&h.v1, &1),
        Err(Ok(rejected(Error::Stale)))
    );
    h.installed(&h.v1, 1);
    assert_eq!(c.mock_all_auths().execute(next, &1), 2);
    assert_eq!(h.env.auths()[0].0, *approver);
    assert_eq!(
        c.mock_all_auths().try_execute(next, &1),
        Err(Ok(rejected(Error::Stale)))
    );
    h.installed(&h.v2, 2);
    h.balances(0);
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_cancel_and_expiry_never_revive_old_approvals() {
    let h = Host::new();
    let c = h.client().mock_all_auths();
    let next = &h.v2;
    c.propose(next);
    assert_eq!(c.try_cancel(&h.v1, &1), Err(Ok(rejected(Error::Stale))));
    assert_eq!(c.try_cancel(next, &2), Err(Ok(rejected(Error::Stale))));
    c.cancel(next, &1);
    assert_eq!(h.env.auths()[0].0, h.config.proposer);
    assert_eq!(c.pending(), None);
    let ready = c.propose(next);
    let p = c.pending().unwrap();
    assert_eq!(p.revision, 2);
    h.env.ledger().set_timestamp(ready);
    assert_eq!(c.try_execute(next, &1), Err(Ok(rejected(Error::Stale))));
    assert_eq!(c.try_cancel(next, &1), Err(Ok(rejected(Error::Stale))));
    h.env.ledger().set_timestamp(p.expires_at - 1);
    assert_eq!(c.try_propose(next), Err(Ok(rejected(Error::Pending))));
    h.env.ledger().set_timestamp(p.expires_at);
    assert_eq!(c.try_execute(next, &2), Err(Ok(rejected(Error::Expired))));
    assert_eq!(c.pending(), Some(p.clone()));
    let renewed = c.propose(next);
    assert_eq!(renewed, p.expires_at + DELAY);
    assert_eq!(c.pending().unwrap().revision, 3);
    assert_eq!(c.try_execute(next, &2), Err(Ok(rejected(Error::Stale))));
    assert_eq!(c.try_execute(next, &3), Err(Ok(rejected(Error::Early))));
    h.installed(&h.v1, 1);
    h.env.ledger().set_timestamp(renewed);
    assert_eq!(c.execute(next, &3), 2);
    h.installed(&h.v2, 2);
    let rollback = c.propose(&h.v1);
    h.env.ledger().set_timestamp(rollback);
    assert_eq!(c.execute(&h.v1, &4), 3);
    h.installed(&h.v1, 3);
    h.balances(0);
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_candidate_must_be_a_compatible_policy() {
    let h = Host::new();
    let c = h.client().mock_all_auths();
    for candidate in [
        h.v1.clone(),
        code(&h.env, &h.config.core),
        code(&h.env, &h.gateway),
        Digest::from_array(&h.env, &[0; 32]),
    ] {
        assert_eq!(
            c.try_propose(&candidate),
            Err(Ok(rejected(Error::Candidate)))
        );
        assert_eq!(c.pending(), None);
    }
    let incompatible = h
        .env
        .deployer()
        .upload_contract_wasm(wasm("verifier").as_slice());
    let missing = Digest::from_array(&h.env, &[9; 32]);
    for next in [incompatible, missing] {
        let ready = c.propose(&next);
        let pending = c.pending().unwrap();
        h.env.ledger().set_timestamp(ready);
        assert!(c.try_execute(&next, &pending.revision).is_err());
        assert_eq!(c.pending(), Some(pending.clone()));
        h.installed(&h.v1, 1);
        c.cancel(&next, &pending.revision);
    }
    h.balances(0);
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_reference_drift_blocks_funding_and_readiness() {
    let h = Host::new();
    let c = h.client().mock_all_auths();
    let p = h.plan(1, 300);
    // Model a disagreement in a host fixture. There is no public gateway tag setter.
    h.env.as_contract(&h.gateway, || {
        h.env.executable_refs().set(&tag(&h.env), &h.v2);
    });
    assert_eq!(c.try_active(), Err(Ok(rejected(Error::Reference))));
    assert_eq!(
        c.try_allows(&1, &600, &300),
        Err(Ok(rejected(Error::Reference)))
    );
    assert_eq!(c.try_fund(&p, &h.v1), Err(Ok(rejected(Error::Reference))));
    assert_eq!(c.try_fund(&p, &h.v2), Err(Ok(rejected(Error::Reference))));
    h.balances(0);
}

#[test]
#[ignore = "requires stellar contract build --locked"]
#[should_panic(expected = "Error(Contract, #101)")]
fn wasm_constructor_requires_two_authorities() {
    let h = Host::new();
    let a = &h.config.approver;
    h.env.register(
        wasm("gateway").as_slice(),
        (&h.config.core, &h.config.sponsor, a, a, &h.v1),
    );
}

#[test]
#[ignore = "requires stellar contract build --locked"]
fn wasm_persistent_snapshot_and_reference_ttl() {
    let h = Host::new();
    let env = &h.env;
    let c = h.client().mock_all_auths();
    let child = c.policy();
    let snapshot = |revision: u32, pending: Option<Proposal>| {
        env.as_contract(&h.gateway, || {
            let store = env.storage().persistent();
            let actual: Map<Symbol, Val> = store.get(&symbol_short!("gateway")).unwrap();
            let expected: Map<Symbol, Val> = soroban_sdk::map![
                env,
                (symbol_short!("active"), h.v1.into_val(env)),
                (symbol_short!("config"), h.config.into_val(env)),
                (
                    symbol_short!("core_hash"),
                    code(env, &h.config.core).into_val(env)
                ),
                (symbol_short!("pending"), pending.into_val(env)),
                (symbol_short!("policy"), child.into_val(env)),
                (symbol_short!("revision"), revision.into_val(env)),
                (symbol_short!("version"), 1u32.into_val(env))
            ];
            assert_eq!(actual, expected);
            assert!(store.get_ttl(&KEY) >= KEEP / 2);
            assert!(env.storage().instance().get_ttl() >= KEEP / 2);
            assert!(
                env.executable_refs()
                    .get_ttl(&String::from_str(env, "admission"))
                    >= KEEP / 2
            );
        });
        env.as_contract(&child, || {
            assert!(env.storage().instance().get_ttl() >= KEEP / 2);
            assert!(env.storage().instance().all().is_empty());
        });
        // SDK 30's Persistent::all spans contracts. Filter the ledger by the child
        // address to check its only entry really is a stateless ExternalRef instance.
        let address = xdr::ScAddress::from(&child);
        let mut found = 0;
        for (_, item) in env.host().get_stored_entries().unwrap() {
            let Some((entry, _)) = item else { continue };
            let xdr::LedgerEntryData::ContractData(data) = &entry.data else {
                continue;
            };
            if data.contract != address {
                continue;
            }
            found += 1;
            assert_eq!(data.key, xdr::ScVal::LedgerKeyContractInstance);
            let xdr::ScVal::ContractInstance(instance) = &data.val else {
                panic!()
            };
            assert_eq!(
                instance.executable,
                xdr::ContractExecutable::ExternalRef(xdr::ContractExecutableExternalRef {
                    executable_owner: xdr::ScAddress::from(&h.gateway),
                    tag: xdr::ScString("admission".try_into().unwrap()),
                })
            );
        }
        assert_eq!(found, 1);
    };
    snapshot(0, None);
    let ready_at = c.propose(&h.v2);
    let expires_at = START + LIFETIME;
    h.event(Proposed {
        revision: 1,
        next: h.v2.clone(),
        ready_at,
        expires_at,
    });
    snapshot(
        1,
        Some(Proposal {
            revision: 1,
            next: h.v2.clone(),
            ready_at,
            expires_at,
        }),
    );
    c.cancel(&h.v2, &1);
    h.event(Cancelled {
        revision: 1,
        next: h.v2.clone(),
    });
    snapshot(1, None);
}
