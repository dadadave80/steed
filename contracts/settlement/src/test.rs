extern crate std;
use super::*;
use serde_json::Value;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger},
    token::TokenClient,
    xdr, Bytes, BytesN,
};
use steed_verifier::{SteedVerifier, VerificationKey};

fn account(env: &Env, address: &Value, balance: i64) {
    use std::rc::Rc;
    let a = Address::from_str(env, address.as_str().unwrap());
    let xdr::ScAddress::Account(account_id) = xdr::ScAddress::from(a) else {
        panic!()
    };
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id.clone(),
    }));
    let value = Rc::new(xdr::LedgerEntry {
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id,
            balance,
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
    env.host().add_ledger_entry(&key, &value, None).unwrap();
}
fn bytes<const N: usize>(env: &Env, input: &Value) -> BytesN<N> {
    let mut data = [0; N];
    hex::decode_to_slice(input.as_str().unwrap(), &mut data).unwrap();
    BytesN::from_array(env, &data)
}
fn take<const N: usize>(env: &Env, buf: &mut &[u8]) -> BytesN<N> {
    let (data, rest) = buf.split_at(N);
    *buf = rest;
    BytesN::from_array(env, data.try_into().unwrap())
}
fn vector(env: &Env, data: &Value) -> (VerificationKey, Proof, Vec<Digest>) {
    let raw = hex::decode(data["vector"].as_str().unwrap()).unwrap();
    let mut b = raw.as_slice();
    let key = VerificationKey {
        alpha: take(env, &mut b),
        beta: take(env, &mut b),
        gamma: take(env, &mut b),
        delta: take(env, &mut b),
        ic: Vec::from_array(env, core::array::from_fn::<_, 7, _>(|_| take(env, &mut b))),
    };
    let proof = Proof {
        a: take(env, &mut b),
        b: take(env, &mut b),
        c: take(env, &mut b),
    };
    let signals = Vec::from_array(env, core::array::from_fn::<_, 6, _>(|_| take(env, &mut b)));
    assert!(b.is_empty());
    (key, proof, signals)
}
struct Host {
    env: Env,
    data: Value,
    address: Address,
    asset: Address,
    now: u64,
}
impl Host {
    fn new(wasm: bool) -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
            ..Default::default()
        });
        let data: Value = serde_json::from_str(include_str!("../fixtures/cases.json")).unwrap();
        let now = data["now"].as_u64().unwrap();
        env.ledger()
            .set_network_id(bytes(&env, &data["network"]).to_array());
        env.ledger().set_timestamp(now);
        env.mock_all_auths();
        account(&env, &data["sponsor"], 1000 * STROOPS as i64);
        account(&env, &data["operator"], 2 * STROOPS as i64);
        for b in data["beneficiaries"].as_array().unwrap() {
            account(&env, &b["to"], 2 * STROOPS as i64);
        }
        let asset = env
            .deployer()
            .with_stellar_asset(Bytes::from_array(&env, &[0u8; 4]))
            .deploy();
        let register = |name: &str| {
            let (key, _, _) = vector(&env, &data[name]["proofs"][0]);
            if wasm {
                let code = std::fs::read("../../target/wasm32v1-none/release/steed_verifier.wasm")
                    .unwrap();
                env.register(code.as_slice(), (key,))
            } else {
                env.register(SteedVerifier, (key,))
            }
        };
        let settings = Config {
            asset: asset.clone(),
            flight: register("clean"),
            payments: register("book"),
            sensor: bytes(&env, &data["sensor"]),
            dock: bytes(&env, &data["dock"]),
            observer: bytes(&env, &data["observer"]),
        };
        let address = Address::from_str(&env, data["core"].as_str().unwrap());
        if wasm {
            let code =
                std::fs::read("../../target/wasm32v1-none/release/steed_settlement.wasm").unwrap();
            env.register_at(&address, code.as_slice(), (settings,));
        } else {
            env.register_at(&address, Steed, (settings,));
        }
        Self {
            env,
            data,
            address,
            asset,
            now,
        }
    }
    fn plan(&self, n: &str) -> Plan {
        let f = &self.data[n];
        let addr = |key: &str| Address::from_str(&self.env, self.data[key].as_str().unwrap());
        let mut tickets = Vec::new(&self.env);
        for t in f["tickets"].as_array().unwrap() {
            tickets.push_back(bytes(&self.env, t));
        }
        Plan {
            nonce: bytes(&self.env, &f["nonce"]),
            owner: addr("owner"),
            operator: addr("operator"),
            worker: addr("worker"),
            sponsor: addr("sponsor"),
            tickets,
            policy: bytes(&self.env, &f["policy"]),
            source: f["source"].as_u64().unwrap() as u32,
            work_secs: 600,
            file_secs: 300,
        }
    }
    fn client(&self) -> SteedClient<'_> {
        SteedClient::new(&self.env, &self.address)
    }
    fn balance(&self, user: &Address) -> i128 {
        TokenClient::new(&self.env, &self.asset).balance(user)
    }
    fn fund(&self, n: &str) -> Digest {
        let p = self.plan(n);
        let client = self.client();
        let id = client.fund(&p);
        assert_eq!(id, bytes(&self.env, &self.data[n]["id"]));
        assert_eq!(
            client.get(&id).terms,
            bytes(&self.env, &self.data[n]["terms"])
        );
        assert_eq!(client.try_fund(&p), Err(Ok(Error::Duplicate)));
        id
    }
    fn evidence(&self, id: &Digest, n: &str, i: usize) {
        let v = &self.data[n]["proofs"][i];
        let c = self.client();
        match n {
            "clean" | "deviation" => {
                let sensor = bytes(&self.env, &v["sensor"]);
                let dock = bytes(&self.env, &v["dock"]);
                let root = bytes(&self.env, &v["root"]);
                assert!(c.try_seal(id, &root, &self.now, &dock, &sensor).is_err());
                assert_eq!(c.get(id).count, 0);
                c.seal(id, &root, &self.now, &sensor, &dock);
                assert_eq!(
                    c.try_seal(id, &root, &self.now, &sensor, &dock),
                    Err(Ok(Error::Duplicate))
                );
            }
            "book" => {
                let range = if i == 0 { 0..3 } else { 3..4 };
                for k in range {
                    let b = &self.data["beneficiaries"][k];
                    let to = Address::from_str(&self.env, b["to"].as_str().unwrap());
                    let salt = bytes(&self.env, &b["salt"]);
                    let index = k as u32;
                    assert_eq!(
                        c.try_pay_once(id, &index, &to, &zero(&self.env)),
                        Err(Ok(Error::Evidence))
                    );
                    assert_eq!(
                        c.try_pay_once(id, &index, &self.plan(n).worker, &salt),
                        Err(Ok(Error::Evidence))
                    );
                    c.pay_once(id, &index, &to, &salt);
                    assert_eq!(
                        c.try_pay_once(id, &index, &to, &salt),
                        Err(Ok(Error::Duplicate))
                    );
                    assert_eq!(self.balance(&to), 2 * STROOPS + PAYOUT);
                }
            }
            _ => {
                let signature = bytes(&self.env, &v["observer"]);
                let root = bytes(&self.env, &v["root"]);
                let count = 3 + i as u32;
                assert!(c
                    .try_observe(id, &root, &(count + 1), &self.now, &signature)
                    .is_err());
                c.observe(id, &root, &count, &self.now, &signature);
                assert_eq!(
                    c.try_observe(id, &root, &count, &self.now, &signature),
                    Err(Ok(Error::Evidence))
                );
            }
        }
        let j = c.get(id);
        assert_eq!(j.root, bytes(&self.env, &v["root"]));
        assert_eq!(j.attestation, bytes(&self.env, &v["attestation"]));
    }
    fn claim(&self, id: &Digest, n: &str, i: usize) -> ResultRow {
        let v = &self.data[n]["proofs"][i];
        let (_, p, s) = vector(&self.env, v);
        let c = self.client();
        let prior = i as u32;
        let mut bad = s.clone();
        bad.set(5, zero(&self.env));
        assert_eq!(c.try_claim(id, &prior, &p, &bad), Err(Ok(Error::Evidence)));
        let mut bad = s.clone();
        bad.set(3, zero(&self.env));
        assert_eq!(
            c.try_claim(id, &prior, &p, &bad),
            Err(Ok(Error::InvalidProof))
        );
        let row = c.claim(id, &prior, &p, &s);
        assert_eq!(row.context, bytes(&self.env, &v["context"]));
        assert_eq!(c.try_claim(id, &prior, &p, &s), Err(Ok(Error::Stale)));
        assert_eq!(c.receipt(id, &(prior + 1)), row);
        assert_eq!(self.balance(&self.plan(n).operator), 2 * STROOPS + row.paid);
        row
    }
}
fn flight(wasm: bool, n: &str, earned: i128) {
    let h = Host::new(wasm);
    let id = h.fund(n);
    let c = h.client();
    let p = h.plan(n);
    assert_eq!(h.balance(&h.address), 100 * STROOPS);
    assert_eq!(
        c.try_pay_once(&id, &0, &p.sponsor, &p.nonce),
        Err(Ok(Error::Source))
    );
    h.evidence(&id, n, 0);
    let row = h.claim(&id, n, 0);
    assert_eq!(row.paid, earned);
    assert_eq!(row.delta, earned);
    if earned < 100 * STROOPS {
        assert!(!row.closed);
        assert_eq!(c.try_close(&id), Err(Ok(Error::Early)));
        h.env.ledger().set_timestamp(h.now + 900);
        let refund = c.close(&id);
        assert_eq!(refund.refunded, ROUTE_BONUS);
        assert_eq!(refund.delta, 0);
        assert_eq!(c.receipt(&id, &1), row);
    } else {
        assert!(row.closed);
    }
    assert_eq!(c.try_close(&id), Err(Ok(Error::Closed)));
    assert_eq!(h.balance(&p.sponsor), 1000 * STROOPS - earned);
    assert_eq!(h.balance(&h.address), 0);
}
fn payments(wasm: bool, n: &str, repair: bool) {
    let h = Host::new(wasm);
    let id = h.fund(n);
    let p = h.plan(n);
    let c = h.client();
    assert_eq!(h.balance(&h.address), fees(p.source) + principal(p.source));
    h.evidence(&id, n, 0);
    let row = h.claim(&id, n, 0);
    assert_eq!(row.paid, 3 * COMMISSION);
    assert_eq!(row.delta, 3 * COMMISSION);
    assert!(!row.closed);
    if repair {
        h.evidence(&id, n, 1);
        let final_row = h.claim(&id, n, 1);
        assert_eq!(final_row.delta, COMMISSION);
        assert_eq!(final_row.paid, 4 * COMMISSION);
        assert!(final_row.closed);
        assert_eq!(
            h.balance(&p.sponsor),
            1000 * STROOPS - fees(p.source) - principal(p.source)
        );
    } else {
        c.revoke(&id);
        if p.source == BOOK {
            assert_eq!(
                c.try_pay_once(&id, &3, &p.sponsor, &p.nonce),
                Err(Ok(Error::Revoked))
            );
        }
        h.env.ledger().set_timestamp(h.now + 900);
        let r = c.close(&id);
        assert_eq!(r.refunded, COMMISSION);
        assert_eq!(r.principal_back, principal(p.source) / 4);
        assert_eq!(
            h.balance(&p.sponsor),
            1000 * STROOPS - 3 * COMMISSION - 3 * principal(p.source) / 4
        );
    }
    assert_eq!(c.receipt(&id, &1), row);
    assert_eq!(c.try_close(&id), Err(Ok(Error::Closed)));
    assert_eq!(h.balance(&h.address), 0);
}

#[test]
fn accepted_delivery_deviation_and_refund() {
    flight(false, "deviation", DELIVERY)
}
#[test]
fn accepted_compliant_delivery() {
    flight(false, "clean", DELIVERY + ROUTE_BONUS)
}
#[test]
fn atomic_ticket_payment_and_repair() {
    payments(false, "book", true)
}
#[test]
fn attested_payment_and_repair() {
    payments(false, "observed", true)
}
#[test]
fn returns_unspent_principal_and_unearned_fee() {
    payments(false, "book", false);
    payments(false, "observed", false)
}
#[test]
#[ignore = "requires both release Wasm binaries"]
fn six_product_proofs_through_wasm() {
    flight(true, "deviation", DELIVERY);
    flight(true, "clean", DELIVERY + ROUTE_BONUS);
    payments(true, "book", true);
    payments(true, "observed", true);
}

#[test]
fn sponsor_owner_worker_authority_and_single_use_approval() {
    let h = Host::new(false);
    let e = &h.env;
    let c = h.client();
    let mut p = h.plan("book");
    p.owner = Address::generate(e);
    let mandate = e.as_contract(&h.address, || encoding::terms(e, &encoding::id(e, &p), &p));
    assert_eq!(c.try_fund(&p), Err(Ok(Error::NoApproval)));
    e.set_auths(&[]);
    assert!(c.try_approve(&p.owner, &mandate, &(h.now + 120)).is_err());
    e.mock_all_auths();
    assert_eq!(
        c.try_approve(&p.owner, &mandate, &h.now),
        Err(Ok(Error::Expired))
    );
    assert_eq!(
        c.try_approve(&p.owner, &mandate, &(h.now + 901)),
        Err(Ok(Error::Expired))
    );
    c.approve(&p.owner, &mandate, &(h.now + 120));
    assert_eq!(e.auths()[0].0, p.owner);
    let mut altered = p.clone();
    altered.work_secs -= 1;
    assert_eq!(c.try_fund(&altered), Err(Ok(Error::NoApproval)));
    e.set_auths(&[]);
    assert!(c.try_fund(&p).is_err());
    e.mock_all_auths();
    let id = c.fund(&p);
    assert_eq!(e.auths()[0].0, p.sponsor);
    assert!(!e.as_contract(&h.address, || e
        .storage()
        .temporary()
        .has(&Key::Approval(p.owner.clone(), mandate))));
    let b = &h.data["beneficiaries"][0];
    let to = Address::from_str(e, b["to"].as_str().unwrap());
    let salt = bytes(e, &b["salt"]);
    e.set_auths(&[]);
    assert!(c.try_pay_once(&id, &0, &to, &salt).is_err());
    assert!(c.try_revoke(&id).is_err());
    e.mock_all_auths();
    c.pay_once(&id, &0, &to, &salt);
    assert_eq!(e.auths()[0].0, p.worker);
    c.revoke(&id);
    assert_eq!(e.auths()[0].0, p.owner);
    assert_eq!(c.get(&id).count, 1);
    assert_eq!(c.try_pay_once(&id, &1, &to, &salt), Err(Ok(Error::Revoked)));
}
#[test]
fn unclaimed_funds_return_on_the_boundary() {
    let h = Host::new(false);
    let c = h.client();
    let p = h.plan("book");
    let id = h.fund("book");
    let (_, proof, signals) = vector(&h.env, &h.data["book"]["proofs"][0]);
    assert_eq!(
        c.try_claim(&id, &0, &proof, &signals),
        Err(Ok(Error::Incomplete))
    );
    h.env.ledger().set_timestamp(h.now + 600);
    assert_eq!(
        c.try_pay_once(&id, &0, &p.sponsor, &p.nonce),
        Err(Ok(Error::Expired))
    );
    h.env.ledger().set_timestamp(h.now + 899);
    assert_eq!(c.try_close(&id), Err(Ok(Error::Early)));
    h.env.ledger().set_timestamp(h.now + 900);
    assert_eq!(
        c.try_claim(&id, &0, &proof, &signals),
        Err(Ok(Error::Expired))
    );
    h.env.set_auths(&[]);
    let r = c.close(&id);
    assert_eq!(r.refunded, 4 * COMMISSION);
    assert_eq!(r.principal_back, 4 * PAYOUT);
    assert_eq!(h.balance(&p.sponsor), 1000 * STROOPS);
}
#[test]
fn pre_revocation_attestations_survive_but_cannot_be_redirected() {
    let h = Host::new(false);
    let id = h.fund("deviation");
    let other = h.fund("clean");
    let c = h.client();
    let v = &h.data["deviation"]["proofs"][0];
    let root = bytes(&h.env, &v["root"]);
    let sensor = bytes(&h.env, &v["sensor"]);
    let dock = bytes(&h.env, &v["dock"]);
    assert!(c.try_seal(&other, &root, &h.now, &sensor, &dock).is_err());
    h.env.ledger().set_timestamp(h.now + 1);
    c.revoke(&id);
    assert_eq!(
        c.try_seal(&id, &root, &(h.now + 1), &sensor, &dock),
        Err(Ok(Error::Revoked))
    );
    h.env.ledger().set_timestamp(h.now + 601);
    h.env.set_auths(&[]);
    h.evidence(&id, "deviation", 0);
    let r = h.claim(&id, "deviation", 0);
    assert_eq!(r.delta, DELIVERY);
    assert!(!r.closed);
}
#[test]
fn rejects_duplicate_tickets_invalid_fields_and_cross_source_calls() {
    let h = Host::new(false);
    let mut p = h.plan("book");
    let c = h.client();
    p.tickets.set(1, p.tickets.get_unchecked(0));
    assert_eq!(c.try_fund(&p), Err(Ok(Error::Terms)));
    let mut p = h.plan("deviation");
    p.policy = BytesN::from_array(&h.env, &[255; 32]);
    assert_eq!(c.try_fund(&p), Err(Ok(Error::Terms)));
    let id = h.fund("book");
    let sig = BytesN::from_array(&h.env, &[0; 64]);
    assert_eq!(
        c.try_observe(&id, &zero(&h.env), &3, &h.now, &sig),
        Err(Ok(Error::Source))
    );
    assert_eq!(
        c.try_seal(&id, &zero(&h.env), &h.now, &sig, &sig),
        Err(Ok(Error::Source))
    );
    assert_eq!(c.get(&id).count, 0);
}
