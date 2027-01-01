//! Place at examples/confidential/compliant-token/tests/lifecycle.rs in the
//! pinned OZ workspace and run this test alone with --ignored --exact lifecycle
//! --nocapture. The coordinator supplies the three pinned Wasms and closes stdin
//! after `finish`. All authorizations on the successful path are testutils mocks.

use std::{
    cell::Cell,
    env, fs,
    io::{self, BufRead, Read, Write},
    panic,
    path::PathBuf,
    rc::Rc,
};

use soroban_sdk::{
    testutils::{Address as _, ContractEvents, EnvTestConfig, Events as _},
    token::StellarAssetClient,
    xdr::{self, WriteXdr},
    Address, Bytes, BytesN, Env, Error, IntoVal, Symbol, TryFromVal, Val,
};
use stellar_confidential::{
    auditor::ConfidentialAuditorClient,
    compliance::ComplianceConfig,
    verifier::{CircuitType, ConfidentialVerifierClient},
    ConfidentialAccount, ConfidentialTokenClient, ConfidentialTokenError,
};

const TOKEN: &str = "CA3TONZXG43TONZXG43TONZXG43TONZXG43TONZXG43TONZXG43TPZJN";
const REGISTRY: &str = "CA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQIBV";
const VERIFIER: xdr::ContractId = xdr::ContractId(xdr::Hash([0x3a; 32]));
const HOLDERS: [&str; 2] = [
    "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    "GA4TSOJZHE4TSOJZHE4TSOJZHE4TSOJZHE4TSOJZHE4TSOJZHE4TSD4O",
];
const AUDITOR_ID: u32 = 0;
const DEPOSIT: i128 = 100;
const WITHDRAW: i128 = 12;
const POINT_BYTES: usize = 64;
const MAX_ENVELOPE_BYTES: usize = 32 * 1024;
const VERIFICATION_KEYS: [(CircuitType, &[u8]); 3] = [
    (
        CircuitType::Register,
        include_bytes!("../../../../packages/confidential/circuits/vks/register.vk.bin"),
    ),
    (
        CircuitType::Transfer,
        include_bytes!("../../../../packages/confidential/circuits/vks/transfer.vk.bin"),
    ),
    (
        CircuitType::Withdraw,
        include_bytes!("../../../../packages/confidential/circuits/vks/withdraw.vk.bin"),
    ),
];

// Balances are public SAC balances, in order: A, B, token custody.
const FUNDED: [i128; 3] = [DEPOSIT, 0, 0];
const DEPOSITED: [i128; 3] = [0, 0, DEPOSIT];
const WITHDRAWN: [i128; 3] = [0, WITHDRAW, DEPOSIT - WITHDRAW];
const STEPS: [(&str, usize, usize, [i128; 3]); 9] = [
    ("auditor", POINT_BYTES, 0, FUNDED),
    ("register-a", MAX_ENVELOPE_BYTES, 1, FUNDED),
    ("register-b", MAX_ENVELOPE_BYTES, 2, FUNDED),
    ("deposit", 0, 2, DEPOSITED),
    ("merge-a", 0, 2, DEPOSITED),
    ("transfer", MAX_ENVELOPE_BYTES, 2, DEPOSITED),
    ("merge-b", 0, 2, DEPOSITED),
    ("withdraw", MAX_ENVELOPE_BYTES, 2, WITHDRAWN),
    ("finish", 0, 2, WITHDRAWN),
];

type Check<T = ()> = Result<T, &'static str>;

fn load_wasm(variable: &str, refusal: &'static str) -> Check<Vec<u8>> {
    let path = PathBuf::from(env::var_os(variable).ok_or(refusal)?);
    if !path.is_absolute() {
        return Err(refusal);
    }
    fs::read(path).map_err(|_| refusal)
}

fn nibble(byte: u8) -> Check<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err("input-refused"),
    }
}

fn frame(input: &mut impl BufRead, step: &str, max_bytes: usize) -> Check<Vec<u8>> {
    let limit = step.len() + 1 + if max_bytes == 0 { 0 } else { 1 + 2 * max_bytes };
    let mut line = Vec::new();
    input
        .take(limit as u64)
        .read_until(b'\n', &mut line)
        .map_err(|_| "input-refused")?;
    let data = line
        .strip_suffix(b"\n")
        .and_then(|line| line.strip_prefix(step.as_bytes()))
        .ok_or("input-refused")?;
    if max_bytes == 0 {
        return if data.is_empty() { Ok(Vec::new()) } else { Err("input-refused") };
    }
    let hex = data.strip_prefix(b" ").ok_or("input-refused")?;
    if hex.is_empty() || hex.len() % 2 != 0 {
        return Err("input-refused");
    }
    hex.chunks_exact(2)
        .map(|pair| Ok(nibble(pair[0])? << 4 | nibble(pair[1])?))
        .collect()
}

fn seed_holder(env: &Env, holder: &Address) -> Check {
    // A credit SAC needs an actual ledger account and trustline for each G-address.
    // Seed only the native reserve here; SAC creates the trustlines and mints the asset.
    let account_id = xdr::AccountId::try_from(holder).map_err(|_| "holder-fixture-refused")?;
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id,
            balance: 100_000_000,
            ..Default::default()
        }),
        ..Default::default()
    });
    env.host()
        .add_ledger_entry(&key, &entry, None)
        .map_err(|_| "holder-fixture-refused")
}

#[derive(PartialEq, Eq)]
struct Cut {
    accounts: Vec<ConfidentialAccount>,
    asset_balances: [i128; 3],
}

struct Fixture<'a> {
    env: &'a Env,
    token: ConfidentialTokenClient<'a>,
    token_id: xdr::ContractId,
    asset: StellarAssetClient<'a>,
    holders: [Address; 2],
}

impl Fixture<'_> {
    fn events(&self) -> ContractEvents {
        // SDK28 `all` excludes failed calls and system and diagnostic events.
        self.env.events().all()
    }

    fn cut(&self, registered: usize) -> Check<Cut> {
        let accounts = self.holders[..registered]
            .iter()
            .map(|holder| match self.token.try_confidential_balance(holder) {
                Ok(Ok(account)) if account.auditor_id == AUDITOR_ID => Ok(account),
                _ => Err("account-read-refused"),
            })
            .collect::<Check<_>>()?;
        let mut asset_balances = [0; 3];
        for (out, address) in asset_balances
            .iter_mut()
            .zip(self.holders.iter().chain([&self.token.address]))
        {
            *out = match self.asset.try_balance(address) {
                Ok(Ok(balance)) => balance,
                _ => return Err("asset-read-refused"),
            };
        }
        Ok(Cut { accounts, asset_balances })
    }

    fn unchanged(&self, event_count: usize, before: &Cut, refusal: &'static str) -> Check {
        // Check events immediately after the refused invocation, before the state reads.
        if self.events().events().len() != event_count || self.cut(before.accounts.len())? != *before {
            return Err(refusal);
        }
        Ok(())
    }

    fn require_authorization(
        &self,
        function: &str,
        args: &soroban_sdk::Vec<Val>,
        event_count: usize,
        before: &Cut,
    ) -> Check {
        // SDK try_invoke_contract collapses non-contract errors. Invoke through the
        // same host directly to check Auth/InvalidAction rather than any generic abort.
        let args = args
            .iter()
            .map(|arg| xdr::ScVal::try_from_val(self.env, &arg).map_err(|_| "auth-check-refused"))
            .collect::<Check<Vec<_>>>()?;
        let call = xdr::HostFunction::InvokeContract(xdr::InvokeContractArgs {
            contract_address: (&self.token.address).into(),
            function_name: function.as_bytes().to_vec().try_into().map_err(|_| "auth-check-refused")?,
            args: args.try_into().map_err(|_| "auth-check-refused")?,
        });
        self.env.set_auths(&[]);
        let result = self.env.host().invoke_function(call);
        if !matches!(result, Err(err) if err.error == Error::from_type_and_code(
            xdr::ScErrorType::Auth, xdr::ScErrorCode::InvalidAction
        )) {
            return Err("unsigned-call-not-refused");
        }
        self.unchanged(event_count, before, "unsigned-call-mutated-state")?;
        self.env.mock_all_auths();
        Ok(())
    }
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 15) as usize] as char);
    }
    out
}

fn xdr_hex(value: &xdr::ScVal) -> Check<String> {
    let bytes = value.to_xdr(xdr::Limits::none()).map_err(|_| "event-encoding-refused")?;
    Ok(hex(&bytes))
}

fn report(
    output: &mut impl Write,
    step: &str,
    cut: &Cut,
    event: Option<&xdr::ContractEvent>,
    duplicate_refused: bool,
) -> Check {
    // All interpolated strings are compile-time ASCII atoms or lowercase hex.
    // Serialize before writing a line so no incomplete JSON record is emitted.
    use std::fmt::Write as _;
    let mut record = format!("\nBAGLE {{\"step\":\"{step}\",\"accounts\":[");
    for (index, (address, account)) in HOLDERS.into_iter().zip(&cut.accounts).enumerate() {
        if index != 0 {
            record.push(',');
        }
        write!(
            record,
            concat!(
                "{{\"address\":\"{}\",\"auditorId\":{},\"spendingKey\":\"{}\",",
                "\"viewingPublicKey\":\"{}\",\"spendableBalance\":\"{}\",\"receivingBalance\":\"{}\"}}"
            ),
            address,
            account.auditor_id,
            hex(&account.spending_public_key.to_array()),
            hex(&account.viewing_public_key.to_array()),
            hex(&account.spendable_commitment.to_array()),
            hex(&account.receiving_commitment.to_array()),
        ).map_err(|_| "output-refused")?;
    }
    record.push_str("],\"events\":[");
    if let Some(event) = event {
        let xdr::ContractEventBody::V0(body) = &event.body;
        record.push_str("{\"topic\":[");
        for (index, topic) in body.topics.iter().enumerate() {
            if index != 0 {
                record.push(',');
            }
            write!(record, "\"{}\"", xdr_hex(topic)?).map_err(|_| "output-refused")?;
        }
        write!(record, "],\"value\":\"{}\"}}", xdr_hex(&body.data)?).map_err(|_| "output-refused")?;
    }
    writeln!(record, "],\"duplicateRefused\":{duplicate_refused}}}").map_err(|_| "output-refused")?;
    output.write_all(record.as_bytes()).map_err(|_| "output-refused")?;
    output.flush().map_err(|_| "output-refused")
}

fn run(stage: &Cell<&'static str>) -> Check {
    let verifier_wasm = load_wasm("BAGLE_INTEROP_VERIFIER", "verifier-wasm-refused")?;
    let auditor_wasm = load_wasm("BAGLE_INTEROP_AUDITOR", "auditor-wasm-refused")?;
    let token_wasm = load_wasm("BAGLE_INTEROP_TOKEN", "token-wasm-refused")?;

    stage.set("host-setup");
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.host().set_diagnostic_level(Default::default()).map_err(|_| "host-setup-refused")?;
    // Compatibility only, not a network resource-limit test.
    env.cost_estimate().disable_resource_limits();
    env.cost_estimate().budget().reset_unlimited();

    let token = Address::from_str(&env, TOKEN);
    let xdr::ScAddress::Contract(token_id) = xdr::ScAddress::from(&token) else {
        return Err("token-address-refused");
    };
    let verifier = Address::try_from_val(&env, &xdr::ScAddress::Contract(VERIFIER))
        .map_err(|_| "verifier-address-refused")?;
    let auditor = Address::from_str(&env, REGISTRY);
    let holders = HOLDERS.map(|holder| Address::from_str(&env, holder));
    let admin = Address::generate(&env);
    let manager = Address::generate(&env);

    stage.set("contract-setup");
    env.register_at(&verifier, verifier_wasm.as_slice(), (&admin, &manager));
    env.register_at(&auditor, auditor_wasm.as_slice(), (&admin, &manager));
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    env.register_at(
        &token,
        token_wasm.as_slice(),
        (
            &admin,
            &asset,
            &verifier,
            &auditor,
            ComplianceConfig { policy: None, sac_passthrough: false },
        ),
    );
    let fixture = Fixture {
        env: &env,
        token: ConfidentialTokenClient::new(&env, &token),
        token_id,
        asset: StellarAssetClient::new(&env, &asset),
        holders,
    };
    let [a, b] = &fixture.holders;
    let verifier = ConfidentialVerifierClient::new(&env, &verifier);
    let auditor = ConfidentialAuditorClient::new(&env, &auditor);
    env.mock_all_auths(); // No signatures, consent, or live authorization is established.

    stage.set("verification-keys");
    for (circuit, key) in VERIFICATION_KEYS {
        let key = Bytes::from_slice(&env, key);
        if !matches!(verifier.try_register_verification_key(&circuit, &key, &manager), Ok(Ok(()))) {
            return Err("verification-key-refused");
        }
    }
    stage.set("funding");
    for holder in &fixture.holders {
        seed_holder(&env, holder)?;
        if !matches!(fixture.asset.try_trust(holder), Ok(Ok(()))) {
            return Err("trustline-refused");
        }
    }
    if !matches!(fixture.asset.try_mint(a, &DEPOSIT), Ok(Ok(()))) {
        return Err("asset-mint-refused");
    }
    let mut before = fixture.cut(0)?;
    if before.asset_balances != FUNDED {
        return Err("asset-funding-mismatch");
    }
    let mut event_count = fixture.events().events().len();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();

    for (step, max_bytes, registered, expected_balances) in STEPS {
        stage.set(step);
        let wire = frame(&mut input, step, max_bytes)?;
        let spend: Option<(&str, soroban_sdk::Vec<Val>)> = match step {
            "transfer" => Some(("confidential_transfer", (a, b, Bytes::from_slice(&env, &wire)).into_val(&env))),
            "withdraw" => Some(("withdraw", (b, b, WITHDRAW, Bytes::from_slice(&env, &wire)).into_val(&env))),
            _ => None,
        };
        let success = if let Some((function, args)) = &spend {
            fixture.require_authorization(function, args, event_count, &before)?;
            matches!(env.try_invoke_contract::<(), Error>(
                &token, &Symbol::new(&env, function), args.clone(),
            ), Ok(Ok(())))
        } else {
            match step {
                "auditor" => {
                    let bytes: [u8; POINT_BYTES] = wire.try_into().map_err(|_| "input-refused")?;
                    let key = BytesN::from_array(&env, &bytes);
                    matches!(auditor.try_register_key(&AUDITOR_ID, &key, &manager), Ok(Ok(())))
                }
                "register-a" | "register-b" => {
                    let data = Bytes::from_slice(&env, &wire);
                    let holder = &fixture.holders[registered - 1];
                    matches!(fixture.token.try_register(holder, &AUDITOR_ID, &data), Ok(Ok(())))
                }
                "deposit" => matches!(fixture.token.try_deposit(a, a, &DEPOSIT), Ok(Ok(()))),
                "merge-a" => matches!(fixture.token.try_merge(a), Ok(Ok(()))),
                "merge-b" => matches!(fixture.token.try_merge(b), Ok(Ok(()))),
                "finish" => {
                    if !input.fill_buf().map_err(|_| "input-refused")?.is_empty() {
                        return Err("trailing-input-refused");
                    }
                    true
                }
                _ => return Err("step-refused"),
            }
        };
        if !success {
            return Err(step);
        }
        // Preserve the actual event cut before any account reads or replay call.
        let captured = fixture.events();
        let events = captured.events();
        let mut new_token_events = events.get(event_count..).ok_or("event-cut-refused")?
            .iter()
            .filter(|event| event.contract_id.as_ref() == Some(&fixture.token_id));
        let event = new_token_events.next();
        if event.is_some() != !matches!(step, "auditor" | "finish") || new_token_events.next().is_some() {
            return Err("event-count-mismatch");
        }
        event_count = events.len();

        let after = fixture.cut(registered)?;
        if after.asset_balances != expected_balances || (step == "finish" && after != before) {
            return Err("balance-cut-mismatch");
        }
        if let Some((function, args)) = spend {
            let replay = env.try_invoke_contract::<(), Error>(&token, &Symbol::new(&env, function), args);
            if !matches!(replay, Err(Ok(error)) if error == Error::from_contract_error(
                ConfidentialTokenError::InvalidProof as u32
            )) {
                return Err("replay-not-refused");
            }
            fixture.unchanged(event_count, &after, "replay-mutated-state")?;
            report(&mut output, step, &after, event, true)?;
        } else {
            report(&mut output, step, &after, event, false)?;
        }
        before = after;
    }
    Ok(())
}

#[test]
#[ignore = "requires the isolated lifecycle coordinator and pinned Wasms"]
fn lifecycle() -> Check {
    // SDK panic text can include invocation data. This single-test process emits
    // only fixed status labels even when an unexpected SDK panic unwinds here.
    let original_hook = panic::take_hook();
    panic::set_hook(Box::new(|_| {}));
    let stage = Cell::new("wasm-input");
    let outcome = panic::catch_unwind(panic::AssertUnwindSafe(|| run(&stage)));
    panic::set_hook(original_hook);
    outcome.map_err(|_| stage.get())?
}
