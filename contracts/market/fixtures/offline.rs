use bagle_capacity_market::*;
use soroban_sdk::{testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke}, Address, Bytes, BytesN, Env, IntoVal, Val, Vec};
use serde_json::{json, Value};
use std::{env, fs, path::Path};

pub struct Fixture {
    pub env: Env,
    pub address: Address,
    pub policy: Policy,
    pub sellers: [Address; 2],
    pub buyers: [Address; 3],
    pub direct: Address,
    pub wasm: Option<String>,
}

impl Fixture {
    pub fn new() -> Self {
        Self::with_cap(600)
    }

    pub fn with_cap(cap: u64) -> Self {
        let e = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        e.ledger().set_protocol_version(30);
        e.ledger().set_sequence_number(100);
        e.ledger().set_timestamp(100);
        e.ledger().set_network_id(OFFLINE_NETWORK);
        let address = Address::generate(&e);
        let p = Policy {
            scope: BytesN::from_array(&e, &OFFLINE_SCOPE), network: BytesN::from_array(&e, &OFFLINE_NETWORK),
            owner: Address::generate(&e), operator: Address::generate(&e), meter: Address::generate(&e),
            oracles: Vec::from_array(&e, core::array::from_fn::<_, 3, _>(|_| Address::generate(&e))),
            service: Service { model: BytesN::from_array(&e, &[31; 32]), region: BytesN::from_array(&e, &[32; 32]), from: 120, until: 140, rate: 4 },
            opens: 100, closes: 110, max_age: 8, tolerance_bps: 500, market_cap: cap, ends_ledger: 600,
        };
        let root = project_journal(&e);
        register(&e, &root, &p);
        let wasm = register(&e, &address, &p);
        let f = Self { sellers: core::array::from_fn(|_| Address::generate(&e)), buyers: core::array::from_fn(|_| Address::generate(&e)),
            direct: Address::generate(&e), env: e, address, policy: p, wasm };
        f.enroll_market();
        f
    }

    pub fn peer(&self) -> Self {
        let e = &self.env;
        let address = Address::generate(e);
        let wasm = register(e, &address, &self.policy);
        let peer = Self { sellers: core::array::from_fn(|_| Address::generate(e)), buyers: self.buyers.clone(),
            direct: Address::generate(e), env: e.clone(), address, policy: self.policy.clone(), wasm };
        peer.enroll_market();
        peer
    }

    fn enroll_market(&self) {
        let root = project_journal(&self.env);
        exact(&self.env, &root, &self.policy.owner, "project_approve", (&self.address,).into_val(&self.env));
        self.journal().project_approve(&self.address);
        for (i, actor) in self.sellers.iter().enumerate() {
            self.enroll(actor, Role::Seller, 41 + i as u8, 0);
        }
        for (i, actor) in self.buyers.iter().enumerate() {
            self.enroll(actor, Role::Buyer, 51 + i as u8, 300);
        }
        self.enroll(&self.direct, Role::Direct, 61, 0);
    }

    pub fn journal(&self) -> CapacityMarketClient<'_> {
        CapacityMarketClient::new(&self.env, &project_journal(&self.env))
    }
    pub fn stop_project(&self) {
        exact(&self.env, &project_journal(&self.env), &self.policy.owner, "stop", (&self.policy.owner,).into_val(&self.env));
        self.journal().stop(&self.policy.owner);
    }
    pub fn client(&self) -> CapacityMarketClient<'_> { CapacityMarketClient::new(&self.env, &self.address) }
    pub fn at(&self, now: u64) { self.env.ledger().set_timestamp(now); }
    pub fn bytes(&self, n: u8) -> BytesN<32> { BytesN::from_array(&self.env, &[n; 32]) }
    pub fn auth(&self, actor: &Address, action: &str, args: Vec<Val>) {
        exact(&self.env, &self.address, actor, action, args);
    }
    pub fn enroll(&self, actor: &Address, role: Role, origin: u8, cap: u64) {
        let participant = Participant { role, origin: self.bytes(origin), cap };
        self.auth(&self.policy.owner, "enroll", (actor, &participant).into_val(&self.env));
        self.client().enroll(actor, &participant);
    }
    pub fn setup_supply(&self) {
        self.setup_supply_from(71);
    }

    pub fn setup_supply_from(&self, first_right: u8) {
        for (i, (id, units, ask)) in [(10u64, 4u32, 39u64), (20, 6, 41)].into_iter().enumerate() {
            let seller = &self.sellers[i];
            let rights = self.bytes(first_right + i as u8);
            self.auth(&self.policy.owner, "register_inventory", (id, seller, &rights, units).into_val(&self.env));
            self.client().register_inventory(&id, seller, &rights, &units);
            let terms = Offer { ask, expires: 135 };
            self.auth(seller, "offer", (id, &terms).into_val(&self.env));
            self.client().offer(&id, &terms);
        }
        let terms = Direct { provider: self.direct.clone(), service: self.policy.service.clone(), units: 6, price: 50, expires: 135 };
        self.auth(&self.direct, "direct", (1u64, &terms).into_val(&self.env));
        self.client().direct(&1, &terms);
    }
    pub fn work(&self, id: u64, buyer: usize, bundle: bool) {
        self.work_intent(id, buyer, bundle, id as u8);
    }

    pub fn work_intent(&self, id: u64, buyer: usize, bundle: bool, intent: u8) {
        let work = Work { buyer: self.buyers[buyer].clone(), units: 6,
            bundled_in: bundle.then(|| self.bytes(95)), intent: self.bytes(intent) };
        self.auth(&self.policy.owner, "register_work", (id, &work).into_val(&self.env));
        self.client().register_work(&id, &work);
    }
    pub fn feed(&self, index: u32, value: u64, at: u64) {
        let source = self.policy.oracles.get_unchecked(index);
        let price = Price { value, at };
        self.auth(&source, "publish_price", (&source, &price).into_val(&self.env));
        self.client().publish_price(&source, &price);
    }
    pub fn feeds(&self, at: u64) {
        for (i, value) in [9800, 10_100, 10_000].into_iter().enumerate() { self.feed(i as u32, value, at); }
    }
    pub fn bid(&self, id: u64, buyer: usize, price: u64, expires: u64) -> Order {
        let quote = self.client().quote(&id, &1, &price, &expires);
        self.auth(&self.buyers[buyer], "bid", (id, &quote, price, expires).into_val(&self.env));
        self.client().bid(&id, &quote, &price, &expires)
    }
    pub fn clear(&self) -> Vec<u64> {
        self.auth(&self.policy.operator, "clear", ().into_val(&self.env));
        self.client().clear()
    }
    pub fn dispatch(&self, id: u64) {
        self.auth(&self.policy.operator, "dispatch", (id,).into_val(&self.env));
        self.client().dispatch(&id);
    }
    pub fn sample(&self, id: u8, at: u64, units: u32) -> Sample {
        Sample { event: self.bytes(id), model: self.policy.service.model.clone(), region: self.policy.service.region.clone(), at, units }
    }
    pub fn report(&self, id: u64, seller: usize, log: &Vec<Sample>) -> u32 {
        self.auth(&self.sellers[seller], "report", (id, log).into_val(&self.env));
        self.client().report(&id, log)
    }
    pub fn settle(&self, id: u64, confirmation: u8, outcome: Outcome, log: &Vec<Sample>) -> Receipt {
        let confirmation = self.bytes(confirmation);
        self.auth(&self.policy.meter, "reconcile", (id, &confirmation, &outcome, log).into_val(&self.env));
        self.client().reconcile(&id, &confirmation, &outcome, log)
    }
    fn snapshot(&self) -> Value {
        let client = self.client();
        let orders = [44u64, 33, 22].map(|id| {
            let o = client.order(&id);
            let intent = client.registered_work(&id).intent;
            let claim = match self.journal().dispatch_claim(&intent) {
                ClaimStatus::Unclaimed => None,
                ClaimStatus::Dispatched(claim) => Some(json!({
                    "intent": hex(&intent), "market": claim.market.to_string().to_string(), "order": claim.order,
                })),
            };
            json!({ "id": id, "status": format!("{:?}", o.status), "quote": quote(&o.quote),
                "allocation": o.allocation().map(quote), "dispatched": o.dispatched, "claim": claim,
                "interrupted": o.interrupted, "receipt": o.receipt().map(receipt) })
        });
        let inventories = [10u64, 20].map(|id| {
            let i = client.inventory(&id);
            json!({ "id": id, "seller": i.seller.to_string().to_string(), "rights": hex(&i.rights),
                "units": i.units, "available": i.available, "held": i.held, "used": i.used })
        });
        json!({ "orders": orders, "inventories": inventories, "exposure": account(client.exposure()),
            "projectExposure": account(self.journal().project_exposure()),
            "buyers": self.buyers.each_ref().map(|a| account(client.account(a))),
            "sellers": self.sellers.each_ref().map(|a| account(client.account(a))) })
    }
}

pub fn register(e: &Env, address: &Address, p: &Policy) -> Option<String> {
    if let Some(path) = env::var_os("BAGLE_MARKET_TEST_WASM") {
        let bytes = fs::read(path).expect("read BAGLE_MARKET_TEST_WASM");
        let hash = e.crypto().sha256(&Bytes::from_slice(e, &bytes)).to_bytes();
        e.register_at(address, bytes.as_slice(), (p.clone(),));
        Some(hex(&hash))
    } else {
        e.register_at(address, CapacityMarket, (p.clone(),));
        None
    }
}

fn exact(e: &Env, contract: &Address, actor: &Address, action: &str, args: Vec<Val>) {
    e.mock_auths(&[MockAuth { address: actor, invoke: &MockAuthInvoke { contract, fn_name: action, args, sub_invokes: &[] } }]);
}
fn hex(bytes: &BytesN<32>) -> String { bytes.to_array().iter().map(|v| format!("{v:02x}")).collect() }
fn quote(q: &Quote) -> Value {
    json!({ "inventory": q.inventory, "units": q.units, "price": q.unit_price, "median": q.median,
        "direct": q.direct, "expires": q.expires })
}
fn account(a: Account) -> Value { json!({ "held": a.held, "paid": a.paid, "earned": a.earned }) }
fn receipt(r: &Receipt) -> Value {
    let (confirmation, outcome) = match &r.completion {
        Completion::Released => (None, None),
        Completion::Metered(outcome, id) => (Some(hex(id)), Some(format!("{outcome:?}"))),
    };
    json!({ "confirmation": confirmation, "outcome": outcome,
        "measured": r.measured, "released": r.released, "charged": r.charged, "returned": r.returned,
        "directCost": r.direct_cost, "at": r.at })
}
fn log(samples: &Vec<Sample>) -> Value {
    json!(samples.iter().map(|s| json!({ "event": hex(&s.event), "at": s.at, "units": s.units,
        "model": hex(&s.model), "region": hex(&s.region) })).collect::<std::vec::Vec<_>>())
}

/// Captures actual public state at the key transitions of the controlled exercise.
pub fn exercise() -> Value {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    for (i, id) in [44u64, 33, 22].into_iter().enumerate() { f.work(id, i, false); }
    f.at(102);
    f.feeds(102);
    f.at(108);
    f.env.ledger().set_sequence_number(108);
    let bid_ledger = f.env.ledger().sequence();
    f.bid(44, 0, 46, 133);
    f.bid(33, 1, 45, 133);
    f.bid(22, 2, 45, 133);
    let bids = f.snapshot();
    f.at(110);
    f.env.ledger().set_sequence_number(110);
    let clear_ledger = f.env.ledger().sequence();
    let awards = f.clear().iter().collect::<std::vec::Vec<_>>();
    assert_eq!(awards, [44, 22]);
    let reserved = f.snapshot();
    f.at(120);
    f.env.ledger().set_sequence_number(120);
    let dispatch_ledger = f.env.ledger().sequence();
    f.dispatch(44);
    f.dispatch(22);
    f.at(124);
    f.auth(&f.policy.operator, "interrupt", (44u64,).into_val(&f.env));
    c.interrupt(&44);
    let interrupted = f.snapshot();
    assert_eq!(c.exposure().held, 402);
    let supplier = Vec::from_array(&f.env, [f.sample(81, 121, 1), f.sample(82, 123, 2)]);
    assert_eq!(f.report(44, 0, &supplier), 3);
    f.at(141);
    c.expire(&22);
    let recovered = f.snapshot();
    assert_eq!(c.exposure().held, 402);
    // An independent meter supplies its own observation. It is not populated from service_log().
    let meter = Vec::from_array(&f.env, [f.sample(81, 121, 1), f.sample(82, 123, 2)]);
    let partial = f.settle(44, 91, Outcome::Interrupted, &meter);
    assert_eq!((partial.charged, partial.released, partial.returned, partial.direct_cost), (117, 1, 39, 150));
    let empty = Vec::new(&f.env);
    let unavailable = f.settle(22, 92, Outcome::Unavailable, &empty);
    assert_eq!((unavailable.charged, unavailable.released, unavailable.returned), (0, 6, 246));
    assert_eq!(c.exposure(), Account { held: 0, paid: 117, earned: 117 });
    let p = c.policy();
    let observers = p.oracles.iter().map(|a| {
        let price = c.observation(&a).expect("host price record");
        json!({ "source": a.to_string().to_string(), "at": price.at, "value": price.value })
    }).collect::<std::vec::Vec<_>>();
    let service = |s: &Service| json!({ "model": hex(&s.model), "region": hex(&s.region), "from": s.from,
        "until": s.until, "rate": s.rate });
    let direct = c.benchmark(&1);
    let offers = [10u64, 20].map(|id| {
        let o = c.listing(&id);
        json!({ "id": id, "ask": o.ask, "expires": o.expires, "units": c.inventory(&id).units })
    });
    let requests = [44u64, 33, 22].map(|id| {
        let w = c.registered_work(&id);
        let o = c.order(&id);
        json!({ "id": id, "intent": hex(&w.intent), "bundledIn": w.bundled_in.as_ref().map(hex),
            "buyer": f.buyers.iter().position(|b| b == &w.buyer).unwrap(), "max": o.max_price,
            "units": w.units, "expires": o.expires })
    });
    let identity = |actor: &Address| {
        let info = c.participant(actor);
        json!({ "address": actor.to_string().to_string(), "origin": hex(&info.origin),
            "role": format!("{:?}", info.role), "cap": info.cap })
    };
    json!({ "schema": "bagle-capacity-fixture/v1", "mode": if f.wasm.is_some() { "wasm" } else { "native" },
        "protocol": 30, "network": hex(&p.network), "scope": hex(&p.scope), "wasmSha256": f.wasm,
        "contract": f.address.to_string().to_string(), "journal": project_journal(&f.env).to_string().to_string(),
        "policy": { "opens": p.opens, "closes": p.closes, "endsLedger": p.ends_ledger,
            "projectCap": f.journal().policy().market_cap,
            "maxAge": p.max_age, "toleranceBps": p.tolerance_bps, "cap": p.market_cap, "owner": p.owner.to_string().to_string(),
            "operator": p.operator.to_string().to_string(), "meter": p.meter.to_string().to_string(), "service": service(&p.service) },
        "actors": { "buyers": f.buyers.each_ref().map(identity), "sellers": f.sellers.each_ref().map(identity),
            "direct": identity(&f.direct) },
        "observations": observers, "offers": offers,
        "direct": { "id": 1, "provider": direct.provider.to_string().to_string(), "terms": service(&direct.service),
            "expires": direct.expires, "units": direct.units, "price": direct.price },
        "requests": requests,
        "times": { "bid": 108, "clear": 110, "dispatch": 120, "interrupt": 124, "reconcile": 141 },
        "ledgers": { "bid": bid_ledger, "clear": clear_ledger, "dispatch": dispatch_ledger },
        "awards": awards, "states": { "bids": bids, "reserved": reserved, "interrupted": interrupted,
            "recovered": recovered, "final": f.snapshot() },
        "supplierLog": log(&c.service_log(&44).expect("host service log")),
        "meterReports": [{ "id": 44, "confirmation": hex(&f.bytes(91)), "outcome": "Interrupted", "log": log(&meter) },
            { "id": 22, "confirmation": hex(&f.bytes(92)), "outcome": "Unavailable", "log": log(&empty) }] })
}

pub fn write_capture(path: &Path) {
    fs::write(path, serde_json::to_vec_pretty(&exercise()).unwrap()).expect("write offline market evidence");
}
