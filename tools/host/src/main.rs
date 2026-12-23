//! Isolated Soroban host for a single local rehearsal. No network, private keys or user-controlled
//! code paths. Each invocation replays the committed calls for a single job from fresh genesis.
//! Only transaction authorization is mocked. The release Wasm, Groth16 checks, device signatures,
//! deadlines, native asset movements and one-time ticket enforcement execute on the real host.
use serde_json::{json, Value};
use soroban_sdk::{
    testutils::{EnvTestConfig, Ledger},
    token::TokenClient,
    xdr::{self, FromXdr, ToXdr},
    Address, Bytes, Env, Error, Symbol, Val, Vec,
};
use std::{
    io::{self, Read},
    rc::Rc,
};

fn seed(env: &Env, a: &Address, balance: i64) {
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
fn value(env: &Env, v: &Value) -> Val {
    let data = hex::decode(v.as_str().unwrap()).unwrap();
    Val::from_xdr(env, &Bytes::from_slice(env, &data)).unwrap()
}
fn xdr_hex(env: &Env, v: Val) -> String {
    let b = v.to_xdr(env);
    let mut data = vec![0u8; b.len() as usize];
    b.copy_into_slice(data.as_mut_slice());
    hex::encode(data)
}
fn run(input: Value) -> Value {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
        ..Default::default()
    });
    let address = |v: &Value| Address::from_str(&env, v.as_str().unwrap());
    let calls = input["calls"].as_array().unwrap();
    assert!(!calls.is_empty() && calls.len() <= 24);
    let mut timestamp = calls[0]["at"].as_u64().unwrap();
    env.ledger().set_timestamp(timestamp);
    env.ledger().set_network_id(
        hex::decode(input["network"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
    );
    env.mock_all_auths();
    let accounts = input["accounts"].as_array().unwrap();
    assert!(accounts.len() <= 12);
    for (i, a) in accounts.iter().enumerate() {
        seed(
            &env,
            &address(a),
            if i == 0 { 1000 } else { 2 } * 10_000_000,
        );
    }
    let asset = env
        .deployer()
        .with_stellar_asset(Bytes::from_array(&env, &[0u8; 4]))
        .deploy();
    assert_eq!(address(&input["asset"]), asset);
    let verifier = std::fs::read("target/wasm32v1-none/release/steed_verifier.wasm").unwrap();
    for policy in ["mission", "payments"] {
        let entry = &input[policy];
        env.register_at(
            &address(&entry["id"]),
            verifier.as_slice(),
            (value(&env, &entry["key"]),),
        );
    }
    let core = address(&input["core"]);
    let wasm = std::fs::read("target/wasm32v1-none/release/steed_settlement.wasm").unwrap();
    env.register_at(&core, wasm.as_slice(), (value(&env, &input["config"]),));
    let mut results = std::vec::Vec::new();
    for call in calls {
        let at = call["at"].as_u64().unwrap();
        assert!(at >= timestamp);
        timestamp = at;
        env.ledger().set_timestamp(timestamp);
        let name = call["method"].as_str().unwrap();
        assert!(matches!(
            name,
            "fund"
                | "approve"
                | "revoke"
                | "pay_once"
                | "observe"
                | "seal"
                | "claim"
                | "close"
                | "get"
                | "receipt"
        ));
        let mut args = Vec::<Val>::new(&env);
        for arg in call["args"].as_array().unwrap() {
            args.push_back(value(&env, arg));
        }
        let result = env.try_invoke_contract::<Val, Error>(&core, &Symbol::new(&env, name), args);
        match result {
            Ok(Ok(v)) => {
                let budget = env.cost_estimate().budget();
                let cpu = budget.cpu_instruction_cost();
                let memory = budget.memory_bytes_cost();
                results.push(json!({"value":xdr_hex(&env,v),"cpu":cpu,"memory":memory}));
            }
            Err(Ok(e)) if e.is_type(xdr::ScErrorType::Contract) => {
                return json!({"error":e.get_code()})
            }
            _ => return json!({"error":0}),
        }
    }
    let token = TokenClient::new(&env, &asset);
    let balance = |a: &Address| token.balance(a).to_string();
    let balances = accounts
        .iter()
        .map(|a| balance(&address(a)))
        .collect::<std::vec::Vec<_>>();
    json!({"results":results,"escrow":balance(&core),"balances":balances})
}
fn main() {
    std::panic::set_hook(Box::new(|_| {
        eprintln!("Invalid local rehearsal input or contract invocation")
    }));
    let data: Value = serde_json::from_reader(io::stdin().take(512 * 1024)).unwrap();
    println!("{}", run(data));
}
