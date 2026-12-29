use std::{ffi::OsString, fs::OpenOptions, io::Write};

use serde_json::{Value, json};
use soroban_sdk::{Bytes, TryFromVal, xdr::{Limits, WriteXdr}};

use super::*;

pub(super) fn id(address: &Address) -> String {
    let address: ScAddress = address.into();
    hex::encode(address.to_xdr(Limits::none()).unwrap())
}

pub(super) fn digest(env: &Env, value: &impl WriteXdr) -> String {
    let xdr = value.to_xdr(Limits::none()).unwrap();
    hex::encode(env.crypto().sha256(&Bytes::from_slice(env, &xdr)).to_array())
}

pub(super) fn wasm(address: &Address) -> String {
    let Some(Executable::Wasm(hash)) = address.executable() else { panic!("expected a Wasm executable") };
    hex::encode(hash.to_array())
}

fn symbol(env: &Env, value: &Symbol) -> String {
    let value: Val = value.into_val(env);
    let ScVal::Symbol(value) = ScVal::try_from_val(env, &value).unwrap() else { unreachable!() };
    std::str::from_utf8(value.0.as_slice()).unwrap().to_owned()
}

pub(super) struct Capture<'a> {
    path: OsString,
    env: &'a Env,
    factory: &'a Address,
    player: &'a Address,
    controls: &'a controls::ActiveVerdict,
    report: Value,
}

impl<'a> Capture<'a> {
    pub(super) fn start(env: &'a Env, factory: &'a Address, player: &'a Address, controls: &'a controls::ActiveVerdict,
                        classic: &BytesN<32>, foil: &BytesN<32>, factory_wasm: bool) -> Option<Self> {
        let path = std::env::var_os("BAGLE_FLEET_AUDIT_OUT")?;
        let report = json!({
            "format": "bagle/fleet-host-observations/v1",
            "source": "offline-soroban-host",
            "protocol": env.ledger().protocol_version(),
            "factory": id(factory),
            "player": id(player),
            "executables": {
                "factory": factory_wasm.then(|| wasm(factory)),
                "classic": hex::encode(classic.to_array()),
                "foil": hex::encode(foil.to_array()),
                "verdict": controls.executable_digest(),
            },
            "snapshots": {},
        });
        Some(Self { path, env, factory, player, controls, report })
    }

    pub(super) fn issuer(&self, address: &Address) -> Value {
        let env = self.env;
        let badge = BadgeClient::new(env, address);
        let detail = badge.issuer();
        let presentation = badge.presentation();
        let raw = match super::instance(env, address).executable {
            ContractExecutable::ExternalRef(reference) => json!({
                "owner": hex::encode(reference.executable_owner.to_xdr(Limits::none()).unwrap()),
                "tag": std::str::from_utf8(reference.tag.0.as_slice()).unwrap(),
            }),
            ContractExecutable::Wasm(Hash(hash)) => json!({"hash": hex::encode(hash)}),
            _ => panic!("expected badge Wasm or external reference"),
        };
        json!({
            "id": id(address), "project": hex::encode(detail.project.to_array()), "creator": id(&detail.creator),
            "executable": raw, "resolved": wasm(address),
            "presentation": {"version": presentation.version, "schema": presentation.schema, "finish": symbol(env, &presentation.finish)},
            "inventory": {
                "spring": badge.owns(self.player, &symbol_short!("spring")),
                "summer": badge.owns(self.player, &symbol_short!("summer")),
                "other": badge.owns(self.player, &symbol_short!("other")),
                "equipped": badge.equipped(self.player).map(|value| symbol(env, &value)),
            },
        })
    }

    pub(super) fn snapshot(&mut self, phase: &str, a: &Address, b: &Address, pinned: &Address, late: Option<&Address>) {
        let active = BadgeFactoryClient::new(self.env, self.factory).active();
        let snapshot = json!({
            "tagHash": hex::encode(tag(self.env, self.factory).to_array()),
            "epoch": active.epoch,
            "release": {"hash": hex::encode(active.release.hash.to_array()), "version": active.release.version},
            "issuers": {"a": self.issuer(a), "b": self.issuer(b), "pinned": self.issuer(pinned), "late": late.map(|value| self.issuer(value))},
            "controls": self.controls.observe(self.env),
        });
        self.report["snapshots"][phase] = snapshot;
    }

    pub(super) fn denied(&mut self, principal: &Address, candidate: &BytesN<32>) {
        self.report["unauthorizedActivation"] = json!({"principal": id(principal), "candidate": hex::encode(candidate.to_array()), "result": "denied"});
    }

    pub(super) fn enrolled(&mut self, late: &Address) {
        self.report["lateAtEnrollment"] = self.issuer(late);
    }

    pub(super) fn prior_equip(&mut self, role: &str, address: &Address) {
        let equipped = BadgeClient::new(self.env, address).equipped(self.player).map(|value| symbol(self.env, &value));
        if self.report.get("priorEquipsAfterRollback").is_none() {
            self.report["priorEquipsAfterRollback"] = json!({});
        }
        self.report["priorEquipsAfterRollback"][role] = json!(equipped);
    }

    pub(super) fn finish(mut self) {
        self.report["settledBalances"] = self.controls.payment_observation(self.env);
        let mut output = OpenOptions::new().write(true).create_new(true).open(&self.path)
            .unwrap_or_else(|error| panic!("create {:?}: {error}", self.path));
        serde_json::to_writer_pretty(&mut output, &self.report).unwrap();
        output.write_all(b"\n").unwrap();
    }
}
