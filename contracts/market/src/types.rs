use soroban_sdk::{contracterror, contracttype, Address, BytesN, Vec};

pub const PRICE_SCALE: u64 = 10_000;
pub const OFFLINE_NETWORK: [u8; 32] = *b"Bagle capacity local fixture v01";
pub const OFFLINE_SCOPE: [u8; 32] = [21; 32];
pub(crate) const LIMIT: u32 = 12;
// Bounds each fixture transaction independently of its duration or requested quantity.
pub(crate) const MAX_LOG: u32 = 32;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Service {
    pub model: BytesN<32>,
    pub region: BytesN<32>,
    pub from: u64,
    pub until: u64,
    pub rate: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Policy {
    pub scope: BytesN<32>,
    pub network: BytesN<32>,
    pub owner: Address,
    pub operator: Address,
    pub meter: Address,
    pub oracles: Vec<Address>,
    pub service: Service,
    pub opens: u64,
    pub closes: u64,
    pub max_age: u64,
    pub tolerance_bps: u32,
    pub market_cap: u64,
    pub ends_ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Role {
    Buyer,
    Seller,
    Direct,
}

#[contracttype]
#[derive(Clone)]
pub struct Participant {
    pub role: Role,
    // The fixture owner corroborates the canonical organization, independently of its address.
    pub origin: BytesN<32>,
    pub cap: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Account {
    pub held: u64,
    pub paid: u64,
    pub earned: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Inventory {
    pub seller: Address,
    pub rights: BytesN<32>,
    pub units: u32,
    pub available: u32,
    pub held: u32,
    pub used: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Offer {
    pub ask: u64,
    pub expires: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Direct {
    pub provider: Address,
    pub service: Service,
    pub units: u32,
    pub price: u64,
    pub expires: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Work {
    pub buyer: Address,
    pub units: u32,
    pub bundled_in: Option<BytesN<32>>,
    pub intent: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Price {
    pub value: u64,
    pub at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub inventory: u64,
    pub units: u32,
    pub unit_price: u64,
    pub median: u64,
    pub direct: u64,
    pub expires: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Status {
    Pending,
    Unfilled,
    Reserved,
    Dispatched,
    Unknown,
    Cancelled,
    Expired,
    Settled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Outcome {
    Delivered,
    Interrupted,
    Unavailable,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Allocation {
    Unassigned,
    Assigned(Quote),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OrderReceipt {
    NotRecorded,
    Recorded(Receipt),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub quote: Quote,
    pub max_price: u64,
    pub expires: u64,
    pub status: Status,
    pub allocation: Allocation,
    pub dispatched: Option<u64>,
    pub interrupted: Option<u64>,
    pub receipt: OrderReceipt,
}

impl Order {
    pub fn allocation(&self) -> Option<&Quote> {
        match &self.allocation {
            Allocation::Assigned(quote) => Some(quote),
            Allocation::Unassigned => None,
        }
    }

    pub fn receipt(&self) -> Option<&Receipt> {
        match &self.receipt {
            OrderReceipt::Recorded(receipt) => Some(receipt),
            OrderReceipt::NotRecorded => None,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sample {
    pub event: BytesN<32>,
    pub model: BytesN<32>,
    pub region: BytesN<32>,
    pub at: u64,
    pub units: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Completion {
    Released,
    Metered(Outcome, BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub completion: Completion,
    pub measured: u32,
    pub released: u32,
    pub charged: u64,
    pub returned: u64,
    pub direct_cost: u64,
    pub at: u64,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Denial {
    Policy = 1,
    Terms = 2,
    Role = 3,
    Timing = 4,
    Stop = 5,
    Duplicate = 6,
    Missing = 7,
    Oracle = 8,
    Supply = 9,
    Limit = 10,
    Phase = 11,
    Evidence = 12,
    Bundle = 13,
    Clock = 14,
    Overflow = 15,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DispatchClaim {
    pub market: Address,
    pub order: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ClaimStatus {
    Unclaimed,
    Dispatched(DispatchClaim),
}

#[contracttype]
#[derive(Clone)]
pub(crate) enum Key {
    Policy,
    ProjectMarket(Address),
    ProjectWork(BytesN<32>),
    ProjectRights(BytesN<32>),
    ProjectClaim(BytesN<32>),
    ProjectEvent(BytesN<32>),
    ProjectConfirmation(BytesN<32>),
    Clock,
    Entry(Address),
    Origin(BytesN<32>),
    Account(Address),
    Totals,
    Stopped(Address),
    GlobalStop,
    InventoryIds,
    Inventory(u64),
    SellerInventory(Address),
    Offer(u64),
    Direct(u64),
    Work(u64),
    Intent(BytesN<32>),
    Oracle(Address),
    BidIds,
    Order(u64),
    Cleared,
    Report(u64),
}
