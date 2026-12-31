#![no_std]

use soroban_sdk::{Bytes, BytesN, Env, String, contract, contracterror, contractimpl, contracttype};

// SHA-256 of the UTF-8 OFFLINE_NETWORK_ID in platform/external-consent/binding.mjs.
// The fictional Stellar passphrase and the EIP-712 bytes32 salt use the same pin.
const NETWORK_ID: [u8; 32] = [
    0x67, 0xdb, 0x00, 0xb3, 0xee, 0x4a, 0x4f, 0xe2, 0x40, 0x77, 0x7f, 0x0d, 0xf0, 0xf3, 0x06, 0xd5,
    0xc9, 0x7e, 0x61, 0x1f, 0x85, 0x9e, 0x4d, 0x2b, 0x98, 0x14, 0x2c, 0xa2, 0xf8, 0x4f, 0xcc, 0x2a,
];
const CHAIN_ID: u16 = 31337;

#[contracttype]
#[derive(Clone, Copy)]
pub enum ConsentKind {
    SessionLink,
    ScopedAction,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Denial {
    WrongNetwork = 1,
    InvalidRecoveryId = 2,
    WrongAddress = 3,
}

#[contract]
pub struct ConsentVerifier;

#[contractimpl]
impl ConsentVerifier {
    /// `expected_display` is the exact canonical text rendered by the trusted host
    /// for its request, never text from the proof. Success only attests to the
    /// synthetic address and digest; it provides no account or fee authorization.
    pub fn verify(
        env: Env,
        kind: ConsentKind,
        expected_display: String,
        expected_address: BytesN<20>,
        signature: BytesN<65>,
    ) -> Result<BytesN<32>, Denial> {
        let network = env.ledger().network_id();
        if network != BytesN::from_array(&env, &NETWORK_ID) {
            return Err(Denial::WrongNetwork);
        }
        let recovery_id = match signature.get_unchecked(64) {
            27 => 0,
            28 => 1,
            _ => return Err(Denial::InvalidRecoveryId),
        };

        let crypto = env.crypto();
        let hash = |bytes: &[u8]| crypto.keccak256(&Bytes::from_slice(&env, bytes)).to_array();
        let mut domain = [0; 160];
        domain[..32].copy_from_slice(&hash(b"EIP712Domain(string name,string version,uint256 chainId,bytes32 salt)"));
        domain[32..64].copy_from_slice(&hash(b"Bagle Local Consent"));
        domain[64..96].copy_from_slice(&hash(b"1"));
        domain[126..128].copy_from_slice(&CHAIN_ID.to_be_bytes());
        domain[128..].copy_from_slice(&network.to_array());

        let primary_type: &[u8] = match kind {
            ConsentKind::SessionLink => b"SessionLink(string display)",
            ConsentKind::ScopedAction => b"ScopedAction(string display)",
        };
        let mut message = [0; 64];
        message[..32].copy_from_slice(&hash(primary_type));
        message[32..].copy_from_slice(&crypto.keccak256(&expected_display.to_bytes()).to_array());

        let mut preimage = [0; 66];
        preimage[..2].copy_from_slice(b"\x19\x01");
        preimage[2..34].copy_from_slice(&hash(&domain));
        preimage[34..].copy_from_slice(&hash(&message));
        let digest = crypto.keccak256(&Bytes::from_array(&env, &preimage));

        let compact = BytesN::<64>::from_array(&env, signature.to_array().first_chunk().unwrap());
        let public_key = crypto.secp256k1_recover(&digest, &compact, recovery_id);
        // SDK recovery supplies the uncompressed SEC-1 key; hash x || y, not the 0x04 prefix.
        let address_hash = crypto.keccak256(&public_key.into_bytes().slice(1..));
        if Bytes::from(address_hash).slice(12..) != expected_address.into_bytes() {
            return Err(Denial::WrongAddress);
        }
        Ok(digest.to_bytes())
    }
}

#[cfg(test)]
mod test;
