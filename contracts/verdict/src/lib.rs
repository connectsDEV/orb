#![no_std]

// Groth16 verification adapted from Stellar's soroban-examples (see NOTICE).
use soroban_sdk::{
    Address, Bytes, BytesN, Env, Executable, U256, Vec, contract, contracterror, contractimpl,
    contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    symbol_short, vec,
};

const TESTNET_PASSPHRASE: &[u8] = b"Test SDF Network ; September 2015";
const TESTNET_XLM_SAC: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PUBLIC_SIGNAL_COUNT: u32 = 10;
const SCALAR_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

/// Uncompressed BN254: G1 ordered x,y; G2 ordered x.c1,x.c0,y.c1,y.c0.
/// Every coordinate is a 32-byte big-endian field element.
#[contracttype]
#[derive(Clone)]
pub struct VerificationKey {
    pub alpha: BytesN<64>,
    pub beta: BytesN<128>,
    pub gamma: BytesN<128>,
    pub delta: BytesN<128>,
    pub ic: Vec<BytesN<64>>,
}

#[contracttype]
#[derive(Clone)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contracttype]
struct Config {
    host: Address,
    xlm_sac: Address,
    author: Address,
    artist: Address,
    vk: VerificationKey,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VerdictError {
    WrongNetwork = 1,
    WrongAsset = 2,
    InvalidConfiguration = 3,
    InvalidVerificationKey = 4,
    WrongSignalCount = 5,
    NoncanonicalSignal = 6,
}

#[contract]
pub struct Verdict;

#[contractimpl]
impl Verdict {
    pub fn __constructor(
        env: Env,
        host: Address,
        xlm_sac: Address,
        author: Address,
        artist: Address,
        vk: VerificationKey,
    ) -> Result<(), VerdictError> {
        let network_id = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, TESTNET_PASSPHRASE));
        if env.ledger().network_id() != network_id.to_bytes() {
            return Err(VerdictError::WrongNetwork);
        }
        if xlm_sac != Address::from_str(&env, TESTNET_XLM_SAC) {
            return Err(VerdictError::WrongAsset);
        }
        if host == author
            || host == artist
            || author == artist
            || host.executable() != Some(Executable::Account)
            || author.executable() != Some(Executable::Account)
            || artist.executable() != Some(Executable::Account)
        {
            return Err(VerdictError::InvalidConfiguration);
        }
        if !valid_key(&env, &vk) {
            return Err(VerdictError::InvalidVerificationKey);
        }
        env.storage().instance().set(
            &symbol_short!("config"),
            &Config {
                host,
                xlm_sac,
                author,
                artist,
                vk,
            },
        );
        Ok(())
    }

    /// Check one proof against the key pinned at deployment. No ledger seal or payment is implied.
    /// Inputs are [contextHi, contextLo, commitment1..commitment7, outcome].
    pub fn verify(
        env: Env,
        public_signals: Vec<BytesN<32>>,
        proof: Proof,
    ) -> Result<bool, VerdictError> {
        let config: Config = env
            .storage()
            .instance()
            .get(&symbol_short!("config"))
            .unwrap();
        verify_proof(&env, config.vk, public_signals, proof)
    }
}

fn valid_key(env: &Env, vk: &VerificationKey) -> bool {
    if vk.ic.len() != PUBLIC_SIGNAL_COUNT + 1 {
        return false;
    }
    let bn254 = env.crypto().bn254();
    let infinity_g1 = BytesN::from_array(env, &[0; 64]);
    let infinity_g2 = BytesN::from_array(env, &[0; 128]);
    let alpha = Bn254G1Affine::from_bytes(vk.alpha.clone());
    if vk.alpha == infinity_g1 || !bn254.g1_is_on_curve(&alpha) {
        return false;
    }
    if vk.ic.iter().any(|point| {
        point == infinity_g1 || !bn254.g1_is_on_curve(&Bn254G1Affine::from_bytes(point))
    }) {
        return false;
    }
    if vk.beta == infinity_g2 || vk.gamma == infinity_g2 || vk.delta == infinity_g2 {
        return false;
    }
    // The host validates each G2 encoding and subgroup at pairing time. Pair each
    // against alpha and -alpha so every well-formed key passes this structural check.
    let neg_alpha = -&alpha;
    let beta = Bn254G2Affine::from_bytes(vk.beta.clone());
    let gamma = Bn254G2Affine::from_bytes(vk.gamma.clone());
    let delta = Bn254G2Affine::from_bytes(vk.delta.clone());
    bn254.pairing_check(
        vec![
           env,
           alpha.clone(),
           neg_alpha.clone(),
           alpha.clone(),
           neg_alpha.clone(),
           alpha,
           neg_alpha,
       ],
       vec![
           env,
           beta.clone(),
           beta,
           gamma.clone(),
           gamma,
           delta.clone(),
           delta,
       ],
    )
}

fn verify_proof(
    env: &Env,
    vk: VerificationKey,
    public_signals: Vec<BytesN<32>>,
    proof: Proof,
) -> Result<bool, VerdictError> {
    if public_signals.len() != PUBLIC_SIGNAL_COUNT {
        return Err(VerdictError::WrongSignalCount);
    }
    let mut scalars = vec![env, Bn254Fr::from_u256(U256::from_u32(env, 1))];
    for signal in public_signals.iter() {
        // The host's scalar operations work modulo r. Do not admit alternate encodings.
        if signal.to_array() >= SCALAR_MODULUS {
            return Err(VerdictError::NoncanonicalSignal);
        }
        scalars.push_back(Bn254Fr::from_bytes(signal));
    }
    let infinity_g1 = BytesN::from_array(env, &[0; 64]);
    if proof.a == infinity_g1 || proof.c == infinity_g1 || proof.b == BytesN::from_array(env, &[0; 128]) {
        return Ok(false);
    }
    let bn254 = env.crypto().bn254();
    let a = Bn254G1Affine::from_bytes(proof.a);
    if !bn254.g1_is_on_curve(&a) {
        return Ok(false);
    }
    let points = Vec::from_iter(env, vk.ic.into_iter().map(Bn254G1Affine::from_bytes));
    let vk_x = bn254.g1_msm(points, scalars);
    // e(-A, B) · e(alpha, beta) · e(vk_x, gamma) · e(C, delta) = 1.
    // Pairing also enforces point encodings and G2 subgroup membership.
    Ok(bn254.pairing_check(
        vec![env, -a, Bn254G1Affine::from_bytes(vk.alpha), vk_x, Bn254G1Affine::from_bytes(proof.c)],
        vec![env, Bn254G2Affine::from_bytes(proof.b), Bn254G2Affine::from_bytes(vk.beta), Bn254G2Affine::from_bytes(vk.gamma), Bn254G2Affine::from_bytes(vk.delta)],
    ))
}

#[cfg(test)]
mod test;
