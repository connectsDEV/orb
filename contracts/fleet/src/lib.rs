#![no_std]

use soroban_sdk::{Address, BytesN, Env, Symbol, contractclient, contracterror, contracttype};

#[cfg(any(not(target_family = "wasm"), feature = "factory"))]
mod factory;
#[cfg(any(not(target_family = "wasm"), feature = "factory"))]
pub use factory::*;

#[cfg(any(not(target_family = "wasm"), feature = "badge-v1", feature = "badge-v2"))]
mod badge;
#[cfg(any(not(target_family = "wasm"), feature = "badge-v1", feature = "badge-v2"))]
pub use badge::*;

#[cfg(all(target_family = "wasm", not(any(feature = "factory", feature = "badge-v1", feature = "badge-v2"))))]
compile_error!("select one fleet artifact: factory, badge-v1 or badge-v2");
#[cfg(all(target_family = "wasm", any(
    all(feature = "factory", feature = "badge-v1"),
    all(feature = "factory", feature = "badge-v2"),
    all(feature = "badge-v1", feature = "badge-v2")
)))]
compile_error!("build each fleet artifact separately");

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BadgeIssuer {
    pub project: BytesN<32>,
    pub creator: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BadgeVersion {
    pub schema: u32,
    pub version: u32,
    pub finish: Symbol,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum FleetError {
    InvalidRoles = 1,
    UnknownProject = 2,
    ProjectExists = 3,
    InvalidRelease = 4,
    ReleaseInProgress = 5,
    UnknownRelease = 6,
    WrongPhase = 7,
    Expired = 8,
    Incompatible = 9,
    Stopped = 10,
    AlreadyAwarded = 11,
    NotOwned = 12,
}

#[contractclient(name = "BadgeClient")]
pub trait BadgeContract {
    fn issuer(env: Env) -> BadgeIssuer;
    fn presentation(env: Env) -> BadgeVersion;
    fn award(env: Env, player: Address, badge: Symbol) -> Result<(), FleetError>;
    fn owns(env: Env, player: Address, badge: Symbol) -> bool;
    fn equip(env: Env, player: Address, badge: Symbol) -> Result<(), FleetError>;
    fn equipped(env: Env, player: Address) -> Option<Symbol>;
}

#[cfg(any(not(target_family = "wasm"), feature = "badge-v1", feature = "badge-v2"))]
#[contractclient(name = "IssuanceClient")]
pub trait IssuancePolicy {
    fn issuance_open(env: Env, project: BytesN<32>) -> bool;
}

const INVENTORY_SCHEMA: u32 = 1;
