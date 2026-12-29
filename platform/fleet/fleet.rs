#[path = "audit/capture.rs"]
mod audit;
mod controls {
    include!("controls.rs");
    include!("audit/control.rs");
}

use bagle_badge_fleet::{
    BadgeClient, BadgeFactory, BadgeFactoryClient, BadgeIssuer, ClassicBadge, FleetError, FleetRoles,
    FoilBadge, Release, ReleasePhase,
};
use soroban_sdk::{
    Address, BytesN, Env, Executable, IntoVal, Symbol, Val, Vec, symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    xdr::{self, ContractExecutable, Hash, LedgerEntryData, ScAddress, ScContractInstance, ScVal},
};

fn host() -> Env {
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.ledger().set_protocol_version(30);
    env.ledger().set_sequence_number(100);
    env
}

fn bytes(env: &Env, octet: u8) -> BytesN<32> {
    BytesN::from_array(env, &[octet; 32])
}

fn authorize(env: &Env, actors: &[&Address], contract: &Address, fn_name: &str, args: impl IntoVal<Env, Vec<Val>>) {
    let invoke = MockAuthInvoke { contract, fn_name, args: args.into_val(env), sub_invokes: &[] };
    let auths: std::vec::Vec<_> = actors.iter().map(|address| MockAuth { address, invoke: &invoke }).collect();
    env.mock_auths(&auths);
}

fn instance(env: &Env, address: &Address) -> ScContractInstance {
    let address: ScAddress = address.into();
    env.to_ledger_snapshot().ledger_entries.into_iter().find_map(|(_, (entry, _))| {
        match entry.data {
            LedgerEntryData::ContractData(data) if data.contract == address => match data.val {
                ScVal::ContractInstance(instance) => Some(instance),
                _ => None,
            },
            _ => None,
        }
    }).expect("contract instance in host ledger")
}

fn tag(env: &Env, factory: &Address) -> BytesN<32> {
    let factory: ScAddress = factory.into();
    env.to_ledger_snapshot().ledger_entries.into_iter().find_map(|(_, (entry, _))| {
        match entry.data {
            LedgerEntryData::ContractData(data) if data.contract == factory && matches!(
                &data.key, ScVal::ExecutableTag(tag) if tag.0.as_slice() == b"seasonal-badges"
            ) => {
                assert_eq!(data.durability, xdr::ContractDataDurability::Persistent);
                let ScVal::Bytes(hash) = data.val else { panic!("tag does not contain a Wasm hash") };
                Some(BytesN::from_array(env, &hash.0.as_slice().try_into().unwrap()))
            }
            _ => None,
        }
    }).expect("real protocol executable tag")
}

fn award(env: &Env, address: &Address, creator: &Address, player: &Address, badge: &Symbol) {
    authorize(env, &[creator], address, "award", (player, badge));
    BadgeClient::new(env, address).award(player, badge);
}

fn assert_award_stopped(env: &Env, address: &Address, creator: &Address, player: &Address, badge: &Symbol) {
    authorize(env, &[creator], address, "award", (player, badge));
    let client = BadgeClient::new(env, address);
    assert_eq!(client.try_award(player, badge), Err(Ok(FleetError::Stopped)));
    assert!(!client.owns(player, badge));
}

fn equip(env: &Env, address: &Address, player: &Address, badge: &Symbol) {
    authorize(env, &[player], address, "equip", (player, badge));
    let issuer = BadgeClient::new(env, address);
    issuer.equip(player, badge);
    assert_eq!(issuer.equipped(player), Some(badge.clone()));
}

#[test]
fn issuer_only_awards_its_own_nontransferable_inventory() {
    let env = host();
    let creator = Address::generate(&env);
    let player = Address::generate(&env);
    let other = Address::generate(&env);
    let issuer = BadgeIssuer { project: bytes(&env, 1), creator: creator.clone() };
    let classic = if std::env::var_os("BAGLE_BADGE_V1_TEST_WASM").is_some() {
        env.register(artifact("BAGLE_BADGE_V1_TEST_WASM").as_slice(), (issuer.clone(), None::<Address>))
    } else {
        env.register(ClassicBadge, (issuer.clone(), None::<Address>))
    };
    let foil = if std::env::var_os("BAGLE_BADGE_V2_TEST_WASM").is_some() {
        env.register(artifact("BAGLE_BADGE_V2_TEST_WASM").as_slice(), (issuer, None::<Address>))
    } else {
        env.register(FoilBadge, (issuer, None::<Address>))
    };
    let crest = symbol_short!("crest");
    for (address, finish) in [(classic, symbol_short!("classic")), (foil, symbol_short!("foil"))] {
        let client = BadgeClient::new(&env, &address);
        assert_eq!(client.presentation().finish, finish);
        authorize(&env, &[&other], &address, "award", (&player, &crest));
        assert!(client.try_award(&player, &crest).is_err());
        assert!(!client.owns(&player, &crest));
        award(&env, &address, &creator, &player, &crest);
        authorize(&env, &[&creator], &address, "award", (&player, &crest));
        assert_eq!(client.try_award(&player, &crest), Err(Ok(FleetError::AlreadyAwarded)));
        authorize(&env, &[&other], &address, "equip", (&other, &crest));
        assert_eq!(client.try_equip(&other, &crest), Err(Ok(FleetError::NotOwned)));
        authorize(&env, &[&creator], &address, "equip", (&player, &crest));
        assert!(client.try_equip(&player, &crest).is_err());
        equip(&env, &address, &player, &crest);
    }
}

fn artifact(name: &str) -> std::vec::Vec<u8> {
    let path = std::env::var_os(name).unwrap_or_else(|| panic!("set {name} to its CLI-built .wasm"));
    std::fs::read(&path).unwrap_or_else(|error| panic!("read {path:?}: {error}"))
}

fn room_checkpoint(phase: &str) {
    use std::io::Write as _;

    if std::env::var_os("BAGLE_FLEET_ROOM_CHECKPOINTS").is_none() {
        return;
    }
    println!("fleet-room: {phase}");
    std::io::stdout().flush().unwrap();
    let mut response = std::string::String::new();
    std::io::stdin().read_line(&mut response).unwrap();
    assert_eq!(response.trim_end(), "continue");
}

#[test]
#[ignore = "requires CLI-built badge and verdict Wasms; see platform/fleet/README.md"]
fn one_tag_switch_and_rollback_preserve_inventory_and_controls() {
    let env = host();
    let control = controls::ActiveVerdict::seal(&env);
    let v1 = env.deployer().upload_contract_wasm(artifact("BAGLE_BADGE_V1_TEST_WASM").as_slice());
    let v2 = env.deployer().upload_contract_wasm(artifact("BAGLE_BADGE_V2_TEST_WASM").as_slice());
    assert_ne!(v1, v2);
    let roles = FleetRoles { issuer: Address::generate(&env), operator: Address::generate(&env), reviewer: Address::generate(&env) };
    let (issuer, operator, reviewer) = (&roles.issuer, &roles.operator, &roles.reviewer);
    let factory_wasm = std::env::var_os("BAGLE_FLEET_TEST_WASM").is_some();
    let factory = if factory_wasm {
        let wasm = artifact("BAGLE_FLEET_TEST_WASM");
        env.register(wasm.as_slice(), (roles.clone(), v1.clone()))
    } else {
        env.register(BadgeFactory, (roles.clone(), v1.clone()))
    };
    let client = BadgeFactoryClient::new(&env, &factory);
    let cre_a = Address::generate(&env);
    let cre_b = Address::generate(&env);
    let player = Address::generate(&env);
    let (proj_a, proj_b) = (bytes(&env, 1), bytes(&env, 2));
    for (project, creator) in [(&proj_a, &cre_a), (&proj_b, &cre_b)] {
        authorize(&env, &[issuer], &factory, "register_project", (project, creator));
        client.register_project(project, creator);
    }
    let salt = bytes(&env, 42);
    authorize(&env, &[&cre_a], &factory, "create_enrolled", (&proj_b, &salt, 0_u32));
    assert!(client.try_create_enrolled(&proj_b, &salt, &0).is_err());
    authorize(&env, &[&cre_a], &factory, "create_enrolled", (&proj_a, &salt, 0_u32));
    let a = client.create_enrolled(&proj_a, &salt, &0);
    authorize(&env, &[&cre_b], &factory, "create_enrolled", (&proj_b, &salt, 0_u32));
    let b = client.create_enrolled(&proj_b, &salt, &0);
    assert_ne!(a, b, "same salt across projects must not collide");
    authorize(&env, &[&cre_a], &factory, "create_enrolled", (&proj_a, &salt, 0_u32));
    assert!(client.try_create_enrolled(&proj_a, &salt, &0).is_err());
    let pinned_salt = bytes(&env, 43);
    authorize(&env, &[&cre_a], &factory, "create_pinned", (&proj_a, &pinned_salt));
    let pinned = client.create_pinned(&proj_a, &pinned_salt);
    let reference = ContractExecutable::ExternalRef(xdr::ContractExecutableExternalRef {
        executable_owner: (&factory).into(), tag: xdr::ScString(b"seasonal-badges".to_vec().try_into().unwrap()),
    });
    let direct = ContractExecutable::Wasm(Hash(v1.to_array()));
    let classic = symbol_short!("classic");
    let foil = symbol_short!("foil");
    let old_badge = symbol_short!("spring");
    let new_badge = symbol_short!("summer");
    let stopped_badge = symbol_short!("stopped");
    let show = |address: &Address, version: u32, finish: &Symbol, raw: &ContractExecutable, hash: &BytesN<32>| {
        let badge = BadgeClient::new(&env, address).presentation();
        assert_eq!((badge.version, &badge.finish), (version, finish));
        assert_eq!(&instance(&env, address).executable, raw);
        assert_eq!(address.executable(), Some(Executable::Wasm(hash.clone())));
    };
    for (address, creator, project) in [(&a, &cre_a, &proj_a), (&b, &cre_b, &proj_b), (&pinned, &cre_a, &proj_a)] {
        let raw = if address == &pinned { &direct } else { &reference };
        show(address, 1, &classic, raw, &v1);
        assert_eq!(BadgeClient::new(&env, address).issuer(), BadgeIssuer { project: project.clone(), creator: creator.clone() });
        award(&env, address, creator, &player, &old_badge);
        equip(&env, address, &player, &old_badge);
    }
    assert_eq!(tag(&env, &factory), v1);
    assert_eq!(client.active().epoch, 0);
    room_checkpoint("before");

    let candidate = Release { hash: v2.clone(), version: 2 };
    authorize(&env, &[issuer], &factory, "propose", (0_u32, &candidate, 101_u32));
    let expired = client.propose(&0, &candidate, &101);
    env.ledger().set_sequence_number(101);
    authorize(&env, &[operator], &factory, "rehearse_forward", (expired,));
    assert_eq!(client.try_rehearse_forward(&expired), Err(Ok(FleetError::Expired)));
    assert_eq!(tag(&env, &factory), v1);
    authorize(&env, &[issuer], &factory, "cancel", (expired,));
    client.cancel(&expired);

    authorize(&env, &[issuer], &factory, "propose", (0_u32, &candidate, 110_u32));
    let id = client.propose(&0, &candidate, &110);
    authorize(&env, &[operator], &factory, "activate", (id, &v2));
    assert_eq!(client.try_activate(&id, &v2), Err(Ok(FleetError::WrongPhase)));
    authorize(&env, &[&cre_a], &factory, "set_project_open", (&proj_a, false));
    client.set_project_open(&proj_a, &false);
    assert_award_stopped(&env, &a, &cre_a, &player, &stopped_badge);
    assert_award_stopped(&env, &pinned, &cre_a, &player, &stopped_badge);
    let independent = symbol_short!("other");
    award(&env, &b, &cre_b, &player, &independent);
    authorize(&env, &[operator], &factory, "rehearse_forward", (id,));
    client.rehearse_forward(&id);
    authorize(&env, &[operator], &factory, "rehearse_backward", (id,));
    client.rehearse_backward(&id);
    authorize(&env, &[issuer], &factory, "review", (id, &v2));
    assert!(client.try_review(&id, &v2).is_err());
    authorize(&env, &[reviewer], &factory, "review", (id, &v1));
    assert_eq!(client.try_review(&id, &v1), Err(Ok(FleetError::InvalidRelease)));
    authorize(&env, &[reviewer], &factory, "review", (id, &v2));
    client.review(&id, &v2);
    for _ in 0..2 {
        authorize(&env, &[&cre_b], &factory, "set_project_open", (&proj_b, false));
        client.set_project_open(&proj_b, &false);
    }
    authorize(&env, &[&cre_a], &factory, "set_project_open", (&proj_a, true));
    client.set_project_open(&proj_a, &true);
    authorize(&env, &[operator], &factory, "activate", (id, &v2));
    assert_eq!(client.try_activate(&id, &v2), Err(Ok(FleetError::Stopped)));
    assert_eq!(tag(&env, &factory), v1);
    show(&b, 1, &classic, &reference, &v1);
    authorize(&env, &[&cre_b], &factory, "set_project_open", (&proj_b, true));
    client.set_project_open(&proj_b, &true);

    // The release is eligible; only the wrong principal should prevent it.
    assert_eq!(client.pending().unwrap().phase, ReleasePhase::Reviewed);
    let mut audit = audit::Capture::start(&env, &factory, &player, &control, &v1, &v2, factory_wasm);
    if let Some(audit) = &mut audit {
        audit.snapshot("before", &a, &b, &pinned, None);
    }
    authorize(&env, &[&cre_a], &factory, "activate", (id, &v2));
    assert!(client.try_activate(&id, &v2).is_err());
    assert_eq!(tag(&env, &factory), v1);
    assert_eq!(client.active().epoch, 0);
    for address in [&a, &b, &pinned] {
        show(address, 1, &classic, if address == &pinned { &direct } else { &reference }, &v1);
        assert_eq!(BadgeClient::new(&env, address).equipped(&player), Some(old_badge.clone()));
    }
    control.assert_unchanged(&env);
    if let Some(audit) = &mut audit {
        audit.denied(&cre_a, &v2);
        audit.snapshot("unauthorized", &a, &b, &pinned, None);
    }

    authorize(&env, &[operator], &factory, "set_stopped", (operator, true));
    client.set_stopped(operator, &true);
    for (address, creator) in [(&a, &cre_a), (&b, &cre_b), (&pinned, &cre_a)] {
        assert_award_stopped(&env, address, creator, &player, &stopped_badge);
        equip(&env, address, &player, &old_badge);
    }
    let late_salt = bytes(&env, 44);
    authorize(&env, &[&cre_b], &factory, "create_enrolled", (&proj_b, &late_salt, 0_u32));
    assert_eq!(client.try_create_enrolled(&proj_b, &late_salt, &0), Err(Ok(FleetError::Stopped)));
    authorize(&env, &[operator], &factory, "activate", (id, &v2));
    assert_eq!(client.try_activate(&id, &v2), Err(Ok(FleetError::Stopped)));
    authorize(&env, &[operator], &factory, "set_stopped", (operator, false));
    assert_eq!(client.try_set_stopped(operator, &false), Err(Ok(FleetError::InvalidRoles)));
    authorize(&env, &[operator], &factory, "set_stopped", (issuer, false));
    assert!(client.try_set_stopped(issuer, &false).is_err());
    assert_award_stopped(&env, &pinned, &cre_a, &player, &stopped_badge);
    authorize(&env, &[issuer], &factory, "set_stopped", (issuer, false));
    client.set_stopped(issuer, &false);

    authorize(&env, &[operator], &factory, "activate", (id, &v2));
    client.activate(&id, &v2);
    assert_eq!(tag(&env, &factory), v2);
    assert_eq!(client.active().release, candidate);
    assert_eq!(client.active().epoch, 1);
    authorize(&env, &[&cre_b], &factory, "create_enrolled", (&proj_b, &late_salt, 0_u32));
    assert_eq!(client.try_create_enrolled(&proj_b, &late_salt, &0), Err(Ok(FleetError::InvalidRelease)));
    authorize(&env, &[&cre_b], &factory, "set_project_open", (&proj_b, false));
    client.set_project_open(&proj_b, &false);
    authorize(&env, &[&cre_b], &factory, "create_enrolled", (&proj_b, &late_salt, 1_u32));
    assert_eq!(client.try_create_enrolled(&proj_b, &late_salt, &1), Err(Ok(FleetError::Stopped)));
    authorize(&env, &[&cre_b], &factory, "set_project_open", (&proj_b, true));
    client.set_project_open(&proj_b, &true);
    authorize(&env, &[&cre_b], &factory, "create_enrolled", (&proj_b, &late_salt, 1_u32));
    let late = client.create_enrolled(&proj_b, &late_salt, &1);
    if let Some(audit) = &mut audit {
        audit.enrolled(&late);
    }
    for (address, creator) in [(&a, &cre_a), (&b, &cre_b), (&late, &cre_b)] {
        show(address, 2, &foil, &reference, &v2);
        assert_eq!(BadgeClient::new(&env, address).owns(&player, &old_badge), address != &late);
        award(&env, address, creator, &player, &new_badge);
        equip(&env, address, &player, &new_badge);
    }
    show(&pinned, 1, &classic, &direct, &v1);
    assert!(!BadgeClient::new(&env, &pinned).owns(&player, &new_badge));
    control.assert_unchanged(&env);
    if let Some(audit) = &mut audit {
        audit.snapshot("updated", &a, &b, &pinned, Some(&late));
    }
    room_checkpoint("updated");

    // A real badge executable that misrepresents the next release cannot complete rehearsal.
    let incompatible = Release { hash: v1.clone(), version: 3 };
    authorize(&env, &[issuer], &factory, "propose", (1_u32, &incompatible, 110_u32));
    let bad_id = client.propose(&1, &incompatible, &110);
    authorize(&env, &[operator], &factory, "rehearse_forward", (bad_id,));
    assert_eq!(client.try_rehearse_forward(&bad_id), Err(Ok(FleetError::Incompatible)));
    assert_eq!(client.pending().unwrap().phase, ReleasePhase::Forward);
    assert_eq!(tag(&env, &factory), v2);
    authorize(&env, &[issuer], &factory, "cancel", (bad_id,));
    client.cancel(&bad_id);

    authorize(&env, &[issuer], &factory, "set_stopped", (issuer, true));
    client.set_stopped(issuer, &true);
    assert_award_stopped(&env, &late, &cre_b, &player, &stopped_badge);
    assert_award_stopped(&env, &pinned, &cre_a, &player, &stopped_badge);
    authorize(&env, &[operator], &factory, "rollback", (id, &v2));
    assert!(client.try_rollback(&id, &v2).is_err());
    assert_eq!(tag(&env, &factory), v2);
    authorize(&env, &[issuer, operator], &factory, "rollback", (id, &v2));
    client.rollback(&id, &v2);
    if let Some(audit) = &mut audit {
        // Re-equipping below could otherwise hide a selection lost during rollback.
        audit.snapshot("rolledBack", &a, &b, &pinned, Some(&late));
    }
    assert_eq!(tag(&env, &factory), v1);
    assert_eq!(client.active().epoch, 2);
    authorize(&env, &[issuer, operator], &factory, "rollback", (id, &v2));
    assert_eq!(client.try_rollback(&id, &v2), Err(Ok(FleetError::UnknownRelease)));
    for (role, address) in [("a", &a), ("b", &b), ("late", &late)] {
        show(address, 1, &classic, &reference, &v1);
        if address != &late {
            equip(&env, address, &player, &old_badge);
            if let Some(audit) = &mut audit {
                audit.prior_equip(role, address);
            }
        }
        equip(&env, address, &player, &new_badge);
    }
    show(&pinned, 1, &classic, &direct, &v1);
    assert_eq!(BadgeClient::new(&env, &pinned).equipped(&player), Some(old_badge));
    assert!(!BadgeClient::new(&env, &pinned).owns(&player, &new_badge));
    control.assert_unchanged(&env);
    room_checkpoint("rolled-back");
    control.certify(&env);
    if let Some(audit) = audit {
        audit.finish();
    }
}
