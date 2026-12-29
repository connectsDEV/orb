use super::*;
use types::MAX_LOG;

pub(super) fn cutoff(env: &Env, p: &Policy, w: &Work, o: &Order) -> Result<u64, Denial> {
    let seller = inventory(env, o.allocation().ok_or(Denial::Phase)?.inventory)?.seller;
    Ok([o.interrupted, global_stop(env), stopped(env, &w.buyer), stopped(env, &seller), project::client(env).project_stop_time()]
        .into_iter().flatten().fold(p.service.until, u64::min))
}

pub(super) fn unknown(o: &mut Order, at: u64) {
    o.status = Status::Unknown;
    o.interrupted = Some(at);
}

pub(super) fn report(env: &Env, id: u64, log: &Vec<Sample>) -> Result<u32, Denial> {
    let p = policy(env);
    let w = work(env, id)?;
    let o = order(env, id)?;
    let inventory = inventory(env, o.allocation().ok_or(Denial::Phase)?.inventory)?;
    inventory.seller.require_auth();
    let now = time(env)?;
    let key = Key::Report(id);
    vacant(env, &key)?;
    let cutoff = cutoff(env, &p, &w, &o)?;
    let measured = measure(&p, &o, now, cutoff, log)?;
    if measured == 0 {
        return Err(Denial::Evidence);
    }
    if measured < o.allocation().ok_or(Denial::Phase)?.units && now < cutoff {
        return Err(Denial::Timing);
    }
    project::result(project::client(env).try_project_report(&env.current_contract_address(), &w.intent, &id, log))?;
    put(env, &key, log);
    Ok(measured)
}

pub(super) fn reconcile(env: &Env, id: u64, confirmation: BytesN<32>, outcome: Outcome, log: &Vec<Sample>) -> Result<Receipt, Denial> {
    let p = policy(env);
    p.meter.require_auth();
    let now = time(env)?;
    let w = work(env, id)?;
    let mut o = order(env, id)?;
    let cutoff = cutoff(env, &p, &w, &o)?;
    let measured = measure(&p, &o, now, cutoff, log)?;
    let q = o.allocation().ok_or(Denial::Phase)?;
    match outcome {
        Outcome::Delivered if measured == q.units => (),
        Outcome::Interrupted if now >= cutoff && measured > 0 && measured < q.units => (),
        Outcome::Unavailable if now >= cutoff && measured == 0 => (),
        _ => return Err(Denial::Evidence),
    }
    let supplier: Option<Vec<Sample>> = get(env, &Key::Report(id));
    if !supplier.as_ref().map_or(log.is_empty(), |reported| reported == log) {
        return Err(Denial::Evidence);
    }
    project::result(project::client(env).try_project_confirm(&env.current_contract_address(), &w.intent, &id, &confirmation))?;
    let receipt = balances(env, &w, q, measured, now, Completion::Metered(outcome, confirmation))?;
    o.status = Status::Settled;
    o.receipt = OrderReceipt::Recorded(receipt.clone());
    put(env, &Key::Order(id), &o);
    Ok(receipt)
}

pub(super) fn release(env: &Env, w: &Work, o: &mut Order, now: u64, next: Status) -> Result<(), Denial> {
    let receipt = balances(env, w, o.allocation().ok_or(Denial::Phase)?, 0, now, Completion::Released)?;
    o.receipt = OrderReceipt::Recorded(receipt);
    o.status = next;
    Ok(())
}

fn measure(p: &Policy, o: &Order, now: u64, cutoff: u64, log: &Vec<Sample>) -> Result<u32, Denial> {
    if !matches!(o.status, Status::Dispatched | Status::Unknown) {
        return Err(Denial::Phase);
    }
    let q = o.allocation().ok_or(Denial::Phase)?;
    let start = o.dispatched.ok_or(Denial::Phase)?;
    if log.len() > MAX_LOG {
        return Err(Denial::Limit);
    }
    let mut last = None;
    let mut measured: u32 = 0;
    for sample in log.iter() {
        if sample.model != p.service.model || sample.region != p.service.region || sample.at < start ||
            sample.at >= cutoff || sample.at >= now || last.is_some_and(|at| sample.at <= at) ||
            sample.units == 0 || sample.units > p.service.rate
        {
            return Err(Denial::Evidence);
        }
        last = Some(sample.at);
        measured = measured.checked_add(sample.units).ok_or(Denial::Overflow)?;
    }
    if measured > q.units {
        return Err(Denial::Evidence);
    }
    Ok(measured)
}

fn balances(env: &Env, w: &Work, q: &Quote, measured: u32, now: u64, completion: Completion) -> Result<Receipt, Denial> {
    let mut inv = inventory(env, q.inventory)?;
    let comparator: Direct = required(env, &Key::Direct(q.direct))?;
    let (released, charged, returned) = clearing::close(q.units, measured, q.unit_price)?;
    project::result(project::client(env).try_project_close(&env.current_contract_address(), &(charged + returned), &charged))?;
    inv.held -= q.units;
    inv.used += measured;
    inv.available += released;
    put(env, &Key::Inventory(q.inventory), &inv);
    let seller = Key::Account(inv.seller);
    let mut earning = account(env, &seller);
    earning.earned += charged;
    put(env, &seller, &earning);
    for key in [Key::Account(w.buyer.clone()), Key::Totals] {
        let mut a = account(env, &key);
        a.held -= charged + returned;
        a.paid += charged;
        if matches!(key, Key::Totals) {
            a.earned += charged;
        }
        put(env, &key, &a);
    }
    Ok(Receipt { completion, measured, released, charged, returned,
        direct_cost: u64::from(measured) * comparator.price, at: now })
}
