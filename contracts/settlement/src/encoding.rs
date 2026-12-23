use crate::types::{Digest, Job, Plan};
use soroban_poseidon::poseidon_hash;
use soroban_sdk::{crypto::bn254::Bn254Fr, vec, xdr::ToXdr, Address, Bytes, Env, U256};

fn finish(env: &Env, b: &Bytes) -> Digest {
    env.crypto().sha256(b).to_bytes()
}

pub fn id(env: &Env, p: &Plan) -> Digest {
    let mut b = Bytes::from_slice(env, b"steed/job/1");
    b.append(env.ledger().network_id().as_ref());
    b.append(&env.current_contract_address().to_xdr(env));
    b.append(&p.sponsor.clone().to_xdr(env));
    b.append(p.nonce.as_ref());
    finish(env, &b)
}

pub fn terms(env: &Env, id: &Digest, p: &Plan) -> Digest {
    let mut b = Bytes::from_slice(env, b"steed/terms/1");
    b.append(id.as_ref());
    b.append(&p.owner.clone().to_xdr(env));
    b.append(&p.operator.clone().to_xdr(env));
    b.append(&p.worker.clone().to_xdr(env));
    b.extend_from_array(&p.source.to_be_bytes());
    b.append(p.policy.as_ref());
    b.extend_from_array(&p.work_secs.to_be_bytes());
    b.extend_from_array(&p.file_secs.to_be_bytes());
    for t in p.tickets.iter() {
        b.append(t.as_ref())
    }
    finish(env, &b)
}

pub fn ticket(env: &Env, id: &Digest, index: u32, to: &Address, salt: &Digest) -> Digest {
    let mut b = Bytes::from_slice(env, b"steed/ticket/1");
    b.append(id.as_ref());
    b.extend_from_array(&index.to_be_bytes());
    b.append(&to.to_xdr(env));
    b.extend_from_array(&crate::PAYOUT.to_be_bytes());
    b.append(salt.as_ref());
    finish(env, &b)
}

pub fn append(env: &Env, previous: &Digest, ticket: &Digest) -> Digest {
    let (hi, lo) = split(env, ticket);
    let values = vec![
        env,
        U256::from_be_bytes(env, previous.as_ref()),
        U256::from_be_bytes(env, hi.as_ref()),
        U256::from_be_bytes(env, lo.as_ref()),
    ];
    poseidon_hash::<4, Bn254Fr>(env, &values)
        .to_be_bytes()
        .try_into()
        .unwrap()
}

pub fn split(env: &Env, value: &Digest) -> (Digest, Digest) {
    let raw = value.to_array();
    let mut hi = [0u8; 32];
    let mut lo = [0u8; 32];
    hi[16..].copy_from_slice(&raw[..16]);
    lo[16..].copy_from_slice(&raw[16..]);
    (Digest::from_array(env, &hi), Digest::from_array(env, &lo))
}

pub fn attest(env: &Env, domain: &[u8], id: &Digest, job: &Job) -> Digest {
    let mut b = Bytes::from_slice(env, domain);
    b.append(id.as_ref());
    b.append(job.terms.as_ref());
    b.append(job.root.as_ref());
    b.extend_from_array(&job.count.to_be_bytes());
    b.extend_from_array(&job.observed.to_be_bytes());
    finish(env, &b)
}

pub fn context(env: &Env, id: &Digest, job: &Job) -> Digest {
    let mut b = Bytes::from_slice(env, b"steed/claim/1");
    b.append(id.as_ref());
    b.append(job.terms.as_ref());
    b.append(job.plan.policy.as_ref());
    b.append(job.root.as_ref());
    b.append(job.attestation.as_ref());
    b.extend_from_array(&job.plan.source.to_be_bytes());
    b.extend_from_array(&job.revision.to_be_bytes());
    b.extend_from_array(&job.count.to_be_bytes());
    b.extend_from_array(&job.work_end.to_be_bytes());
    b.extend_from_array(&job.claim_end.to_be_bytes());
    finish(env, &b)
}
