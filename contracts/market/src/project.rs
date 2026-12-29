//! The local project's canonical journal. Markets invoke it within the same host transaction.
use super::*;
use soroban_sdk::String;

/// Fixed local host address; never supplied by a market, bid, or dispatch caller.
pub const PROJECT_JOURNAL: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

pub fn journal(env: &Env) -> Address {
    Address::from_string(&String::from_str(env, PROJECT_JOURNAL))
}

pub(super) fn is_journal(env: &Env) -> bool {
    env.current_contract_address() == journal(env)
}

pub(super) fn client(env: &Env) -> CapacityMarketClient<'_> {
    CapacityMarketClient::new(env, &journal(env))
}

pub(super) fn result<T, E>(result: Result<Result<T, E>, Result<Denial, soroban_sdk::InvokeError>>) -> Result<T, Denial> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Err(Ok(denial)) => Err(denial),
        _ => Err(Denial::Policy),
    }
}

pub(super) fn root(env: &Env) -> Result<Policy, Denial> {
    if !is_journal(env) {
        return Err(Denial::Policy);
    }
    Ok(policy(env))
}

pub(super) fn approve(env: &Env, market: Address) -> Result<(), Denial> {
    let p = root(env)?;
    p.owner.require_auth();
    if market == env.current_contract_address() || env.ledger().sequence() >= p.ends_ledger {
        return Err(Denial::Policy);
    }
    let candidate = CapacityMarketClient::new(env, &market).policy();
    if candidate.scope != p.scope || candidate.owner != p.owner || candidate.network != p.network ||
        candidate.ends_ledger > p.ends_ledger || candidate.market_cap > p.market_cap
    {
        return Err(Denial::Policy);
    }
    let key = Key::ProjectMarket(market);
    vacant(env, &key)?;
    put(env, &key, &true);
    Ok(())
}

fn require_market(env: &Env, market: &Address, admission: bool) -> Result<Policy, Denial> {
    let p = root(env)?;
    if get::<bool>(env, &Key::ProjectMarket(market.clone())) != Some(true) {
        return Err(Denial::Role);
    }
    market.require_auth();
    if admission {
        if env.ledger().sequence() >= p.ends_ledger {
            return Err(Denial::Timing);
        }
        live(env, market)?;
    }
    Ok(p)
}

pub(super) fn bind_work(env: &Env, market: &Address, work: &Work, service: &Service) -> Result<(), Denial> {
    require_market(env, market, true)?;
    let key = Key::ProjectWork(work.intent.clone());
    if let Some((recorded, terms)) = get::<(Work, Service)>(env, &key) {
        if recorded != *work || terms != *service {
            return Err(Denial::Terms);
        }
    } else {
        put(env, &key, &(work.clone(), service.clone()));
    }
    Ok(())
}

pub(super) fn bind_inventory(env: &Env, market: &Address, rights: &BytesN<32>) -> Result<(), Denial> {
    require_market(env, market, true)?;
    let key = Key::ProjectRights(rights.clone());
    vacant(env, &key)?;
    put(env, &key, market);
    Ok(())
}

pub(super) fn reserve(env: &Env, market: &Address, amount: u64) -> Result<(), Denial> {
    let p = require_market(env, market, true)?;
    let mut project = account(env, &Key::Totals);
    if amount == 0 || amount > headroom(&project, p.market_cap) {
        return Err(Denial::Limit);
    }
    let key = Key::Account(market.clone());
    let mut a = account(env, &key);
    a.held += amount;
    project.held += amount;
    put(env, &key, &a);
    put(env, &Key::Totals, &project);
    Ok(())
}

pub(super) fn claim(env: &Env, market: &Address, intent: BytesN<32>, id: u64) -> Result<(), Denial> {
    require_market(env, market, true)?;
    let key = Key::ProjectClaim(intent);
    vacant(env, &key)?;
    put(env, &key, &DispatchClaim { market: market.clone(), order: id });
    Ok(())
}

fn dispatched(env: &Env, market: &Address, intent: BytesN<32>, id: u64) -> Result<(), Denial> {
    require_market(env, market, false)?;
    let claim: DispatchClaim = required(env, &Key::ProjectClaim(intent))?;
    if claim.market != *market || claim.order != id {
        return Err(Denial::Evidence);
    }
    Ok(())
}

pub(super) fn report(env: &Env, market: &Address, intent: BytesN<32>, id: u64, log: &Vec<Sample>) -> Result<(), Denial> {
    dispatched(env, market, intent, id)?;
    for sample in log.iter() {
        let key = Key::ProjectEvent(sample.event);
        vacant(env, &key)?;
        put(env, &key, &true);
    }
    Ok(())
}

pub(super) fn confirm(env: &Env, market: &Address, intent: BytesN<32>, id: u64, confirmation: BytesN<32>) -> Result<(), Denial> {
    dispatched(env, market, intent, id)?;
    let key = Key::ProjectConfirmation(confirmation);
    vacant(env, &key)?;
    put(env, &key, &true);
    Ok(())
}

pub(super) fn close(env: &Env, market: &Address, liability: u64, charge: u64) -> Result<(), Denial> {
    require_market(env, market, false)?;
    let key = Key::Account(market.clone());
    let mut market = account(env, &key);
    if liability > market.held || charge > liability {
        return Err(Denial::Limit);
    }
    let mut totals = account(env, &Key::Totals);
    for a in [&mut market, &mut totals] {
        a.held -= liability;
        a.paid += charge;
        a.earned += charge;
    }
    put(env, &key, &market);
    put(env, &Key::Totals, &totals);
    Ok(())
}
