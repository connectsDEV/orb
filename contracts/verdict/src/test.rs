extern crate std;

use super::*;
use num_bigint::BigUint;
use serde_json::Value;
use soroban_sdk::{
    IntoVal, Map, String, Symbol, TryFromVal, Val, map,
    testutils::{EnvTestConfig, Events, Ledger},
    xdr::{
        self, AccountEntry, AccountEntryExt, AccountId, LedgerEntry, LedgerEntryData, LedgerEntryExt,
        LedgerKey, LedgerKeyAccount, PublicKey, ScAddress, ScVal, SequenceNumber, Thresholds, Uint256,
    },
};
use std::{fs, path::Path, rc::Rc};

const RECEIPT: &str = "../../kit/evidence/local.json";
const KEY: &str = "../../kit/parameters/plurality-7-v1/vk-contract.json";

fn public_json(path: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
    let bytes = fs::read(&file).unwrap_or_else(|err| panic!("{}: {err}", file.display()));
    serde_json::from_slice(&bytes).unwrap()
}

fn decode_hex<const N: usize>(env: &Env, json: &Value) -> BytesN<N> {
    let mut bytes = [0; N];
    hex::decode_to_slice(json.as_str().unwrap(), &mut bytes).unwrap();
    BytesN::from_array(env, &bytes)
}

fn be32(number: &BigUint) -> [u8; 32] {
    let bytes = number.to_bytes_be();
    let mut out = [0; 32];
    out[32 - bytes.len()..].copy_from_slice(&bytes);
    out
}

fn decimal(json: &Value) -> BigUint {
    json.as_str().unwrap().parse().unwrap()
}

fn point<const N: usize>(env: &Env, coords: &[&Value]) -> BytesN<N> {
    let mut bytes = [0; N];
    assert_eq!(N, 32 * coords.len());
    for (chunk, value) in bytes.chunks_exact_mut(32).zip(coords) {
        chunk.copy_from_slice(&be32(&decimal(value)));
    }
    BytesN::from_array(env, &bytes)
}

fn receipt(env: &Env) -> (Proof, Vec<BytesN<32>>) {
    let receipt = public_json(RECEIPT);
    assert_eq!(receipt["format"], "bagle/verdict/v1");
    assert_eq!(receipt["rules"], "plurality-7-v1");
    let proof = &receipt["proof"];
    assert_eq!(proof["protocol"], "groth16");
    let (a, b, c) = (&proof["pi_a"], &proof["pi_b"], &proof["pi_c"]);
    let proof = Proof {
        a: point(env, &[&a[0], &a[1]]),
        b: point(env, &[&b[0][1], &b[0][0], &b[1][1], &b[1][0]]),
        c: point(env, &[&c[0], &c[1]]),
    };
    let signals = Vec::from_iter(env, receipt["publicSignals"].as_array().unwrap().iter().map(|signal| {
        BytesN::from_array(env, &be32(&decimal(signal)))
    }));
    (proof, signals)
}

fn verification_key(env: &Env) -> VerificationKey {
    let key = public_json(KEY);
    VerificationKey {
        alpha: decode_hex(env, &key["alpha"]),
        beta: decode_hex(env, &key["beta"]),
        gamma: decode_hex(env, &key["gamma"]),
        delta: decode_hex(env, &key["delta"]),
        ic: Vec::from_iter(env, key["ic"].as_array().unwrap().iter().map(|point| decode_hex(env, point))),
    }
}

const ACCOUNT_BALANCE: i64 = 10_000_000;

fn account(env: &Env, id: u8, exists: bool) -> Address {
    account_with_balance(env, id, exists.then_some(ACCOUNT_BALANCE))
}

fn account_with_balance(env: &Env, id: u8, balance: Option<i64>) -> Address {
    let account_id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([id; 32])));
    if let Some(balance) = balance {
        let key = Rc::new(LedgerKey::Account(LedgerKeyAccount { account_id: account_id.clone() }));
        let entry = Rc::new(LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::Account(AccountEntry {
                account_id: account_id.clone(),
                balance,
                seq_num: SequenceNumber(0),
                num_sub_entries: 0,
                inflation_dest: None,
                flags: 0,
                home_domain: Default::default(),
                thresholds: Thresholds([1; 4]),
                signers: Default::default(),
                ext: AccountEntryExt::V0,
            }),
            ext: LedgerEntryExt::V0,
        });
        env.host().add_ledger_entry(&key, &entry, None).unwrap();
    }
    Address::try_from_val(env, &ScVal::Address(ScAddress::Account(account_id))).unwrap()
}

fn environment() -> (Env, Address, Address, Address, Address) {
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    let testnet = env.crypto().sha256(&Bytes::from_slice(&env, TESTNET_PASSPHRASE));
    env.ledger().set_network_id(testnet.to_array());
    let host = account(&env, 1, true);
    let author = account(&env, 2, true);
    let artist = account(&env, 3, true);
    let xlm_sac = Address::from_str(&env, TESTNET_XLM_SAC);
    (env, host, xlm_sac, author, artist)
}

fn register(
    env: &Env,
    host: &Address,
    xlm_sac: &Address,
    author: &Address,
    artist: &Address,
    vk: &VerificationKey,
) -> Address {
    let args = VerdictArgs::__constructor(host, xlm_sac, author, artist, vk);
    // Run the same interoperability tests against the CLI-built artifact when supplied.
    if let Some(path) = std::env::var_os("BAGLE_VERDICT_TEST_WASM") {
        let wasm = fs::read(path).expect("read BAGLE_VERDICT_TEST_WASM");
        env.register(wasm.as_slice(), args)
    } else {
        env.register(Verdict, args)
    }
}

#[test]
fn verifies_the_kit_gnark_proof_and_rejects_changed_statement_or_proof() {
    let (env, host, xlm_sac, author, artist) = environment();
    let contract = register(&env, &host, &xlm_sac, &author, &artist, &verification_key(&env));
    let client = VerdictClient::new(&env, &contract);
    let (proof, signals) = receipt(&env);
    assert!(client.verify(&signals, &proof));

    for index in [0, 2, 5, 9] {
        let mut changed = signals.clone();
        let mut bytes = signals.get(index).unwrap().to_array();
        bytes[31] ^= 1;
        changed.set(index, BytesN::from_array(&env, &bytes));
        assert!(!client.verify(&changed, &proof), "changed signal {index}");
    }

    let mut changed_proof = proof.clone();
    changed_proof.c = proof.a;
    assert!(!client.verify(&signals, &changed_proof));
}

#[test]
fn rejects_wrong_signal_count_and_modulus_aliases() {
    let (env, host, xlm_sac, author, artist) = environment();
    let contract = register(&env, &host, &xlm_sac, &author, &artist, &verification_key(&env));
    let client = VerdictClient::new(&env, &contract);
    let (proof, signals) = receipt(&env);
    let mut short = signals.clone();
    short.pop_back();
    assert_eq!(client.try_verify(&short, &proof), Err(Ok(VerdictError::WrongSignalCount)));
    let mut long = signals.clone();
    long.push_back(BytesN::from_array(&env, &[0; 32]));
    assert_eq!(client.try_verify(&long, &proof), Err(Ok(VerdictError::WrongSignalCount)));

    let mut noncanonical = signals.clone();
    noncanonical.set(2, BytesN::from_array(&env, &SCALAR_MODULUS));
    assert_eq!(client.try_verify(&noncanonical, &proof), Err(Ok(VerdictError::NoncanonicalSignal)));

    let alias = BigUint::from_bytes_be(&signals.get(2).unwrap().to_array()) + BigUint::from_bytes_be(&SCALAR_MODULUS);
    noncanonical.set(2, BytesN::from_array(&env, &be32(&alias)));
    assert_eq!(client.try_verify(&noncanonical, &proof), Err(Ok(VerdictError::NoncanonicalSignal)));
}

#[test]
fn verification_uses_the_constructor_key() {
    let (env, host, xlm_sac, author, artist) = environment();
    let mut other_key = verification_key(&env);
    other_key.alpha = other_key.ic.get(1).unwrap();
    let contract = register(&env, &host, &xlm_sac, &author, &artist, &other_key);
    let (proof, signals) = receipt(&env);
    assert!(!VerdictClient::new(&env, &contract).verify(&signals, &proof));
}

#[contract]
struct ConstructorTestContext;

#[test]
fn constructor_rejects_wrong_network_asset_recipients_and_key_shape() {
    let (env, host, xlm_sac, author, artist) = environment();
    let frame = env.register(ConstructorTestContext, ());
    let vk = verification_key(&env);
    let mut short_key = vk.clone();
    short_key.ic.pop_back();
    let absent = account(&env, 4, false);
    let reject = |host: &Address, asset: &Address, author: &Address, artist: &Address,
                  vk: &VerificationKey, error: VerdictError| {
        if std::env::var_os("BAGLE_VERDICT_TEST_WASM").is_some() {
            // Deployment deliberately wraps Wasm constructor errors in a host
            // error. Positive deployments in the other tests guard this check.
            let failure = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                register(&env, host, asset, author, artist, vk)
            })).expect_err("deployment must reject the configuration");
            let message = failure.downcast_ref::<std::string::String>().unwrap();
            assert!(message.contains("Error(Context, InvalidAction)"), "{message}");
        } else {
            let result = env.as_contract(&frame, || {
                Verdict::__constructor(
                    env.clone(), host.clone(), asset.clone(), author.clone(), artist.clone(), vk.clone(),
                )
            });
            assert_eq!(result, Err(error));
        }
    };
    reject(&host, &xlm_sac, &author, &artist, &short_key, VerdictError::InvalidVerificationKey);
    reject(&host, &host, &author, &artist, &vk, VerdictError::WrongAsset);
    reject(&host, &xlm_sac, &host, &artist, &vk, VerdictError::InvalidConfiguration);
    reject(&host, &xlm_sac, &author, &author, &vk, VerdictError::InvalidConfiguration);
    reject(&host, &xlm_sac, &author, &absent, &vk, VerdictError::InvalidConfiguration);
    reject(&absent, &xlm_sac, &author, &artist, &vk, VerdictError::InvalidConfiguration);
    reject(&host, &xlm_sac, &author, &frame, &vk, VerdictError::InvalidConfiguration);
    env.ledger().set_network_id([0; 32]);
    reject(&host, &xlm_sac, &author, &artist, &vk, VerdictError::WrongNetwork);
}

#[derive(Clone)]
struct Statement {
    context: BytesN<32>,
    first_six: Vec<BytesN<32>>,
    final_commitment: BytesN<32>,
    outcome: u32,
    proof: Proof,
}

impl Statement {
    fn from_real_proof(env: &Env) -> Self {
        let (proof, signals) = receipt(env);
        let mut context = [0; 32];
        context[..16].copy_from_slice(&signals.get(0).unwrap().to_array()[16..]);
        context[16..].copy_from_slice(&signals.get(1).unwrap().to_array()[16..]);
        let outcome = u32::from_be_bytes(signals.get(9).unwrap().to_array()[28..].try_into().unwrap());
        Self {
            context: BytesN::from_array(env, &context),
            first_six: Vec::from_iter(env, [2, 3, 4, 6, 7, 8].map(|i| signals.get(i).unwrap())),
            final_commitment: signals.get(5).unwrap(),
            outcome,
            proof,
        }
    }
}

type CallResult = Result<
    Result<(), soroban_sdk::ConversionError>,
    Result<VerdictError, soroban_sdk::InvokeError>,
>;

struct Settlement {
    env: Env,
    contract: Address,
    host: Address,
    xlm: Address,
    author: Address,
    artist: Address,
    payer: Address,
    statement: Statement,
}

impl Settlement {
    fn new() -> Self {
        let (env, host, xlm, author, artist) = environment();
        env.ledger().set_base_reserve(500_000);
        let deployed = env.host().invoke_function(xdr::HostFunction::CreateContract(
            xdr::CreateContractArgs {
                contract_id_preimage: xdr::ContractIdPreimage::Asset(xdr::Asset::Native),
                executable: xdr::ContractExecutable::StellarAsset,
            },
        )).unwrap();
        assert_eq!(Address::try_from_val(&env, &deployed).unwrap(), xlm);
        let payer = account(&env, 4, true);
        let contract = register(&env, &host, &xlm, &author, &artist, &verification_key(&env));
        let statement = Statement::from_real_proof(&env);
        Self { env, contract, host, xlm, author, artist, payer, statement }
    }

    fn invocation(
        &self,
        target: &Address,
        function: &str,
        args: Vec<Val>,
        sub_invocations: std::vec::Vec<xdr::SorobanAuthorizedInvocation>,
    ) -> xdr::SorobanAuthorizedInvocation {
        let args: std::vec::Vec<_> = args.iter()
            .map(|arg| ScVal::try_from_val(&self.env, &arg).unwrap()).collect();
        xdr::SorobanAuthorizedInvocation {
            function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                contract_address: target.into(),
                function_name: xdr::ScSymbol(function.as_bytes().try_into().unwrap()),
                args: args.try_into().unwrap(),
            }),
            sub_invocations: sub_invocations.try_into().unwrap(),
        }
    }

    fn source_auth(
        &self,
        source: &Address,
        invocation: xdr::SorobanAuthorizedInvocation,
    ) -> [xdr::SorobanAuthorizationEntry; 1] {
        let ScAddress::Account(source) = source.into() else {
            unreachable!("test source must be an account");
        };
        self.env.host().set_source_account(source).unwrap();
        [xdr::SorobanAuthorizationEntry {
            credentials: xdr::SorobanCredentials::SourceAccount,
            root_invocation: invocation,
        }]
    }

    fn seal_as(&self, signer: &Address, statement: &Statement) -> CallResult {
        let (context, first_six) = (&statement.context, &statement.first_six);
        let invocation = self.invocation(
            &self.contract, "seal", (context, first_six).into_val(&self.env), std::vec![],
        );
        VerdictClient::new(&self.env, &self.contract)
            .set_auths(&self.source_auth(signer, invocation))
            .try_seal(context, first_six)
    }

    fn certify_as(
        &self,
        signer: &Address,
        payer: &Address,
        statement: &Statement,
        authorized_legs: usize,
    ) -> CallResult {
        let Statement { context, final_commitment, outcome, proof, .. } = statement;
        let children = [(&self.author, 80_000_i128), (&self.artist, 20_000_i128)]
            .into_iter().take(authorized_legs).map(|(recipient, amount)| {
                self.invocation(
                    &self.xlm, "transfer", (payer, recipient, amount).into_val(&self.env), std::vec![],
                )
            }).collect();
        let invocation = self.invocation(
            &self.contract, "certify",
            (context, final_commitment, outcome, proof, payer).into_val(&self.env), children,
        );
        VerdictClient::new(&self.env, &self.contract)
            .set_auths(&self.source_auth(signer, invocation))
            .try_certify(context, final_commitment, outcome, proof, payer)
    }

    fn seal(&self) {
        assert_eq!(self.seal_as(&self.host, &self.statement), Ok(Ok(())));
    }

    fn certify(&self, statement: &Statement) -> CallResult {
        self.certify_as(&self.payer, &self.payer, statement, 2)
    }

    fn balances(&self, payer: &Address) -> (i128, i128, i128) {
        let xlm = token::TokenClient::new(&self.env, &self.xlm);
        (xlm.balance(payer), xlm.balance(&self.author), xlm.balance(&self.artist))
    }

    fn assert_no_payment(&self, payer: &Address, balances: (i128, i128, i128)) {
        assert!(self.env.events().all().events().is_empty());
        assert_eq!(self.balances(payer), balances);
    }
}

#[test]
fn seals_and_certifies_gnark_verdict_once_with_the_exact_native_split_and_events() {
    let f = Settlement::new();
    let env = &f.env;
    let s = &f.statement;
    let balances = f.balances(&f.payer);
    f.seal();
    assert_eq!(env.events().all(), vec![env, (
        f.contract.clone(),
        vec![env, symbol_short!("sealed").into_val(env), s.context.into_val(env)],
        s.first_six.into_val(env),
    )]);
    assert_eq!(f.balances(&f.payer), balances);

    assert_eq!(f.certify(s), Ok(Ok(())));
    let transfer_topics = |recipient: &Address| vec![
        env, symbol_short!("transfer").into_val(env), f.payer.into_val(env),
        recipient.into_val(env), String::from_str(env, "native").into_val(env),
    ];
    let certified_data: Map<Symbol, Val> = map![
        env,
        (Symbol::new(env, "final_commitment"), s.final_commitment.into_val(env)),
        (symbol_short!("outcome"), s.outcome.into_val(env)),
    ];
    assert_eq!(env.events().all(), vec![
        env,
        (f.xlm.clone(), transfer_topics(&f.author), 80_000_i128.into_val(env)),
        (f.xlm.clone(), transfer_topics(&f.artist), 20_000_i128.into_val(env)),
        (
            f.contract.clone(),
            vec![env, symbol_short!("certified").into_val(env), s.context.into_val(env)],
            certified_data.into_val(env),
        ),
    ]);
    let paid = (balances.0 - 100_000, balances.1 + 80_000, balances.2 + 20_000);
    assert_eq!(f.balances(&f.payer), paid);
    assert_eq!(f.certify(s), Err(Ok(VerdictError::AlreadyCertified)));
    assert_eq!(f.seal_as(&f.host, s), Err(Ok(VerdictError::AlreadyCertified)));
    f.assert_no_payment(&f.payer, paid);
    let other_payer = account(env, 5, true);
    assert_eq!(f.certify_as(&other_payer, &other_payer, s, 2), Err(Ok(VerdictError::AlreadyCertified)));
    f.assert_no_payment(&other_payer, (i128::from(ACCOUNT_BALANCE), paid.1, paid.2));
}

#[test]
fn seal_requires_the_pinned_host_and_six_canonical_commitments() {
    let f = Settlement::new();
    let s = &f.statement;
    let before = f.balances(&f.payer);
    assert!(matches!(f.seal_as(&f.payer, s), Err(Err(_))));
    f.assert_no_payment(&f.payer, before);
    assert_eq!(f.certify(s), Err(Ok(VerdictError::NotSealed)));

    let mut changed = s.clone();
    changed.first_six.pop_back();
    assert_eq!(f.seal_as(&f.host, &changed), Err(Ok(VerdictError::WrongCommitmentCount)));
    changed.first_six = s.first_six.clone();
    changed.first_six.push_back(s.final_commitment.clone());
    assert_eq!(f.seal_as(&f.host, &changed), Err(Ok(VerdictError::WrongCommitmentCount)));
    changed.first_six = s.first_six.clone();
    changed.first_six.set(0, BytesN::from_array(&f.env, &SCALAR_MODULUS));
    assert_eq!(f.seal_as(&f.host, &changed), Err(Ok(VerdictError::NoncanonicalSignal)));

    f.seal();
    assert_eq!(f.seal_as(&f.host, s), Err(Ok(VerdictError::AlreadySealed)));
    changed.first_six.set(0, s.final_commitment.clone());
    assert_eq!(f.seal_as(&f.host, &changed), Err(Ok(VerdictError::AlreadySealed)));
    f.assert_no_payment(&f.payer, before);
    assert_eq!(f.certify(s), Ok(Ok(())));
}

#[test]
fn certificate_rejects_changed_statement_and_proof_without_consuming_the_seal() {
    let f = Settlement::new();
    let s = &f.statement;
    let before = f.balances(&f.payer);
    assert_eq!(f.certify(s), Err(Ok(VerdictError::NotSealed)));
    f.seal();

    let mut changed = Statement { outcome: (s.outcome + 1) % 8, ..s.clone() };
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::InvalidProof)));
    changed.outcome = 8;
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::InvalidOutcome)));

    changed = Statement { final_commitment: s.first_six.get(0).unwrap(), ..s.clone() };
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::InvalidProof)));
    changed.final_commitment = BytesN::from_array(&f.env, &SCALAR_MODULUS);
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::NoncanonicalSignal)));

    changed = s.clone();
    changed.proof.c = s.proof.a.clone();
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::InvalidProof)));
    changed = s.clone();
    let mut other_context = s.context.to_array();
    other_context[31] ^= 1;
    changed.context = BytesN::from_array(&f.env, &other_context);
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::NotSealed)));
    assert_eq!(f.seal_as(&f.host, &changed), Ok(Ok(())));
    assert_eq!(f.certify(&changed), Err(Ok(VerdictError::InvalidProof)));
    f.assert_no_payment(&f.payer, before);
    assert_eq!(f.certify(s), Ok(Ok(())));
}

#[test]
fn certificate_cannot_substitute_a_commitment_from_the_stored_seal() {
    let f = Settlement::new();
    let mut changed = f.statement.clone();
    changed.first_six.set(0, changed.final_commitment.clone());
    let before = f.balances(&f.payer);

    assert_eq!(f.seal_as(&f.host, &changed), Ok(Ok(())));
    assert_eq!(f.certify(&f.statement), Err(Ok(VerdictError::InvalidProof)));
    f.assert_no_payment(&f.payer, before);
}

#[test]
fn certificate_requires_payer_not_host_and_authorization_of_both_transfers() {
    let f = Settlement::new();
    let s = &f.statement;
    let before = f.balances(&f.payer);
    f.seal();
    assert!(matches!(f.certify_as(&f.host, &f.payer, s, 2), Err(Err(_))));
    // An invocation signed by the named payer but omitting the artist call cannot
    // authorize a partial purchase. The earlier author transfer must roll back.
    assert!(matches!(f.certify_as(&f.payer, &f.payer, s, 1), Err(Err(_))));
    f.assert_no_payment(&f.payer, before);
    for recipient in [&f.author, &f.artist] {
        assert_eq!(f.certify_as(recipient, recipient, s, 2), Err(Ok(VerdictError::InvalidPayer)));
    }
    f.assert_no_payment(&f.payer, before);
    assert_eq!(f.certify(s), Ok(Ok(())));
}

#[test]
fn insufficient_balance_for_second_transfer_rolls_back_first_and_allows_another_buyer() {
    let f = Settlement::new();
    let s = &f.statement;
    // Two base reserves plus 90,000 spendable stroops: the first transfer fits,
    // but the second would put the account 10,000 stroops below its minimum.
    let poor_balance = 1_090_000;
    let poor = account_with_balance(&f.env, 5, Some(poor_balance));
    let before = f.balances(&poor);
    f.seal();
    // Native SAC BalanceError; source auth includes both exact transfers.
    assert_eq!(
        f.certify_as(&poor, &poor, s, 2),
        Err(Err(soroban_sdk::InvokeError::Contract(10))),
    );
    f.assert_no_payment(&poor, before);
    assert_eq!(f.certify(s), Ok(Ok(())));
    assert_eq!(f.balances(&poor), (i128::from(poor_balance), before.1 + 80_000, before.2 + 20_000));
}
