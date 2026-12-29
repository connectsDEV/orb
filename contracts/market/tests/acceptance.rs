#[path = "../fixtures/offline.rs"]
mod offline;

use bagle_capacity_market::*;
use offline::Fixture;
use soroban_sdk::{testutils::{Address as _, Ledger}, Address, IntoVal, Vec};

#[test]
fn independent_bids_compete_for_last_inventory_and_reconcile_without_prices() {
    if let Some(path) = std::env::var_os("BAGLE_MARKET_CAPTURE") {
        offline::write_capture(std::path::Path::new(&path));
    } else {
        offline::exercise();
    }
}

#[test]
fn pricing_and_comparison_fail_closed_in_native_or_wasm() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    f.work(44, 0, false);
    f.work(55, 1, true);
    f.at(102);
    f.feed(0, 9_800, 102);
    f.feed(1, 10_100, 102);
    assert_eq!(c.try_quote(&44, &1, &50, &133), Err(Ok(Denial::Oracle)));
    assert_eq!(c.try_quote(&55, &1, &50, &133), Err(Ok(Denial::Bundle)));
    let third = f.policy.oracles.get_unchecked(2);
    let future = Price { value: 10_000, at: 103 };
    f.auth(&third, "publish_price", (&third, &future).into_val(&f.env));
    assert_eq!(c.try_publish_price(&third, &future), Err(Ok(Denial::Oracle)));
    f.auth(&f.direct, "publish_price", (&third, &Price { value: 10_000, at: 102 }).into_val(&f.env));
    assert!(c.try_publish_price(&third, &Price { value: 10_000, at: 102 }).is_err());
    f.feed(2, 20_000, 102);
    assert_eq!(c.try_quote(&44, &1, &50, &133), Err(Ok(Denial::Oracle)));
    f.at(103);
    f.feed(2, 10_000, 103);
    let replay = Price { value: 10_300, at: 103 };
    f.auth(&third, "publish_price", (&third, &replay).into_val(&f.env));
    assert_eq!(c.try_publish_price(&third, &replay), Err(Ok(Denial::Oracle)));
    assert_eq!(c.try_quote(&44, &1, &38, &133), Err(Ok(Denial::Limit)));
    assert_eq!(c.try_quote(&44, &88, &50, &133), Err(Ok(Denial::Missing)));
    let terms = Direct { provider: f.direct.clone(), service: Service { rate: 5, ..f.policy.service.clone() }, units: 6, price: 50, expires: 133 };
    f.auth(&f.direct, "direct", (2u64, &terms).into_val(&f.env));
    assert_eq!(c.try_direct(&2, &terms), Err(Ok(Denial::Terms)));
    let terms = Direct { service: f.policy.service.clone(), units: 5, ..terms };
    f.auth(&f.direct, "direct", (2u64, &terms).into_val(&f.env));
    c.direct(&2, &terms);
    assert_eq!(c.try_quote(&44, &2, &50, &133), Err(Ok(Denial::Terms)));
    let quote = c.quote(&44, &1, &48, &133);
    let changed = Quote { units: 6, ..quote.clone() };
    f.auth(&f.buyers[0], "bid", (44u64, &changed, 48u64, 133u64).into_val(&f.env));
    assert_eq!(c.try_bid(&44, &changed, &48, &133), Err(Ok(Denial::Terms)));
    f.auth(&f.buyers[1], "bid", (44u64, &quote, 48u64, 133u64).into_val(&f.env));
    assert!(c.try_bid(&44, &quote, &48, &133).is_err());
    f.bid(44, 0, 48, 133);
    f.at(111);
    f.auth(&f.policy.operator, "clear", ().into_val(&f.env));
    assert_eq!(c.try_clear(), Err(Ok(Denial::Oracle)));
    assert_eq!(c.order(&44).status, Status::Pending);
    assert_eq!(c.exposure().held, 0);
    f.feeds(111);
    assert_eq!(f.clear().get(0), Some(44));
    f.auth(&f.policy.operator, "clear", ().into_val(&f.env));
    assert_eq!(c.try_clear(), Err(Ok(Denial::Duplicate)));
    f.at(133);
    f.auth(&f.policy.operator, "dispatch", (44u64,).into_val(&f.env));
    assert_eq!(c.try_dispatch(&44), Err(Ok(Denial::Timing)));
    let x = c.expire(&44);
    assert_eq!(x.status, Status::Expired);
    assert_eq!(x.receipt().unwrap().returned, 156);
    assert_eq!(c.inventory(&10).available, 4);
}

#[test]
fn rights_are_canonical_missing_supply_holds_and_bundle_cannot_be_relabeled() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    let alias = Address::generate(&f.env);
    let entry = Participant { role: Role::Seller, origin: f.bytes(41), cap: 0 };
    f.auth(&f.policy.owner, "enroll", (&alias, &entry).into_val(&f.env));
    assert_eq!(c.try_enroll(&alias, &entry), Err(Ok(Denial::Duplicate)));
    f.enroll(&alias, Role::Seller, 65, 0);
    for (seller, rights) in [(&alias, f.bytes(71)), (&f.sellers[0], f.bytes(73))] {
        f.auth(&f.policy.owner, "register_inventory", (30u64, seller, &rights, 8u32).into_val(&f.env));
        assert_eq!(c.try_register_inventory(&30, seller, &rights, &8), Err(Ok(Denial::Duplicate)));
    }
    f.work(55, 0, true);
    assert_eq!(c.registered_work(&55).bundled_in, Some(f.bytes(95)));
    let work = Work { buyer: f.buyers[1].clone(), units: 6, bundled_in: None, intent: f.bytes(55) };
    f.auth(&f.policy.owner, "register_work", (56u64, &work).into_val(&f.env));
    assert_eq!(c.try_register_work(&56, &work), Err(Ok(Denial::Duplicate)));
    f.work(44, 0, false);
    f.at(102);
    f.feeds(102);
    f.bid(44, 0, 46, 133);
    assert_eq!(c.try_quote(&55, &1, &46, &133), Err(Ok(Denial::Bundle)));
    f.auth(&f.sellers[1], "stop", (&f.sellers[1],).into_val(&f.env));
    c.stop(&f.sellers[1]);
    assert_eq!(c.try_quote(&44, &1, &46, &133), Err(Ok(Denial::Supply)));
    f.at(110);
    assert!(f.clear().is_empty());
    assert_eq!(c.order(&44).status, Status::Unfilled);
    assert_eq!(c.exposure().held, 0);
    assert_eq!(c.inventory(&10).available, 4);
}

#[test]
fn intervening_stop_and_buyer_cancellation_return_only_undispatched_units() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    f.work(44, 0, false);
    f.work(22, 1, false);
    f.at(102);
    f.feeds(102);
    f.bid(44, 0, 46, 133);
    f.bid(22, 1, 45, 133);
    f.at(110);
    assert_eq!(f.clear().len(), 2);
    f.auth(&f.buyers[0], "cancel", (22u64,).into_val(&f.env));
    assert!(c.try_cancel(&22).is_err());
    f.auth(&f.buyers[1], "cancel", (22u64,).into_val(&f.env));
    let cancelled = c.cancel(&22);
    assert_eq!(cancelled.status, Status::Cancelled);
    let cancelled = cancelled.receipt().unwrap();
    assert_eq!((cancelled.released, cancelled.returned), (6, 246));
    assert_eq!(cancelled.completion, Completion::Released);
    f.at(119);
    f.auth(&f.policy.operator, "dispatch", (44u64,).into_val(&f.env));
    assert_eq!(c.try_dispatch(&44), Err(Ok(Denial::Timing)));
    f.auth(&f.policy.meter, "stop", (&f.policy.meter,).into_val(&f.env));
    assert_eq!(c.try_stop(&f.policy.meter), Err(Ok(Denial::Role)));
    f.auth(&f.policy.owner, "stop", (&f.policy.owner,).into_val(&f.env));
    c.stop(&f.policy.owner);
    f.at(120);
    f.auth(&f.policy.operator, "dispatch", (44u64,).into_val(&f.env));
    assert_eq!(c.try_dispatch(&44), Err(Ok(Denial::Stop)));
    assert_eq!(c.expire(&44).receipt().unwrap().returned, 156);
    assert_eq!(c.order(&44).dispatched, None);
    assert_eq!(c.inventory(&10).available, 4);
    assert_eq!(c.inventory(&20).available, 6);
    assert_eq!(c.exposure(), Account { held: 0, paid: 0, earned: 0 });
}

#[test]
fn service_evidence_is_independent_exact_and_single_use_in_recovery() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    f.work(44, 0, false);
    f.work(22, 1, false);
    f.at(102);
    f.feeds(102);
    f.bid(44, 0, 46, 133);
    f.bid(22, 1, 45, 133);
    f.at(110);
    f.clear();
    f.at(120);
    f.dispatch(44);
    f.dispatch(22);
    f.auth(&f.policy.operator, "dispatch", (44u64,).into_val(&f.env));
    assert_eq!(c.try_dispatch(&44), Err(Ok(Denial::Phase)));
    f.at(122);
    let one = f.sample(81, 121, 3);
    for bad in [Sample { model: f.bytes(99), ..one.clone() }, Sample { region: f.bytes(97), ..one.clone() },
        Sample { at: 119, ..one.clone() }, Sample { at: 140, ..one.clone() }, Sample { at: 122, ..one.clone() },
        Sample { units: 5, ..one.clone() }]
    {
        let log = Vec::from_array(&f.env, [bad]);
        f.auth(&f.sellers[0], "report", (44u64, &log).into_val(&f.env));
        assert_eq!(c.try_report(&44, &log), Err(Ok(Denial::Evidence)));
    }
    let measured = Vec::from_array(&f.env, [one.clone()]);
    let confirmation = f.bytes(91);
    let interrupted = Outcome::Interrupted;
    let unavailable = Outcome::Unavailable;
    let empty = Vec::<Sample>::new(&f.env);
    f.auth(&f.policy.meter, "reconcile", (44u64, &confirmation, &unavailable, &empty).into_val(&f.env));
    assert_eq!(c.try_reconcile(&44, &confirmation, &unavailable, &empty), Err(Ok(Denial::Evidence)));
    f.auth(&f.buyers[0], "cancel", (44u64,).into_val(&f.env));
    let cancelled = c.cancel(&44);
    assert_eq!(cancelled.status, Status::Unknown);
    assert!(cancelled.receipt().is_none());
    assert_eq!(c.exposure().held, 402);
    assert_eq!(c.try_expire(&44), Err(Ok(Denial::Phase)));
    let late = Vec::from_array(&f.env, [f.sample(82, 122, 1)]);
    f.at(125);
    f.auth(&f.sellers[0], "report", (44u64, &late).into_val(&f.env));
    assert_eq!(c.try_report(&44, &late), Err(Ok(Denial::Evidence)));
    assert_eq!(f.report(44, 0, &measured), 3);
    f.auth(&f.sellers[1], "report", (22u64, &measured).into_val(&f.env));
    assert_eq!(c.try_report(&22, &measured), Err(Ok(Denial::Timing)));
    f.auth(&f.sellers[0], "reconcile", (44u64, &confirmation, &interrupted, &measured).into_val(&f.env));
    assert!(c.try_reconcile(&44, &confirmation, &interrupted, &measured).is_err());
    let mismatch = Vec::from_array(&f.env, [Sample { units: 2, ..one }]);
    f.auth(&f.policy.meter, "reconcile", (44u64, &confirmation, &interrupted, &mismatch).into_val(&f.env));
    assert_eq!(c.try_reconcile(&44, &confirmation, &interrupted, &mismatch), Err(Ok(Denial::Evidence)));
    let receipt = f.settle(44, 91, Outcome::Interrupted, &measured);
    assert_eq!((receipt.measured, receipt.returned, receipt.charged), (3, 39, 117));
    f.auth(&f.policy.meter, "reconcile", (44u64, &confirmation, &interrupted, &measured).into_val(&f.env));
    assert_eq!(c.try_reconcile(&44, &confirmation, &interrupted, &measured), Err(Ok(Denial::Phase)));
    f.at(140);
    f.auth(&f.sellers[1], "report", (22u64, &measured).into_val(&f.env));
    assert_eq!(c.try_report(&22, &measured), Err(Ok(Denial::Duplicate)));
    f.auth(&f.policy.meter, "reconcile", (22u64, &confirmation, &unavailable, &empty).into_val(&f.env));
    assert_eq!(c.try_reconcile(&22, &confirmation, &unavailable, &empty), Err(Ok(Denial::Duplicate)));
    assert_eq!(c.exposure().held, 246);
    assert_eq!(f.settle(22, 92, Outcome::Unavailable, &empty).returned, 246);
}

#[test]
fn ledger_expiry_and_quote_movement_preserve_caps_and_original_units() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    for (i, id) in [44, 22, 33].into_iter().enumerate() { f.work(id, i, false); }
    f.at(102);
    f.feeds(102);
    f.bid(44, 0, 40, 133);
    f.bid(22, 1, 42, 133);
    f.bid(33, 2, 43, 133);
    f.at(110);
    for i in 0..3 { f.feed(i, 10_500, 110); }
    assert_eq!(f.clear().iter().collect::<std::vec::Vec<_>>(), [33]);
    assert_eq!(c.order(&44).status, Status::Unfilled);
    assert_eq!(c.order(&22).status, Status::Unfilled);
    assert_eq!(c.order(&33).allocation().unwrap().unit_price, 41);
    f.at(120);
    f.env.ledger().set_sequence_number(f.policy.ends_ledger);
    f.auth(&f.policy.operator, "dispatch", (33u64,).into_val(&f.env));
    assert_eq!(c.try_dispatch(&33), Err(Ok(Denial::Timing)));
    let x = c.expire(&33);
    assert_eq!(x.receipt().unwrap().returned, 164);
    assert_eq!(c.account(&f.buyers[2]).held, 0);
}

#[test]
fn aggregate_ceiling_blocks_independent_buyer_and_full_metering_charges_only_winner() {
    let f = Fixture::with_cap(165);
    let c = f.client();
    f.setup_supply();
    f.work(44, 0, false);
    f.work(22, 1, false);
    f.at(102);
    f.feeds(102);
    f.bid(22, 1, 45, 133);
    f.bid(44, 0, 46, 133);
    f.at(110);
    assert_eq!(f.clear().iter().collect::<std::vec::Vec<_>>(), [44]);
    assert_eq!(c.order(&22).status, Status::Unfilled);
    assert_eq!(c.inventory(&20).available, 6);
    assert_eq!(c.exposure().held, 156);
    f.at(120);
    f.dispatch(44);
    f.at(124);
    let repeated = Vec::from_array(&f.env, [f.sample(81, 121, 2), f.sample(81, 122, 2)]);
    f.auth(&f.sellers[0], "report", (44u64, &repeated).into_val(&f.env));
    assert_eq!(c.try_report(&44, &repeated), Err(Ok(Denial::Duplicate)));
    let log = Vec::from_array(&f.env, [f.sample(81, 121, 4)]);
    assert_eq!(f.report(44, 0, &log), 4);
    let receipt = f.settle(44, 93, Outcome::Delivered, &log);
    assert_eq!((receipt.measured, receipt.charged, receipt.returned, receipt.direct_cost), (4, 156, 0, 200));
    assert_eq!(c.account(&f.sellers[0]).earned, 156);
    assert_eq!(c.exposure(), Account { held: 0, paid: 156, earned: 156 });
}

#[test]
fn independent_market_grants_share_project_exposure_and_only_one_can_dispatch_the_obligation() {
    let first = Fixture::with_cap(300);
    let second = first.peer();
    first.setup_supply();
    let c = second.client();
    let rights = first.bytes(71);
    second.auth(&second.policy.owner, "register_inventory", (10u64, &second.sellers[0], &rights, 4u32).into_val(&second.env));
    assert_eq!(c.try_register_inventory(&10, &second.sellers[0], &rights, &4), Err(Ok(Denial::Duplicate)));
    second.setup_supply_from(73);

    first.work(44, 0, false);
    let changed = Work { buyer: second.buyers[0].clone(), units: 6, bundled_in: Some(second.bytes(95)), intent: second.bytes(77) };
    first.work(77, 0, false);
    second.auth(&second.policy.owner, "register_work", (77u64, &changed).into_val(&second.env));
    assert_eq!(c.try_register_work(&77, &changed), Err(Ok(Denial::Terms)));
    second.work_intent(45, 0, false, 44);

    first.at(102);
    first.feeds(102);
    second.feeds(102);
    first.bid(44, 0, 46, 133);
    second.bid(45, 0, 46, 133);
    first.at(110);
    first.clear();
    second.clear();
    assert_eq!(c.order(&45).allocation().unwrap().units, 3);
    assert_eq!(first.journal().project_exposure().held, 273);
    first.at(120);

    // Registry enrollment is not a bearer credential. Only the calling market may claim for itself.
    let registry = project_journal(&first.env);
    let intent = first.bytes(44);
    first.env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &first.policy.operator,
        invoke: &soroban_sdk::testutils::MockAuthInvoke { contract: &registry, fn_name: "project_claim",
            args: (&first.address, &intent, 44u64).into_val(&first.env), sub_invokes: &[] },
    }]);
    assert!(first.journal().try_project_claim(&first.address, &intent, &44).is_err());
    assert_eq!(first.journal().dispatch_claim(&intent), ClaimStatus::Unclaimed);
    first.dispatch(44);
    first.at(121);
    first.auth(&first.policy.operator, "interrupt", (44u64,).into_val(&first.env));
    first.client().interrupt(&44);
    second.auth(&second.policy.operator, "dispatch", (45u64,).into_val(&second.env));
    assert_eq!(c.try_dispatch(&45), Err(Ok(Denial::Duplicate)));
    assert_eq!(c.order(&45).status, Status::Reserved);
    assert_eq!(c.order(&45).dispatched, None);
    assert_eq!(first.journal().project_exposure().held, 273);

    second.auth(&second.buyers[0], "cancel", (45u64,).into_val(&second.env));
    assert_eq!(c.cancel(&45).receipt().unwrap().returned, 117);
    assert_eq!(first.journal().project_exposure().held, 156);
    assert_eq!(first.settle(44, 91, Outcome::Unavailable, &Vec::new(&first.env)).returned, 156);
    assert_eq!(first.journal().project_exposure().held, 0);
    assert_eq!(first.journal().dispatch_claim(&first.bytes(44)),
        ClaimStatus::Dispatched(DispatchClaim { market: first.address.clone(), order: 44 }));
}

#[test]
fn partial_supplier_report_waits_for_cutoff_then_reconciles_all_independent_rows() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    f.work(44, 0, false);
    f.at(102);
    f.feeds(102);
    f.bid(44, 0, 46, 133);
    f.at(110);
    f.clear();
    f.at(120);
    f.dispatch(44);

    f.at(122);
    let premature = Vec::from_array(&f.env, [f.sample(81, 121, 1)]);
    f.auth(&f.sellers[0], "report", (44u64, &premature).into_val(&f.env));
    assert_eq!(c.try_report(&44, &premature), Err(Ok(Denial::Timing)));
    assert_eq!(c.exposure().held, 156);

    f.at(124);
    f.auth(&f.policy.operator, "interrupt", (44u64,).into_val(&f.env));
    c.interrupt(&44);
    let supplier = Vec::from_array(&f.env, [f.sample(81, 121, 1), f.sample(82, 123, 1)]);
    assert_eq!(f.report(44, 0, &supplier), 2);
    let independent = Vec::from_array(&f.env, [f.sample(81, 121, 1), f.sample(82, 123, 1)]);
    let receipt = f.settle(44, 91, Outcome::Interrupted, &independent);
    assert_eq!((receipt.measured, receipt.released, receipt.charged, receipt.returned), (2, 2, 78, 78));
    assert_eq!(f.journal().project_exposure(), Account { held: 0, paid: 78, earned: 78 });
}

#[test]
fn journal_stop_cuts_off_inflight_service_but_allows_pre_stop_recovery() {
    let f = Fixture::new();
    let c = f.client();
    f.setup_supply();
    f.work(44, 0, false);
    f.work(22, 1, false);
    f.at(102);
    f.feeds(102);
    f.bid(44, 0, 46, 133);
    f.bid(22, 1, 45, 133);
    f.at(110);
    f.clear();
    f.at(120);
    f.dispatch(44);

    f.at(122);
    f.stop_project();
    f.auth(&f.policy.operator, "dispatch", (22u64,).into_val(&f.env));
    assert_eq!(c.try_dispatch(&22), Err(Ok(Denial::Stop)));
    assert_eq!(c.expire(&22).receipt().unwrap().returned, 246);

    f.at(124);
    let late = Vec::from_array(&f.env, [f.sample(81, 123, 4)]);
    f.auth(&f.sellers[0], "report", (44u64, &late).into_val(&f.env));
    assert_eq!(c.try_report(&44, &late), Err(Ok(Denial::Evidence)));
    f.auth(&f.policy.meter, "reconcile", (44u64, f.bytes(91), Outcome::Delivered, &late).into_val(&f.env));
    assert_eq!(c.try_reconcile(&44, &f.bytes(91), &Outcome::Delivered, &late), Err(Ok(Denial::Evidence)));
    assert_eq!(f.journal().project_exposure(), Account { held: 156, paid: 0, earned: 0 });

    let supplier = Vec::from_array(&f.env, [f.sample(81, 121, 2)]);
    assert_eq!(f.report(44, 0, &supplier), 2);
    let expired = c.expire(&44);
    assert_eq!(expired.status, Status::Unknown);
    assert_eq!(expired.interrupted, Some(122));
    let meter = Vec::from_array(&f.env, [f.sample(81, 121, 2)]);
    let receipt = f.settle(44, 91, Outcome::Interrupted, &meter);
    assert_eq!((receipt.measured, receipt.charged, receipt.released, receipt.returned), (2, 78, 2, 78));
    assert_eq!(f.journal().project_exposure(), Account { held: 0, paid: 78, earned: 78 });
}

#[test]
fn each_service_event_and_confirmation_can_be_used_only_once_across_project_markets() {
    let first = Fixture::new();
    let second = first.peer();
    first.setup_supply();
    second.setup_supply_from(73);
    first.work(44, 0, false);
    second.work(45, 0, false);
    first.at(102);
    first.feeds(102);
    second.feeds(102);
    first.bid(44, 0, 46, 133);
    second.bid(45, 0, 46, 133);
    first.at(110);
    first.clear();
    second.clear();
    first.at(120);
    first.dispatch(44);
    second.dispatch(45);

    first.at(124);
    let log = Vec::from_array(&first.env, [first.sample(81, 121, 4)]);
    assert_eq!(first.report(44, 0, &log), 4);
    assert_eq!(first.settle(44, 91, Outcome::Delivered, &log).charged, 156);

    let c = second.client();
    let reused = Vec::from_array(&second.env, [second.sample(82, 120, 1), second.sample(81, 121, 3)]);
    second.auth(&second.sellers[0], "report", (45u64, &reused).into_val(&second.env));
    assert_eq!(c.try_report(&45, &reused), Err(Ok(Denial::Duplicate)));
    assert!(c.service_log(&45).is_none());
    assert_eq!(second.journal().project_exposure(), Account { held: 156, paid: 156, earned: 156 });

    // The earlier unique event in the rejected report must still be available for a legitimate report.
    let distinct = Vec::from_array(&second.env, [second.sample(82, 120, 1), second.sample(83, 121, 3)]);
    assert_eq!(second.report(45, 0, &distinct), 4);
    second.auth(&second.policy.meter, "reconcile", (45u64, second.bytes(91), Outcome::Delivered, &distinct).into_val(&second.env));
    assert_eq!(c.try_reconcile(&45, &second.bytes(91), &Outcome::Delivered, &distinct), Err(Ok(Denial::Duplicate)));
    assert_eq!(c.order(&45).status, Status::Dispatched);
    assert_eq!(second.journal().project_exposure(), Account { held: 156, paid: 156, earned: 156 });
    assert_eq!(second.settle(45, 92, Outcome::Delivered, &distinct).charged, 156);
    assert_eq!(second.journal().project_exposure(), Account { held: 0, paid: 312, earned: 312 });
}
