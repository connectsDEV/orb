#![no_std]

// Groth16 verification adapted from Stellar's soroban-examples (see NOTICE).
use soroban_sdk::{
    Address, Bytes, BytesN, Env, Executable, U256, Vec, contract, contracterror, contractevent,
    contractimpl, contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    symbol_short, token, vec,
};

const TESTNET_PASSPHRASE: &[u8] = b"Test SDF Network ; September 2015";
const TESTNET_XLM_SAC: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PUBLIC_SIGNAL_COUNT: u32 = 10;
const FIRST_SIX_COUNT: u32 = 6;
const FINAL_COMMITMENT_INDEX: u32 = 5;
const MAX_OUTCOME: u32 = 7;
const AUTHOR_STROOPS: i128 = 80_000;
const ARTIST_STROOPS: i128 = 20_000;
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

#[contracttype]
enum StorageKey {
    Meeting(BytesN<32>),
}

#[contracttype]
enum Meeting {
    Sealed(Vec<BytesN<32>>),
    Certified,
}

#[contractevent(data_format = "single-value")]
pub struct Sealed {
    #[topic]
    pub context: BytesN<32>,
    pub first_six: Vec<BytesN<32>>,
}

#[contractevent]
pub struct Certified {
    #[topic]
    pub context: BytesN<32>,
    pub final_commitment: BytesN<32>,
    pub outcome: u32,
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
    // Keep settlement errors distinct from errors propagated by the native SAC.
    WrongCommitmentCount = 100,
    AlreadySealed = 101,
    NotSealed = 102,
    AlreadyCertified = 103,
    InvalidOutcome = 104,
    InvalidPayer = 105,
    InvalidProof = 106,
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

    /// Lock seats 1, 2, 3, 5, 6 and 7 in that order, with no payment.
    pub fn seal(
        env: Env,
        context: BytesN<32>,
        first_six: Vec<BytesN<32>>,
    ) -> Result<(), VerdictError> {
        config(&env).host.require_auth();
        if first_six.len() != FIRST_SIX_COUNT {
            return Err(VerdictError::WrongCommitmentCount);
        }
        for commitment in first_six.iter() {
            require_canonical(&commitment)?;
        }

        let storage = env.storage().persistent();
        let key = StorageKey::Meeting(context.clone());
        if let Some(meeting) = storage.get::<_, Meeting>(&key) {
            return Err(match meeting {
                Meeting::Sealed(_) => VerdictError::AlreadySealed,
                Meeting::Certified => VerdictError::AlreadyCertified,
            });
        }
        storage.set(&key, &Meeting::Sealed(first_six.clone()));
        Sealed { context, first_six }.publish(&env);
        Ok(())
    }

    /// Verify against the stored seal and atomically split the price in native XLM.
    pub fn certify(
        env: Env,
        context: BytesN<32>,
        final_commitment: BytesN<32>,
        outcome: u32,
        proof: Proof,
        payer: Address,
    ) -> Result<(), VerdictError> {
        let config = config(&env);
        if payer == config.author || payer == config.artist {
            return Err(VerdictError::InvalidPayer);
        }
        payer.require_auth();
        if outcome > MAX_OUTCOME {
            return Err(VerdictError::InvalidOutcome);
        }

        let storage = env.storage().persistent();
        let key = StorageKey::Meeting(context.clone());
        let first_six = match storage.get(&key) {
            None => return Err(VerdictError::NotSealed),
            Some(Meeting::Sealed(first_six)) => first_six,
            Some(Meeting::Certified) => return Err(VerdictError::AlreadyCertified),
        };
        let context_bytes = context.to_array();
        let mut hi = [0; 32];
        let mut lo = [0; 32];
        hi[16..].copy_from_slice(&context_bytes[..16]);
        lo[16..].copy_from_slice(&context_bytes[16..]);
        let mut signals = vec![&env, BytesN::from_array(&env, &hi), BytesN::from_array(&env, &lo)];
        signals.append(&first_six);
        signals.insert(FINAL_COMMITMENT_INDEX, final_commitment.clone());
        let mut outcome_bytes = [0; 32];
        outcome_bytes[28..].copy_from_slice(&outcome.to_be_bytes());
        signals.push_back(BytesN::from_array(&env, &outcome_bytes));
        if !verify_proof(&env, config.vk, signals, proof)? {
            return Err(VerdictError::InvalidProof);
        }

        // Persistent storage is restorable after archival; an archived context is
        // not a new meeting. If either transfer fails, this write rolls back too.
        storage.set(&key, &Meeting::Certified);
        let xlm = token::TokenClient::new(&env, &config.xlm_sac);
        xlm.transfer(&payer, &config.author, &AUTHOR_STROOPS);
        xlm.transfer(&payer, &config.artist, &ARTIST_STROOPS);
        Certified { context, final_commitment, outcome }.publish(&env);
        Ok(())
    }

    /// Check one proof against the key pinned at deployment. No ledger seal or payment is implied.
    /// Inputs are [contextHi, contextLo, commitment1..commitment7, outcome].
    pub fn verify(
        env: Env,
        public_signals: Vec<BytesN<32>>,
        proof: Proof,
    ) -> Result<bool, VerdictError> {
        verify_proof(&env, config(&env).vk, public_signals, proof)
    }
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&symbol_short!("config")).unwrap()
}

fn require_canonical(signal: &BytesN<32>) -> Result<(), VerdictError> {
    // Scalar arithmetic is modulo r. Alternate encodings are not valid signals.
    if signal.to_array() >= SCALAR_MODULUS {
        return Err(VerdictError::NoncanonicalSignal);
    }
    Ok(())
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
        require_canonical(&signal)?;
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
