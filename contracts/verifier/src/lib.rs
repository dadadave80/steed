#![no_std]

use soroban_sdk::{contracttype, BytesN, Vec};

/// Uncompressed G1 / G2 / G1 encodings for the Stellar BN254 host.
#[contracttype]
#[derive(Clone)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contracttype]
#[derive(Clone)]
pub struct VerificationKey {
    pub alpha: BytesN<64>,
    pub beta: BytesN<128>,
    pub gamma: BytesN<128>,
    pub delta: BytesN<128>,
    pub ic: Vec<BytesN<64>>,
}

use soroban_sdk::{
    bytesn, contract, contractimpl,
    crypto::bn254::{Bn254Fr, Bn254G1Affine as G1, Bn254G2Affine as G2},
    symbol_short, vec, Env, U256,
};

const SIGNALS: u32 = 6;
const RETAIN: u32 = 360_000;

#[contract]
pub struct SteedVerifier;

#[contractimpl]
impl SteedVerifier {
    /// A verifier is constructed once per policy. There is no key replacement path.
    pub fn __constructor(env: Env, key: VerificationKey) {
        assert_eq!(key.ic.len(), SIGNALS + 1);
        env.storage().instance().set(&symbol_short!("vk"), &key);
        env.storage().instance().extend_ttl(RETAIN / 2, RETAIN);
    }

    pub fn key(env: Env) -> VerificationKey {
        env.storage().instance().get(&symbol_short!("vk")).unwrap()
    }

    /// Verify the six named public signals in their canonical field representation.
    /// The caller is responsible for checking them against a funded agreement.
    pub fn verify(env: Env, proof: Proof, signals: Vec<BytesN<32>>) -> bool {
        if signals.len() != SIGNALS
            || proof.a == BytesN::from_array(&env, &[0; 64])
            || proof.b == BytesN::from_array(&env, &[0; 128])
            || proof.c == BytesN::from_array(&env, &[0; 64])
        {
            return false;
        }
        let key = Self::key(env.clone());
        let modulus = bytesn!(
            &env,
            0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001
        );
        let mut scalars = vec![&env, Bn254Fr::from_u256(U256::from_u32(&env, 1))];
        for value in signals {
            if value >= modulus {
                return false;
            }
            scalars.push_back(Bn254Fr::from_bytes(value));
        }
        let mut basis = Vec::new(&env);
        for point in key.ic {
            basis.push_back(G1::from_bytes(point));
        }
        let host = env.crypto().bn254();
        let inputs = host.g1_msm(basis, scalars);
        let a = G1::from_bytes(proof.a);
        if !host.g1_is_on_curve(&a) {
            return false;
        }
        // Groth16 pairing identity. The host validates group encodings and G2 membership.
        let verified = host.pairing_check(
            vec![
                &env,
                -a,
                G1::from_bytes(key.alpha),
                inputs,
                G1::from_bytes(proof.c),
            ],
            vec![
                &env,
                G2::from_bytes(proof.b),
                G2::from_bytes(key.beta),
                G2::from_bytes(key.gamma),
                G2::from_bytes(key.delta),
            ],
        );
        if verified {
            env.storage().instance().extend_ttl(RETAIN / 2, RETAIN);
        }
        verified
    }
}

#[cfg(test)]
mod test;
