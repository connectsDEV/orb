use std::{
    env,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use soroban_sdk::xdr::{self, ReadXdr as _};

const BIN: &str = env!("CARGO_BIN_EXE_bagle-metering-host");
const PUBLIC_KEY: &str = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const NATIVE_SAC: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

fn call(requests: &[Value]) -> Vec<Value> {
    assert!(env::var_os("BAGLE_CHANNEL_WASM").is_some(), "set BAGLE_CHANNEL_WASM to the retained artifact");
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        for request in requests {
            writeln!(stdin, "{request}").unwrap();
        }
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "fixture failed: {}", String::from_utf8_lossy(&output.stderr));
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let responses: Vec<Value> = stdout.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(responses.len(), requests.len());
    responses
}

#[test]
fn active_channel_exposes_real_commitment_and_ledger_state_without_accepting_a_wrong_signature() {
    let responses = call(&[
        json!({"op": "state"}),
        json!({"op": "open", "key": PUBLIC_KEY}),
        json!({"op": "state"}),
        json!({"op": "prepare", "amount": "20"}),
        json!({"op": "close", "amount": "35", "signature": "00".repeat(64)}),
        json!({"op": "state"}),
        json!({"op": "getter", "name": "balance"}),
        json!({"op": "getter", "name": "to"}),
        json!({"op": "ledger"}),
        json!({"op": "open", "key": PUBLIC_KEY}),
    ]);
    let refused = json!({"error": "refused"});
    let active = json!({"balance": "100", "paid": "0", "returned": "0", "closed": false});
    assert_eq!(responses[0], refused);
    assert_eq!(responses[1]["currency"], NATIVE_SAC);
    assert_eq!(responses[1]["balance"], "100");
    let channel: xdr::ScAddress = responses[1]["channel"].as_str().unwrap().parse().unwrap();
    let recipient: xdr::ScAddress = responses[1]["recipient"].as_str().unwrap().parse().unwrap();
    assert!(matches!(&channel, xdr::ScAddress::Contract(_)));
    assert!(matches!(&recipient, xdr::ScAddress::Account(_)));
    assert_eq!(responses[2], active);

    let commitment = hex::decode(responses[3]["bytes"].as_str().unwrap()).unwrap();
    let xdr::ScVal::Map(Some(fields)) = xdr::ScVal::from_xdr(&commitment, xdr::Limits::none()).unwrap() else {
        panic!("commitment is not an XDR map");
    };
    let field = |name: &[u8]| {
        let key = xdr::ScVal::Symbol(xdr::ScSymbol(name.try_into().unwrap()));
        &fields.0.iter().find(|entry| entry.key == key).unwrap().val
    };
    assert_eq!(field(b"amount"), &xdr::ScVal::from(20i128));
    assert_eq!(field(b"channel"), &xdr::ScVal::Address(channel.clone()));
    assert_eq!(
        field(b"network"),
        &xdr::ScVal::Bytes(xdr::ScBytes(hex::decode("cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472").unwrap().try_into().unwrap())),
    );

    assert_eq!(responses[4], refused);
    assert_eq!(responses[5], active);
    let getter = |index: usize| {
        let bytes = STANDARD.decode(responses[index]["xdr"].as_str().unwrap()).unwrap();
        xdr::ScVal::from_xdr(bytes, xdr::Limits::none()).unwrap()
    };
    assert_eq!(getter(6), xdr::ScVal::from(100i128));
    assert_eq!(getter(7), xdr::ScVal::Address(recipient));
    assert_eq!(responses[8]["sequence"], 1);
    let bytes = STANDARD.decode(responses[8]["instance"].as_str().unwrap()).unwrap();
    let xdr::LedgerEntryData::ContractData(data) = xdr::LedgerEntryData::from_xdr(bytes, xdr::Limits::none()).unwrap() else {
        panic!("not contract data");
    };
    assert_eq!(data.contract, channel);
    assert_eq!(data.key, xdr::ScVal::LedgerKeyContractInstance);
    let xdr::ScVal::ContractInstance(instance) = data.val else { panic!("not a contract instance"); };
    let digest = hex::decode("4a4b2eabfd2c1ad4c294052ebc743426c09cdfde4de8439fc1256856acd3711a").unwrap();
    assert_eq!(instance.executable, xdr::ContractExecutable::Wasm(xdr::Hash(digest.try_into().unwrap())));
    assert_eq!(responses[9], refused);
}

#[test]
fn a_non_pinned_artifact_cannot_start_the_host() {
    let wrong_file = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
    let output = Command::new(BIN)
        .env("BAGLE_CHANNEL_WASM", wrong_file)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}
