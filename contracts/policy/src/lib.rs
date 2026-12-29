#![no_std]
//! Unaudited experimental account. Only exact, preauthorized SAC transfers are supported.

use soroban_sdk::{
    Address, Bytes, BytesN, Env, IntoVal, Vec, contract, contracterror, contractimpl, contracttype,
    auth::{Context, CustomAccountInterface}, crypto::Hash, symbol_short,
};

mod hybrid;
pub use hybrid::{HybridAction, HybridChange};

const DAY: u64 = 86_400;
// Bound the cost of scanning exact rolling-window debits even for a hostile request pattern.
const DAILY_TRANSFERS: u32 = 64;

#[contracttype]
#[derive(Clone)]
pub struct Policy {
    pub administrator: Address,
    pub co_approver: Address,
    pub hybrid_key: Option<BytesN<1952>>,
    pub signer: Address,
    pub network: BytesN<32>,
    pub scope: BytesN<32>,
    pub asset: Address,
    pub merchant: Address,
    pub total: i128,
    pub daily: i128,
    pub maximum_total: i128,
    pub maximum_daily: i128,
    pub expires_at: u64,
    pub expires_ledger: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Permit {
    pub scope: BytesN<32>,
    pub obligation: BytesN<32>,
    pub payload: BytesN<32>,
    pub revision: u32,
    pub nonce: u64,
    pub amount: i128,
    pub expires_at: u64,
    pub expires_ledger: u32,
}

#[contracttype]
#[derive(Clone, PartialEq, Eq)]
pub struct BudgetChange {
    pub network: BytesN<32>,
    pub account: Address,
    pub scope: BytesN<32>,
    pub revision: u32,
    pub total: i128,
    pub daily: i128,
    pub expires_at: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct Spending {
    pub revision: u32,
    pub total: i128,
    pub rolling: i128,
    pub stopped: bool,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone)]
struct Debit {
    at: u64,
    amount: i128,
}

#[contracttype]
#[derive(Clone)]
struct Usage {
    time: u64,
    revision: u32,
    spent: i128,
    recent: Vec<Debit>,
    stopped: bool,
    revoked: bool,
}

#[contracttype]
#[derive(Clone)]
enum Ticket {
    Pending(Permit),
    Spent,
}

#[contracttype]
enum Key {
    Policy,
    Usage,
    Proposal,
    Nonce(u64),
    Obligation(BytesN<32>),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Denial {
    Policy = 1,
    Scope = 2,
    Expired = 3,
    Stopped = 4,
    Revoked = 5,
    Clock = 6,
    Replay = 7,
    Unknown = 8,
    Invocation = 9,
    Budget = 10,
    Proposal = 11,
    CoApproval = 12,
}

#[contract]
pub struct SpendingAccount;

#[contractimpl]
impl SpendingAccount {
    pub fn __constructor(env: Env, policy: Policy) -> Result<(), Denial> {
        let now = env.ledger().timestamp();
        let ledger = env.ledger().sequence();
        let lifetime = policy.expires_ledger.checked_sub(ledger).ok_or(Denial::Policy)?;
        let account = env.current_contract_address();
        if policy.network != env.ledger().network_id() || policy.administrator == policy.signer ||
            policy.co_approver == policy.administrator || policy.co_approver == policy.signer ||
            policy.co_approver == account || policy.administrator == account || policy.signer == account || policy.asset == account ||
            policy.merchant == account || policy.asset == policy.merchant || policy.daily <= 0 ||
            policy.total < policy.daily || policy.total > policy.maximum_total || policy.daily > policy.maximum_daily ||
            policy.maximum_daily > policy.maximum_total || policy.expires_at <= now || lifetime == 0 ||
            lifetime > env.storage().max_ttl()
        {
            return Err(Denial::Policy);
        }
        if policy.hybrid_key.is_some() && policy.network != hybrid::offline_network(&env) {
            return Err(Denial::Scope);
        }
        env.storage().instance().set(&Key::Policy, &policy);
        env.storage().instance().set(&Key::Usage, &Usage {
            time: now, revision: 1, spent: 0, recent: Vec::new(&env), stopped: false, revoked: false,
        });
        // Never let the policy or its obligation claims expire while they could authorize spending.
        env.storage().instance().extend_ttl(lifetime, lifetime);
        Ok(())
    }

    pub fn policy(env: Env) -> Policy {
        policy(&env)
    }

    pub fn spending(env: Env) -> Spending {
        let usage = usage(&env);
        let now = env.ledger().timestamp().max(usage.time);
        Spending { revision: usage.revision, total: usage.spent, rolling: rolling(&usage.recent, now),
            stopped: usage.stopped, revoked: usage.revoked }
    }

    /// The limited signer authorizes a public relay ticket, not an ordinary transaction.
    /// The payload must be the host authorization hash of the exact approved transfer.
    pub fn approve(env: Env, permit: Permit) -> Result<(), Denial> {
        let policy = policy(&env);
        policy.signer.require_auth();
        let mut usage = usage(&env);
        let now = active(&env, &policy, &usage)?;
        if permit.scope != policy.scope || permit.revision != usage.revision { return Err(Denial::Scope); }
        if permit.nonce == 0 || permit.nonce > i64::MAX as u64 || permit.amount <= 0 {
            return Err(Denial::Invocation);
        }
        valid_expiry(&env, &policy, &permit, now)?;
        let storage = env.storage().persistent();
        let nonce = Key::Nonce(permit.nonce);
        let obligation = Key::Obligation(permit.obligation.clone());
        if storage.has(&nonce) || storage.has(&obligation) { return Err(Denial::Replay); }
        budget(&usage, &policy, permit.amount, now)?;
        let ttl = policy.expires_ledger - env.ledger().sequence();
        storage.set(&obligation, &true);
        storage.extend_ttl(&obligation, ttl, ttl);
        storage.set(&nonce, &Ticket::Pending(permit));
        storage.extend_ttl(&nonce, ttl, ttl);
        usage.time = now;
        env.storage().instance().set(&Key::Usage, &usage);
        Ok(())
    }

    /// Ordinary separate Soroban authority for legacy fixture accounts only.
    pub fn propose_budget(env: Env, change: BudgetChange) -> Result<(), Denial> {
        let policy = policy(&env);
        if policy.hybrid_key.is_some() { return Err(Denial::CoApproval); }
        policy.administrator.require_auth();
        let mut usage = usage(&env);
        let now = active(&env, &policy, &usage)?;
        valid_change(&env, &policy, &usage, &change, now)?;
        env.storage().instance().set(&Key::Proposal, &change);
        usage.time = now;
        env.storage().instance().set(&Key::Usage, &usage);
        Ok(())
    }

    /// Activate only the exact active proposal approved in a separate action.
    pub fn apply_budget(env: Env, change: BudgetChange) -> Result<(), Denial> {
        let mut policy = policy(&env);
        if policy.hybrid_key.is_some() { return Err(Denial::CoApproval); }
        policy.co_approver.require_auth();
        let mut usage = usage(&env);
        let now = active(&env, &policy, &usage)?;
        valid_change(&env, &policy, &usage, &change, now)?;
        let storage = env.storage().instance();
        if storage.get::<_, BudgetChange>(&Key::Proposal).as_ref() != Some(&change) {
            return Err(Denial::Proposal);
        }
        policy.total = change.total;
        policy.daily = change.daily;
        usage.time = now;
        usage.revision = change.revision;
        storage.set(&Key::Policy, &policy);
        storage.set(&Key::Usage, &usage);
        storage.remove(&Key::Proposal);
        Ok(())
    }

    /// Apply an exact budget or key transition with live administrator and ML-DSA approval.
    /// There is no recovery, resume or contract upgrade entry point.
    pub fn apply_hybrid(env: Env, change: HybridChange, signature: BytesN<3309>, possession: Option<BytesN<3309>>) -> Result<(), Denial> {
        let mut policy = policy(&env);
        let key = policy.hybrid_key.as_ref().ok_or(Denial::CoApproval)?;
        let mut usage = usage(&env);
        let now = active(&env, &policy, &usage)?;
        let replacement = hybrid::validate(&env, &policy, &usage, key, &change, now)?;
        if replacement.is_some() != possession.is_some() { return Err(Denial::CoApproval); }
        policy.administrator.require_auth_for_args((&change,).into_val(&env));

        let message = hybrid::message(&env, &change);
        let context = Bytes::new(&env);
        env.crypto().ml_dsa_65_verify(key, &message, &signature, &context);
        if let Some((replacement, proof)) = replacement.zip(possession) {
            env.crypto().ml_dsa_65_verify(replacement, &message, &proof, &context);
        }

        match change.action {
            HybridAction::Budget(total, daily) => {
                policy.total = total;
                policy.daily = daily;
            }
            HybridAction::Rotate(replacement) => policy.hybrid_key = Some(replacement),
        }
        usage.time = now;
        usage.revision = change.revision;
        let storage = env.storage().instance();
        storage.set(&Key::Policy, &policy);
        storage.set(&Key::Usage, &usage);
        Ok(())
    }

    pub fn stop(env: Env) {
        policy(&env).administrator.require_auth();
        let mut usage = usage(&env);
        usage.stopped = true;
        env.storage().instance().set(&Key::Usage, &usage);
    }

    pub fn revoke(env: Env) {
        policy(&env).administrator.require_auth();
        let mut usage = usage(&env);
        usage.revoked = true;
        env.storage().instance().set(&Key::Usage, &usage);
    }
}

#[contractimpl]
impl CustomAccountInterface for SpendingAccount {
    // A nonce is only a public selector for a ticket the limited signer authorized separately.
    type Signature = u64;
    type Error = Denial;

    fn __check_auth(env: Env, payload: Hash<32>, nonce: u64, contexts: Vec<Context>) -> Result<(), Denial> {
        let policy = policy(&env);
        let mut usage = usage(&env);
        let now = active(&env, &policy, &usage)?;
        let storage = env.storage().persistent();
        let key = Key::Nonce(nonce);
        let permit = match storage.get(&key) {
            Some(Ticket::Pending(permit)) => permit,
            Some(Ticket::Spent) => return Err(Denial::Replay),
            None => return Err(Denial::Unknown),
        };
        if permit.revision != usage.revision { return Err(Denial::Scope); }
        valid_expiry(&env, &policy, &permit, now)?;
        // The host hash also binds the complete authorization tree, credential address,
        // nonce and ledger expiry for ADDRESS_V2 entries. A context list alone is not a signature.
        if payload.to_bytes() != permit.payload || contexts.len() != 1 {
            return Err(Denial::Invocation);
        }
        let Some(Context::Contract(call)) = contexts.first() else { return Err(Denial::Invocation); };
        if call.contract != policy.asset || call.fn_name != symbol_short!("transfer") ||
            call.args != (env.current_contract_address(), policy.merchant.clone(), permit.amount).into_val(&env)
        {
            return Err(Denial::Invocation);
        }
        usage.spent = budget(&usage, &policy, permit.amount, now)?;
        while usage.recent.first().is_some_and(|debit| expired_debit(&debit, now)) {
            usage.recent.pop_front();
        }
        usage.recent.push_back(Debit { at: now, amount: permit.amount });
        usage.time = now;
        storage.set(&key, &Ticket::Spent);
        env.storage().instance().set(&Key::Usage, &usage);
        Ok(())
    }
}

fn policy(env: &Env) -> Policy { env.storage().instance().get(&Key::Policy).unwrap() }
fn usage(env: &Env) -> Usage { env.storage().instance().get(&Key::Usage).unwrap() }

fn active(env: &Env, policy: &Policy, usage: &Usage) -> Result<u64, Denial> {
    let now = env.ledger().timestamp();
    if env.ledger().network_id() != policy.network { return Err(Denial::Scope); }
    if usage.stopped { return Err(Denial::Stopped); }
    if usage.revoked { return Err(Denial::Revoked); }
    if now < usage.time { return Err(Denial::Clock); }
    if now >= policy.expires_at || env.ledger().sequence() >= policy.expires_ledger { return Err(Denial::Expired); }
    Ok(now)
}

fn valid_expiry(env: &Env, policy: &Policy, permit: &Permit, now: u64) -> Result<(), Denial> {
    if now >= permit.expires_at || permit.expires_at > policy.expires_at ||
        env.ledger().sequence() >= permit.expires_ledger || permit.expires_ledger > policy.expires_ledger
    {
        return Err(Denial::Expired);
    }
    Ok(())
}

fn valid_change(env: &Env, policy: &Policy, usage: &Usage, change: &BudgetChange, now: u64) -> Result<(), Denial> {
    if change.network != policy.network || change.account != env.current_contract_address() ||
        change.scope != policy.scope || usage.revision.checked_add(1) != Some(change.revision) ||
        change.daily <= 0 || change.total < change.daily || change.total > policy.maximum_total ||
        change.daily > policy.maximum_daily || now >= change.expires_at ||
        change.expires_at > policy.expires_at
    {
        return Err(Denial::Proposal);
    }
    Ok(())
}

fn expired_debit(debit: &Debit, now: u64) -> bool { now - debit.at >= DAY }

fn rolling(recent: &Vec<Debit>, now: u64) -> i128 {
    recent.iter().filter(|debit| !expired_debit(debit, now)).map(|debit| debit.amount).sum()
}

fn budget(usage: &Usage, policy: &Policy, amount: i128, now: u64) -> Result<i128, Denial> {
    let next = usage.spent.checked_add(amount).filter(|total| *total <= policy.total).ok_or(Denial::Budget)?;
    let mut daily = amount;
    let mut count = 1;
    for debit in usage.recent.iter().filter(|debit| !expired_debit(debit, now)) {
        daily = daily.checked_add(debit.amount).ok_or(Denial::Budget)?;
        count += 1;
    }
    if daily > policy.daily || count > DAILY_TRANSFERS { return Err(Denial::Budget); }
    Ok(next)
}

#[cfg(test)]
mod test;
