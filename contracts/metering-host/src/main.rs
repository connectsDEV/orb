use std::{
    env, fs,
    io::{self, BufRead, Write},
    process::ExitCode,
    rc::Rc,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    Address, Bytes, BytesN, Env, Error, IntoVal, Symbol, TryIntoVal, Val, Vec as HostVec,
    testutils::{EnvTestConfig, Ledger as _},
    token::TokenClient,
    xdr,
};

const WASM_SHA256: &str = "4a4b2eabfd2c1ad4c294052ebc743426c09cdfde4de8439fc1256856acd3711a";
const NETWORK: &[u8] = b"Test SDF Network ; September 2015";
const DEPOSIT: i64 = 100;
const WAIT_LEDGERS: u32 = 720;

type Refusable<T> = Result<T, ()>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Open { key: String },
    Prepare { amount: String },
    State,
    Close { amount: String, signature: String },
    Getter { name: Getter },
    Ledger,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Getter {
    Balance,
    RefundWaitingPeriod,
    Token,
    From,
    To,
}

impl Getter {
    fn function(self) -> &'static str {
        match self {
            Self::Balance => "balance",
            Self::RefundWaitingPeriod => "refund_waiting_period",
            Self::Token => "token",
            Self::From => "from",
            Self::To => "to",
        }
    }
}

struct Fixture {
    env: Env,
    channel: Address,
    currency: Address,
    funder: Address,
    recipient: Address,
    recipient_id: xdr::AccountId,
    instance_key: Rc<xdr::LedgerKey>,
}

fn account(env: &Env, public_id: [u8; 32], balance: i64) -> Refusable<(Address, xdr::AccountId)> {
    let id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(public_id)));
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        last_modified_ledger_seq: env.ledger().sequence(),
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id: id.clone(),
            balance,
            seq_num: xdr::SequenceNumber(0),
            num_sub_entries: 0,
            inflation_dest: None,
            flags: 0,
            home_domain: Default::default(),
            thresholds: xdr::Thresholds([1; 4]),
            signers: Default::default(),
            ext: xdr::AccountEntryExt::V0,
        }),
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host().add_ledger_entry(&key, &entry, None).map_err(|_| ())?;
    let address = xdr::ScVal::Address(xdr::ScAddress::Account(id.clone()))
        .try_into_val(env)
        .map_err(|_| ())?;
    Ok((address, id))
}

impl Fixture {
    fn new(wasm: &[u8], key: [u8; 32]) -> Refusable<Self> {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_network_id(Sha256::digest(NETWORK).into());
        env.ledger().set_sequence_number(1);
        // A zero reserve permits exactly 100 stroops across both classic accounts.
        env.ledger().set_base_reserve(0);
        let currency: Address = env
            .host()
            .invoke_function(xdr::HostFunction::CreateContract(xdr::CreateContractArgs {
                contract_id_preimage: xdr::ContractIdPreimage::Asset(xdr::Asset::Native),
                executable: xdr::ContractExecutable::StellarAsset,
            }))
            .map_err(|_| ())?
            .try_into_val(&env)
            .map_err(|_| ())?;
        // Opaque public fixture IDs only: neither account has a signing key here.
        let mut ids = [[0u8; 32]; 3];
        for id in &mut ids {
            getrandom::fill(id).map_err(|_| ())?;
        }
        let [channel_id, funder_id, recipient_id] = ids;
        let (funder, _) = account(&env, funder_id, DEPOSIT)?;
        let (recipient, recipient_id) = account(&env, recipient_id, 0)?;
        let contract = xdr::ScAddress::Contract(xdr::ContractId(xdr::Hash(channel_id)));
        let channel = xdr::ScVal::Address(contract.clone())
            .try_into_val(&env)
            .map_err(|_| ())?;
        // Testutils records constructor auth. No mock auth is installed for later calls.
        env.register_at(
            &channel,
            wasm,
            (&currency, &funder, BytesN::from_array(&env, &key), &recipient, i128::from(DEPOSIT), WAIT_LEDGERS),
        );
        let instance_key = Rc::new(xdr::LedgerKey::ContractData(xdr::LedgerKeyContractData {
            contract,
            key: xdr::ScVal::LedgerKeyContractInstance,
            durability: xdr::ContractDataDurability::Persistent,
        }));
        Ok(Self { env, channel, currency, funder, recipient, recipient_id, instance_key })
    }

    fn balance(&self, address: &Address) -> Refusable<i128> {
        TokenClient::new(&self.env, &self.currency)
            .try_balance(address)
            .map_err(|_| ())?
            .map_err(|_| ())
    }

    fn opened(&self) -> Refusable<Value> {
        Ok(json!({
            "channel": self.channel.to_string().to_string(),
            "funder": self.funder.to_string().to_string(),
            "recipient": self.recipient.to_string().to_string(),
            "currency": self.currency.to_string().to_string(),
            "balance": self.balance(&self.channel)?.to_string(),
        }))
    }

    fn instance_entry(&self) -> Refusable<Rc<xdr::LedgerEntry>> {
        self.env.host().get_ledger_entry(&self.instance_key)
            .map_err(|_| ())?
            .map(|(entry, _)| entry)
            .ok_or(())
    }

    fn closed(&self) -> Refusable<bool> {
        let entry = self.instance_entry()?;
        let xdr::LedgerEntryData::ContractData(data) = &entry.data else { return Err(()); };
        let xdr::ScVal::ContractInstance(instance) = &data.val else { return Err(()); };
        let key = xdr::ScVal::Symbol(xdr::ScSymbol(b"CloseEffectiveAtLedger".as_slice().try_into().map_err(|_| ())?));
        let sequence = self.env.ledger().sequence();
        let Some(storage) = &instance.storage else { return Ok(false); };
        Ok(storage.0.iter().any(|entry| {
            matches!((&entry.key, &entry.val),
                (xdr::ScVal::Vec(Some(tag)), xdr::ScVal::U32(effective))
                    if tag.0.len() == 1 && tag.0.first() == Some(&key) && *effective <= sequence)
        }))
    }

    fn state(&self) -> Refusable<Value> {
        Ok(json!({
            "balance": self.balance(&self.channel)?.to_string(),
            "paid": self.balance(&self.recipient)?.to_string(),
            "returned": self.balance(&self.funder)?.to_string(),
            "closed": self.closed()?,
        }))
    }

    fn prepare(&self, amount: i128) -> Refusable<Value> {
        let bytes = self.env.try_invoke_contract::<Bytes, Error>(
            &self.channel,
            &Symbol::new(&self.env, "prepare_commitment"),
            (amount,).into_val(&self.env),
        ).map_err(|_| ())?.map_err(|_| ())?;
        Ok(json!({"bytes": hex::encode(bytes.to_alloc_vec())}))
    }

    fn close(&self, amount: i128, signature: [u8; 64]) -> Refusable<Value> {
        // Upstream close is idempotent after its effective ledger, but this fixture
        // only accepts one close. Derive that guard from Wasm instance storage.
        if self.closed()? {
            return Err(());
        }
        let args: HostVec<Val> = (amount, BytesN::from_array(&self.env, &signature)).into_val(&self.env);
        let xdr_args = xdr::ScVec::from(&args);
        self.env.host().set_source_account(self.recipient_id.clone()).map_err(|_| ())?;
        // Source-account credentials authorize only this local recipient call.
        // The channel still verifies the separate supplied voucher cryptographically.
        self.env.set_auths(&[xdr::SorobanAuthorizationEntry {
            credentials: xdr::SorobanCredentials::SourceAccount,
            root_invocation: xdr::SorobanAuthorizedInvocation {
                function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                    contract_address: (&self.channel).into(),
                    function_name: xdr::ScSymbol(b"close".as_slice().try_into().map_err(|_| ())?),
                    args: xdr_args.0,
                }),
                sub_invocations: Default::default(),
            },
        }]);
        let result = self.env.try_invoke_contract::<(), Error>(
            &self.channel, &Symbol::new(&self.env, "close"), args,
        );
        self.env.set_auths(&[]);
        result.map_err(|_| ())?.map_err(|_| ())?;
        self.state()
    }

    fn getter(&self, getter: Getter) -> Refusable<Value> {
        let value = self.env.try_invoke_contract::<Val, Error>(
            &self.channel, &Symbol::new(&self.env, getter.function()), HostVec::new(&self.env),
        ).map_err(|_| ())?.map_err(|_| ())?;
        let value: xdr::ScVal = value.try_into_val(&self.env).map_err(|_| ())?;
        Ok(json!({"xdr": encode_xdr(&value)?}))
    }

    fn ledger(&self) -> Refusable<Value> {
        Ok(json!({
            "sequence": self.env.ledger().sequence(),
            "instance": encode_xdr(&self.instance_entry()?.data)?,
        }))
    }
}

fn encode_xdr(value: &impl xdr::WriteXdr) -> Refusable<String> {
    let bytes = value.to_xdr(xdr::Limits::none()).map_err(|_| ())?;
    Ok(STANDARD.encode(bytes))
}

fn decode_hex<const N: usize>(text: &str) -> Refusable<[u8; N]> {
    let mut out = [0; N];
    hex::decode_to_slice(text, &mut out).map_err(|_| ())?;
    Ok(out)
}

fn amount(text: &str) -> Refusable<i128> {
    if text.is_empty() || (text.len() > 1 && text.starts_with('0')) || !text.bytes().all(|c| c.is_ascii_digit()) {
        return Err(());
    }
    let parsed = text.parse::<i64>().map_err(|_| ())?;
    if parsed > DEPOSIT {
        return Err(());
    }
    Ok(i128::from(parsed))
}

fn dispatch(wasm: &[u8], session: &mut Option<Fixture>, request: Request) -> Refusable<Value> {
    let fixture = match request {
        Request::Open { key } => {
            if session.is_some() {
                return Err(());
            }
            let fixture = Fixture::new(wasm, decode_hex(&key)?)?;
            let opened = fixture.opened()?;
            *session = Some(fixture);
            return Ok(opened);
        }
        _ => session.as_ref().ok_or(())?,
    };
    // Each request is a separate local simulation, not part of the previous call's budget.
    fixture.env.cost_estimate().budget().reset_default();
    match request {
        Request::Open { .. } => unreachable!(),
        Request::Prepare { amount: total } => fixture.prepare(amount(&total)?),
        Request::State => fixture.state(),
        Request::Close { amount: total, signature } => fixture.close(amount(&total)?, decode_hex(&signature)?),
        Request::Getter { name } => fixture.getter(name),
        Request::Ledger => fixture.ledger(),
    }
}

fn serve(wasm: &[u8], mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    let mut session = None;
    let mut line = Vec::new();
    while input.read_until(b'\n', &mut line)? != 0 {
        let response = serde_json::from_slice(&line).map_err(|_| ())
            .and_then(|request| dispatch(wasm, &mut session, request))
            .unwrap_or_else(|()| json!({"error": "refused"}));
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
        line.clear();
    }
    Ok(())
}

fn load_wasm() -> Refusable<Vec<u8>> {
    let path = env::var_os("BAGLE_CHANNEL_WASM").ok_or(())?;
    let bytes = fs::read(path).map_err(|_| ())?;
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    if digest != decode_hex::<32>(WASM_SHA256)? {
        return Err(());
    }
    Ok(bytes)
}

fn main() -> ExitCode {
    // Host panics can include arguments. Never forward diagnostics containing vouchers.
    std::panic::set_hook(Box::new(|_| eprintln!("metering fixture failed")));
    let Ok(wasm) = load_wasm() else {
        eprintln!("BAGLE_CHANNEL_WASM must point to the pinned channel artifact");
        return ExitCode::FAILURE;
    };
    if serve(&wasm, io::stdin().lock(), io::stdout().lock()).is_err() {
        eprintln!("metering fixture I/O failed");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
