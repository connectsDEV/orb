#![no_std]

use soroban_sdk::{
    Address, BytesN, Env, Map, contract, contracterror, contractimpl, contracttype, symbol_short,
    token,
};

const TESTNET_PASSPHRASE: &[u8] = b"Test SDF Network ; September 2015";
const TESTNET_XLM_SAC: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

#[contracttype]
struct Config {
    authority: Address,
    routes: Map<u64, Address>,
    xlm_sac: Address,
}

#[contracttype]
enum Allocation {
    Released(BytesN<16>),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ReceiverError {
    WrongNetwork = 1,
    WrongAsset = 2,
    InvalidConfiguration = 3,
    UnknownRoute = 4,
    NonPositiveAmount = 5,
    AlreadyReleased = 6,
}

/// Receives XLM through direct SAC transfers, not a deposit entry point.
/// W-address tags share one balance. Event-to-campaign credit and allocation limits
/// are enforced by the off-chain campaign book, not by this contract.
#[contract]
pub struct Receiver;

#[contractimpl]
impl Receiver {
    pub fn __constructor(
        env: Env,
        authority: Address,
        xlm_sac: Address,
        routes: Map<u64, Address>,
    ) -> Result<(), ReceiverError> {
        let testnet_id = env
            .crypto()
            .sha256(&soroban_sdk::Bytes::from_slice(&env, TESTNET_PASSPHRASE));
        if env.ledger().network_id() != testnet_id.to_bytes() {
            return Err(ReceiverError::WrongNetwork);
        }
        if xlm_sac != Address::from_str(&env, TESTNET_XLM_SAC) {
            return Err(ReceiverError::WrongAsset);
        }
        let receiver = env.current_contract_address();
        if routes.is_empty() || authority == receiver || authority == xlm_sac || receiver == xlm_sac {
            return Err(ReceiverError::InvalidConfiguration);
        }
        let mut treasuries = Map::<Address, ()>::new(&env);
        for (_, treasury) in routes.iter() {
            if treasury == authority
                || treasury == receiver
                || treasury == xlm_sac
                || treasuries.contains_key(treasury.clone())
            {
                return Err(ReceiverError::InvalidConfiguration);
            }
            treasuries.set(treasury, ());
        }
        env.storage().instance().set(
            &symbol_short!("config"),
            &Config {
                authority,
                routes,
                xlm_sac,
            },
        );
        Ok(())
    }

    pub fn release(
        env: Env,
        allocation_id: BytesN<16>,
        route_id: u64,
        amount_stroops: i128,
    ) -> Result<(), ReceiverError> {
        let config: Config = env
            .storage()
            .instance()
            .get(&symbol_short!("config"))
            .unwrap();
        config.authority.require_auth();
        if amount_stroops <= 0 {
            return Err(ReceiverError::NonPositiveAmount);
        }
        let treasury = config
            .routes
            .get(route_id)
            .ok_or(ReceiverError::UnknownRoute)?;
        let key = Allocation::Released(allocation_id);
        let released = env.storage().persistent();
        if released.has(&key) {
            return Err(ReceiverError::AlreadyReleased);
        }

        // Persistent entries are restorable after archival, not removed like
        // temporary entries. A failed transfer rolls back this write too.
        released.set(&key, &true);
        token::TokenClient::new(&env, &config.xlm_sac).transfer(
            &env.current_contract_address(),
            treasury,
            &amount_stroops,
        );
        Ok(())
    }
}

#[cfg(test)]
mod test;
