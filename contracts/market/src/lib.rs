#![no_std]
//! Unaudited local Soroban market: nonredeemable accounting only, no token or network adapters.

pub mod clearing;
mod delivery;
mod project;
mod types;

pub use project::{journal as project_journal, PROJECT_JOURNAL};
pub use types::*;
use types::{Key, LIMIT};
use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, Env, TryFromVal, Val, Vec};

#[contract]
pub struct CapacityMarket;

#[contractimpl]
impl CapacityMarket {
    pub fn __constructor(env: Env, p: Policy) -> Result<(), Denial> {
        let ledger = env.ledger();
        let now = ledger.timestamp();
        let lifetime = p.ends_ledger.checked_sub(ledger.sequence()).ok_or(Denial::Policy)?;
        if p.network.to_array() != OFFLINE_NETWORK || p.network != ledger.network_id() ||
            p.scope.to_array() != OFFLINE_SCOPE || p.opens < now || p.opens >= p.closes ||
            p.closes >= p.service.from || p.service.from >= p.service.until || p.service.rate == 0 ||
            p.max_age == 0 || p.tolerance_bps > PRICE_SCALE as u32 || p.market_cap == 0 ||
            p.oracles.len() != 3 || lifetime == 0 || lifetime > env.storage().max_ttl()
        {
            return Err(Denial::Policy);
        }
        let mut roles = Vec::from_array(&env, [env.current_contract_address(), p.owner.clone(), p.operator.clone(), p.meter.clone()]);
        for oracle in p.oracles.iter() {
            roles.push_back(oracle);
        }
        for i in 0..roles.len() {
            for j in 0..i {
                if roles.get_unchecked(i) == roles.get_unchecked(j) {
                    return Err(Denial::Policy);
                }
            }
        }
        p.owner.require_auth();
        if !project::is_journal(&env) {
            let root = project::client(&env).policy();
            if p.owner != root.owner || p.ends_ledger > root.ends_ledger || p.market_cap > root.market_cap {
                return Err(Denial::Policy);
            }
        }
        env.storage().instance().set(&Key::Policy, &p);
        let max = env.storage().max_ttl();
        env.storage().instance().extend_ttl(max, max);
        Ok(())
    }

    pub fn policy(env: Env) -> Policy {
        policy(&env)
    }

    pub fn project_approve(env: Env, market: Address) -> Result<(), Denial> {
        project::approve(&env, market)
    }

    pub fn project_bind_work(env: Env, market: Address, work: Work, service: Service) -> Result<(), Denial> {
        project::bind_work(&env, &market, &work, &service)
    }

    pub fn project_bind_inventory(env: Env, market: Address, rights: BytesN<32>) -> Result<(), Denial> {
        project::bind_inventory(&env, &market, &rights)
    }

    pub fn project_reserve(env: Env, market: Address, amount: u64) -> Result<(), Denial> {
        project::reserve(&env, &market, amount)
    }

    pub fn project_claim(env: Env, market: Address, intent: BytesN<32>, id: u64) -> Result<(), Denial> {
        project::claim(&env, &market, intent, id)
    }

    pub fn project_report(env: Env, market: Address, intent: BytesN<32>, id: u64, log: Vec<Sample>) -> Result<(), Denial> {
        project::report(&env, &market, intent, id, &log)
    }

    pub fn project_confirm(env: Env, market: Address, intent: BytesN<32>, id: u64, confirmation: BytesN<32>) -> Result<(), Denial> {
        project::confirm(&env, &market, intent, id, confirmation)
    }

    pub fn project_stop_time(env: Env) -> Result<Option<u64>, Denial> {
        project::root(&env)?;
        Ok(global_stop(&env))
    }

    pub fn project_close(env: Env, market: Address, liability: u64, charge: u64) -> Result<(), Denial> {
        project::close(&env, &market, liability, charge)
    }

    pub fn project_exposure(env: Env) -> Result<Account, Denial> {
        project::root(&env)?;
        Ok(account(&env, &Key::Totals))
    }

    pub fn project_budget(env: Env) -> Result<u64, Denial> {
        let p = project::root(&env)?;
        Ok(headroom(&account(&env, &Key::Totals), p.market_cap))
    }

    pub fn dispatch_claim(env: Env, intent: BytesN<32>) -> Result<ClaimStatus, Denial> {
        project::root(&env)?;
        Ok(match get(&env, &Key::ProjectClaim(intent)) {
            Some(claim) => ClaimStatus::Dispatched(claim),
            None => ClaimStatus::Unclaimed,
        })
    }

    pub fn enroll(env: Env, actor: Address, participant: Participant) -> Result<(), Denial> {
        let p = policy(&env);
        p.owner.require_auth();
        before_close(&env, &p)?;
        if actor == env.current_contract_address() || actor == p.owner || actor == p.operator ||
            actor == p.meter || p.oracles.contains(&actor) ||
            (participant.role == Role::Buyer) != (participant.cap > 0)
        {
            return Err(Denial::Role);
        }
        let entry = Key::Entry(actor);
        let origin = Key::Origin(participant.origin.clone());
        vacant(&env, &entry)?;
        vacant(&env, &origin)?;
        put(&env, &entry, &participant);
        put(&env, &origin, &true);
        Ok(())
    }

    pub fn register_inventory(env: Env, id: u64, seller: Address, rights: BytesN<32>, units: u32) -> Result<(), Denial> {
        let p = policy(&env);
        p.owner.require_auth();
        before_close(&env, &p)?;
        role(&env, &seller, Role::Seller)?;
        if units == 0 {
            return Err(Denial::Terms);
        }
        let root = Key::Inventory(id);
        let seller_root = Key::SellerInventory(seller.clone());
        vacant(&env, &root)?;
        vacant(&env, &seller_root)?;
        append(&env, Key::InventoryIds, id)?;
        project::result(project::client(&env).try_project_bind_inventory(&env.current_contract_address(), &rights))?;
        put(&env, &root, &Inventory { seller, rights, units, available: units, held: 0, used: 0 });
        put(&env, &seller_root, &true);
        Ok(())
    }

    pub fn offer(env: Env, id: u64, terms: Offer) -> Result<(), Denial> {
        let p = policy(&env);
        let now = before_close(&env, &p)?;
        let inv = inventory(&env, id)?;
        inv.seller.require_auth();
        live(&env, &inv.seller)?;
        if now < p.opens || terms.ask == 0 || terms.expires <= p.service.from || terms.expires > p.service.until {
            return Err(Denial::Terms);
        }
        let key = Key::Offer(id);
        vacant(&env, &key)?;
        put(&env, &key, &terms);
        Ok(())
    }

    pub fn direct(env: Env, id: u64, terms: Direct) -> Result<(), Denial> {
        let p = policy(&env);
        let now = before_close(&env, &p)?;
        role(&env, &terms.provider, Role::Direct)?;
        terms.provider.require_auth();
        live(&env, &terms.provider)?;
        if now < p.opens || terms.service != p.service || terms.price == 0 || terms.units == 0 ||
            terms.expires <= p.service.from || terms.expires > p.service.until ||
            terms.price.checked_mul(u64::from(terms.units)).is_none()
        {
            return Err(Denial::Terms);
        }
        let key = Key::Direct(id);
        vacant(&env, &key)?;
        put(&env, &key, &terms);
        Ok(())
    }

    pub fn register_work(env: Env, id: u64, work: Work) -> Result<(), Denial> {
        let p = policy(&env);
        p.owner.require_auth();
        before_close(&env, &p)?;
        role(&env, &work.buyer, Role::Buyer)?;
        let seconds = (p.service.until - p.service.from).min(u64::from(types::MAX_LOG));
        if work.units == 0 || u64::from(work.units) > seconds * u64::from(p.service.rate) {
            return Err(Denial::Terms);
        }
        let key = Key::Work(id);
        let canonical = Key::Intent(work.intent.clone());
        vacant(&env, &key)?;
        vacant(&env, &canonical)?;
        project::result(project::client(&env).try_project_bind_work(&env.current_contract_address(), &work, &p.service))?;
        put(&env, &key, &work);
        put(&env, &canonical, &true);
        Ok(())
    }

    pub fn publish_price(env: Env, source: Address, price: Price) -> Result<(), Denial> {
        let p = policy(&env);
        if !p.oracles.contains(&source) {
            return Err(Denial::Role);
        }
        source.require_auth();
        let now = time(&env)?;
        let key = Key::Oracle(source);
        if price.value == 0 || price.at > now || now - price.at > p.max_age ||
            get::<Price>(&env, &key).is_some_and(|prior| price.at <= prior.at)
        {
            return Err(Denial::Oracle);
        }
        put(&env, &key, &price);
        Ok(())
    }

    pub fn quote(env: Env, id: u64, direct: u64, max_price: u64, expires: u64) -> Result<Quote, Denial> {
        let p = policy(&env);
        let now = env.ledger().timestamp();
        preview(&env, &p, now, id, direct, max_price, expires)
    }

    pub fn bid(env: Env, id: u64, expected: Quote, max_price: u64, expires: u64) -> Result<Order, Denial> {
        let p = policy(&env);
        let now = time(&env)?;
        work(&env, id)?.buyer.require_auth();
        let key = Key::Order(id);
        vacant(&env, &key)?;
        let quote = preview(&env, &p, now, id, expected.direct, max_price, expires)?;
        if quote != expected {
            return Err(Denial::Terms);
        }
        append(&env, Key::BidIds, id)?;
        let order = Order { quote, max_price, expires, status: Status::Pending, allocation: Allocation::Unassigned,
            dispatched: None, interrupted: None, receipt: OrderReceipt::NotRecorded };
        put(&env, &key, &order);
        Ok(order)
    }

    /// Process the entire timed batch atomically; the operator cannot reorder or skip bids.
    pub fn clear(env: Env) -> Result<Vec<u64>, Denial> {
        let p = policy(&env);
        p.operator.require_auth();
        let now = time(&env)?;
        if now < p.closes || now >= p.service.from || env.ledger().sequence() >= p.ends_ledger {
            return Err(Denial::Timing);
        }
        if global_stop(&env).is_some() {
            return Err(Denial::Stop);
        }
        vacant(&env, &Key::Cleared)?;
        let median = median(&env, &p, now)?;
        let supply = offers(&env, now, median)?;
        let ids = ids(&env, Key::BidIds);
        let mut ranked: [Option<(u64, u64)>; LIMIT as usize] = [None; LIMIT as usize];
        for (i, id) in ids.iter().enumerate() {
            ranked[i] = Some((order(&env, id)?.max_price, id));
        }
        let ranks = &mut ranked[..ids.len() as usize];
        ranks.sort_unstable_by(|a, b| clearing::priority(a.unwrap(), b.unwrap()));
        let mut awarded = Vec::new(&env);
        for &entry in ranks.iter() {
            let (_, id) = entry.unwrap();
            let mut bid = order(&env, id)?;
            if bid.status != Status::Pending {
                continue;
            }
            let w = work(&env, id)?;
            if supply.len() < 2 || live(&env, &w.buyer).is_err() ||
                comparison(&env, bid.quote.direct, &w, p.service.from).is_err()
            {
                bid.status = Status::Unfilled;
            } else if let Some(q) = best(&env, &p, &w, &supply, bid.quote.direct, bid.max_price, bid.expires, median)? {
                reserve(&env, &w, &q)?;
                bid.allocation = Allocation::Assigned(q);
                bid.status = Status::Reserved;
                awarded.push_back(id);
            } else {
                bid.status = Status::Unfilled;
            }
            put(&env, &Key::Order(id), &bid);
        }
        put(&env, &Key::Cleared, &true);
        Ok(awarded)
    }

    /// Records the sole synthetic dispatch. No provider adapter or automatic retry exists.
    pub fn dispatch(env: Env, id: u64) -> Result<Order, Denial> {
        let p = policy(&env);
        p.operator.require_auth();
        let now = time(&env)?;
        let w = work(&env, id)?;
        live(&env, &w.buyer)?;
        let mut o = order(&env, id)?;
        if o.status != Status::Reserved {
            return Err(Denial::Phase);
        }
        let q = o.allocation().ok_or(Denial::Phase)?;
        live(&env, &inventory(&env, q.inventory)?.seller)?;
        if now < p.service.from || now >= q.expires || env.ledger().sequence() >= p.ends_ledger {
            return Err(Denial::Timing);
        }
        comparison(&env, q.direct, &w, now)?;
        project::result(project::client(&env).try_project_claim(&env.current_contract_address(), &w.intent, &id))?;
        o.status = Status::Dispatched;
        o.dispatched = Some(now);
        put(&env, &Key::Order(id), &o);
        Ok(o)
    }

    pub fn stop(env: Env, actor: Address) -> Result<(), Denial> {
        let p = policy(&env);
        actor.require_auth();
        let now = time(&env)?;
        let key = if actor == p.owner || actor == p.operator {
            Key::GlobalStop
        } else {
            get::<Participant>(&env, &Key::Entry(actor.clone())).ok_or(Denial::Role)?;
            Key::Stopped(actor)
        };
        vacant(&env, &key)?;
        put(&env, &key, &now);
        Ok(())
    }

    pub fn cancel(env: Env, id: u64) -> Result<Order, Denial> {
        let now = time(&env)?;
        let w = work(&env, id)?;
        w.buyer.require_auth();
        let mut o = order(&env, id)?;
        match o.status {
            Status::Reserved => delivery::release(&env, &w, &mut o, now, Status::Cancelled)?,
            Status::Pending => o.status = Status::Cancelled,
            Status::Dispatched => delivery::unknown(&mut o, now),
            _ => return Err(Denial::Phase),
        }
        put(&env, &Key::Order(id), &o);
        Ok(o)
    }

    /// Anyone can clean up an expired unused reservation, never an unresolved dispatch.
    pub fn expire(env: Env, id: u64) -> Result<Order, Denial> {
        let p = policy(&env);
        let now = time(&env)?;
        let w = work(&env, id)?;
        let mut o = order(&env, id)?;
        let ledger_expired = env.ledger().sequence() >= p.ends_ledger;
        match o.status {
            Status::Pending if now >= o.expires || now >= p.service.from || ledger_expired ||
                live(&env, &w.buyer).is_err() || project::client(&env).project_stop_time().is_some() => {
                o.status = Status::Expired;
            }
            Status::Reserved => {
                let q = o.allocation().ok_or(Denial::Phase)?;
                let stopped = live(&env, &w.buyer).is_err() || live(&env, &inventory(&env, q.inventory)?.seller).is_err() ||
                    comparison(&env, q.direct, &w, now).is_err() || project::client(&env).project_stop_time().is_some();
                if now < q.expires && !ledger_expired && !stopped {
                    return Err(Denial::Timing);
                }
                delivery::release(&env, &w, &mut o, now, Status::Expired)?;
            }
            Status::Dispatched => {
                let cutoff = delivery::cutoff(&env, &p, &w, &o)?;
                if now < cutoff {
                    return Err(Denial::Timing);
                }
                delivery::unknown(&mut o, cutoff);
            }
            _ => return Err(Denial::Phase),
        }
        put(&env, &Key::Order(id), &o);
        Ok(o)
    }

    pub fn interrupt(env: Env, id: u64) -> Result<Order, Denial> {
        let p = policy(&env);
        p.operator.require_auth();
        let now = time(&env)?;
        let mut o = order(&env, id)?;
        if o.status != Status::Dispatched {
            return Err(Denial::Phase);
        }
        delivery::unknown(&mut o, now);
        put(&env, &Key::Order(id), &o);
        Ok(o)
    }

    pub fn report(env: Env, id: u64, log: Vec<Sample>) -> Result<u32, Denial> {
        delivery::report(&env, id, &log)
    }

    pub fn reconcile(env: Env, id: u64, confirmation: BytesN<32>, outcome: Outcome, log: Vec<Sample>) -> Result<Receipt, Denial> {
        delivery::reconcile(&env, id, confirmation, outcome, &log)
    }

    pub fn order(env: Env, id: u64) -> Result<Order, Denial> {
        order(&env, id)
    }

    pub fn inventory(env: Env, id: u64) -> Result<Inventory, Denial> {
        inventory(&env, id)
    }

    pub fn account(env: Env, actor: Address) -> Account {
        account(&env, &Key::Account(actor))
    }

    pub fn exposure(env: Env) -> Account {
        account(&env, &Key::Totals)
    }

    pub fn service_log(env: Env, id: u64) -> Option<Vec<Sample>> {
        get(&env, &Key::Report(id))
    }

    pub fn observation(env: Env, source: Address) -> Option<Price> {
        get(&env, &Key::Oracle(source))
    }

    pub fn listing(env: Env, id: u64) -> Result<Offer, Denial> {
        required(&env, &Key::Offer(id))
    }

    pub fn benchmark(env: Env, id: u64) -> Result<Direct, Denial> {
        required(&env, &Key::Direct(id))
    }

    pub fn registered_work(env: Env, id: u64) -> Result<Work, Denial> {
        work(&env, id)
    }

    pub fn participant(env: Env, actor: Address) -> Result<Participant, Denial> {
        required(&env, &Key::Entry(actor))
    }
}

fn policy(env: &Env) -> Policy {
    env.storage().instance().get(&Key::Policy).unwrap()
}

fn get<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Option<T>
where
    T::Error: core::fmt::Debug,
{
    env.storage().persistent().get(key)
}

fn put(env: &Env, key: &Key, value: &impl soroban_sdk::IntoVal<Env, Val>) {
    let ttl = env.storage().max_ttl();
    let storage = env.storage().persistent();
    storage.set(key, value);
    storage.extend_ttl(key, ttl, ttl);
}

fn required<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Result<T, Denial>
where
    T::Error: core::fmt::Debug,
{
    get(env, key).ok_or(Denial::Missing)
}

fn inventory(env: &Env, id: u64) -> Result<Inventory, Denial> { required(env, &Key::Inventory(id)) }
fn work(env: &Env, id: u64) -> Result<Work, Denial> { required(env, &Key::Work(id)) }
fn order(env: &Env, id: u64) -> Result<Order, Denial> { required(env, &Key::Order(id)) }
fn vacant(env: &Env, key: &Key) -> Result<(), Denial> {
    if env.storage().persistent().has(key) { Err(Denial::Duplicate) } else { Ok(()) }
}

fn role(env: &Env, actor: &Address, role: Role) -> Result<Participant, Denial> {
    get::<Participant>(env, &Key::Entry(actor.clone())).filter(|p| p.role == role).ok_or(Denial::Role)
}

fn account(env: &Env, key: &Key) -> Account {
    get(env, key).unwrap_or(Account { held: 0, paid: 0, earned: 0 })
}

fn ids(env: &Env, key: Key) -> Vec<u64> { get(env, &key).unwrap_or_else(|| Vec::new(env)) }
fn append(env: &Env, key: Key, id: u64) -> Result<(), Denial> {
    let mut list = ids(env, key.clone());
    if list.len() == LIMIT {
        return Err(Denial::Limit);
    }
    list.push_back(id);
    put(env, &key, &list);
    Ok(())
}

fn time(env: &Env) -> Result<u64, Denial> {
    let now = env.ledger().timestamp();
    let prior = get::<u64>(env, &Key::Clock);
    if prior.is_some_and(|at| now < at) {
        return Err(Denial::Clock);
    }
    if prior != Some(now) {
        put(env, &Key::Clock, &now);
    }
    Ok(now)
}

fn before_close(env: &Env, p: &Policy) -> Result<u64, Denial> {
    let now = time(env)?;
    if now >= p.closes || env.ledger().sequence() >= p.ends_ledger || project::is_journal(env) {
        Err(Denial::Timing)
    } else {
        Ok(now)
    }
}

fn global_stop(env: &Env) -> Option<u64> { get(env, &Key::GlobalStop) }
fn stopped(env: &Env, actor: &Address) -> Option<u64> { get(env, &Key::Stopped(actor.clone())) }
fn live(env: &Env, actor: &Address) -> Result<(), Denial> {
    if global_stop(env).is_some() || stopped(env, actor).is_some() { Err(Denial::Stop) } else { Ok(()) }
}

fn median(env: &Env, p: &Policy, now: u64) -> Result<u64, Denial> {
    let mut values = [0; 3];
    for (i, source) in p.oracles.iter().enumerate() {
        let price = get::<Price>(env, &Key::Oracle(source)).ok_or(Denial::Oracle)?;
        if price.at > now || now - price.at > p.max_age {
            return Err(Denial::Oracle);
        }
        values[i] = price.value;
    }
    clearing::reference(values, p.tolerance_bps)
}

fn comparison(env: &Env, id: u64, work: &Work, at: u64) -> Result<Direct, Denial> {
    let direct: Direct = required(env, &Key::Direct(id))?;
    live(env, &direct.provider)?;
    if direct.units != work.units || direct.expires <= at {
        return Err(Denial::Terms);
    }
    Ok(direct)
}

#[contracttype]
#[derive(Clone)]
struct Priced {
    id: u64,
    price: u64,
    expires: u64,
}

fn offers(env: &Env, at: u64, median: u64) -> Result<Vec<Priced>, Denial> {
    let mut supply = Vec::new(env);
    for id in ids(env, Key::InventoryIds) {
        if let Some(o) = get::<Offer>(env, &Key::Offer(id)) {
            let inv = inventory(env, id)?;
            if o.expires <= at || inv.available == 0 || live(env, &inv.seller).is_err() {
                continue;
            }
            // An unrepresentably expensive ask is ineligible, not a veto on other sellers.
            if let Some(price) = clearing::conversion(o.ask, median) {
                supply.push_back(Priced { id, price, expires: o.expires });
            }
        }
    }
    Ok(supply)
}

fn preview(env: &Env, p: &Policy, now: u64, id: u64, direct: u64, max_price: u64, expires: u64) -> Result<Quote, Denial> {
    if get::<u64>(env, &Key::Clock).is_some_and(|clock| now < clock) {
        return Err(Denial::Clock);
    }
    if now < p.opens || now >= p.closes || expires <= p.service.from || expires > p.service.until ||
        env.ledger().sequence() >= p.ends_ledger
    {
        return Err(Denial::Timing);
    }
    let w = work(env, id)?;
    live(env, &w.buyer)?;
    if w.bundled_in.is_some() {
        return Err(Denial::Bundle);
    }
    comparison(env, direct, &w, p.service.from)?;
    let median = median(env, p, now)?;
    let supply = offers(env, now, median)?;
    if supply.len() < 2 {
        return Err(Denial::Supply);
    }
    best(env, p, &w, &supply, direct, max_price, expires, median)?.ok_or(Denial::Limit)
}

fn headroom(a: &Account, cap: u64) -> u64 { cap - a.held - a.paid }

fn best(env: &Env, p: &Policy, w: &Work, supply: &Vec<Priced>, direct_id: u64, max_price: u64, expires: u64, median: u64) -> Result<Option<Quote>, Denial> {
    let actor_cap = role(env, &w.buyer, Role::Buyer)?.cap;
    let budget = headroom(&account(env, &Key::Totals), p.market_cap)
        .min(headroom(&account(env, &Key::Account(w.buyer.clone())), actor_cap))
        .min(project::client(env).project_budget());
    let direct: Direct = required(env, &Key::Direct(direct_id))?;
    let mut best: Option<Quote> = None;
    for offer in supply.iter() {
        if offer.price > max_price || best.as_ref().is_some_and(|q| (q.unit_price, q.inventory) <= (offer.price, offer.id)) {
            continue;
        }
        let inv = inventory(env, offer.id)?;
        let units = u64::from(inv.available.min(w.units)).min(budget / offer.price) as u32;
        if units > 0 {
            best = Some(Quote { inventory: offer.id, units, unit_price: offer.price, median, direct: direct_id,
                expires: expires.min(offer.expires).min(direct.expires) });
        }
    }
    Ok(best)
}

fn reserve(env: &Env, w: &Work, q: &Quote) -> Result<(), Denial> {
    let mut inv = inventory(env, q.inventory)?;
    let liability = u64::from(q.units) * q.unit_price;
    project::result(project::client(env).try_project_reserve(&env.current_contract_address(), &liability))?;
    inv.available -= q.units;
    inv.held += q.units;
    put(env, &Key::Inventory(q.inventory), &inv);
    for key in [Key::Account(w.buyer.clone()), Key::Totals] {
        let mut a = account(env, &key);
        a.held += liability;
        put(env, &key, &a);
    }
    Ok(())
}
