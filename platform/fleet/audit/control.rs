// Compiled with the existing #121 verdict fixture so the report observes the same sealed match and balances.
impl ActiveVerdict {
    pub(super) fn executable_digest(&self) -> String {
        super::audit::wasm(&self.contract)
    }

    pub(super) fn payment_observation(&self, env: &Env) -> Value {
        use super::audit::id;

        let (payer, author, artist) = self.balances(env);
        serde_json::json!({
            "asset": id(&self.xlm),
            "payer": {"id": id(&self.payer), "stroops": payer.to_string()},
            "author": {"id": id(&self.author), "stroops": author.to_string()},
            "artist": {"id": id(&self.artist), "stroops": artist.to_string()},
        })
    }

    pub(super) fn observe(&self, env: &Env) -> Value {
        use super::audit::{digest, id};

        let address: ScAddress = (&self.contract).into();
        let mut match_entries = env.to_ledger_snapshot().ledger_entries.into_iter().filter_map(|(_, (entry, _))| {
            match entry.data {
                LedgerEntryData::ContractData(data) if data.contract == address && !matches!(&data.val, ScVal::ContractInstance(_)) => Some(data),
                _ => None,
            }
        });
        let sealed_match = match_entries.next().expect("sealed match is present in the host ledger");
        assert!(match_entries.next().is_none(), "one sealed control match is expected");
        let verdict = VerdictClient::new(env, &self.contract);
        let mut changed = self.signals.clone();
        let signal = changed.get(9).unwrap().to_array();
        let mut different = signal;
        different[31] ^= 1;
        changed.set(9, BytesN::from_array(env, &different));
        serde_json::json!({
            "verifier": {
                "id": id(&self.contract), "executable": self.executable_digest(),
                "configuration": digest(env, &super::instance(env, &self.contract)),
                "accepted": verdict.verify(&self.signals, &self.proof),
                "changedOutcomeAccepted": verdict.verify(&changed, &self.proof),
            },
            "activeRules": {"sealedMatch": digest(env, &sealed_match), "outcome": u32::from_be_bytes(signal[28..].try_into().unwrap())},
            "payment": self.payment_observation(env),
        })
    }
}
