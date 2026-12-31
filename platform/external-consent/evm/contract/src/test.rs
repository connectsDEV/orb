extern crate std;

use super::*;
use serde_json::Value;
use soroban_sdk::testutils::{EnvTestConfig, Ledger};
use std::{env, fs, vec::Vec};

struct Vector {
    kind: ConsentKind,
    display: String,
    address: BytesN<20>,
    digest: BytesN<32>,
    signature: BytesN<65>,
}

fn text<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap_or_else(|| panic!("missing vector field {field}"))
}

fn hex_bytes<const N: usize>(value: &Value, field: &str) -> [u8; N] {
    let hex = text(value, field).strip_prefix("0x").expect("vector hex prefix");
    assert!(hex.len() == 2 * N && hex.bytes().all(|byte| byte.is_ascii_hexdigit()), "invalid vector hex");
    core::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
}

fn load_vectors(env: &Env) -> Vec<Vector> {
    let path = env::var_os("BAGLE_EXTERNAL_CONSENT_VECTORS").expect("set BAGLE_EXTERNAL_CONSENT_VECTORS");
    let json = fs::read(path).expect("read BAGLE_EXTERNAL_CONSENT_VECTORS");
    let rows: Vec<Value> = serde_json::from_slice(&json).expect("expected a JSON vector array");
    rows.iter().map(|row| Vector {
        kind: match text(row, "kind") {
            "SessionLink" => ConsentKind::SessionLink,
            "ScopedAction" => ConsentKind::ScopedAction,
            _ => panic!("invalid vector kind"),
        },
        display: String::from_str(env, text(row, "display")),
        address: BytesN::from_array(env, &hex_bytes(row, "address")),
        digest: BytesN::from_array(env, &hex_bytes(row, "digest")),
        signature: BytesN::from_array(env, &hex_bytes(row, "signature")),
    }).collect()
}

#[test]
fn verifies_independent_eip712_vectors_only_on_the_fixture_network() {
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.ledger().set_protocol_version(30);
    env.ledger().set_network_id(env.crypto().sha256(&Bytes::from_slice(
        &env,
        b"bagle-fictional-external-consent-v1",
    )).to_array());
    let address = if let Some(path) = env::var_os("BAGLE_EXTERNAL_CONSENT_WASM") {
        let wasm = fs::read(path).expect("read BAGLE_EXTERNAL_CONSENT_WASM");
        env.register(wasm.as_slice(), ())
    } else {
        env.register(ConsentVerifier, ())
    };
    let verifier = ConsentVerifierClient::new(&env, &address);
    let vectors = load_vectors(&env);
    let link = vectors.iter().find(|row| matches!(row.kind, ConsentKind::SessionLink)).expect("missing link vector");
    let action = vectors.iter().find(|row| matches!(row.kind, ConsentKind::ScopedAction)).expect("missing action vector");

    for row in &vectors {
        assert_eq!(
            verifier.verify(&row.kind, &row.display, &row.address, &row.signature),
            row.digest,
            "the verified digest must equal the independently calculated EIP-712 digest",
        );
        assert!(env.auths().is_empty(), "verification must not require account authorization");
    }
    for (row, other) in [(link, action), (action, link)] {
        assert_eq!(
            verifier.try_verify(&other.kind, &row.display, &row.address, &row.signature),
            Err(Ok(Denial::WrongAddress)),
            "a signature must not transfer to the other primary type",
        );
        assert_eq!(
            verifier.try_verify(&row.kind, &other.display, &row.address, &row.signature),
            Err(Ok(Denial::WrongAddress)),
            "a signature must bind the exact display",
        );
        assert_eq!(
            verifier.try_verify(&row.kind, &row.display, &row.address, &other.signature),
            Err(Ok(Denial::WrongAddress)),
            "the other operation's signature must not be accepted",
        );
    }

    let mut wrong_address = link.address.to_array();
    wrong_address[0] ^= 1;
    assert_eq!(
        verifier.try_verify(&link.kind, &link.display, &BytesN::from_array(&env, &wrong_address), &link.signature),
        Err(Ok(Denial::WrongAddress)),
    );
    let mut wrong_encoding = link.signature.to_array();
    wrong_encoding[64] -= 27;
    assert_eq!(
        verifier.try_verify(&link.kind, &link.display, &link.address, &BytesN::from_array(&env, &wrong_encoding)),
        Err(Ok(Denial::InvalidRecoveryId)),
    );

    env.ledger().set_network_id([0; 32]);
    assert_eq!(
        verifier.try_verify(&link.kind, &link.display, &link.address, &link.signature),
        Err(Ok(Denial::WrongNetwork)),
    );
}
