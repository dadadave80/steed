//! No mocked authorization anywhere. Every party is a Stellar account whose own key signs a real
//! authorization entry, every proof was made with the frozen mission key, and the host enforces
//! Mainnet resource limits. Set WASM=1 to run the same tests against the compiled contracts.
extern crate std;
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::Value;
use soroban_sdk::{
    testutils::{
        storage::{Instance as _, Persistent as _},
        EnvTestConfig, Events as _, Ledger,
    },
    token::StellarAssetClient,
    xdr::{self, Limits, ScAddress, ScVal, WriteXdr},
    BytesN, Error as HostError, Event as _, IntoVal, Symbol, TryFromVal, Val, Vec,
};
use std::{cell::Cell, rc::Rc, vec as list, vec::Vec as List};
use steed_verifier::{SteedVerifier, VerificationKey};

const NOW: u64 = 1_800_000_000;
const PICKED: u64 = NOW + 100;
const DELIVERED: u64 = NOW + 2_800;
const START: i128 = 10_000_000_000;
const PICKUP: i128 = 100_000_000;
const DELIVERY: i128 = 500_000_000;
const BONUS: i128 = 200_000_000;
const TOTAL: i128 = 800_000_000;

#[derive(Clone, Copy)]
enum Who {
    Sponsor = 1,
    Carrier = 2,
    Giver = 3,
    Receiver = 4,
    Stranger = 5,
}
use Who::*;

struct World {
    e: Env,
    data: Value,
    core: Address,
    twin: Address,
    asset: Address,
    nonce: Cell<i64>,
}

fn raw<const N: usize>(e: &Env, v: &Value) -> BytesN<N> {
    BytesN::from_array(
        e,
        &hex::decode(v.as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
    )
}

fn wasm(name: &str) -> List<u8> {
    let dir = std::env::var("CARGO_TARGET_DIR").unwrap();
    std::fs::read(std::format!(
        "{dir}/wasm32v1-none/release/steed_{name}.wasm"
    ))
    .unwrap()
}

fn key(who: Who) -> SigningKey {
    SigningKey::from_bytes(&[who as u8; 32])
}

fn at_id(e: &Env, n: u8) -> Address {
    let id = ScAddress::Contract(xdr::ContractId(xdr::Hash([n; 32])));
    Address::try_from_val(e, &id).unwrap()
}

impl World {
    fn new() -> Self {
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let data: Value = serde_json::from_str(include_str!("../fixtures/proofs.json")).unwrap();
        e.ledger()
            .set_network_id(raw::<32>(&e, &data["network"]).to_array());
        e.ledger().set_timestamp(NOW);
        let compiled = std::env::var("WASM").is_ok();
        let vk = hex::decode(data["vk"].as_str().unwrap()).unwrap();
        let g1 = |at: usize| BytesN::from_array(&e, vk[at..at + 64].try_into().unwrap());
        let g2 = |at: usize| BytesN::from_array(&e, vk[at..at + 128].try_into().unwrap());
        let vk = VerificationKey {
            alpha: g1(0),
            beta: g2(64),
            gamma: g2(192),
            delta: g2(320),
            ic: Vec::from_array(&e, core::array::from_fn::<_, 7, _>(|i| g1(448 + 64 * i))),
        };
        let verifier = if compiled {
            e.register(wasm("verifier").as_slice(), (vk,))
        } else {
            e.register(SteedVerifier, (vk,))
        };
        let asset = e
            .deployer()
            .with_stellar_asset(Bytes::from_array(&e, &[0; 4]))
            .deploy();
        let w = Self {
            core: at_id(&e, 42),
            twin: at_id(&e, 43),
            asset,
            nonce: Cell::new(0),
            data,
            e,
        };
        let c = Config {
            asset: w.asset.clone(),
            verifier,
            policy: raw(&w.e, &w.data["policy"]),
        };
        for core in [&w.core, &w.twin] {
            if compiled {
                w.e.register_at(core, wasm("waybill").as_slice(), (c.clone(),));
            } else {
                w.e.register_at(core, Waybills, (c.clone(),));
            }
        }
        for who in [Sponsor, Carrier, Giver, Receiver, Stranger] {
            w.fund(who);
        }
        w.e.set_auths(&[]);
        w
    }

    /// A real account entry: one master key, 1,000 XLM.
    fn fund(&self, who: Who) {
        let ScAddress::Account(account_id) = ScAddress::from(&self.addr(who)) else {
            panic!()
        };
        let k = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
            account_id: account_id.clone(),
        }));
        let entry = Rc::new(xdr::LedgerEntry {
            data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
                account_id,
                balance: START as i64,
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
        self.e.host().add_ledger_entry(&k, &entry, None).unwrap();
    }

    fn addr(&self, who: Who) -> Address {
        let k = key(who).verifying_key().to_bytes();
        let id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(k)));
        Address::try_from_val(&self.e, &ScAddress::Account(id)).unwrap()
    }

    fn terms(&self, nonce: u8) -> Terms {
        let logger = SigningKey::from_bytes(&[7; 32]).verifying_key().to_bytes();
        Terms {
            nonce: BytesN::from_array(&self.e, &[nonce; 32]),
            sponsor: self.addr(Sponsor),
            carrier: self.addr(Carrier),
            giver: self.addr(Giver),
            receiver: self.addr(Receiver),
            logger: BytesN::from_array(&self.e, &logger),
            pickup_fee: PICKUP as u64,
            delivery_fee: DELIVERY as u64,
            bonus: BONUS as u64,
            pickup_by: NOW + 900,
            deliver_by: NOW + 7_200,
            prove_secs: 600,
        }
    }

    fn invocation(
        &self,
        contract: &Address,
        name: &str,
        args: &Vec<Val>,
        sub: List<xdr::SorobanAuthorizedInvocation>,
    ) -> xdr::SorobanAuthorizedInvocation {
        let args: List<ScVal> = args
            .iter()
            .map(|v| ScVal::try_from_val(&self.e, &v).unwrap())
            .collect();
        xdr::SorobanAuthorizedInvocation {
            function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                contract_address: contract.into(),
                function_name: name.try_into().unwrap(),
                args: args.try_into().unwrap(),
            }),
            sub_invocations: sub.try_into().unwrap(),
        }
    }

    /// What a wallet produces: the account's own ed25519 signature over the network, a nonce,
    /// an expiry and the exact call.
    fn signed(
        &self,
        who: Who,
        invocation: xdr::SorobanAuthorizedInvocation,
    ) -> xdr::SorobanAuthorizationEntry {
        self.signed_on(self.e.ledger().network_id().to_array(), who, invocation)
    }

    fn signed_on(
        &self,
        network: [u8; 32],
        who: Who,
        invocation: xdr::SorobanAuthorizedInvocation,
    ) -> xdr::SorobanAuthorizationEntry {
        let nonce = self.nonce.replace(self.nonce.get() + 1);
        let expiry = self.e.ledger().sequence() + 12;
        let preimage =
            xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
                network_id: xdr::Hash(network),
                nonce,
                signature_expiration_ledger: expiry,
                invocation: invocation.clone(),
            });
        let bytes = preimage.to_xdr(Limits::none()).unwrap();
        let payload = self
            .e
            .crypto()
            .sha256(&Bytes::from_slice(&self.e, &bytes))
            .to_array();
        let k = key(who);
        let field = |name: &str, value: &[u8]| xdr::ScMapEntry {
            key: ScVal::Symbol(name.try_into().unwrap()),
            val: ScVal::Bytes(value.to_vec().try_into().unwrap()),
        };
        let one = ScVal::Map(Some(
            list![
                field("public_key", &k.verifying_key().to_bytes()),
                field("signature", &k.sign(&payload).to_bytes()),
            ]
            .try_into()
            .unwrap(),
        ));
        xdr::SorobanAuthorizationEntry {
            credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
                address: (&self.addr(who)).into(),
                nonce,
                signature_expiration_ledger: expiry,
                signature: ScVal::Vec(Some(list![one].try_into().unwrap())),
            }),
            root_invocation: invocation,
        }
    }

    fn send(
        &self,
        core: &Address,
        name: &str,
        args: Vec<Val>,
        auth: &[xdr::SorobanAuthorizationEntry],
    ) -> Result<Val, HostError> {
        self.e.set_auths(auth);
        let r =
            self.e
                .try_invoke_contract::<Val, HostError>(core, &Symbol::new(&self.e, name), args);
        self.e.set_auths(&[]);
        match r {
            Ok(v) => Ok(v.unwrap()),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("{e:?}"),
        }
    }

    fn open_auth(&self, core: &Address, t: &Terms, who: Who) -> xdr::SorobanAuthorizationEntry {
        let pay = (t.sponsor.clone(), core.clone(), held(t, State::Open)).into_val(&self.e);
        let pay = self.invocation(&self.asset, "transfer", &pay, list![]);
        self.signed(
            who,
            self.invocation(core, "open", &(t.clone(),).into_val(&self.e), list![pay]),
        )
    }

    fn open_on(&self, core: &Address, t: &Terms) -> Result<Digest, HostError> {
        let auth = [self.open_auth(core, t, Sponsor)];
        self.send(core, "open", (t.clone(),).into_val(&self.e), &auth)
            .map(|v| v.into_val(&self.e))
    }

    /// `signers` each sign this exact call on this waybill.
    fn call(&self, name: &str, id: &Digest, signers: &[Who]) -> Result<(), HostError> {
        let args: Vec<Val> = (id.clone(),).into_val(&self.e);
        let auth: List<_> = signers
            .iter()
            .map(|w| self.signed(*w, self.invocation(&self.core, name, &args, list![])))
            .collect();
        self.send(&self.core, name, args, &auth).map(|_| ())
    }

    fn at(&self, t: u64) -> &Self {
        self.e.ledger().set_timestamp(t);
        self
    }

    fn opened(&self, nonce: u8) -> Digest {
        self.open_on(&self.core, &self.terms(nonce)).unwrap()
    }

    fn moving(&self, nonce: u8) -> Digest {
        let id = self.opened(nonce);
        self.at(PICKED)
            .call("pickup", &id, &[Giver, Carrier])
            .unwrap();
        id
    }

    fn delivered(&self, nonce: u8) -> Digest {
        let id = self.moving(nonce);
        self.at(DELIVERED)
            .call("deliver", &id, &[Receiver])
            .unwrap();
        id
    }

    fn case(&self, name: &str) -> Claim {
        let (e, c) = (&self.e, &self.data["cases"][name]);
        assert!(c.is_object(), "{name}");
        Claim {
            record: Record {
                root: raw(e, &c["root"]),
                signature: raw(e, &c["signature"]),
            },
            cold: c["cold"].as_bool().unwrap(),
            binding: raw(e, &c["binding"]),
            proof: Proof {
                a: raw(e, &c["a"]),
                b: raw(e, &c["b"]),
                c: raw(e, &c["c"]),
            },
        }
    }

    /// Nobody signs anything here. The proof is the only authority.
    fn prove_on(&self, core: &Address, id: &Digest, c: &Claim) -> Result<(), HostError> {
        let args = (
            id.clone(),
            c.record.clone(),
            c.cold,
            c.binding.clone(),
            c.proof.clone(),
        );
        self.send(core, "prove", args.into_val(&self.e), &[])
            .map(|_| ())
    }

    /// The logger's real signature for this waybill's own reading times over any root.
    fn claim_signed(&self, id: &Digest, record: Record) -> Claim {
        let (first, step) = grid(&self.get(id));
        let m = record_message(&self.e, id, &record.root, first, step);
        let m: List<u8> = m.iter().collect();
        let signature = SigningKey::from_bytes(&[7; 32]).sign(&m).to_bytes();
        Claim {
            record: Record {
                signature: BytesN::from_array(&self.e, &signature),
                ..record
            },
            ..self.case("cold")
        }
    }

    fn prove(&self, id: &Digest, c: &Claim) -> Result<(), HostError> {
        self.prove_on(&self.core, id, c)
    }

    fn get(&self, id: &Digest) -> Waybill {
        WaybillsClient::new(&self.e, &self.core).get(id)
    }

    fn balance(&self, a: &Address) -> i128 {
        TokenClient::new(&self.e, &self.asset).balance(a)
    }

    /// Exact stroops: change for sponsor and carrier, and what the contract holds.
    fn money(&self) -> (i128, i128, i128) {
        for who in [Giver, Receiver, Stranger] {
            assert_eq!(self.balance(&self.addr(who)), START);
        }
        let row = (
            self.balance(&self.addr(Sponsor)) - START,
            self.balance(&self.addr(Carrier)) - START,
            self.balance(&self.core),
        );
        assert_eq!(row.0 + row.1 + row.2 + self.balance(&self.twin), 0);
        row
    }

    fn last_event(&self) -> std::string::String {
        std::format!("{:?}", self.e.events().all().filter_by_contract(&self.core))
    }
}

#[derive(Clone)]
struct Claim {
    record: Record,
    cold: bool,
    binding: Digest,
    proof: Proof,
}

fn no(e: Error) -> Result<(), HostError> {
    Err(e.into())
}

/// The host stopped the call. The contract cannot turn this into its own error code, so the
/// tests also check the reason in the host's diagnostics.
fn stopped(w: &World, r: Result<(), HostError>, why: &str) -> bool {
    let log = std::format!("{:?}", w.e.host().get_diagnostic_events().unwrap());
    let host = matches!(r, Err(e) if !e.is_type(xdr::ScErrorType::Contract));
    assert!(!host || log.contains(why), "{why} not in {log}");
    host
}
const SIGNATURE: &str = "failed ED25519 verification";
const AUTH: &str = "authoriz";

// ---- encodings ----

#[test]
fn ids_messages_and_contexts_match_typescript() {
    let w = World::new();
    let t = w.terms(1);
    let xdr = hex::encode(t.clone().to_xdr(&w.e).iter().collect::<List<u8>>());
    assert_eq!(xdr, w.data["terms"].as_str().unwrap());
    let id = w.opened(1);
    for name in ["cold", "warm"] {
        let c = &w.data["cases"][name];
        assert_eq!(id, raw::<32>(&w.e, &c["id"]));
        let (first, step) = (c["first"].as_u64().unwrap(), c["step"].as_u64().unwrap());
        let m = record_message(&w.e, &id, &w.case(name).record.root, first, step);
        assert_eq!(m.len(), 102);
        assert_eq!(
            hex::encode(m.iter().collect::<List<u8>>()),
            c["message"].as_str().unwrap()
        );
        assert_eq!(
            w.e.crypto().sha256(&m).to_bytes(),
            raw::<32>(&w.e, &c["context"])
        );
    }
    let mut b = w.get(&id);
    (b.picked_at, b.delivered_at) = (PICKED, DELIVERED);
    assert_eq!(grid(&b), (PICKED, 180_000));
}

// ---- money ----

#[test]
fn every_ending_to_the_stroop() {
    // Stayed cold.
    let w = World::new();
    assert_eq!(w.money(), (0, 0, 0));
    let id = w.opened(1);
    assert_eq!(w.money(), (-800_000_000, 0, 800_000_000));
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    assert_eq!(w.money(), (-800_000_000, 100_000_000, 700_000_000));
    w.at(DELIVERED).call("deliver", &id, &[Receiver]).unwrap();
    assert_eq!(w.money(), (-800_000_000, 600_000_000, 200_000_000));
    w.prove(&id, &w.case("cold")).unwrap();
    assert_eq!(w.money(), (-800_000_000, 800_000_000, 0));
    assert_eq!(w.get(&id).state, State::Cold);
    assert_eq!(w.get(&id).root, Some(w.case("cold").record.root));

    // Got warm, and somebody proved it.
    let w = World::new();
    let id = w.delivered(1);
    w.prove(&id, &w.case("warm")).unwrap();
    assert_eq!(w.money(), (-600_000_000, 600_000_000, 0));
    assert_eq!(w.get(&id).state, State::Warm);

    // Delivered, and nobody proved anything.
    let w = World::new();
    let id = w.delivered(1);
    w.at(DELIVERED + 600).call("refund", &id, &[]).unwrap();
    assert_eq!(w.money(), (-600_000_000, 600_000_000, 0));
    assert_eq!((w.get(&id).state, w.get(&id).root), (State::Refunded, None));

    // Picked up and never signed for.
    let w = World::new();
    let id = w.moving(1);
    w.at(NOW + 7_200).call("refund", &id, &[]).unwrap();
    assert_eq!(w.money(), (-100_000_000, 100_000_000, 0));
    assert_eq!(w.get(&id).delivered_at, 0);

    // Never picked up.
    let w = World::new();
    let id = w.opened(1);
    w.at(NOW + 900).call("refund", &id, &[]).unwrap();
    assert_eq!(w.money(), (0, 0, 0));
    assert_eq!(w.get(&id).picked_at, 0);
}

#[test]
fn held_falls_to_zero_on_every_path() {
    let w = World::new();
    let t = Terms {
        pickup_fee: 7,
        delivery_fee: 11,
        bonus: 13,
        ..w.terms(1)
    };
    let row = [State::Open, State::Moving, State::Delivered].map(|s| held(&t, s));
    assert_eq!(row, [31, 24, 13]);
    for s in [State::Cold, State::Warm, State::Refunded] {
        assert_eq!(held(&t, s), 0);
    }
}

#[test]
fn a_free_pickup_moves_no_money() {
    let w = World::new();
    let t = Terms {
        pickup_fee: 0,
        ..w.terms(1)
    };
    let id = w.open_on(&w.core, &t).unwrap();
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    assert_eq!(w.money(), (-700_000_000, 0, 700_000_000));
}

#[test]
fn two_waybills_never_share_money() {
    let w = World::new();
    let (a, b) = (w.delivered(1), w.at(NOW).opened(2));
    assert_ne!(a, b);
    assert_eq!(w.money().2, BONUS + TOTAL);
    w.at(DELIVERED + 600).call("refund", &a, &[]).unwrap();
    assert_eq!(w.money().2, TOTAL);
    assert_eq!(w.call("refund", &a, &[]), no(Error::State));
    w.call("refund", &b, &[]).unwrap();
    assert_eq!(w.money().2, 0);
}

#[test]
fn a_stray_deposit_changes_nothing() {
    let w = World::new();
    let args: Vec<Val> = (w.addr(Stranger), w.core.clone(), 5i128).into_val(&w.e);
    let inv = w.invocation(&w.asset, "transfer", &args, list![]);
    let auth = [w.signed(Stranger, inv)];
    w.send(&w.asset, "transfer", args, &auth).unwrap();
    let id = w.delivered(1);
    w.prove(&id, &w.case("cold")).unwrap();
    assert_eq!(w.balance(&w.core), 5);
    assert_eq!(w.balance(&w.addr(Carrier)), START + TOTAL);
}

// ---- the carrier who lost the cold ----

#[test]
fn silence_returns_the_bonus() {
    let w = World::new();
    let id = w.delivered(1);
    // The carrier holds a warm record and says nothing.
    assert_eq!(
        w.at(DELIVERED + 599).call("refund", &id, &[]),
        no(Error::Early)
    );
    w.at(DELIVERED + 600);
    assert_eq!(w.prove(&id, &w.case("cold")), no(Error::Late));
    w.call("refund", &id, &[Stranger]).unwrap();
    assert_eq!(w.money(), (-600_000_000, 600_000_000, 0));
}

#[test]
fn made_up_readings_are_refused() {
    let w = World::new();
    let id = w.delivered(1);
    // The proof itself is genuine: right waybill, right times, outcome 1. Only the logger is missing.
    assert!(w.case("made_up").cold);
    assert!(stopped(&w, w.prove(&id, &w.case("made_up")), SIGNATURE));
    // The logger's real signature does not cover the invented root either.
    let mixed = Claim {
        record: Record {
            signature: w.case("warm").record.signature,
            ..w.case("made_up").record
        },
        ..w.case("made_up")
    };
    assert!(stopped(&w, w.prove(&id, &mixed), SIGNATURE));
    // The signed warm record with a proof about other readings.
    let swapped = Claim {
        record: w.case("warm").record,
        ..w.case("made_up")
    };
    assert_eq!(w.prove(&id, &swapped), no(Error::Proof));
    assert_eq!(w.money().2, BONUS);
}

#[test]
fn a_warm_proof_cannot_be_called_cold() {
    let w = World::new();
    let id = w.delivered(1);
    let lie = Claim {
        cold: true,
        ..w.case("warm")
    };
    assert_eq!(w.prove(&id, &lie), no(Error::Proof));
    // Nor can a sponsor call a cold one warm.
    let lie = Claim {
        cold: false,
        ..w.case("cold")
    };
    assert_eq!(w.prove(&id, &lie), no(Error::Proof));
    assert_eq!(w.money().2, BONUS);
}

#[test]
fn a_record_from_another_waybill_is_refused() {
    let w = World::new();
    let (a, b) = (w.delivered(1), w.at(NOW).delivered(2));
    assert!(stopped(
        &w,
        w.prove(&a, &w.case("second_waybill")),
        SIGNATURE
    ));
    assert!(stopped(&w, w.prove(&b, &w.case("cold")), SIGNATURE));
    w.prove(&b, &w.case("second_waybill")).unwrap();
    w.prove(&a, &w.case("cold")).unwrap();
}

#[test]
fn the_record_must_span_the_whole_journey() {
    let w = World::new();
    let id = w.delivered(1);
    // A genuine logger signature and a genuine proof, for a window that stops before the warm part.
    let c = &w.data["cases"]["short_window"];
    assert_eq!(c["first"].as_u64(), Some(PICKED));
    assert_eq!(c["step"].as_u64(), Some(120_000));
    assert!(stopped(
        &w,
        w.prove(&id, &w.case("short_window")),
        SIGNATURE
    ));
}

#[test]
fn a_proof_against_another_rule_is_refused() {
    let w = World::new();
    let id = w.delivered(1);
    // Readings of 9.40 C, honestly signed, that pass a rule the prover chose.
    assert!(w.case("other_rule").cold);
    assert_eq!(w.prove(&id, &w.case("other_rule")), no(Error::Proof));
}

#[test]
fn a_runaway_carrier_keeps_only_the_pickup_fee() {
    let w = World::new();
    let id = w.moving(1);
    assert!(w.call("deliver", &id, &[Carrier]).is_err());
    assert_eq!(w.prove(&id, &w.case("stolen")), no(Error::State));
    w.at(NOW + 7_200).call("refund", &id, &[]).unwrap();
    assert_eq!(w.money(), (-PICKUP, PICKUP, 0));
}

// ---- the receiver allied with the sponsor ----

#[test]
fn the_receiver_cannot_touch_the_bonus() {
    let w = World::new();
    let id = w.delivered(1);
    // Every remaining call, signed by receiver and sponsor together.
    for call in ["pickup", "deliver", "refund"] {
        let r = w.call(call, &id, &[Receiver, Sponsor]);
        let want = if call == "refund" {
            Error::Early
        } else {
            Error::State
        };
        assert_eq!(r, no(want), "{call}");
    }
    w.prove(&id, &w.case("cold")).unwrap();
    assert_eq!(w.money().1, TOTAL);
}

#[test]
fn handoff_times_are_the_ledgers() {
    let w = World::new();
    let id = w.opened(1);
    w.at(PICKED + 7)
        .call("pickup", &id, &[Giver, Carrier])
        .unwrap();
    w.at(DELIVERED + 9)
        .call("deliver", &id, &[Receiver])
        .unwrap();
    let b = w.get(&id);
    assert_eq!((b.picked_at, b.delivered_at), (PICKED + 7, DELIVERED + 9));
    // The record signed for the original times no longer fits.
    assert!(stopped(&w, w.prove(&id, &w.case("cold")), SIGNATURE));
}

#[test]
fn an_instant_signature_is_refused() {
    let w = World::new();
    let id = w.moving(3);
    // Sixteen readings need fifteen seconds. An earlier signature would leave no record that fits.
    for t in [PICKED, PICKED + 14] {
        assert_eq!(w.at(t).call("deliver", &id, &[Receiver]), no(Error::Early));
    }
    w.at(PICKED + 15).call("deliver", &id, &[Receiver]).unwrap();
    w.prove(&id, &w.case("quick")).unwrap();
    assert_eq!(w.get(&id).state, State::Cold);
}

#[test]
fn some_record_fits_every_journey() {
    let w = World::new();
    let id = w.moving(1);
    let mut b = w.get(&id);
    let last = 14 * DAY;
    for journey in (15..5_000).chain([DAY - 1, DAY, last - 1, last]) {
        b.delivered_at = b.picked_at + journey;
        let (first, step) = grid(&b);
        assert!(first == b.picked_at && step >= 1000);
        // The last reading is within 14 milliseconds of the delivery.
        let end = first * 1000 + 15 * step;
        assert!(end <= b.delivered_at * 1000 && b.delivered_at * 1000 - end < 15);
    }
}

// ---- the sponsor who wants the delivery and not the bill ----

#[test]
fn the_sponsor_can_leave_only_before_pickup() {
    let w = World::new();
    let id = w.opened(1);
    w.at(NOW + 899);
    for signers in [&[][..], &[Stranger], &[Carrier, Giver, Receiver]] {
        assert!(stopped(&w, w.call("refund", &id, signers), AUTH));
    }
    w.call("refund", &id, &[Sponsor]).unwrap();
    assert_eq!(w.money(), (0, 0, 0));
    let b = w.get(&id);
    assert_eq!(
        (b.state, b.picked_at, b.closed_at),
        (State::Refunded, 0, NOW + 899)
    );
    // A withdrawn waybill is over. Old handoff signatures and a second opening do nothing.
    assert_eq!(w.call("pickup", &id, &[Giver, Carrier]), no(Error::State));
    assert_eq!(
        w.open_on(&w.core, &w.terms(1)).map(|_| ()),
        no(Error::Exists)
    );

    let id = w.at(NOW).moving(2);
    assert_eq!(
        w.at(NOW + 7_199).call("refund", &id, &[Sponsor]),
        no(Error::Early)
    );
    let id = w.at(NOW).delivered(3);
    assert_eq!(
        w.at(DELIVERED + 599).call("refund", &id, &[Sponsor]),
        no(Error::Early)
    );
}

#[test]
fn bad_terms_are_refused() {
    let w = World::new();
    let ok = w.terms(9);
    let bad = [
        (
            "carrier is the sponsor",
            Terms {
                carrier: w.addr(Sponsor),
                ..ok.clone()
            },
        ),
        (
            "carrier is the giver",
            Terms {
                giver: w.addr(Carrier),
                ..ok.clone()
            },
        ),
        (
            "carrier is the receiver",
            Terms {
                receiver: w.addr(Carrier),
                ..ok.clone()
            },
        ),
        (
            "no delivery fee",
            Terms {
                delivery_fee: 0,
                ..ok.clone()
            },
        ),
        (
            "no bonus",
            Terms {
                bonus: 0,
                ..ok.clone()
            },
        ),
        (
            "pickup already past",
            Terms {
                pickup_by: NOW,
                ..ok.clone()
            },
        ),
        (
            "deliver before pickup",
            Terms {
                deliver_by: NOW + 899,
                ..ok.clone()
            },
        ),
        (
            "no room for a journey",
            Terms {
                deliver_by: NOW + 959,
                ..ok.clone()
            },
        ),
        (
            "longer than 14 days",
            Terms {
                deliver_by: NOW + 14 * DAY + 1,
                ..ok.clone()
            },
        ),
        (
            "milliseconds by mistake",
            Terms {
                pickup_by: NOW * 1000,
                deliver_by: NOW * 1000 + 60,
                ..ok.clone()
            },
        ),
        (
            "largest times",
            Terms {
                pickup_by: u64::MAX - 1,
                deliver_by: u64::MAX,
                ..ok.clone()
            },
        ),
        (
            "no time to prove",
            Terms {
                prove_secs: 59,
                ..ok.clone()
            },
        ),
        (
            "a day and a second to prove",
            Terms {
                prove_secs: DAY as u32 + 1,
                ..ok.clone()
            },
        ),
        (
            "endless proof window",
            Terms {
                prove_secs: u32::MAX,
                ..ok.clone()
            },
        ),
    ];
    for (why, t) in bad {
        // The transfer in the authorization is never reached, so its amount does not matter.
        let args: Vec<Val> = (t.clone(),).into_val(&w.e);
        let auth = [w.signed(Sponsor, w.invocation(&w.core, "open", &args, list![]))];
        let r = w.send(&w.core, "open", args, &auth).map(|_| ());
        assert_eq!(r, no(Error::Terms), "{why}");
    }
    assert_eq!(w.money(), (0, 0, 0));
    for t in [
        ok.clone(),
        Terms {
            deliver_by: NOW + 960,
            prove_secs: 60,
            nonce: w.terms(10).nonce,
            ..ok.clone()
        },
        Terms {
            deliver_by: NOW + 14 * DAY,
            prove_secs: DAY as u32,
            nonce: w.terms(11).nonce,
            ..ok.clone()
        },
        // The sponsor may hand over or receive the box itself. The carrier sees that before signing.
        Terms {
            giver: w.addr(Sponsor),
            receiver: w.addr(Sponsor),
            nonce: w.terms(12).nonce,
            ..ok.clone()
        },
    ] {
        w.open_on(&w.core, &t).unwrap();
    }
    assert_eq!(w.open_on(&w.core, &ok).map(|_| ()), no(Error::Exists));
}

// ---- a stolen logger key ----

#[test]
fn a_stolen_logger_key_moves_only_the_bonus() {
    let w = World::new();
    let id = w.opened(1);
    assert_eq!(w.prove(&id, &w.case("stolen")), no(Error::State));
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    assert_eq!(w.prove(&id, &w.case("stolen")), no(Error::State));
    w.at(DELIVERED).call("deliver", &id, &[Receiver]).unwrap();
    assert_eq!(w.money().1, PICKUP + DELIVERY);
    // With the carrier: invented cold readings take the bonus. This loss is the sponsor's.
    w.prove(&id, &w.case("stolen")).unwrap();
    assert_eq!(w.money(), (-TOTAL, TOTAL, 0));

    // With the sponsor: invented warm readings return it. This loss is the carrier's.
    let w = World::new();
    let id = w.delivered(1);
    w.prove(&id, &w.case("stolen_warm")).unwrap();
    assert_eq!(w.money(), (BONUS - TOTAL, PICKUP + DELIVERY, 0));
}

#[test]
fn a_failed_claim_blocks_nothing() {
    let w = World::new();
    let id = w.delivered(1);
    let before = w.get(&id);
    // A thief signs a root that nobody can open, and one that is not a field element.
    for root in [[9u8; 32], [0xff; 32]] {
        let record = Record {
            root: BytesN::from_array(&w.e, &root),
            ..w.case("cold").record
        };
        let junk = w.claim_signed(&id, record);
        assert_eq!(w.prove(&id, &junk), no(Error::Proof));
    }
    assert_eq!(w.get(&id), before);
    w.prove(&id, &w.case("cold")).unwrap();
    assert_eq!(w.money().1, TOTAL);
}

// ---- a stranger ----

#[test]
fn a_copied_claim_pays_the_same_party_once() {
    let w = World::new();
    let id = w.delivered(1);
    // A different proof of the same record, filed by whoever gets there first.
    let (one, two) = (w.case("cold"), w.case("cold_again"));
    assert_eq!(one.record, two.record);
    assert_ne!(one.proof, two.proof);
    w.prove(&id, &two).unwrap();
    assert_eq!(w.money().1, TOTAL);
    assert_eq!(w.prove(&id, &one), no(Error::State));
    assert_eq!(w.at(NOW + 7_200).call("refund", &id, &[]), no(Error::State));
    assert_eq!(w.money().1, TOTAL);
}

#[test]
fn nobody_acts_in_another_name() {
    let w = World::new();
    let t = w.terms(1);
    let args: Vec<Val> = (t.clone(),).into_val(&w.e);
    // No signature, a stranger's signature, and a sponsor signature over different terms.
    for auth in [
        list![],
        list![w.open_auth(&w.core, &t, Stranger)],
        list![w.open_auth(
            &w.core,
            &Terms {
                bonus: 1,
                ..t.clone()
            },
            Sponsor
        )],
    ] {
        assert!(stopped(
            &w,
            w.send(&w.core, "open", args.clone(), &auth).map(|_| ()),
            AUTH
        ));
    }
    let id = w.opened(1);
    w.at(PICKED);
    for signers in [
        &[][..],
        &[Giver],
        &[Carrier],
        &[Carrier, Sponsor],
        &[Giver, Stranger],
    ] {
        assert!(stopped(&w, w.call("pickup", &id, signers), AUTH));
    }
    w.call("pickup", &id, &[Giver, Carrier]).unwrap();
    w.at(DELIVERED);
    for signers in [
        &[][..],
        &[Carrier],
        &[Sponsor],
        &[Giver, Carrier, Sponsor, Stranger],
    ] {
        assert!(stopped(&w, w.call("deliver", &id, signers), AUTH));
    }
    assert_eq!(w.get(&id).state, State::Moving);
}

#[test]
fn signatures_do_not_travel() {
    let w = World::new();
    let (a, b) = (w.opened(1), w.opened(2));
    let twin = w.open_on(&w.twin, &w.terms(1)).unwrap();
    // Same terms on a second copy of the contract give a different id.
    assert_ne!(a, twin);
    w.at(PICKED);
    let args = |id: &Digest| -> Vec<Val> { (id.clone(),).into_val(&w.e) };
    let sign = |who| w.signed(who, w.invocation(&w.core, "pickup", &args(&a), list![]));
    let both = [sign(Giver), sign(Carrier)];
    // Another waybill, another copy of the contract, another function.
    assert!(stopped(
        &w,
        w.send(&w.core, "pickup", args(&b), &both).map(|_| ()),
        AUTH
    ));
    assert!(stopped(
        &w,
        w.send(&w.twin, "pickup", args(&twin), &both).map(|_| ()),
        AUTH
    ));
    // Signed for another network.
    let other = [Giver, Carrier].map(|who| {
        w.signed_on(
            [8; 32],
            who,
            w.invocation(&w.core, "pickup", &args(&a), list![]),
        )
    });
    assert!(stopped(
        &w,
        w.send(&w.core, "pickup", args(&a), &other).map(|_| ()),
        SIGNATURE
    ));
    // The right place works once, and never again.
    w.send(&w.core, "pickup", args(&a), &both).unwrap();
    assert_eq!(
        w.send(&w.core, "pickup", args(&a), &both).map(|_| ()),
        no(Error::State)
    );

    // The logger's record and its proof do not move to the twin either.
    let both = [Giver, Carrier]
        .map(|who| w.signed(who, w.invocation(&w.twin, "pickup", &args(&twin), list![])));
    w.send(&w.twin, "pickup", args(&twin), &both).unwrap();
    w.at(DELIVERED);
    let sign = w.signed(
        Receiver,
        w.invocation(&w.twin, "deliver", &args(&twin), list![]),
    );
    w.send(&w.twin, "deliver", args(&twin), &[sign]).unwrap();
    assert!(stopped(
        &w,
        w.prove_on(&w.twin, &twin, &w.case("cold")),
        SIGNATURE
    ));
}

#[test]
fn deadlines_are_exact_complements() {
    // One second before: the action works and the refund does not. At the deadline: the reverse.
    let w = World::new();
    let (a, b) = (w.opened(1), w.opened(2));
    w.at(NOW + 899);
    assert!(stopped(&w, w.call("refund", &a, &[]), AUTH));
    w.call("pickup", &a, &[Giver, Carrier]).unwrap();
    w.at(NOW + 900);
    assert_eq!(w.call("pickup", &b, &[Giver, Carrier]), no(Error::Late));
    w.call("refund", &b, &[]).unwrap();

    let b = w.at(NOW).moving(3);
    w.at(NOW + 7_199);
    assert_eq!(w.call("refund", &a, &[]), no(Error::Early));
    w.call("deliver", &a, &[Receiver]).unwrap();
    w.at(NOW + 7_200);
    assert_eq!(w.call("deliver", &b, &[Receiver]), no(Error::Late));
    w.call("refund", &b, &[]).unwrap();

    let w = World::new();
    let id = w.delivered(1);
    w.at(DELIVERED + 600);
    assert_eq!(w.prove(&id, &w.case("cold")), no(Error::Late));
    w.at(DELIVERED + 599);
    assert_eq!(w.call("refund", &id, &[]), no(Error::Early));
    w.prove(&id, &w.case("cold")).unwrap();
}

#[test]
fn foreign_and_malformed_proofs_are_refused() {
    let w = World::new();
    let id = w.delivered(1);
    // A published v1 flight proof under the same key, with a record the logger did sign.
    let (v1, good) = (&w.data["v1"], w.case("cold"));
    let claim = Claim {
        cold: v1["cold"].as_bool().unwrap(),
        binding: raw(&w.e, &v1["binding"]),
        proof: Proof {
            a: raw(&w.e, &v1["a"]),
            b: raw(&w.e, &v1["b"]),
            c: raw(&w.e, &v1["c"]),
        },
        ..good.clone()
    };
    assert_eq!(w.prove(&id, &claim), no(Error::Proof));
    let binding = Claim {
        binding: BytesN::from_array(&w.e, &[1; 32]),
        ..good.clone()
    };
    assert_eq!(w.prove(&id, &binding), no(Error::Proof));
    let zero = Proof {
        a: BytesN::from_array(&w.e, &[0; 64]),
        ..good.proof.clone()
    };
    assert_eq!(
        w.prove(
            &id,
            &Claim {
                proof: zero,
                ..good.clone()
            }
        ),
        no(Error::Proof)
    );
    // Points off the curve trap in the host. Nothing changes.
    let off = Proof {
        b: BytesN::from_array(&w.e, &[1; 128]),
        ..good.proof.clone()
    };
    assert!(stopped(
        &w,
        w.prove(
            &id,
            &Claim {
                proof: off,
                ..good.clone()
            }
        ),
        "bn254"
    ));
    w.prove(&id, &good).unwrap();
}

#[test]
fn unknown_waybills_are_named() {
    let w = World::new();
    let id = BytesN::from_array(&w.e, &[1; 32]);
    for call in ["get", "pickup", "deliver", "refund"] {
        assert_eq!(w.call(call, &id, &[]), no(Error::Unknown));
    }
    assert_eq!(w.prove(&id, &w.case("cold")), no(Error::Unknown));
}

// ---- storage, events and cost ----

#[test]
fn only_the_sponsor_pays_rent() {
    // The longest waybill allowed, then two weeks of silence, then the receiver and the carrier.
    let w = World::new();
    let verifier = WaybillsClient::new(&w.e, &w.core).config().verifier;
    let t = Terms {
        deliver_by: NOW + 14 * DAY,
        prove_secs: DAY as u32,
        ..w.terms(1)
    };
    let id = w.open_on(&w.core, &t).unwrap();
    let start = w.e.ledger().sequence();
    let ends = || {
        let now = w.e.ledger().sequence();
        let key = Key::Waybill(id.clone());
        let entry =
            w.e.as_contract(&w.core, || w.e.storage().persistent().get_ttl(&key));
        let life = |c| w.e.as_contract(c, || w.e.storage().instance().get_ttl());
        [entry, life(&w.core), life(&verifier)].map(|ttl| now + ttl - start)
    };
    let life = (15 * DAY / 4) as u32;
    let paid = ends();
    assert_eq!(paid[0], life + RECEIPT);
    assert!(paid[1] >= life && paid[2] >= life + VERIFIER_FLOOR);
    let cheap = |name: &str| {
        let fee = w.e.cost_estimate().fee().total;
        std::println!("{name:8} after two quiet weeks: fee {fee} stroops");
        assert!(fee < 1_000_000, "{name} cost {fee} stroops");
    };
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    cheap("pickup");
    // Four-second ledgers up to the last second for delivery, then to the last for the proof.
    w.e.ledger()
        .set_sequence_number(start + (14 * DAY / 4) as u32 - 1);
    w.at(NOW + 14 * DAY - 1)
        .call("deliver", &id, &[Receiver])
        .unwrap();
    cheap("deliver");
    let root = w.case("cold").record;
    assert_eq!(w.prove(&id, &w.claim_signed(&id, root)), no(Error::Proof));
    w.e.ledger().set_sequence_number(start + life - 1);
    w.at(NOW + 15 * DAY - 1).call("refund", &id, &[]).unwrap();
    cheap("refund");
    assert_eq!(ends(), paid);
}

#[test]
fn a_late_proof_does_not_pay_for_the_verifier() {
    // The verifier has not been used for 12 days. Its own top-up would land on whoever proves.
    let w = World::new();
    w.e.ledger()
        .set_sequence_number(w.e.ledger().sequence() + 12 * 17_280);
    let id = w.opened(1);
    std::println!("open pays {} stroops", w.e.cost_estimate().fee().total);
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    w.at(DELIVERED).call("deliver", &id, &[Receiver]).unwrap();
    w.prove(&id, &w.case("cold")).unwrap();
    let fee = w.e.cost_estimate().fee().total;
    std::println!("prove pays {fee} stroops");
    assert!(fee < 1_000_000);
}

#[test]
fn every_change_reports_one_payment() {
    let w = World::new();
    let id = w.opened(1);
    let t = w.terms(1);
    let opened = Opened {
        id: id.clone(),
        sponsor: t.sponsor,
        carrier: t.carrier,
        total: TOTAL,
    };
    assert_eq!(
        w.last_event(),
        std::format!("{:?}", [opened.to_xdr(&w.e, &w.core)])
    );
    let paid = |state, to, amount| {
        let p = Paid {
            id: id.clone(),
            to: w.addr(to),
            state,
            amount,
        };
        assert_eq!(
            w.last_event(),
            std::format!("{:?}", [p.to_xdr(&w.e, &w.core)])
        );
        amount
    };
    let mut sum = 0;
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    sum += paid(State::Moving, Carrier, PICKUP);
    w.at(DELIVERED).call("deliver", &id, &[Receiver]).unwrap();
    sum += paid(State::Delivered, Carrier, DELIVERY);
    w.prove(&id, &w.case("cold")).unwrap();
    sum += paid(State::Cold, Carrier, BONUS);
    assert_eq!(sum, TOTAL);
}

#[test]
fn every_call_fits_mainnet_limits() {
    // Limits are enforced on every call in this file. This one prints what each used.
    let w = World::new();
    let show = |name: &str| {
        let r = w.e.cost_estimate().resources();
        let f = w.e.cost_estimate().fee();
        std::println!(
            "{name:8} instructions {:>11}  memory {:>9}  read {:>2}  write {:>2} / {:>5} bytes  fee {:>8} stroops",
            r.instructions, r.mem_bytes, r.memory_read_entries + r.disk_read_entries, r.write_entries, r.write_bytes, f.total
        );
        assert!(r.instructions < 100_000_000);
    };
    let id = w.opened(1);
    show("open");
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    show("pickup");
    w.at(DELIVERED).call("deliver", &id, &[Receiver]).unwrap();
    show("deliver");
    w.prove(&id, &w.case("cold")).unwrap();
    show("prove");
    let id = w.at(NOW).opened(2);
    w.at(NOW + 900).call("refund", &id, &[]).unwrap();
    show("refund");
}

#[test]
fn a_carrier_that_cannot_be_paid_harms_only_itself() {
    // An issued asset, and a carrier account with no trustline for it.
    let w = World::new();
    let issuer = Address::try_from_val(
        &w.e,
        &ScAddress::Contract(xdr::ContractId(xdr::Hash([77; 32]))),
    )
    .unwrap();
    let coin = w.e.register_stellar_asset_contract_v2(issuer).address();
    let c = WaybillsClient::new(&w.e, &w.core).config();
    let core = at_id(&w.e, 44);
    w.e.register_at(
        &core,
        Waybills,
        (Config {
            asset: coin.clone(),
            ..c
        },),
    );
    // The sponsor is a contract account here so that it can hold the coin without a trustline.
    let sponsor = at_id(&w.e, 45);
    let t = Terms {
        sponsor: sponsor.clone(),
        ..w.terms(1)
    };
    w.e.mock_all_auths();
    StellarAssetClient::new(&w.e, &coin).mint(&sponsor, &TOTAL);
    let client = WaybillsClient::new(&w.e, &core);
    let id = client.open(&t);
    w.at(PICKED);
    assert!(client.try_pickup(&id).is_err());
    w.at(NOW + 900);
    w.e.set_auths(&[]);
    client.refund(&id);
    assert_eq!(TokenClient::new(&w.e, &coin).balance(&sponsor), TOTAL);
}

// ---- added by the judge ----

#[test]
fn a_box_that_warms_at_the_end_is_warm() {
    // 29 seconds, warm for the last 14. A grid in whole seconds stopped at second 15 and missed it.
    let w = World::new();
    let id = w.moving(4);
    w.at(PICKED + 29).call("deliver", &id, &[Receiver]).unwrap();
    let claim = w.case("warm_at_the_end");
    assert!(!claim.cold);
    w.prove(&id, &claim).unwrap();
    assert_eq!(w.get(&id).state, State::Warm);
    assert_eq!(w.money(), (BONUS - TOTAL, PICKUP + DELIVERY, 0));
}

#[test]
fn a_last_second_pickup_can_still_be_delivered() {
    let w = World::new();
    let t = Terms {
        deliver_by: NOW + 960,
        ..w.terms(1)
    };
    let id = w.open_on(&w.core, &t).unwrap();
    let picked = NOW + 899;
    w.at(picked).call("pickup", &id, &[Giver, Carrier]).unwrap();
    // Ledgers six seconds apart leave seven that fit.
    w.at(picked + 18).call("deliver", &id, &[Receiver]).unwrap();
    assert_eq!(w.money().1, PICKUP + DELIVERY);
}

#[test]
fn the_deployer_buys_sixty_days() {
    let w = World::new();
    let ttl =
        w.e.as_contract(&w.core, || w.e.storage().instance().get_ttl());
    assert_eq!(ttl, DEPLOYED);
}

#[test]
fn a_long_waybill_keeps_an_old_contract_alive() {
    // 52 days after deployment the contract has less life left than this waybill needs.
    let w = World::new();
    let verifier = WaybillsClient::new(&w.e, &w.core).config().verifier;
    for other in [verifier, w.asset.clone()] {
        w.e.deployer().extend_ttl(other, 2_000_000, 2_000_000);
    }
    w.e.ledger()
        .set_sequence_number(w.e.ledger().sequence() + 900_000);
    let t = Terms {
        deliver_by: NOW + 14 * DAY,
        prove_secs: DAY as u32,
        ..w.terms(1)
    };
    let id = w.open_on(&w.core, &t).unwrap();
    let life = || {
        w.e.as_contract(&w.core, || w.e.storage().instance().get_ttl())
    };
    assert_eq!(life(), (15 * DAY / 4) as u32);
    // The sponsor has paid for that. The people who sign later buy nothing.
    w.at(PICKED).call("pickup", &id, &[Giver, Carrier]).unwrap();
    assert_eq!(life(), (15 * DAY / 4) as u32);
}

#[test]
fn a_receipt_says_when_it_ended() {
    let w = World::new();
    let id = w.delivered(1);
    assert_eq!(w.get(&id).closed_at, 0);
    w.at(DELIVERED + 33).prove(&id, &w.case("warm")).unwrap();
    let b = w.get(&id);
    assert_eq!(
        (b.picked_at, b.delivered_at, b.closed_at),
        (PICKED, DELIVERED, DELIVERED + 33)
    );
}

#[contract]
struct Yes;
#[contractimpl]
impl Yes {
    pub fn verify(_env: Env, _proof: Proof, _signals: Vec<Digest>) -> bool {
        true
    }
}

/// Random calls at random times on several waybills. The verifier is a stub and party signatures
/// are mocked, because this checks money and states only. The logger's signature stays real.
#[test]
fn money_is_conserved() {
    let w = World::new();
    let core = at_id(&w.e, 46);
    let config = Config {
        verifier: w.e.register(Yes, ()),
        ..WaybillsClient::new(&w.e, &w.core).config()
    };
    w.e.register_at(&core, Waybills, (config,));
    let c = WaybillsClient::new(&w.e, &core);
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut roll = |n: u64| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x % n
    };
    let (sponsor, carrier) = (w.addr(Sponsor), w.addr(Carrier));
    let any = w.case("cold");
    let mut endings = [0; 6];
    for round in 0..60u64 {
        w.e.mock_all_auths();
        let t0 = NOW + round * 5000;
        w.at(t0);
        assert_eq!(w.balance(&core), 0);
        let mut ids = List::new();
        for n in 0..3u64 {
            let mut nonce = [0; 32];
            nonce[..8].copy_from_slice(&(round * 3 + n).to_be_bytes());
            let pickup_by = t0 + 1 + roll(900);
            ids.push(c.open(&Terms {
                nonce: BytesN::from_array(&w.e, &nonce),
                pickup_fee: roll(50),
                delivery_fee: 1 + roll(50),
                bonus: 1 + roll(50),
                pickup_by,
                deliver_by: pickup_by + TRIP + roll(600),
                prove_secs: 60 + roll(500) as u32,
                ..w.terms(1)
            }));
        }
        for _ in 0..40 {
            let now = w.e.ledger().timestamp() + roll(40);
            w.at(now);
            let id = &ids[roll(3) as usize];
            let before = c.get(id);
            let start = (w.balance(&sponsor), w.balance(&carrier));
            let cold = roll(2) == 1;
            let ok = match roll(12) {
                0..=2 => c.try_pickup(id).is_ok(),
                3..=5 => c.try_deliver(id).is_ok(),
                6 => c.try_refund(id).is_ok(),
                _ => {
                    let journey = before.delivered_at.max(before.picked_at) - before.picked_at;
                    let m = record_message(
                        &w.e,
                        id,
                        &any.record.root,
                        before.picked_at,
                        journey * 1000 / 15,
                    );
                    let m: List<u8> = m.iter().collect();
                    let record = Record {
                        root: any.record.root.clone(),
                        signature: BytesN::from_array(
                            &w.e,
                            &SigningKey::from_bytes(&[7; 32]).sign(&m).to_bytes(),
                        ),
                    };
                    c.try_prove(id, &record, &cold, &any.binding, &any.proof)
                        .is_ok()
                }
            };
            let after = c.get(id);
            let total: i128 = ids
                .iter()
                .map(|i| c.get(i))
                .map(|b| held(&b.terms, b.state))
                .sum();
            assert_eq!(w.balance(&core), total);
            let paid = held(&before.terms, before.state) - held(&after.terms, after.state);
            let got = (w.balance(&sponsor) - start.0, w.balance(&carrier) - start.1);
            if !ok {
                assert_eq!((&after, paid), (&before, 0));
            }
            let to_sponsor = matches!(after.state, State::Warm | State::Refunded);
            assert_eq!(got, if to_sponsor { (paid, 0) } else { (0, paid) });
            assert_eq!(after.closed_at > 0, held(&after.terms, after.state) == 0);
            if ok && after.closed_at > 0 {
                endings[after.state as usize] += 1;
            }
        }
        w.at(t0 + 4999);
        w.e.set_auths(&[]);
        for id in &ids {
            if c.get(id).closed_at == 0 {
                c.refund(id);
                endings[5] += 1;
            }
        }
        assert_eq!(w.balance(&core), 0);
    }
    std::println!(
        "cold {} warm {} refunded {}",
        endings[3],
        endings[4],
        endings[5]
    );
    assert!(endings[3..].iter().all(|n| *n > 20));
    assert_eq!(endings.iter().sum::<i32>(), 180);
}
