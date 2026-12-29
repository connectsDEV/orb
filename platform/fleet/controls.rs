use std::{fs, path::Path, rc::Rc};

use bagle_verdict::{Proof, VerdictClient, VerdictError, VerificationKey};
use num_bigint::BigUint;
use serde_json::Value;
use soroban_sdk::{
    Address, Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
    testutils::Ledger, token::TokenClient,
    xdr::{self, LedgerEntry, LedgerEntryData, LedgerKey, ScAddress, ScContractInstance, ScVal},
};

fn json(path: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../kit").join(path);
    serde_json::from_slice(&fs::read(file).unwrap()).unwrap()
}

fn hex<const N: usize>(env: &Env, value: &Value) -> BytesN<N> {
    let mut bytes = [0; N];
    hex::decode_to_slice(value.as_str().unwrap(), &mut bytes).unwrap();
    BytesN::from_array(env, &bytes)
}

fn decimal_into(dst: &mut [u8], value: &Value) {
    let bytes = value.as_str().unwrap().parse::<BigUint>().unwrap().to_bytes_be();
    let offset = dst.len() - bytes.len();
    dst[offset..].copy_from_slice(&bytes);
}

fn point<const N: usize>(env: &Env, coords: &[&Value]) -> BytesN<N> {
    let mut bytes = [0; N];
    for (chunk, value) in bytes.chunks_exact_mut(32).zip(coords) {
        decimal_into(chunk, value);
    }
    BytesN::from_array(env, &bytes)
}

fn account(env: &Env, id: u8) -> Address {
    let account_id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256([id; 32])));
    let entry = LedgerEntry {
        last_modified_ledger_seq: 0,
        data: LedgerEntryData::Account(xdr::AccountEntry {
            account_id: account_id.clone(), balance: 10_000_000, seq_num: xdr::SequenceNumber(0),
            num_sub_entries: 0, inflation_dest: None, flags: 0, home_domain: Default::default(),
            thresholds: xdr::Thresholds([1; 4]), signers: Default::default(), ext: xdr::AccountEntryExt::V0,
        }),
        ext: xdr::LedgerEntryExt::V0,
    };
    let key = LedgerKey::Account(xdr::LedgerKeyAccount { account_id: account_id.clone() });
    env.host().add_ledger_entry(&Rc::new(key), &Rc::new(entry), None).unwrap();
    Address::try_from_val(env, &ScVal::Address(ScAddress::Account(account_id))).unwrap()
}

fn invocation(env: &Env, target: &Address, name: &str, args: impl IntoVal<Env, Vec<Val>>,
              children: std::vec::Vec<xdr::SorobanAuthorizedInvocation>) -> xdr::SorobanAuthorizedInvocation {
    let args: std::vec::Vec<_> = args.into_val(env).iter().map(|v| ScVal::try_from_val(env, &v).unwrap()).collect();
    xdr::SorobanAuthorizedInvocation {
        function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
            contract_address: target.into(), function_name: xdr::ScSymbol(name.as_bytes().try_into().unwrap()),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: children.try_into().unwrap(),
    }
}

fn source_auth(env: &Env, source: &Address, root_invocation: xdr::SorobanAuthorizedInvocation)
    -> [xdr::SorobanAuthorizationEntry; 1]
{
    let ScAddress::Account(source) = source.into() else { unreachable!("fixture source is an account") };
    env.host().set_source_account(source).unwrap();
    [xdr::SorobanAuthorizationEntry { credentials: xdr::SorobanCredentials::SourceAccount, root_invocation }]
}

pub struct ActiveVerdict {
    contract: Address,
    instance: ScContractInstance,
    xlm: Address,
    host: Address,
    author: Address,
    artist: Address,
    payer: Address,
    before: (i128, i128, i128),
    context: BytesN<32>,
    first_six: Vec<BytesN<32>>,
    final_commitment: BytesN<32>,
    outcome: u32,
    signals: Vec<BytesN<32>>,
    proof: Proof,
}

impl ActiveVerdict {
    pub fn seal(env: &Env) -> Self {
        env.ledger().set_network_id(env.crypto().sha256(&Bytes::from_slice(env, b"Test SDF Network ; September 2015")).to_array());
        env.ledger().set_base_reserve(500_000);
        let host = account(env, 1);
        let author = account(env, 2);
        let artist = account(env, 3);
        let payer = account(env, 4);
        let deployed = env.host().invoke_function(xdr::HostFunction::CreateContract(xdr::CreateContractArgs {
            contract_id_preimage: xdr::ContractIdPreimage::Asset(xdr::Asset::Native),
            executable: xdr::ContractExecutable::StellarAsset,
        })).unwrap();
        let xlm = Address::try_from_val(env, &deployed).unwrap();
        let key = json("parameters/plurality-7-v1/vk-contract.json");
        let vk = VerificationKey {
            alpha: hex(env, &key["alpha"]), beta: hex(env, &key["beta"]),
            gamma: hex(env, &key["gamma"]), delta: hex(env, &key["delta"]),
            ic: Vec::from_iter(env, key["ic"].as_array().unwrap().iter().map(|v| hex(env, v))),
        };
        let wasm = super::artifact("BAGLE_VERDICT_TEST_WASM");
        let contract = env.register(wasm.as_slice(), (&host, &xlm, &author, &artist, &vk));
        let receipt = json("evidence/local.json");
        assert_eq!(receipt["rules"], "plurality-7-v1");
        let signals = Vec::from_iter(env, receipt["publicSignals"].as_array().unwrap().iter().map(|v| point(env, &[v])));
        let mut context = [0; 32];
        context[..16].copy_from_slice(&signals.get(0).unwrap().to_array()[16..]);
        context[16..].copy_from_slice(&signals.get(1).unwrap().to_array()[16..]);
        let context = BytesN::from_array(env, &context);
        let first_six = Vec::from_iter(env, [2, 3, 4, 6, 7, 8].map(|index| signals.get(index).unwrap()));
        let data = &receipt["proof"];
        let (a, b, c) = (&data["pi_a"], &data["pi_b"], &data["pi_c"]);
        let proof = Proof {
            a: point(env, &[&a[0], &a[1]]),
            b: point(env, &[&b[0][1], &b[0][0], &b[1][1], &b[1][0]]),
            c: point(env, &[&c[0], &c[1]]),
        };
        let final_commitment = signals.get(5).unwrap();
        let outcome = u32::from_be_bytes(signals.get(9).unwrap().to_array()[28..].try_into().unwrap());
        let seal = invocation(env, &contract, "seal", (&context, &first_six), std::vec![]);
        VerdictClient::new(env, &contract).set_auths(&source_auth(env, &host, seal)).seal(&context, &first_six);
        let token = TokenClient::new(env, &xlm);
        let before = (token.balance(&payer), token.balance(&author), token.balance(&artist));
        let instance = super::instance(env, &contract);
        assert!(matches!(instance.executable, xdr::ContractExecutable::Wasm(_)));
        let control = Self {
            contract, instance, xlm, host, author, artist, payer, before, context, first_six,
            final_commitment, outcome, signals, proof,
        };
        control.assert_unchanged(env);
        control
    }

    pub fn assert_unchanged(&self, env: &Env) {
        assert_eq!(super::instance(env, &self.contract), self.instance, "verifier executable and its pinned key/config");
        assert_eq!(self.balances(env), self.before);
        let verdict = VerdictClient::new(env, &self.contract);
        let seal = invocation(env, &self.contract, "seal", (&self.context, &self.first_six), std::vec![]);
        assert_eq!(
            verdict.set_auths(&source_auth(env, &self.host, seal)).try_seal(&self.context, &self.first_six),
            Err(Ok(VerdictError::AlreadySealed)),
        );
        let (accepted, changed_outcome_accepted) = self.verify_outcomes(env);
        assert!(accepted);
        assert!(!changed_outcome_accepted);
    }

    fn verify_outcomes(&self, env: &Env) -> (bool, bool) {
        let verdict = VerdictClient::new(env, &self.contract);
        let mut changed = self.signals.clone();
        let mut outcome = changed.get(9).unwrap().to_array();
        outcome[31] ^= 1;
        changed.set(9, BytesN::from_array(env, &outcome));
        (verdict.verify(&self.signals, &self.proof), verdict.verify(&changed, &self.proof))
    }

    pub fn certify(&self, env: &Env) {
        let children = [(&self.author, 80_000_i128), (&self.artist, 20_000_i128)].into_iter()
            .map(|(to, amount)| invocation(env, &self.xlm, "transfer", (&self.payer, to, amount), std::vec![]))
            .collect();
        let call = invocation(env, &self.contract, "certify",
            (&self.context, &self.final_commitment, self.outcome, &self.proof, &self.payer), children);
        let auth = source_auth(env, &self.payer, call);
        let verdict = VerdictClient::new(env, &self.contract);
        verdict.set_auths(&auth).certify(&self.context, &self.final_commitment, &self.outcome, &self.proof, &self.payer);
        let (payer, author, artist) = self.before;
        let paid = (payer - 100_000, author + 80_000, artist + 20_000);
        assert_eq!(self.balances(env), paid);
        assert_eq!(verdict.set_auths(&auth).try_certify(
            &self.context, &self.final_commitment, &self.outcome, &self.proof, &self.payer,
        ), Err(Ok(VerdictError::AlreadyCertified)));
        assert_eq!(self.balances(env), paid);
    }

    fn balances(&self, env: &Env) -> (i128, i128, i128) {
        let token = TokenClient::new(env, &self.xlm);
        (token.balance(&self.payer), token.balance(&self.author), token.balance(&self.artist))
    }
}
