use soroban_sdk::{Address, Bytes, BytesN, Env, IntoVal, String, Val, contracttype, xdr::ToXdr};

use super::{Denial, Policy, Usage};

#[contracttype]
#[derive(Clone)]
pub enum HybridAction {
    Budget(i128, i128),
    Rotate(BytesN<1952>),
}

#[contracttype]
#[derive(Clone)]
pub struct HybridChange {
    pub network: BytesN<32>,
    pub account: Address,
    pub scope: BytesN<32>,
    pub policy_digest: BytesN<32>,
    pub key_digest: BytesN<32>,
    pub revision: u32,
    pub expires_at: u64,
    pub expires_ledger: u32,
    pub action: HybridAction,
}

pub(super) fn offline_network(env: &Env) -> BytesN<32> {
    env.crypto().sha256(&Bytes::from_slice(env, b"Bagle spending policy offline fixture v1")).to_bytes()
}

fn key_digest(env: &Env, key: &BytesN<1952>) -> BytesN<32> {
    env.crypto().sha256(key.as_bytes()).to_bytes()
}

fn policy_digest(env: &Env, policy: &Policy, revision: u32, key_digest: &BytesN<32>) -> BytesN<32> {
    let context = (env.ledger().network_id(), env.current_contract_address(), &policy.scope);
    let principals = (&policy.administrator, &policy.co_approver, &policy.signer, &policy.asset, &policy.merchant);
    let limits = (policy.total, policy.daily, policy.maximum_total, policy.maximum_daily, policy.expires_at, policy.expires_ledger);
    let terms = (String::from_str(env, "bagle/spending/active-policy/xdr/v1"), context, principals, limits, revision, key_digest);
    env.crypto().sha256(&terms.to_xdr(env)).to_bytes()
}

pub(super) fn validate<'a>(env: &Env, policy: &Policy, usage: &Usage, key: &BytesN<1952>, change: &'a HybridChange, now: u64)
    -> Result<Option<&'a BytesN<1952>>, Denial>
{
    if change.network != env.ledger().network_id() || change.account != env.current_contract_address() || change.scope != policy.scope {
        return Err(Denial::Scope);
    }
    if now >= change.expires_at || change.expires_at > policy.expires_at ||
        env.ledger().sequence() >= change.expires_ledger || change.expires_ledger > policy.expires_ledger
    {
        return Err(Denial::Expired);
    }
    if usage.revision.checked_add(1) != Some(change.revision) { return Err(Denial::Proposal); }
    let replacement = match &change.action {
        HybridAction::Budget(total, daily) if *daily > 0 && *daily <= *total &&
            *total <= policy.maximum_total && *daily <= policy.maximum_daily => None,
        HybridAction::Rotate(replacement) if replacement != key => Some(replacement),
        _ => return Err(Denial::Proposal),
    };
    let fingerprint = key_digest(env, key);
    if change.key_digest != fingerprint || change.policy_digest != policy_digest(env, policy, usage.revision, &fingerprint) {
        return Err(Denial::Proposal);
    }
    Ok(replacement)
}

pub(super) fn message(env: &Env, change: &HybridChange) -> Bytes {
    let context = (&change.network, &change.account, &change.scope);
    let current = (&change.policy_digest, &change.key_digest, change.revision);
    let expiry = (change.expires_at, change.expires_ledger);
    // Serialize a bounded action; public key bytes are committed by their SHA-256 fingerprint.
    let action: (u32, Val) = match &change.action {
        HybridAction::Budget(total, daily) => (0_u32, (*total, *daily).into_val(env)),
        HybridAction::Rotate(key) => (1_u32, key_digest(env, key).into_val(env)),
    };
    (String::from_str(env, "bagle/spending/hybrid-change/xdr/v1"), context, current, expiry, action).to_xdr(env)
}
