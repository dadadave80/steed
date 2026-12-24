use super::*;
use soroban_sdk::{testutils::Events, xdr::ToXdr};

macro_rules! cases {
    ($($case:ident),+ $(,)?) => {
        mod native {
            $(
                #[test]
                fn $case() { super::$case(&super::Host::new(false)); }
            )+
        }
        mod wasm {
            $(
                #[test]
                #[ignore = "requires both release Wasm binaries"]
                fn $case() { super::$case(&super::Host::new(true)); }
            )+
        }
    };
}

cases!(
    approval_survives_failed_reserve,
    failed_transfers_never_advance_evidence_or_receipts,
    funding_limits_and_approval_expiry,
    worker_authorization_cannot_redirect_or_repeat_a_stipend,
    correction_must_increase_the_earned_fee,
    payment_work_cutoff_and_unclaimed_principal,
    paid_fourth_ticket_without_timely_filing,
    unrelated_provider_spend_and_replay_cannot_earn_a_fee,
    incomplete_handoff_and_earned_rights_after_revocation,
    paid_deviation_cannot_be_replaced_by_a_clean_flight,
    observer_authority_and_claim_context,
    same_job_changed_terms_reject_the_original_claim,
);

fn beneficiary(h: &Host, index: usize) -> (Address, Digest) {
    let row = &h.data["beneficiaries"][index];
    (
        Address::from_str(&h.env, row["to"].as_str().unwrap()),
        bytes(&h.env, &row["salt"]),
    )
}

fn job_bytes(h: &Host, id: &Digest) -> Bytes {
    h.client().get(id).to_xdr(&h.env)
}

fn unchanged(h: &Host, id: &Digest, before: &Bytes, next: u32, held: i128) {
    // Check events before the next invocation replaces the host event buffer.
    assert!(h.env.events().all().events().is_empty());
    assert_eq!(&job_bytes(h, id), before);
    assert_eq!(h.client().try_receipt(id, &next), Err(Ok(Error::Unknown)));
    assert_eq!(h.balance(&h.address), held);
}

fn approval_survives_failed_reserve(h: &Host) {
    let e = &h.env;
    let c = h.client();
    let mut p = h.plan("book");
    p.owner = Address::generate(e);
    let (id, mandate) = e.as_contract(&h.address, || {
        let id = encoding::id(e, &p);
        let mandate = encoding::terms(e, &id, &p);
        (id, mandate)
    });
    let approval = || {
        e.as_contract(&h.address, || {
            e.storage()
                .temporary()
                .get::<_, u64>(&Key::Approval(p.owner.clone(), mandate.clone()))
        })
    };
    // A mandate computed under another network or contract address cannot back this job.
    let network = e.ledger().network_id().to_array();
    e.ledger().set_network_id([13; 32]);
    let foreign = e.as_contract(&h.address, || encoding::terms(e, &encoding::id(e, &p), &p));
    e.ledger().set_network_id(network);
    let other = e.as_contract(&c.config().flight, || {
        encoding::terms(e, &encoding::id(e, &p), &p)
    });
    let expires = h.now + 120;
    for mismatched in [foreign, other] {
        c.approve(&p.owner, &mismatched, &expires);
        assert_eq!(c.try_fund(&p), Err(Ok(Error::NoApproval)));
    }
    c.approve(&p.owner, &mandate, &expires);

    // A real SAC debit fails after the core has removed approval and staged the job.
    let token = TokenClient::new(e, &h.asset);
    let unavailable = 998 * STROOPS;
    token.transfer(&p.sponsor, &p.operator, &unavailable);
    assert!(c.try_fund(&p).is_err());
    assert!(e.events().all().events().is_empty());
    assert_eq!(approval(), Some(expires));
    assert!(matches!(c.try_get(&id), Err(Ok(Error::Unknown))));
    assert_eq!(c.try_receipt(&id, &1), Err(Ok(Error::Unknown)));
    assert_eq!(h.balance(&p.sponsor), 2 * STROOPS);
    assert_eq!(h.balance(&h.address), 0);

    token.transfer(&p.operator, &p.sponsor, &unavailable);
    let mut redirected = p.clone();
    redirected.operator = Address::generate(e);
    assert_eq!(c.try_fund(&redirected), Err(Ok(Error::NoApproval)));
    assert_eq!(approval(), Some(expires));
    e.ledger().set_timestamp(expires - 1);
    assert_eq!(c.fund(&p), id);
    assert_eq!(approval(), None);
    assert_eq!(c.try_fund(&redirected), Err(Ok(Error::Duplicate)));
    assert_eq!(c.get(&id).plan.operator, p.operator);
    assert_eq!(c.get(&id).terms, mandate);
    assert_eq!(h.balance(&h.address), 44 * STROOPS);
    assert_eq!(h.balance(&p.sponsor), 956 * STROOPS);
}

// A synthetic ledger account at the i64 balance limit cannot receive a native transfer.
// Change only its balance between a failed invocation and the exact same retry.
fn failed_transfers_never_advance_evidence_or_receipts(h: &Host) {
    let e = &h.env;
    let c = h.client();
    let p = h.plan("book");
    let id = h.fund("book");
    let (to, salt) = beneficiary(h, 0);
    let destination = &h.data["beneficiaries"][0]["to"];
    let funded = job_bytes(h, &id);
    account(e, destination, i64::MAX);
    assert!(c.try_pay_once(&id, &0, &to, &salt).is_err());
    unchanged(h, &id, &funded, 1, 44 * STROOPS);
    assert_eq!(h.balance(&to), i128::from(i64::MAX));
    account(e, destination, 2 * STROOPS as i64);
    h.evidence(&id, "book", 0);

    let recorded = job_bytes(h, &id);
    let (_, proof, signals) = vector(e, &h.data["book"]["proofs"][0]);
    account(e, &h.data["operator"], i64::MAX);
    assert!(c.try_claim(&id, &0, &proof, &signals).is_err());
    unchanged(h, &id, &recorded, 1, 14 * STROOPS);
    assert_eq!(h.balance(&p.operator), i128::from(i64::MAX));
    account(e, &h.data["operator"], 2 * STROOPS as i64);
    let paid = h.claim(&id, "book", 0);
    assert_eq!(paid.delta, 3 * COMMISSION);

    let partial = job_bytes(h, &id);
    let sponsor = h.balance(&p.sponsor);
    e.ledger().set_timestamp(c.get(&id).claim_end);
    e.set_auths(&[]);
    account(e, &h.data["sponsor"], i64::MAX);
    assert!(c.try_close(&id).is_err());
    unchanged(h, &id, &partial, 2, 11 * STROOPS);
    assert_eq!(h.balance(&p.sponsor), i128::from(i64::MAX));
    account(e, &h.data["sponsor"], i64::try_from(sponsor).unwrap());
    let closed = c.close(&id);
    assert_eq!(
        (closed.delta, closed.refunded, closed.principal_back),
        (0, COMMISSION, PAYOUT)
    );
    assert_eq!(c.try_close(&id), Err(Ok(Error::Closed)));
    assert_eq!(c.receipt(&id, &1), paid);
    assert_eq!(c.receipt(&id, &2), closed);
    assert_eq!(h.balance(&p.sponsor), sponsor + COMMISSION + PAYOUT);
    assert_eq!(h.balance(&p.operator), 5 * STROOPS);
    assert_eq!(h.balance(&h.address), 0);
}

fn funding_limits_and_approval_expiry(h: &Host) {
    let p = h.plan("clean");
    let e = &h.env;
    let c = h.client();
    for (source, work_secs, file_secs) in [
        (0, 600, 300),
        (4, 600, 300),
        (1, 0, 300),
        (1, 9, 300),
        (1, 601, 300),
        (1, u32::MAX, 300),
        (1, 600, 9),
        (1, 600, 301),
        (1, 600, u32::MAX),
    ] {
        let invalid = Plan {
            source,
            work_secs,
            file_secs,
            ..p.clone()
        };
        assert_eq!(c.try_fund(&invalid), Err(Ok(Error::Terms)));
    }
    let invalid = Plan {
        nonce: zero(e),
        ..p.clone()
    };
    assert_eq!(c.try_fund(&invalid), Err(Ok(Error::Terms)));
    let invalid = Plan {
        policy: zero(e),
        ..p.clone()
    };
    assert_eq!(c.try_fund(&invalid), Err(Ok(Error::Terms)));
    let short = Plan {
        owner: Address::generate(e),
        work_secs: 10,
        file_secs: 10,
        ..p
    };
    let terms = e.as_contract(&h.address, || {
        encoding::terms(e, &encoding::id(e, &short), &short)
    });
    let expiry = h.now + 900;
    c.approve(&short.owner, &terms, &expiry);
    e.ledger().set_timestamp(expiry);
    assert_eq!(c.try_fund(&short), Err(Ok(Error::Expired)));
    assert_eq!(h.balance(&h.address), 0);
    assert_eq!(h.balance(&short.sponsor), 1000 * STROOPS);
    c.approve(&short.owner, &terms, &(expiry + 1));
    let id = c.fund(&short);
    let j = c.get(&id);
    assert_eq!((j.work_end, j.claim_end), (expiry + 10, expiry + 20));
    e.ledger().set_timestamp(j.claim_end);
    assert_eq!(c.close(&id).refunded, DELIVERY + ROUTE_BONUS);
    assert_eq!(h.balance(&short.sponsor), 1000 * STROOPS);
}

fn worker_authorization_cannot_redirect_or_repeat_a_stipend(h: &Host) {
    use soroban_sdk::{
        testutils::{MockAuth, MockAuthInvoke},
        IntoVal,
    };

    let e = &h.env;
    let c = h.client();
    let mut plan = h.plan("book");
    plan.worker = Address::generate(e);
    let id = c.fund(&plan);
    let funded = job_bytes(h, &id);
    let (to, salt) = beneficiary(h, 0);
    let (other, other_salt) = beneficiary(h, 1);
    let authorize = |recipient: &Address| {
        e.mock_auths(&[MockAuth {
            address: &plan.worker,
            invoke: &MockAuthInvoke {
                contract: &h.address,
                fn_name: "pay_once",
                args: (&id, 0u32, recipient, &salt).into_val(e),
                sub_invokes: &[],
            },
        }]);
    };

    // The worker authorized only ticket zero. A valid second ticket still needs its own approval.
    authorize(&to);
    assert!(c.try_pay_once(&id, &1, &other, &other_salt).is_err());
    unchanged(h, &id, &funded, 1, 44 * STROOPS);

    // Even an exact worker authorization cannot replace the sponsor's committed recipient.
    authorize(&plan.operator);
    assert_eq!(
        c.try_pay_once(&id, &0, &plan.operator, &salt),
        Err(Ok(Error::Evidence))
    );
    unchanged(h, &id, &funded, 1, 44 * STROOPS);

    authorize(&to);
    c.pay_once(&id, &0, &to, &salt);
    let transferred = job_bytes(h, &id);
    authorize(&to);
    assert_eq!(
        c.try_pay_once(&id, &0, &to, &salt),
        Err(Ok(Error::Duplicate))
    );
    unchanged(h, &id, &transferred, 1, 34 * STROOPS);
    assert_eq!(h.balance(&to), 12 * STROOPS);
    assert_eq!(h.balance(&other), 2 * STROOPS);
    assert_eq!(h.balance(&plan.operator), 2 * STROOPS);
    let job = c.get(&id);
    assert_eq!((job.mask, job.count, job.paid), (1, 1, 0));
}

fn correction_must_increase_the_earned_fee(h: &Host) {
    let c = h.client();
    let id = h.fund("book");
    h.evidence(&id, "book", 0);
    let first = h.claim(&id, "book", 0);
    h.evidence(&id, "book", 1);
    let job = c.get(&id);
    let before = job_bytes(h, &id);
    let (_, proof, signals) = vector(&h.env, &h.data["book"]["proofs"][1]);
    h.env.set_auths(&[]);
    h.env.ledger().set_timestamp(job.claim_end - 1);
    // Use the current context and revision so neither stale guard masks the fee check.
    for claimed in [3, 2] {
        let mut changed = signals.clone();
        let mut count = zero(&h.env);
        count.set(31, claimed);
        changed.set(0, count);
        assert_eq!(
            c.try_claim(&id, &1, &proof, &changed),
            Err(Ok(Error::NoIncrease))
        );
        unchanged(h, &id, &before, 2, COMMISSION);
        assert_eq!(h.balance(&job.plan.operator), 5 * STROOPS);
    }
    let last = c.claim(&id, &1, &proof, &signals);
    assert_eq!((last.delta, last.paid), (COMMISSION, 4 * COMMISSION));
    assert_eq!(last.at, job.claim_end - 1);
    assert!(last.closed);
    assert_eq!(c.receipt(&id, &1), first);
    assert_eq!(h.balance(&job.plan.operator), 6 * STROOPS);
    assert_eq!(h.balance(&h.address), 0);
}

fn payment_work_cutoff_and_unclaimed_principal(h: &Host) {
    let c = h.client();
    let id = h.fund("book");
    let job = c.get(&id);
    let (a, first) = beneficiary(h, 0);
    let (b, second) = beneficiary(h, 1);
    h.env.ledger().set_timestamp(job.work_end - 1);
    c.pay_once(&id, &0, &a, &first);
    let before = job_bytes(h, &id);
    for now in [job.work_end, job.work_end + 1] {
        h.env.ledger().set_timestamp(now);
        assert_eq!(
            c.try_pay_once(&id, &1, &b, &second),
            Err(Ok(Error::Expired))
        );
        unchanged(h, &id, &before, 1, 34 * STROOPS);
    }
    h.env.ledger().set_timestamp(job.claim_end);
    let close = c.close(&id);
    assert_eq!(
        (close.principal, close.principal_back, close.refunded),
        (PAYOUT, 3 * PAYOUT, 4 * COMMISSION)
    );
    assert_eq!(h.balance(&a), 2 * STROOPS + PAYOUT);
    assert_eq!(h.balance(&b), 2 * STROOPS);
    assert_eq!(h.balance(&job.plan.sponsor), 1000 * STROOPS - PAYOUT);
    assert_eq!(h.balance(&h.address), 0);
}

fn paid_fourth_ticket_without_timely_filing(h: &Host) {
    let c = h.client();
    let id = h.fund("book");
    h.evidence(&id, "book", 0);
    let earned = h.claim(&id, "book", 0);
    h.evidence(&id, "book", 1);
    let (_, proof, signals) = vector(&h.env, &h.data["book"]["proofs"][1]);
    let job = c.get(&id);
    let before = job_bytes(h, &id);
    h.env.ledger().set_timestamp(job.claim_end - 1);
    assert_eq!(c.try_close(&id), Err(Ok(Error::Early)));
    for now in [job.claim_end, job.claim_end + 1] {
        h.env.ledger().set_timestamp(now);
        assert_eq!(
            c.try_claim(&id, &1, &proof, &signals),
            Err(Ok(Error::Expired))
        );
        unchanged(h, &id, &before, 2, COMMISSION);
    }
    let close = c.close(&id);
    assert_eq!((close.principal, close.principal_back), (4 * PAYOUT, 0));
    assert_eq!(
        (close.delta, close.paid, close.refunded),
        (0, 3 * COMMISSION, COMMISSION)
    );
    assert_eq!(c.receipt(&id, &1), earned);
    assert_eq!(c.receipt(&id, &2), close);
    assert_eq!(c.try_close(&id), Err(Ok(Error::Closed)));
    assert_eq!(
        c.try_claim(&id, &1, &proof, &signals),
        Err(Ok(Error::Stale))
    );
    assert_eq!(c.try_receipt(&id, &3), Err(Ok(Error::Unknown)));
    assert_eq!(h.balance(&job.plan.sponsor), 957 * STROOPS);
    assert_eq!(h.balance(&job.plan.operator), 5 * STROOPS);
    for index in 0..4 {
        assert_eq!(h.balance(&beneficiary(h, index).0), 2 * STROOPS + PAYOUT);
    }
    assert_eq!(h.balance(&h.address), 0);
}

fn incomplete_handoff_and_earned_rights_after_revocation(h: &Host) {
    let c = h.client();
    let missing = h.fund("deviation");
    let complete = h.fund("clean");
    let job = c.get(&missing);
    let evidence = &h.data["deviation"]["proofs"][0];
    let root = bytes(&h.env, &evidence["root"]);
    let sensor = bytes(&h.env, &evidence["sensor"]);
    let dock = bytes(&h.env, &evidence["dock"]);
    let wrong_dock = bytes(&h.env, &h.data["clean"]["proofs"][0]["dock"]);
    let before = job_bytes(h, &missing);
    for absent in [Signature::from_array(&h.env, &[0; 64]), wrong_dock] {
        assert!(c
            .try_seal(&missing, &root, &h.now, &sensor, &absent)
            .is_err());
        unchanged(h, &missing, &before, 1, 200 * STROOPS);
    }
    // The second flight is missing its dock record too. Even a valid proof
    // for that precise job cannot earn anything until the dock record arrives.
    let clean = &h.data["clean"]["proofs"][0];
    let initial = job_bytes(h, &complete);
    let (_, proof, signals) = vector(&h.env, clean);
    assert!(c
        .try_seal(
            &complete,
            &bytes(&h.env, &clean["root"]),
            &h.now,
            &bytes(&h.env, &clean["sensor"]),
            &Signature::from_array(&h.env, &[0; 64]),
        )
        .is_err());
    assert_eq!(
        c.try_claim(&complete, &0, &proof, &signals),
        Err(Ok(Error::Incomplete))
    );
    unchanged(h, &complete, &initial, 1, 200 * STROOPS);
    assert_eq!(h.balance(&job.plan.operator), 2 * STROOPS);
    h.env.ledger().set_timestamp(h.now + 1);
    c.revoke(&complete);
    h.env.set_auths(&[]);
    h.env.ledger().set_timestamp(job.claim_end - 1);
    assert_eq!(
        c.try_seal(&missing, &root, &job.work_end, &sensor, &dock),
        Err(Ok(Error::Expired))
    );
    h.evidence(&complete, "clean", 0);
    let paid = h.claim(&complete, "clean", 0);
    assert_eq!(paid.delta, DELIVERY + ROUTE_BONUS);
    assert_eq!(paid.at, job.claim_end - 1);
    assert_eq!(c.get(&complete).observed, h.now);
    assert_eq!(c.try_close(&complete), Err(Ok(Error::Closed)));
    assert_eq!(c.try_close(&missing), Err(Ok(Error::Early)));
    h.env.ledger().set_timestamp(job.claim_end);
    assert_eq!(
        c.try_seal(&missing, &root, &h.now, &sensor, &dock),
        Err(Ok(Error::Expired))
    );
    unchanged(h, &missing, &before, 1, 100 * STROOPS);
    let close = c.close(&missing);
    assert_eq!((close.paid, close.refunded), (0, DELIVERY + ROUTE_BONUS));
    assert_eq!(h.balance(&job.plan.sponsor), 900 * STROOPS);
    assert_eq!(h.balance(&h.address), 0);
}

#[test]
#[ignore = "requires both release Wasm binaries"]
fn restored_wasm_ledger_keeps_prior_credit_and_refunds_only_once() {
    use soroban_sdk::testutils::storage::Persistent;
    let h = Host::new(true);
    let id = h.fund("book");
    h.evidence(&id, "book", 0);
    let paid = xdr::ScVal::try_from(h.claim(&id, "book", 0)).unwrap();
    let job = xdr::ScVal::try_from(h.client().get(&id)).unwrap();
    let ttl = h.env.as_contract(&h.address, || {
        let store = h.env.storage().persistent();
        store
            .get_ttl(&Key::Job(id.clone()))
            .max(store.get_ttl(&Key::Receipt(id.clone(), 1)))
    });
    assert!(ttl >= KEEP / 2);
    // Rehydrate only ledger data in a new host, beyond both live-until ledgers.
    // SDK recording mode restores persistent entries on their first subsequent access.
    let mut snapshot = h.env.to_ledger_snapshot();
    snapshot.sequence_number += ttl + 1;
    snapshot.timestamp += 5 * u64::from(ttl + 1);
    let mut env = Env::from_ledger_snapshot(snapshot);
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.set_auths(&[]);
    let core = Address::from_str(&env, h.data["core"].as_str().unwrap());
    let c = SteedClient::new(&env, &core);
    let id = bytes(&env, &h.data["book"]["id"]);
    let restored = c.get(&id);
    assert_eq!(xdr::ScVal::try_from(&restored).unwrap(), job);
    assert_eq!(xdr::ScVal::try_from(c.receipt(&id, &1)).unwrap(), paid);
    env.as_contract(&core, || {
        assert!(env.storage().persistent().get_ttl(&Key::Job(id.clone())) > 0);
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&Key::Receipt(id.clone(), 1))
                > 0
        );
    });
    let token = TokenClient::new(&env, &c.config().asset);
    let (_, proof, signals) = vector(&env, &h.data["book"]["proofs"][0]);
    assert_eq!(
        c.try_claim(&id, &0, &proof, &signals),
        Err(Ok(Error::Stale))
    );
    assert_eq!(token.balance(&core), 11 * STROOPS);
    let refund = c.close(&id);
    assert_eq!(
        (refund.refunded, refund.principal_back),
        (COMMISSION, PAYOUT)
    );
    assert_eq!(c.try_close(&id), Err(Ok(Error::Closed)));
    assert_eq!(xdr::ScVal::try_from(c.receipt(&id, &1)).unwrap(), paid);
    assert_eq!(c.receipt(&id, &2), refund);
    assert_eq!(token.balance(&restored.plan.sponsor), 967 * STROOPS);
    assert_eq!(token.balance(&restored.plan.operator), 5 * STROOPS);
    assert_eq!(token.balance(&core), 0);
}

fn observer_authority_and_claim_context(h: &Host) {
    let c = h.client();
    let id = h.fund("observed");
    let initial = job_bytes(h, &id);
    let v = &h.data["observed"]["proofs"][0];
    let root = bytes(&h.env, &v["root"]);
    let wrong_issuer = bytes(&h.env, &h.data["clean"]["proofs"][0]["sensor"]);
    let observer = bytes(&h.env, &v["observer"]);
    assert!(c
        .try_observe(&id, &root, &3, &h.now, &wrong_issuer)
        .is_err());
    unchanged(h, &id, &initial, 1, 4 * STROOPS);
    assert_eq!(
        c.try_observe(&id, &root, &3, &(h.now + 1), &observer),
        Err(Ok(Error::Evidence))
    );
    h.evidence(&id, "observed", 0);
    let before = job_bytes(h, &id);
    let (_, proof, signals) = vector(&h.env, v);
    let (_, book, other_source) = vector(&h.env, &h.data["book"]["proofs"][0]);
    assert_eq!(
        c.try_claim(&id, &0, &book, &other_source),
        Err(Ok(Error::Evidence))
    );
    let mut reordered = signals.clone();
    reordered.set(4, signals.get_unchecked(5));
    reordered.set(5, signals.get_unchecked(4));
    assert_eq!(
        c.try_claim(&id, &0, &proof, &reordered),
        Err(Ok(Error::Evidence))
    );
    let mut reduced = signals.clone();
    let mut count = zero(&h.env);
    count.set(31, 2);
    reduced.set(0, count);
    assert_eq!(
        c.try_claim(&id, &0, &proof, &reduced),
        Err(Ok(Error::InvalidProof))
    );
    let mut excessive = zero(&h.env);
    excessive.set(31, 4);
    for (outcome, error) in [
        (zero(&h.env), Error::NoIncrease),
        (excessive, Error::Evidence),
        (Digest::from_array(&h.env, &[u8::MAX; 32]), Error::Evidence),
    ] {
        let mut changed = signals.clone();
        changed.set(0, outcome);
        assert_eq!(c.try_claim(&id, &0, &proof, &changed), Err(Ok(error)));
    }
    unchanged(h, &id, &before, 1, 4 * STROOPS);
    h.env.ledger().set_timestamp(h.now + 1);
    c.revoke(&id);
    let later = &h.data["observed"]["proofs"][1];
    let corrected = bytes(&h.env, &later["root"]);
    let signature = bytes(&h.env, &later["observer"]);
    assert_eq!(
        c.try_observe(&id, &corrected, &4, &(h.now + 1), &signature),
        Err(Ok(Error::Revoked))
    );
    let paid = h.claim(&id, "observed", 0);
    assert_eq!(paid.delta, 3 * COMMISSION);
    h.env.ledger().set_timestamp(c.get(&id).claim_end);
    let close = c.close(&id);
    assert_eq!((close.refunded, close.principal_back), (COMMISSION, 0));
    assert_eq!(h.balance(&h.address), 0);
}

fn same_job_changed_terms_reject_the_original_claim(h: &Host) {
    let c = h.client();
    let mut plan = h.plan("book");
    plan.file_secs -= 1;
    let id = c.fund(&plan);
    for index in 0..3 {
        let (to, salt) = beneficiary(h, index);
        c.pay_once(&id, &(index as u32), &to, &salt);
    }
    let v = &h.data["book"]["proofs"][0];
    let j = c.get(&id);
    assert_eq!(id, bytes(&h.env, &h.data["book"]["id"]));
    assert_eq!(j.root, bytes(&h.env, &v["root"]));
    assert_ne!(j.terms, bytes(&h.env, &h.data["book"]["terms"]));
    let before = job_bytes(h, &id);
    let (_, proof, signals) = vector(&h.env, v);
    assert_eq!(
        c.try_claim(&id, &0, &proof, &signals),
        Err(Ok(Error::Evidence))
    );
    unchanged(h, &id, &before, 1, 14 * STROOPS);
    h.env.ledger().set_timestamp(j.claim_end);
    let close = c.close(&id);
    assert_eq!(
        (close.refunded, close.principal_back),
        (4 * COMMISSION, PAYOUT)
    );
    assert_eq!(h.balance(&plan.sponsor), 970 * STROOPS);
}

fn paid_deviation_cannot_be_replaced_by_a_clean_flight(h: &Host) {
    let c = h.client();
    let id = h.fund("deviation");
    h.evidence(&id, "deviation", 0);
    let paid = h.claim(&id, "deviation", 0);
    let before = job_bytes(h, &id);
    let clean = &h.data["clean"]["proofs"][0];
    let sensor = bytes(&h.env, &clean["sensor"]);
    let dock = bytes(&h.env, &clean["dock"]);
    let root = bytes(&h.env, &clean["root"]);
    let (_, proof, signals) = vector(&h.env, clean);
    assert_eq!(
        c.try_seal(&id, &root, &h.now, &sensor, &dock),
        Err(Ok(Error::Duplicate))
    );
    assert_eq!(
        c.try_claim(&id, &1, &proof, &signals),
        Err(Ok(Error::Evidence))
    );
    unchanged(h, &id, &before, 2, ROUTE_BONUS);
    assert_eq!(c.receipt(&id, &1), paid);
    let job = c.get(&id);
    h.env.ledger().set_timestamp(job.claim_end);
    let close = c.close(&id);
    assert_eq!((close.paid, close.refunded), (DELIVERY, ROUTE_BONUS));
    assert_eq!(h.balance(&job.plan.operator), 2 * STROOPS + DELIVERY);
    assert_eq!(h.balance(&job.plan.sponsor), 1000 * STROOPS - DELIVERY);
    assert_eq!(h.balance(&h.address), 0);
}

fn unrelated_provider_spend_and_replay_cannot_earn_a_fee(h: &Host) {
    let e = &h.env;
    let c = h.client();
    let plan = h.plan("book");
    let id = h.fund("book");
    let funded = c.get(&id);
    assert_eq!((funded.mask, funded.count, funded.paid), (0, 0, 0));
    assert_eq!(h.balance(&h.address), 4 * (PAYOUT + COMMISSION));
    h.evidence(&id, "book", 0);
    let first = h.claim(&id, "book", 0);
    let before = job_bytes(h, &id);
    let (fourth, salt) = beneficiary(h, 3);
    let extra = Address::generate(e);
    let cost = STROOPS / 10;
    account(e, &h.data["worker"], 5 * STROOPS as i64);
    TokenClient::new(e, &h.asset).transfer(&plan.worker, &extra, &cost);
    assert_eq!(h.balance(&plan.worker), 5 * STROOPS - cost);
    assert_eq!(h.balance(&extra), cost);
    assert_eq!(h.balance(&fourth), 2 * STROOPS);
    assert_eq!(h.balance(&plan.sponsor), 956 * STROOPS);
    assert_eq!(job_bytes(h, &id), before);

    // The fourth ticket is still missing. Its real proof vector belongs only
    // to the state after that ticket, regardless of the provider's own spend.
    let (_, future, signals) = vector(e, &h.data["book"]["proofs"][1]);
    assert_eq!(
        c.try_claim(&id, &1, &future, &signals),
        Err(Ok(Error::Evidence))
    );
    unchanged(h, &id, &before, 2, PAYOUT + COMMISSION);
    h.evidence(&id, "book", 1);
    let last = h.claim(&id, "book", 1);
    assert_eq!((first.principal, first.delta), (3 * PAYOUT, 3 * COMMISSION));
    assert_eq!((last.principal, last.delta), (4 * PAYOUT, COMMISSION));
    let closed = job_bytes(h, &id);
    let (_, old, signals) = vector(e, &h.data["book"]["proofs"][0]);
    assert_eq!(c.try_claim(&id, &0, &old, &signals), Err(Ok(Error::Stale)));
    assert_eq!(
        c.try_pay_once(&id, &3, &fourth, &salt),
        Err(Ok(Error::Closed))
    );
    unchanged(h, &id, &closed, 3, 0);
    assert_eq!(c.receipt(&id, &1), first);
    assert_eq!(c.receipt(&id, &2), last);
    assert_eq!(h.balance(&plan.sponsor), 956 * STROOPS);
    assert_eq!(h.balance(&plan.operator), 6 * STROOPS);
    assert_eq!(h.balance(&fourth), 2 * STROOPS + PAYOUT);
}

#[test]
#[ignore = "requires settlement, verifier, gateway and both admission release Wasms"]
fn wasm_upgrade_preserves_preapproved_ticket_and_observer_correction() {
    use soroban_sdk::{symbol_short, IntoVal};
    let h = Host::new(true);
    let e = &h.env;
    let c = h.client();
    let wasm = |name| {
        std::fs::read(std::format!(
            "../../target/wasm32v1-none/release/steed_{name}.wasm"
        ))
        .unwrap()
    };
    let v1 = e
        .deployer()
        .upload_contract_wasm(wasm("admission").as_slice());
    let v2 = e
        .deployer()
        .upload_contract_wasm(wasm("admission_v2").as_slice());
    let mut book = h.plan("book");
    book.owner = Address::generate(e);
    book.file_secs = 59;
    let gateway = e.register(
        wasm("gateway").as_slice(),
        (
            &h.address,
            &book.sponsor,
            Address::generate(e),
            Address::generate(e),
            &v1,
        ),
    );
    let fund = |plan: &Plan| {
        e.invoke_contract::<Digest>(&gateway, &symbol_short!("fund"), (plan, &v1).into_val(e))
    };
    let mandate = e.as_contract(&h.address, || {
        encoding::terms(e, &encoding::id(e, &book), &book)
    });
    c.approve(&book.owner, &mandate, &(h.now + 60));
    let id = fund(&book);
    let original = c.get(&id);
    assert_eq!(original.terms, mandate);
    assert_eq!(original.claim_end, original.work_end + 59);

    // The observer job shares the same core, but contributes only a fee reserve.
    let observed = fund(&h.plan("observed"));
    assert_eq!(h.balance(&h.address), 48 * STROOPS);
    h.evidence(&observed, "observed", 0);
    let partial = h.claim(&observed, "observed", 0);
    assert_eq!((partial.paid, partial.principal), (3 * COMMISSION, 0));

    let ready: u64 = e.invoke_contract(&gateway, &symbol_short!("propose"), (&v2,).into_val(e));
    assert_eq!(ready, h.now + 60);
    e.ledger().set_timestamp(ready);
    let version: u32 =
        e.invoke_contract(&gateway, &symbol_short!("execute"), (&v2, 1u32).into_val(e));
    assert_eq!(version, 2);
    assert!(!e.invoke_contract::<bool>(
        &gateway,
        &symbol_short!("allows"),
        (book.source, book.work_secs, book.file_secs).into_val(e)
    ));

    // Funding consumed the approval, its deadline has passed, and v2 refuses
    // new 59-second plans. The old ticket remains valid under its funded terms.
    let (to, salt) = beneficiary(&h, 0);
    c.pay_once(&id, &0, &to, &salt);
    assert_eq!(h.balance(&to), 2 * STROOPS + PAYOUT);
    let paid = c.get(&id);
    assert_eq!(paid.terms, original.terms);
    assert_eq!(paid.claim_end, original.claim_end);

    // File the second signed observation after work has ended. The attested
    // work itself predates activation. Only the remaining commission is earned.
    e.set_auths(&[]);
    e.ledger().set_timestamp(original.work_end);
    h.evidence(&observed, "observed", 1);
    let prior = &h.data["observed"]["proofs"][0];
    assert_eq!(
        c.try_observe(
            &observed,
            &bytes(e, &prior["root"]),
            &3,
            &h.now,
            &bytes(e, &prior["observer"])
        ),
        Err(Ok(Error::Evidence))
    );
    let correction = h.claim(&observed, "observed", 1);
    assert_eq!(
        (correction.delta, correction.paid),
        (COMMISSION, 4 * COMMISSION)
    );
    assert_eq!((correction.principal, correction.principal_back), (0, 0));
    assert_eq!(c.receipt(&observed, &1), partial);
    assert_eq!(h.balance(&h.address), 34 * STROOPS);
    e.ledger().set_timestamp(original.claim_end - 1);
    assert_eq!(c.try_close(&id), Err(Ok(Error::Early)));
    e.ledger().set_timestamp(original.claim_end);
    let close = c.close(&id);
    assert_eq!(
        (close.refunded, close.principal_back),
        (4 * COMMISSION, 3 * PAYOUT)
    );
    assert_eq!(h.balance(&book.sponsor), 986 * STROOPS);
    assert_eq!(h.balance(&book.operator), 6 * STROOPS);
    assert_eq!(h.balance(&gateway), 0);
    assert_eq!(h.balance(&h.address), 0);
}
