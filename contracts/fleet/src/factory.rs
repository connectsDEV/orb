use soroban_sdk::{
    Address, BytesN, ContractExecutable, ContractExecutableRef, Env, String,
    contract, contractevent, contractimpl, contracttype, symbol_short, xdr::ToXdr,
};

use crate::{BadgeClient, BadgeIssuer, FleetError, INVENTORY_SCHEMA};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Release {
    pub hash: BytesN<32>,
    pub version: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActiveRelease {
    pub release: Release,
    pub epoch: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetRoles {
    pub issuer: Address,
    pub reviewer: Address,
    pub operator: Address,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReleasePhase {
    Forward,
    Backward,
    Rehearsed,
    Reviewed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReleaseReview {
    pub id: u32,
    pub candidate: Release,
    pub expires_at: u32,
    pub probe: Address,
    pub phase: ReleasePhase,
}

#[contracttype]
struct Rollback {
    id: u32,
    prior: Release,
}

#[contracttype]
#[derive(Clone)]
struct Project {
    creator: Address,
    open: bool,
    enrolled: bool,
}

#[contracttype]
enum Key {
    Roles,
    Baseline,
    Active,
    Stopped,
    StoppedEnrolled,
    LastId,
    Review,
    Rollback,
    Project(BytesN<32>),
}

#[contractevent]
struct TagUpdated {
    #[topic]
    id: u32,
    #[topic]
    rollback: bool,
    active: ActiveRelease,
}

#[contract]
pub struct BadgeFactory;

#[contractimpl]
impl BadgeFactory {
    pub fn __constructor(env: Env, roles: FleetRoles, baseline_hash: BytesN<32>) -> Result<(), FleetError> {
        if roles.issuer == roles.reviewer || roles.issuer == roles.operator || roles.reviewer == roles.operator {
            return Err(FleetError::InvalidRoles);
        }
        let baseline = Release { hash: baseline_hash, version: 1 };
        let state = env.storage().instance();
        state.set(&Key::Roles, &roles);
        state.set(&Key::Baseline, &baseline);
        state.set(&Key::LastId, &0_u32);
        set_active(&env, baseline, 0);
        Ok(())
    }

    pub fn active(env: Env) -> ActiveRelease {
        active(&env)
    }

    pub fn pending(env: Env) -> Option<ReleaseReview> {
        env.storage().instance().get(&Key::Review)
    }

    pub fn register_project(env: Env, project: BytesN<32>, creator: Address) -> Result<(), FleetError> {
        let roles = roles(&env);
        roles.issuer.require_auth();
        if creator == roles.issuer || creator == roles.reviewer || creator == roles.operator {
            return Err(FleetError::InvalidRoles);
        }
        let key = Key::Project(project);
        let storage = env.storage().persistent();
        if storage.has(&key) {
            return Err(FleetError::ProjectExists);
        }
        storage.set(&key, &Project { creator, open: true, enrolled: false });
        Ok(())
    }

    pub fn set_project_open(env: Env, project: BytesN<32>, open: bool) -> Result<(), FleetError> {
        let key = Key::Project(project);
        let storage = env.storage().persistent();
        let mut entry: Project = storage.get(&key).ok_or(FleetError::UnknownProject)?;
        entry.creator.require_auth();
        if entry.open != open {
            if entry.enrolled {
                let state = env.storage().instance();
                let stopped = stopped_enrolled(&env);
                state.set(&Key::StoppedEnrolled, &if open { stopped - 1 } else { stopped + 1 });
            }
            entry.open = open;
            storage.set(&key, &entry);
        }
        Ok(())
    }

    /// Read-only dispatch check for both pinned and enrolled issuers.
    pub fn issuance_open(env: Env, project: BytesN<32>) -> bool {
        !is_stopped(&env) && env.storage().persistent().get::<_, Project>(&Key::Project(project))
            .is_some_and(|entry| entry.open)
    }

    /// Explicit opt-in at the current release epoch, not at whatever release is live on dispatch.
    pub fn create_enrolled(env: Env, project: BytesN<32>, salt: BytesN<32>, epoch: u32) -> Result<Address, FleetError> {
        let active = active(&env);
        if epoch != active.epoch {
            return Err(FleetError::InvalidRelease);
        }
        let executable = external_ref(&env, live_tag(&env));
        create_badge(&env, project, salt, executable, active.release.version)
    }

    /// Deploy the original presentation on a direct Wasm hash, outside the fleet.
    pub fn create_pinned(env: Env, project: BytesN<32>, salt: BytesN<32>) -> Result<Address, FleetError> {
        let baseline: Release = env.storage().instance().get(&Key::Baseline).unwrap();
        create_badge(&env, project, salt, ContractExecutable::Wasm(baseline.hash), baseline.version)
    }

    pub fn set_stopped(env: Env, actor: Address, stopped: bool) -> Result<(), FleetError> {
        let roles = roles(&env);
        if actor != roles.issuer && !(stopped && actor == roles.operator) {
            return Err(FleetError::InvalidRoles);
        }
        actor.require_auth();
        env.storage().instance().set(&Key::Stopped, &stopped);
        Ok(())
    }

    /// Start a rehearsal on a disposable issuer. No live instance is changed.
    pub fn propose(env: Env, base_epoch: u32, candidate: Release, expires_at: u32) -> Result<u32, FleetError> {
        roles(&env).issuer.require_auth();
        ensure_running(&env)?;
        let state = env.storage().instance();
        if state.has(&Key::Review) {
            return Err(FleetError::ReleaseInProgress);
        }
        if expires_at <= env.ledger().sequence() {
            return Err(FleetError::Expired);
        }
        let active = active(&env);
        if base_epoch != active.epoch || active.release.version.checked_add(1) != Some(candidate.version)
            || active.release.hash == candidate.hash
        {
            return Err(FleetError::InvalidRelease);
        }
        let last: u32 = state.get(&Key::LastId).unwrap();
        let id = last.checked_add(1).ok_or(FleetError::InvalidRelease)?;
        let salt = env.crypto().sha256(&(symbol_short!("probe"), id).to_xdr(&env)).to_bytes();
        let owner = env.current_contract_address();
        let tag = rehearsal_tag(&env);
        env.executable_refs().set(&tag, &active.release.hash);
        // The factory owns the probe inventory. The probe never calls back into the
        // factory's live issuance policy during rehearsal.
        let probe = env.deployer().with_current_contract(salt).deploy_contract(
            external_ref(&env, tag.clone()),
            (BadgeIssuer { project: BytesN::from_array(&env, &[0; 32]), creator: owner.clone() }, None::<Address>),
        );
        let badge = BadgeClient::new(&env, &probe);
        check_version(&badge, active.release.version)?;
        badge.award(&owner, &symbol_short!("before"));
        badge.equip(&owner, &symbol_short!("before"));
        env.executable_refs().set(&tag, &candidate.hash);
        state.set(&Key::LastId, &id);
        state.set(&Key::Review, &ReleaseReview { id, candidate, expires_at, probe, phase: ReleasePhase::Forward });
        Ok(id)
    }

    /// Exercise old inventory and write new inventory under the candidate, then restore rehearsal code.
    pub fn rehearse_forward(env: Env, id: u32) -> Result<(), FleetError> {
        roles(&env).operator.require_auth();
        ensure_running(&env)?;
        let mut review = require_phase(&env, id, ReleasePhase::Forward)?;
        let owner = env.current_contract_address();
        let badge = BadgeClient::new(&env, &review.probe);
        let before = symbol_short!("before");
        let after = symbol_short!("after");
        check_version(&badge, review.candidate.version)?;
        if !badge.owns(&owner, &before) || badge.equipped(&owner) != Some(before) {
            return Err(FleetError::Incompatible);
        }
        badge.award(&owner, &after);
        badge.equip(&owner, &after);
        env.executable_refs().set(&rehearsal_tag(&env), &active(&env).release.hash);
        review.phase = ReleasePhase::Backward;
        env.storage().instance().set(&Key::Review, &review);
        Ok(())
    }

    /// The prior executable must still use both generations of records.
    pub fn rehearse_backward(env: Env, id: u32) -> Result<(), FleetError> {
        roles(&env).operator.require_auth();
        ensure_running(&env)?;
        let mut review = require_phase(&env, id, ReleasePhase::Backward)?;
        let owner = env.current_contract_address();
        let badge = BadgeClient::new(&env, &review.probe);
        let before = symbol_short!("before");
        let after = symbol_short!("after");
        check_version(&badge, active(&env).release.version)?;
        if !badge.owns(&owner, &before) || !badge.owns(&owner, &after) || badge.equipped(&owner) != Some(after) {
            return Err(FleetError::Incompatible);
        }
        badge.equip(&owner, &before);
        review.phase = ReleasePhase::Rehearsed;
        env.storage().instance().set(&Key::Review, &review);
        Ok(())
    }

    pub fn review(env: Env, id: u32, hash: BytesN<32>) -> Result<(), FleetError> {
        roles(&env).reviewer.require_auth();
        ensure_running(&env)?;
        let mut review = require_phase(&env, id, ReleasePhase::Rehearsed)?;
        if review.candidate.hash != hash {
            return Err(FleetError::InvalidRelease);
        }
        review.phase = ReleasePhase::Reviewed;
        env.storage().instance().set(&Key::Review, &review);
        Ok(())
    }

    pub fn activate(env: Env, id: u32, hash: BytesN<32>) -> Result<(), FleetError> {
        roles(&env).operator.require_auth();
        ensure_running(&env)?;
        if stopped_enrolled(&env) != 0 {
            return Err(FleetError::Stopped);
        }
        let review = require_phase(&env, id, ReleasePhase::Reviewed)?;
        if review.candidate.hash != hash {
            return Err(FleetError::InvalidRelease);
        }
        let prior = active(&env);
        let epoch = next_epoch(prior.epoch)?;
        let state = env.storage().instance();
        let active = set_active(&env, review.candidate, epoch);
        state.set(&Key::Rollback, &Rollback { id, prior: prior.release });
        state.remove(&Key::Review);
        TagUpdated { id, rollback: false, active }.publish(&env);
        Ok(())
    }

    pub fn cancel(env: Env, id: u32) -> Result<(), FleetError> {
        roles(&env).issuer.require_auth();
        pending(&env, id)?;
        env.executable_refs().set(&rehearsal_tag(&env), &active(&env).release.hash);
        env.storage().instance().remove(&Key::Review);
        Ok(())
    }

    /// Consume exactly the last activation's rollback, even while stopped.
    pub fn rollback(env: Env, id: u32, expected_active: BytesN<32>) -> Result<(), FleetError> {
        let roles = roles(&env);
        roles.issuer.require_auth();
        roles.operator.require_auth();
        let state = env.storage().instance();
        if state.has(&Key::Review) {
            return Err(FleetError::ReleaseInProgress);
        }
        let rollback: Rollback = state.get(&Key::Rollback).ok_or(FleetError::UnknownRelease)?;
        let current = active(&env);
        if rollback.id != id || current.release.hash != expected_active {
            return Err(FleetError::InvalidRelease);
        }
        let active = set_active(&env, rollback.prior, next_epoch(current.epoch)?);
        state.remove(&Key::Rollback);
        TagUpdated { id, rollback: true, active }.publish(&env);
        Ok(())
    }
}

fn create_badge(env: &Env, project: BytesN<32>, salt: BytesN<32>, executable: ContractExecutable, version: u32)
    -> Result<Address, FleetError>
{
    ensure_running(env)?;
    let key = Key::Project(project.clone());
    let storage = env.storage().persistent();
    let mut entry: Project = storage.get(&key).ok_or(FleetError::UnknownProject)?;
    entry.creator.require_auth();
    if !entry.open {
        return Err(FleetError::Stopped);
    }
    if !entry.enrolled && matches!(&executable, ContractExecutable::ExternalRef(_)) {
        entry.enrolled = true;
        storage.set(&key, &entry);
    }
    let salt = env.crypto().sha256(&(symbol_short!("issuer"), &project, salt).to_xdr(env)).to_bytes();
    let address = env.deployer().with_current_contract(salt).deploy_contract(
        executable, (BadgeIssuer { project, creator: entry.creator }, Some(env.current_contract_address())),
    );
    check_version(&BadgeClient::new(env, &address), version)?;
    Ok(address)
}

fn check_version(badge: &BadgeClient<'_>, version: u32) -> Result<(), FleetError> {
    let presentation = badge.presentation();
    if presentation.schema != INVENTORY_SCHEMA || presentation.version != version {
        return Err(FleetError::Incompatible);
    }
    Ok(())
}

fn external_ref(env: &Env, tag: String) -> ContractExecutable {
    ContractExecutable::ExternalRef(ContractExecutableRef { owner: env.current_contract_address(), tag })
}

fn live_tag(env: &Env) -> String {
    String::from_str(env, "seasonal-badges")
}

fn rehearsal_tag(env: &Env) -> String {
    String::from_str(env, "badge-rehearsal")
}

fn active(env: &Env) -> ActiveRelease {
    env.storage().instance().get(&Key::Active).unwrap()
}

fn set_active(env: &Env, release: Release, epoch: u32) -> ActiveRelease {
    env.executable_refs().set(&live_tag(env), &release.hash);
    let active = ActiveRelease { release, epoch };
    env.storage().instance().set(&Key::Active, &active);
    active
}

fn roles(env: &Env) -> FleetRoles {
    env.storage().instance().get(&Key::Roles).unwrap()
}

fn stopped_enrolled(env: &Env) -> u32 {
    env.storage().instance().get(&Key::StoppedEnrolled).unwrap_or(0)
}

fn is_stopped(env: &Env) -> bool {
    env.storage().instance().get(&Key::Stopped).unwrap_or(false)
}

fn ensure_running(env: &Env) -> Result<(), FleetError> {
    if is_stopped(env) {
        return Err(FleetError::Stopped);
    }
    Ok(())
}

fn next_epoch(epoch: u32) -> Result<u32, FleetError> {
    epoch.checked_add(1).ok_or(FleetError::InvalidRelease)
}

fn pending(env: &Env, id: u32) -> Result<ReleaseReview, FleetError> {
    let review: ReleaseReview = env.storage().instance().get(&Key::Review).ok_or(FleetError::UnknownRelease)?;
    if review.id != id {
        return Err(FleetError::UnknownRelease);
    }
    Ok(review)
}

fn require_phase(env: &Env, id: u32, phase: ReleasePhase) -> Result<ReleaseReview, FleetError> {
    let review = pending(env, id)?;
    if env.ledger().sequence() >= review.expires_at {
        return Err(FleetError::Expired);
    }
    if review.phase != phase {
        return Err(FleetError::WrongPhase);
    }
    Ok(review)
}
