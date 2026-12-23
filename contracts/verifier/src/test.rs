use super::*;
use soroban_sdk::testutils::EnvTestConfig;

fn read<const N: usize>(env: &Env, data: &mut &[u8]) -> BytesN<N> {
    let (s, tail) = data.split_at(N);
    *data = tail;
    BytesN::from_array(env, s.try_into().unwrap())
}

fn check_vector(bytes: &[u8], wasm: Option<&[u8]>) {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
        ..Default::default()
    });
    let mut data = bytes;
    let key = VerificationKey {
        alpha: read(&env, &mut data),
        beta: read(&env, &mut data),
        gamma: read(&env, &mut data),
        delta: read(&env, &mut data),
        ic: Vec::from_array(
            &env,
            core::array::from_fn::<_, 7, _>(|_| read(&env, &mut data)),
        ),
    };
    let proof = Proof {
        a: read(&env, &mut data),
        b: read(&env, &mut data),
        c: read(&env, &mut data),
    };
    let signals = Vec::from_array(
        &env,
        core::array::from_fn::<_, 6, _>(|_| read(&env, &mut data)),
    );
    assert!(data.is_empty());
    let id = match wasm {
        Some(code) => env.register(code, (key,)),
        None => env.register(SteedVerifier, (key,)),
    };
    let client = SteedVerifierClient::new(&env, &id);
    assert!(client.verify(&proof, &signals));
    for i in 0..SIGNALS {
        let mut altered = signals.clone();
        let mut value = altered.get_unchecked(i);
        value.set(31, value.get_unchecked(31) ^ 1);
        altered.set(i, value);
        assert!(!client.verify(&proof, &altered));
    }
    let mut wrong_len = signals.clone();
    wrong_len.pop_back();
    assert!(!client.verify(&proof, &wrong_len));
    let mut noncanonical = signals.clone();
    noncanonical.set(0, BytesN::from_array(&env, &[0xff; 32]));
    assert!(!client.verify(&proof, &noncanonical));
    let bogus = Proof {
        a: BytesN::from_array(&env, &[0; 64]),
        ..proof
    };
    assert!(!client.verify(&bogus, &signals));
}

#[test]
fn snarkjs_host() {
    check_vector(include_bytes!("../fixtures/probe.bin"), None);
}

#[test]
#[ignore = "requires a release build for wasm32v1-none"]
fn snarkjs_wasm() {
    extern crate std;
    let code = std::fs::read("../../target/wasm32v1-none/release/steed_verifier.wasm").unwrap();
    check_vector(
        include_bytes!("../fixtures/probe.bin"),
        Some(code.as_slice()),
    );
}
