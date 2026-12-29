use super::*;
use soroban_sdk::{Error, xdr::{HostFunction, InvokeContractArgs, ScErrorCode, ScErrorType}};
use std::{
    fmt::Write as _,
    io::{self, BufRead, BufReader, Write as _},
    process::{Child, ChildStdin, ChildStdout, Stdio},
    string::String,
};

#[contract]
struct FipsVerifier;

#[contractimpl]
impl FipsVerifier {
    pub fn verify(env: Env, key: BytesN<1952>, message: Bytes, signature: BytesN<3309>, context: Bytes) {
        env.crypto().ml_dsa_65_verify(&key, &message, &signature, &context);
    }
}

#[test]
fn published_fips204_verification_vectors() {
    let h = Harness::new();
    let vectors: Value = serde_json::from_str(include_str!("fips204-sigver.json")).unwrap();
    let verifier = h.env.register(FipsVerifier, ());
    let client = FipsVerifierClient::new(&h.env, &verifier);
    for vector in vectors["tests"].as_array().unwrap() {
        let result = client.try_verify(
            &bytes_from_json(&h.env, &vector["pk"]), &Bytes::from_slice(&h.env, &hex(&vector["message"])),
            &bytes_from_json(&h.env, &vector["signature"]), &Bytes::from_slice(&h.env, &hex(&vector["context"])),
        );
        assert_eq!(result.is_ok(), vector["testPassed"].as_bool().unwrap(), "NIST case {}", vector["tcId"]);
    }
}

fn operator_command(h: &Harness) -> Command {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../platform/spending/hybrid-contract-fixture.mjs");
    let mut command = Command::new("node");
    command.arg(script).args([
        &h.account, &h.policy.asset, &h.policy.merchant, &h.policy.administrator, &h.policy.co_approver, &h.policy.signer,
    ].map(|address| address.to_string().to_string()));
    command
}

struct OperatorFixture {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl OperatorFixture {
    fn start(h: &Harness) -> Self {
        let mut child = operator_command(h).stdin(Stdio::piped()).stdout(Stdio::piped())
            .spawn().expect("Node 26 hybrid operator acceptance fixture");
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self { child, input, output }
    }

    fn receive(&mut self, phase: &str) -> Value {
        let mut line = String::new();
        assert_ne!(self.output.read_line(&mut line).unwrap(), 0, "operator ended before {phase}");
        let result: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(result["phase"], phase);
        result
    }

    fn confirm(&mut self, observation: Value) {
        let input = self.input.as_mut().unwrap();
        serde_json::to_writer(&mut *input, &observation).unwrap();
        input.write_all(b"\n").unwrap();
    }

    fn finish(mut self) {
        drop(self.input.take());
        assert!(self.child.wait().unwrap().success());
    }
}

impl Drop for OperatorFixture {
    fn drop(&mut self) {
        // On assertion failure, release the fixture's wait for an observation
        // and let its finally block remove the registry before the test exits.
        if let Some(input) = self.input.take() {
            drop(input);
            let _ = io::copy(&mut self.output, &mut io::sink());
            let _ = self.child.wait();
        }
    }
}

struct Approved {
    change: HybridChange,
    signature: BytesN<3309>,
    possession: Option<BytesN<3309>>,
}

impl Approved {
    fn read(env: &Env, item: &Value) -> Self {
        let p = &item["proposal"];
        let a = &p["action"];
        let action = match a["kind"].as_str().unwrap() {
            "budget" => HybridAction::Budget(a["total"].as_str().unwrap().parse().unwrap(), a["daily"].as_str().unwrap().parse().unwrap()),
            "rotate" => HybridAction::Rotate(bytes_from_json(env, &a["publicKey"])),
            _ => panic!("unsupported test action"),
        };
        Self {
            change: HybridChange {
                network: bytes_from_json(env, &p["networkId"]), account: Address::from_str(env, p["account"].as_str().unwrap()),
                scope: bytes_from_json(env, &p["scope"]), policy_digest: bytes_from_json(env, &p["policyDigest"]),
                key_digest: bytes_from_json(env, &p["keyDigest"]), revision: p["revision"].as_u64().unwrap() as u32,
                expires_at: p["expiresAt"].as_u64().unwrap(), expires_ledger: p["expiresLedger"].as_u64().unwrap() as u32, action,
            },
            signature: bytes_from_json(env, &item["signature"]),
            possession: item.get("possession").map(|p| bytes_from_json(env, p)),
        }
    }

    fn auth(&self, h: &Harness, actor: &Address) {
        h.mock(actor, "apply_hybrid", (&self.change,).into_val(&h.env));
    }

    fn try_apply(&self, h: &Harness) -> Result<Result<(), soroban_sdk::ConversionError>, Result<Denial, soroban_sdk::InvokeError>> {
        self.auth(h, &h.policy.administrator);
        h.client().try_apply_hybrid(&self.change, &self.signature, &self.possession)
    }
}

fn execute_plan(h: &Harness, plan: &Value, expected_balance: i128) -> Value {
    let permit = permit_from_plan(&h.env, plan);
    h.approve(&permit, Ok(()));
    let token = TokenClient::new(&h.env, &h.policy.asset);
    let source_before = token.balance(&h.account);
    let merchant_before = token.balance(&h.policy.merchant);
    let entry = SorobanAuthorizationEntry::from_xdr_base64(plan["authorizationXdr"].as_str().unwrap(), Limits::none()).unwrap();
    token.set_auths(&[entry]).transfer(&h.account, &MuxedAddress::from(&h.policy.merchant), &permit.amount);
    let source_after = token.balance(&h.account);
    let merchant_after = token.balance(&h.policy.merchant);
    let spent = h.client().spending().total;
    assert_eq!(source_before - source_after, permit.amount);
    assert_eq!(merchant_after - merchant_before, permit.amount);
    assert_eq!(merchant_after, expected_balance);
    assert_eq!(spent, expected_balance);

    let binding = plan["binding"].as_str().unwrap();
    let obligation = plan["intent"]["obligation"].as_str().unwrap();
    let observed = serde_json::to_vec(&(
        "bagle/spending/sac-observation/test/v1", binding, obligation, h.env.ledger().network_id().to_array(),
        h.account.to_string().to_string(), h.policy.asset.to_string().to_string(), h.policy.merchant.to_string().to_string(),
        h.env.ledger().sequence(), permit.payload.to_array(),
        source_before.to_string(), source_after.to_string(), merchant_before.to_string(), merchant_after.to_string(), spent.to_string(),
    )).unwrap();
    let hash = h.env.crypto().sha256(&Bytes::from_slice(&h.env, &observed)).to_array();
    let mut evidence = String::with_capacity(64);
    for byte in hash { write!(evidence, "{byte:02x}").unwrap(); }
    serde_json::json!({ "obligation": obligation, "binding": binding, "outcome": "applied", "evidence": evidence })
}

#[test]
fn public_hybrid_operator_and_account_enforce_the_same_budget_and_key() {
    let mut h = Harness::new();
    let mut operator = OperatorFixture::start(&h);
    let out = operator.receive("first-spend");
    let first = Approved::read(&h.env, &out["first"]);
    h.policy.scope = first.change.scope.clone();
    h.policy.hybrid_key = Some(bytes_from_json(&h.env, &out["hybridPublicKey"]));
    h.register();

    let expired_time = Approved::read(&h.env, &out["expiredTime"]);
    h.env.ledger().set_timestamp(expired_time.change.expires_at);
    assert_eq!(expired_time.try_apply(&h), Err(Ok(Denial::Expired)));
    let expired_ledger = Approved::read(&h.env, &out["expiredLedger"]);
    h.env.ledger().set_sequence_number(expired_ledger.change.expires_ledger);
    assert_eq!(expired_ledger.try_apply(&h), Err(Ok(Denial::Expired)));

    first.auth(&h, &h.policy.co_approver);
    assert!(h.client().try_apply_hybrid(&first.change, &first.signature, &None).is_err());
    first.auth(&h, &h.policy.administrator);
    let bad = BytesN::from_array(&h.env, &[0; 3309]);
    assert!(h.client().try_apply_hybrid(&first.change, &bad, &None).is_err());
    first.auth(&h, &h.policy.administrator);
    let oversized = Bytes::from_slice(&h.env, &[0; 3310]);
    assert!(h.env.try_invoke_contract::<(), Error>(&h.account, &Symbol::new(&h.env, "apply_hybrid"),
        (&first.change, oversized, None::<BytesN<3309>>).into_val(&h.env)).is_err());
    first.auth(&h, &h.policy.administrator);
    let wrong_context = bytes_from_json(&h.env, &out["wrongContext"]);
    assert!(h.client().try_apply_hybrid(&first.change, &wrong_context, &None).is_err());

    let attempt = |change| Approved { change, signature: first.signature.clone(), possession: None }.try_apply(&h);
    let change = &first.change;
    for modified in [
        HybridChange { account: Address::generate(&h.env), ..change.clone() },
        HybridChange { network: h.bytes(2), ..change.clone() },
        HybridChange { scope: h.bytes(3), ..change.clone() },
    ] { assert_eq!(attempt(modified), Err(Ok(Denial::Scope))); }
    for modified in [
        HybridChange { policy_digest: h.bytes(4), ..change.clone() },
        HybridChange { key_digest: h.bytes(5), ..change.clone() },
        HybridChange { revision: 3, ..change.clone() },
        HybridChange { action: HybridAction::Budget(151, 80), ..change.clone() },
    ] { assert_eq!(attempt(modified), Err(Ok(Denial::Proposal))); }
    assert!(attempt(HybridChange { action: HybridAction::Budget(121, 80), ..change.clone() }).is_err());
    assert!(attempt(HybridChange { expires_at: change.expires_at + 1, ..change.clone() }).is_err());
    h.env.ledger().set_network_id([7; 32]);
    assert_eq!(first.try_apply(&h), Err(Ok(Denial::Scope)));
    h.env.ledger().set_network_id(h.policy.network.to_array());

    let legacy = BudgetChange { network: change.network.clone(), account: change.account.clone(), scope: change.scope.clone(),
        revision: 2, total: 120, daily: 80, expires_at: change.expires_at };
    h.mock(&h.policy.administrator, "propose_budget", (&legacy,).into_val(&h.env));
    assert_eq!(h.client().try_propose_budget(&legacy), Err(Ok(Denial::CoApproval)));
    h.mock(&h.policy.co_approver, "apply_budget", (&legacy,).into_val(&h.env));
    assert_eq!(h.client().try_apply_budget(&legacy), Err(Ok(Denial::CoApproval)));
    h.approve(&h.permit(7, 60), Err(Denial::Budget));
    let pending = h.permit(8, 20);
    h.approve(&pending, Ok(()));

    assert_eq!(hybrid::message(&h.env, &first.change), Bytes::from_slice(&h.env, &hex(&out["first"]["proposal"]["message"])));
    first.auth(&h, &h.policy.administrator);
    h.client().apply_hybrid(&first.change, &first.signature, &None);
    let cost = h.env.cost_estimate();
    let budget_resources = cost.resources();
    assert!(budget_resources.instructions > 500_000);
    assert_eq!(first.try_apply(&h), Err(Ok(Denial::Proposal)));
    assert_eq!(h.check(&pending), Err(Ok(Denial::Scope)));
    h.approve(&Permit { revision: 2, ..h.permit(9, 81) }, Err(Denial::Budget));
    let admin = StellarAssetClient::new(&h.env, &h.policy.asset);
    admin.mock_auths(&[MockAuth { address: &h.asset_admin, invoke: &MockAuthInvoke {
        contract: &h.policy.asset, fn_name: "mint", args: (&h.account, 100_i128).into_val(&h.env), sub_invokes: &[],
    }}]).mint(&h.account, &100);
    operator.confirm(execute_plan(&h, &out["firstPlan"], 60));

    let out = operator.receive("second-spend");
    let rotation = Approved::read(&h.env, &out["rotation"]);
    rotation.auth(&h, &h.policy.administrator);
    assert_eq!(h.client().try_apply_hybrid(&rotation.change, &rotation.signature, &None), Err(Ok(Denial::CoApproval)));
    rotation.auth(&h, &h.policy.administrator);
    assert!(h.client().try_apply_hybrid(&rotation.change, &rotation.signature, &Some(rotation.signature.clone())).is_err());
    assert_eq!(rotation.try_apply(&h), Ok(Ok(())));
    let rotation_resources = cost.resources();
    std::eprintln!("hybrid budget: {budget_resources:?}; rotation: {rotation_resources:?}");
    assert_eq!(rotation.try_apply(&h), Err(Ok(Denial::Proposal)));
    assert_eq!(h.client().policy().daily, 80);

    let second = Approved::read(&h.env, &out["second"]);
    second.auth(&h, &h.policy.administrator);
    assert!(h.client().try_apply_hybrid(&second.change, &bytes_from_json(&h.env, &out["retired"]), &None).is_err());
    assert_eq!(second.try_apply(&h), Ok(Ok(())));
    h.approve(&Permit { revision: 4, ..h.permit(10, 11) }, Err(Denial::Budget));
    operator.confirm(execute_plan(&h, &out["secondPlan"], 70));
    let out = operator.receive("stopped");
    operator.finish();

    let upgrade_args: Vec<Val> = (h.bytes(1),).into_val(&h.env);
    h.mock(&h.policy.administrator, "upgrade", upgrade_args.clone());
    assert!(h.env.try_invoke_contract::<(), Error>(&h.account, &Symbol::new(&h.env, "upgrade"), upgrade_args).is_err());
    h.mock(&h.policy.administrator, "stop", ().into_val(&h.env));
    h.client().stop();
    let recovery_args = Vec::<Val>::new(&h.env);
    h.mock(&h.policy.administrator, "recover", recovery_args.clone());
    assert!(h.env.try_invoke_contract::<(), Error>(&h.account, &Symbol::new(&h.env, "recover"), recovery_args).is_err());
    assert_eq!(Approved::read(&h.env, &out["afterStop"]).try_apply(&h), Err(Ok(Denial::Stopped)));
    assert_eq!(h.client().policy().daily, 70);
    assert_eq!(h.client().spending().total, 70);
}

#[test]
fn insufficient_resources_leave_the_prior_budget_effective() {
    let mut h = Harness::new();
    let output = operator_command(&h).arg("--proposal-only").output().expect("Node 26 hybrid budget proposal fixture");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let out: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(out["phase"], "proposal");
    let first = Approved::read(&h.env, &out["first"]);
    h.policy.scope = first.change.scope.clone();
    h.policy.hybrid_key = Some(bytes_from_json(&h.env, &out["hybridPublicKey"]));
    h.register();
    first.auth(&h, &h.policy.administrator);
    let args: Vec<Val> = (&first.change, &first.signature, None::<BytesN<3309>>).into_val(&h.env);
    let invocation = HostFunction::InvokeContract(InvokeContractArgs {
        contract_address: (&h.account).into(),
        function_name: "apply_hybrid".try_into().unwrap(),
        args: args.into(),
    });
    let cost = h.env.cost_estimate();
    cost.budget().reset_limits(500_000, 40 * 1024 * 1024);
    let restricted = h.env.host().invoke_function(invocation);
    cost.budget().reset_default();
    assert_eq!(restricted.unwrap_err().error, Error::from_type_and_code(ScErrorType::Budget, ScErrorCode::ExceededLimit));
    assert_eq!(h.client().policy().daily, 50);
    assert_eq!(h.client().spending().revision, 1);
}
