//! JSONL entrypoint for the #156 operator exercise. Never loads a saved market capture.

use bagle_capacity_market::*;
use serde_json::{Value, json};
use soroban_sdk::{
    Address, Bytes, BytesN, Env, IntoVal, InvokeError, Val, Vec,
    testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
};
use std::io::{self, BufRead, Write};
use std::{env, fs};

const PROTOCOL: u32 = 30;
const WASM_SHA256: &str = "16ec607ed69ac55951c84f546ecb383dee098e8f8aa68180af75c6bebb03bb33";
const INVENTORY_IDS: [u64; 2] = [10, 20];
const ORDER_IDS: [u64; 3] = [44, 33, 22];
const DIRECT_ID: u64 = 1;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

enum Fault {
    Contract(Denial),
    Invalid(String),
}
type Result<T, E = Fault> = std::result::Result<T, E>;

fn invalid(message: impl Into<String>) -> Fault {
    Fault::Invalid(message.into())
}

fn invoke<T, E>(
    result: std::result::Result<std::result::Result<T, E>, std::result::Result<Denial, InvokeError>>,
) -> Result<T> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Err(Ok(denial)) => Err(Fault::Contract(denial)),
        Err(Err(error)) => Err(invalid(format!("unexpected Wasm invocation failure: {error:?}"))),
        Ok(Err(_)) => Err(invalid("unexpected Wasm return value")),
    }
}

fn fields(value: &Value, names: &[&str]) -> Result<()> {
    let object = value.as_object().ok_or_else(|| invalid("expected an object"))?;
    if object.len() == names.len() && names.iter().all(|key| object.contains_key(*key)) {
        Ok(())
    } else {
        Err(invalid(format!("expected exactly these fields: {}", names.join(", "))))
    }
}

fn number(value: &Value, field: &str) -> Result<u64> {
    value[field].as_u64().filter(|n| *n <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid(format!("{field} must be an unsigned safe integer")))
}

fn array<'a>(value: &'a Value, field: &str, max: usize) -> Result<&'a [Value]> {
    value[field].as_array().filter(|items| items.len() <= max).map(|items| items.as_slice())
        .ok_or_else(|| invalid(format!("{field} must be an array of at most {max} items")))
}

fn entry(ids: &[u64], id: u64) -> Result<usize> {
    ids.iter().position(|n| *n == id).ok_or_else(|| invalid(format!("unknown fixture ID: {id}")))
}

fn digest(e: &Env, value: &Value, field: &str) -> Result<BytesN<32>> {
    let text = value[field].as_str().map(str::as_bytes)
        .filter(|s| s.len() == 64 && s.iter().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c)))
        .ok_or_else(|| invalid(format!("{field} must be 32 bytes of lowercase hex")))?;
    let nibble = |n: u8| if n.is_ascii_digit() { n - b'0' } else { n - b'a' + 10 };
    Ok(BytesN::from_array(e, &core::array::from_fn(|i| {
        (nibble(text[2 * i]) << 4) | nibble(text[2 * i + 1])
    })))
}

struct Host {
    env: Env,
    market: Address,
    journal: Address,
    policy: Policy,
    buyers: [Address; 3],
    sellers: [Address; 2],
    direct: Address,
    wasm_sha256: String,
}

impl Host {
    fn new(wasm: &[u8], terms: &Value) -> Result<Self> {
        fields(terms, &["model", "region"])?;
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        env.ledger().set_protocol_version(PROTOCOL);
        env.ledger().set_network_id(OFFLINE_NETWORK);
        env.ledger().set_sequence_number(100);
        env.ledger().set_timestamp(100);
        let market = Address::generate(&env);
        let journal = project_journal(&env);
        let policy = Policy {
            scope: BytesN::from_array(&env, &OFFLINE_SCOPE),
            network: BytesN::from_array(&env, &OFFLINE_NETWORK),
            owner: Address::generate(&env),
            operator: Address::generate(&env),
            meter: Address::generate(&env),
            oracles: Vec::from_array(&env, core::array::from_fn::<_, 3, _>(|_| Address::generate(&env))),
            service: Service { model: digest(&env, terms, "model")?, region: digest(&env, terms, "region")?,
                from: 120, until: 140, rate: 1 },
            opens: 100, closes: 110, max_age: 8, tolerance_bps: 500, market_cap: 600, ends_ledger: 600,
        };
        let wasm_sha256 = hex(&env.crypto().sha256(&Bytes::from_slice(&env, wasm)).to_bytes());
        if wasm_sha256 != WASM_SHA256 {
            return Err(invalid("Wasm does not match the reviewed qualified-slot artifact"));
        }
        env.register_at(&journal, wasm, (policy.clone(),));
        env.register_at(&market, wasm, (policy.clone(),));
        let host = Self {
            buyers: core::array::from_fn(|_| Address::generate(&env)),
            sellers: core::array::from_fn(|_| Address::generate(&env)),
            direct: Address::generate(&env),
            env, market, journal, policy, wasm_sha256,
        };
        let args = (&host.market,).into_val(&host.env);
        host.auth_at(&host.journal, &host.policy.owner, "project_approve", args);
        invoke(host.journal_client().try_project_approve(&host.market))?;
        for (i, actor) in host.buyers.iter().enumerate() {
            host.enroll(actor, Role::Buyer, 51 + i as u8, 300)?;
        }
        for (i, actor) in host.sellers.iter().enumerate() {
            host.enroll(actor, Role::Seller, 41 + i as u8, 0)?;
        }
        host.enroll(&host.direct, Role::Direct, 61, 0)?;
        Ok(host)
    }

    fn client(&self) -> CapacityMarketClient<'_> {
        CapacityMarketClient::new(&self.env, &self.market)
    }

    fn journal_client(&self) -> CapacityMarketClient<'_> {
        CapacityMarketClient::new(&self.env, &self.journal)
    }

    fn auth_at(&self, contract: &Address, actor: &Address, action: &str, args: Vec<Val>) {
        self.env.mock_auths(&[MockAuth {
            address: actor,
            invoke: &MockAuthInvoke { contract, fn_name: action, args, sub_invokes: &[] },
        }]);
    }

    fn auth(&self, actor: &Address, action: &str, args: impl IntoVal<Env, Vec<Val>>) {
        self.auth_at(&self.market, actor, action, args.into_val(&self.env));
    }

    fn enroll(&self, actor: &Address, role: Role, origin: u8, cap: u64) -> Result<()> {
        let participant = Participant { role, origin: BytesN::from_array(&self.env, &[origin; 32]), cap };
        self.auth(&self.policy.owner, "enroll", (actor, &participant));
        invoke(self.client().try_enroll(actor, &participant))
    }

    fn advance(&self, at: u64) -> Result<()> {
        let seq = u32::try_from(at).map_err(|_| invalid("fixture timestamp does not fit its ledger sequence"))?;
        if at < self.env.ledger().timestamp() {
            return Err(invalid("fixture clock cannot go backwards"));
        }
        self.env.ledger().set_timestamp(at);
        self.env.ledger().set_sequence_number(seq);
        Ok(())
    }

    fn reserve(&self, input: &Value) -> Result<Value> {
        let c = self.client();
        let offers = array(input, "offers", INVENTORY_IDS.len())?;
        let requests = array(input, "requests", ORDER_IDS.len())?;
        if offers.len() != INVENTORY_IDS.len() || requests.len() != ORDER_IDS.len() {
            return Err(invalid("expected two offers and three requests"));
        }
        for offer in offers {
            fields(offer, &["id", "rights", "ask", "expires"])?;
            let id = number(offer, "id")?;
            let seller = &self.sellers[entry(&INVENTORY_IDS, id)?];
            let rights = digest(&self.env, offer, "rights")?;
            self.auth(&self.policy.owner, "register_inventory", (id, seller, &rights, 1u32));
            invoke(c.try_register_inventory(&id, seller, &rights, &1))?;
            let terms = Offer { ask: number(offer, "ask")?, expires: number(offer, "expires")? };
            self.auth(seller, "offer", (id, &terms));
            invoke(c.try_offer(&id, &terms))?;
        }
        if c.inventory(&INVENTORY_IDS[0]).rights != self.policy.service.region {
            return Err(invalid("direct benchmark must authorize the first qualified inventory right"));
        }
        let direct = &input["direct"];
        fields(direct, &["price", "expires"])?;
        let terms = Direct { provider: self.direct.clone(), service: self.policy.service.clone(), units: 1,
            price: number(direct, "price")?, expires: number(direct, "expires")? };
        self.auth(&self.direct, "direct", (DIRECT_ID, &terms));
        invoke(c.try_direct(&DIRECT_ID, &terms))?;
        for request in requests {
            fields(request, &["id", "intent", "buyer", "max", "expires", "bundledIn"])?;
            let id = number(request, "id")?;
            entry(&ORDER_IDS, id)?;
            let buyer = number(request, "buyer")?;
            let buyer = self.buyers.get(usize::try_from(buyer).map_err(|_| invalid("unknown fixture buyer"))?)
                .ok_or_else(|| invalid("unknown fixture buyer"))?;
            let bundled_in = if request["bundledIn"].is_null() { None }
                else { Some(digest(&self.env, request, "bundledIn")?) };
            let work = Work { buyer: buyer.clone(), units: 1, bundled_in, intent: digest(&self.env, request, "intent")? };
            self.auth(&self.policy.owner, "register_work", (id, &work));
            invoke(c.try_register_work(&id, &work))?;
        }
        self.advance(108)?;
        for (i, observation) in array(input, "observations", 3)?.iter().enumerate() {
            fields(observation, &["value", "at"])?;
            let price = Price { value: number(observation, "value")?, at: number(observation, "at")? };
            let source = self.policy.oracles.get_unchecked(i as u32);
            self.auth(&source, "publish_price", (&source, &price));
            invoke(c.try_publish_price(&source, &price))?;
        }
        for request in requests {
            let id = number(request, "id")?;
            let max = number(request, "max")?;
            let expires = number(request, "expires")?;
            let quote = invoke(c.try_quote(&id, &DIRECT_ID, &max, &expires))?;
            let buyer = c.registered_work(&id).buyer;
            self.auth(&buyer, "bid", (id, &quote, max, expires));
            invoke(c.try_bid(&id, &quote, &max, &expires))?;
        }
        let bids = self.snapshot();
        self.advance(110)?;
        self.auth(&self.policy.operator, "clear", ());
        let awards = invoke(c.try_clear())?.iter().collect::<std::vec::Vec<_>>();
        Ok(json!({ "state": self.snapshot(), "bids": bids, "awards": awards, "host": self.metadata() }))
    }

    fn samples(&self, input: &Value) -> Result<Vec<Sample>> {
        let mut samples = Vec::new(&self.env);
        for row in array(input, "log", 32)? {
            fields(row, &["event", "model", "region", "at", "units"])?;
            let units = u32::try_from(number(row, "units")?).map_err(|_| invalid("sample units overflow"))?;
            samples.push_back(Sample { event: digest(&self.env, row, "event")?, model: digest(&self.env, row, "model")?,
                region: digest(&self.env, row, "region")?, at: number(row, "at")?, units });
        }
        Ok(samples)
    }

    fn command(&self, op: &str, input: &Value) -> Result<Value> {
        let c = self.client();
        if op == "state" {
            fields(input, &["op"])?;
            return Ok(json!({ "state": self.snapshot(), "host": self.metadata() }));
        }
        fields(input, match op {
            "dispatch" | "interrupt" | "cancel" | "expire" => &["op", "id", "at"],
            "report" => &["op", "id", "at", "log"],
            "reconcile" => &["op", "id", "at", "confirmation", "outcome", "log"],
            _ => return Err(invalid("unknown operator command")),
        })?;
        let id = number(input, "id")?;
        entry(&ORDER_IDS, id)?;
        self.advance(number(input, "at")?)?;
        match op {
            "dispatch" => {
                self.auth(&self.policy.operator, "dispatch", (id,));
                invoke(c.try_dispatch(&id))?;
            }
            "interrupt" => {
                self.auth(&self.policy.operator, "interrupt", (id,));
                invoke(c.try_interrupt(&id))?;
            }
            "cancel" => {
                self.auth(&c.registered_work(&id).buyer, "cancel", (id,));
                invoke(c.try_cancel(&id))?;
            }
            "expire" => {
                self.env.mock_auths(&[]);
                invoke(c.try_expire(&id))?;
            }
            "report" => {
                let log = self.samples(input)?;
                if let Some(q) = c.order(&id).allocation() {
                    self.auth(&c.inventory(&q.inventory).seller, "report", (id, &log));
                } else {
                    self.env.mock_auths(&[]);
                }
                invoke(c.try_report(&id, &log))?;
                let stored = c.service_log(&id).ok_or_else(|| invalid("supplier report is missing from Wasm state"))?;
                let supplier_log = stored.iter().map(|s| json!({ "event": hex(&s.event), "model": hex(&s.model),
                    "region": hex(&s.region), "at": s.at, "units": s.units })).collect::<std::vec::Vec<_>>();
                return Ok(json!({ "state": self.snapshot(), "supplierLog": supplier_log }));
            }
            "reconcile" => {
                let confirmation = digest(&self.env, input, "confirmation")?;
                let outcome = match input["outcome"].as_str() {
                    Some("Delivered") => Outcome::Delivered,
                    Some("Unavailable") => Outcome::Unavailable,
                    _ => return Err(invalid("unknown reconciliation outcome")),
                };
                let log = self.samples(input)?;
                self.auth(&self.policy.meter, "reconcile", (id, &confirmation, &outcome, &log));
                invoke(c.try_reconcile(&id, &confirmation, &outcome, &log))?;
            }
            _ => unreachable!(),
        }
        Ok(json!({ "state": self.snapshot() }))
    }

    fn snapshot(&self) -> Value {
        let c = self.client();
        let journal = self.journal_client();
        let orders = ORDER_IDS.map(|id| {
            let o = c.order(&id);
            let intent = c.registered_work(&id).intent;
            let claim = match journal.dispatch_claim(&intent) {
                ClaimStatus::Unclaimed => None,
                ClaimStatus::Dispatched(claim) => Some(json!({
                    "intent": hex(&intent), "market": address(&claim.market), "order": claim.order,
                })),
            };
            json!({ "id": id, "status": format!("{:?}", o.status), "quote": quote(&o.quote),
                "allocation": o.allocation().map(quote), "dispatched": o.dispatched, "claim": claim,
                "interrupted": o.interrupted, "receipt": o.receipt().map(receipt) })
        });
        let inventories = INVENTORY_IDS.map(|id| {
            let i = c.inventory(&id);
            json!({ "id": id, "seller": address(&i.seller), "rights": hex(&i.rights), "units": i.units,
                "available": i.available, "held": i.held, "used": i.used })
        });
        json!({ "orders": orders, "inventories": inventories, "exposure": account(c.exposure()),
            "projectExposure": account(journal.project_exposure()),
            "buyers": self.buyers.each_ref().map(|a| account(c.account(a))),
            "sellers": self.sellers.each_ref().map(|a| account(c.account(a))) })
    }

    fn metadata(&self) -> Value {
        let c = self.client();
        let p = c.policy();
        let observations = p.oracles.iter().filter_map(|source| c.observation(&source).map(|price| {
            json!({ "source": address(&source), "at": price.at, "value": price.value })
        })).collect::<std::vec::Vec<_>>();
        let identity = |actor: &Address| {
            let i = c.participant(actor);
            json!({ "address": address(actor), "origin": hex(&i.origin), "role": format!("{:?}", i.role), "cap": i.cap })
        };
        let offers = INVENTORY_IDS.map(|id| {
            let o = c.listing(&id);
            let i = c.inventory(&id);
            json!({ "id": id, "ask": o.ask, "expires": o.expires, "units": i.units, "rights": hex(&i.rights) })
        });
        let requests = ORDER_IDS.map(|id| {
            let w = c.registered_work(&id);
            let o = c.order(&id);
            json!({ "id": id, "intent": hex(&w.intent), "bundledIn": w.bundled_in.as_ref().map(hex),
                "buyer": self.buyers.iter().position(|b| b == &w.buyer).expect("fixture buyer"),
                "max": o.max_price, "units": w.units, "expires": o.expires })
        });
        let direct = c.benchmark(&DIRECT_ID);
        json!({ "mode": "wasm", "protocol": PROTOCOL, "network": hex(&p.network),
            "scope": hex(&p.scope), "wasmSha256": self.wasm_sha256, "contract": address(&self.market),
            "journal": address(&self.journal), "policy": { "opens": p.opens, "closes": p.closes,
                "endsLedger": p.ends_ledger, "projectCap": self.journal_client().policy().market_cap,
                "maxAge": p.max_age, "toleranceBps": p.tolerance_bps, "cap": p.market_cap,
                "owner": address(&p.owner), "operator": address(&p.operator), "meter": address(&p.meter),
                "service": service(&p.service) },
            "actors": { "buyers": self.buyers.each_ref().map(identity), "sellers": self.sellers.each_ref().map(identity),
                "direct": identity(&self.direct) },
            "observations": observations, "offers": offers, "requests": requests,
            "direct": { "id": DIRECT_ID, "provider": address(&direct.provider), "terms": service(&direct.service),
                "expires": direct.expires, "units": direct.units, "price": direct.price } })
    }
}

fn address(actor: &Address) -> String { actor.to_string().to_string() }
fn hex(bytes: &BytesN<32>) -> String { bytes.to_array().iter().map(|b| format!("{b:02x}")).collect() }
fn account(a: Account) -> Value { json!({ "held": a.held, "paid": a.paid, "earned": a.earned }) }
fn quote(q: &Quote) -> Value {
    json!({ "inventory": q.inventory, "units": q.units, "price": q.unit_price, "median": q.median,
        "direct": q.direct, "expires": q.expires })
}
fn receipt(r: &Receipt) -> Value {
    let (confirmation, outcome) = match &r.completion {
        Completion::Released => (None, None),
        Completion::Metered(outcome, id) => (Some(hex(id)), Some(format!("{outcome:?}"))),
    };
    json!({ "confirmation": confirmation, "outcome": outcome, "measured": r.measured, "released": r.released,
        "charged": r.charged, "returned": r.returned, "directCost": r.direct_cost, "at": r.at })
}
fn service(s: &Service) -> Value {
    json!({ "model": hex(&s.model), "region": hex(&s.region), "from": s.from, "until": s.until, "rate": s.rate })
}

fn execute(wasm: &[u8], active: &mut Option<Host>, input: &Value) -> Result<(Value, bool)> {
    let op = input["op"].as_str().ok_or_else(|| invalid("missing operator command"))?;
    match op {
        "close" => {
            fields(input, &["op"])?;
            Ok((active.as_ref().map_or_else(|| json!({}), |h| json!({ "state": h.snapshot() })), true))
        }
        "reserve" => {
            if active.is_some() {
                return Err(invalid("each session reserves only once"));
            }
            fields(input, &["op", "terms", "offers", "requests", "direct", "observations"])?;
            let host = Host::new(wasm, &input["terms"])?;
            let reserved = host.reserve(input)?;
            *active = Some(host);
            Ok((reserved, false))
        }
        _ => active.as_ref().ok_or_else(|| invalid("reserve must start the session"))?
            .command(op, input).map(|value| (value, false)),
    }
}

fn reply(out: &mut impl Write, value: &Value) -> io::Result<()> {
    writeln!(out, "BAGLE_QUALIFIED {value}")?;
    out.flush()
}

#[test]
#[ignore = "JSONL operator for the qualified-slot JS exercise; requires a local Wasm and stdin"]
fn qualified_market_operator() -> io::Result<()> {
    let path = env::var_os("BAGLE_MARKET_TEST_WASM")
        .ok_or_else(|| io::Error::other("BAGLE_MARKET_TEST_WASM is required"))?;
    let wasm = fs::read(path)?;
    let mut active = None;
    let mut out = io::stdout().lock();
    // libtest may leave progress text on the current line under --nocapture.
    writeln!(out)?;
    for line in io::stdin().lock().lines() {
        let action = serde_json::from_str(&line?)
            .map_err(|error| invalid(format!("invalid JSON: {error}")))
            .and_then(|input| execute(&wasm, &mut active, &input));
        match action {
            Ok((value, close)) => {
                reply(&mut out, &value)?;
                if close { break; }
            }
            Err(Fault::Contract(denial)) => {
                let denial = format!("{denial:?}");
                let value = active.as_ref().map_or_else(|| json!({ "denial": denial }),
                    |host| json!({ "denial": denial, "state": host.snapshot() }));
                reply(&mut out, &value)?;
                if active.is_none() { break; }
            }
            Err(Fault::Invalid(error)) => {
                reply(&mut out, &json!({ "error": error }))?;
                return Err(io::Error::other(error));
            }
        }
    }
    Ok(())
}
