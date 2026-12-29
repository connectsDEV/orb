use soroban_sdk::{Address, Env, Symbol, contracttype};

use crate::{BadgeIssuer, FleetError, IssuanceClient};

#[contracttype]
enum Key {
    Issuer,
    Factory,
    Badge(Address, Symbol),
    Equipped(Address),
}

fn issuer(env: &Env) -> BadgeIssuer {
    env.storage().instance().get(&Key::Issuer).unwrap()
}

macro_rules! badge_executable {
    ($contract:ident, $version:literal, $finish:literal) => {
        use soroban_sdk::{Address, Env, Symbol, contract, contractimpl, symbol_short};
        use crate::{BadgeIssuer, BadgeVersion, FleetError, INVENTORY_SCHEMA};
        use super::Key;

        #[contract]
        pub struct $contract;

        #[contractimpl]
        impl $contract {
            pub fn __constructor(env: Env, issuer: BadgeIssuer, factory: Option<Address>) {
                let state = env.storage().instance();
                state.set(&Key::Issuer, &issuer);
                if let Some(factory) = factory {
                    state.set(&Key::Factory, &factory);
                }
            }

            pub fn issuer(env: Env) -> BadgeIssuer {
                super::issuer(&env)
            }

            pub fn presentation(_env: Env) -> BadgeVersion {
                BadgeVersion { schema: INVENTORY_SCHEMA, version: $version, finish: symbol_short!($finish) }
            }

            pub fn award(env: Env, player: Address, badge: Symbol) -> Result<(), FleetError> {
                super::award(&env, player, badge)
            }

            pub fn owns(env: Env, player: Address, badge: Symbol) -> bool {
                super::owns(&env, player, badge)
            }

            pub fn equip(env: Env, player: Address, badge: Symbol) -> Result<(), FleetError> {
                player.require_auth();
                if !super::owns(&env, player.clone(), badge.clone()) {
                    return Err(FleetError::NotOwned);
                }
                env.storage().persistent().set(&Key::Equipped(player), &badge);
                Ok(())
            }

            pub fn equipped(env: Env, player: Address) -> Option<Symbol> {
                env.storage().persistent().get(&Key::Equipped(player))
            }
        }
    };
}

fn award(env: &Env, player: Address, badge: Symbol) -> Result<(), FleetError> {
    let issuer = issuer(env);
    issuer.creator.require_auth();
    if let Some(factory) = env.storage().instance().get::<_, Address>(&Key::Factory) {
        if !IssuanceClient::new(env, &factory).issuance_open(&issuer.project) {
            return Err(FleetError::Stopped);
        }
    }
    let storage = env.storage().persistent();
    let key = Key::Badge(player, badge);
    if storage.has(&key) {
        return Err(FleetError::AlreadyAwarded);
    }
    storage.set(&key, &());
    Ok(())
}

fn owns(env: &Env, player: Address, badge: Symbol) -> bool {
    env.storage().persistent().has(&Key::Badge(player, badge))
}

#[cfg(any(not(target_family = "wasm"), feature = "badge-v1"))]
mod classic {
    badge_executable!(ClassicBadge, 1, "classic");
}
#[cfg(any(not(target_family = "wasm"), feature = "badge-v1"))]
pub use classic::*;

#[cfg(any(not(target_family = "wasm"), feature = "badge-v2"))]
mod foil {
    badge_executable!(FoilBadge, 2, "foil");
}
#[cfg(any(not(target_family = "wasm"), feature = "badge-v2"))]
pub use foil::*;
