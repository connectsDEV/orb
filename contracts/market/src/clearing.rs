//! Shared deterministic price formation and original-unit clearing arithmetic.
use crate::{Denial, PRICE_SCALE};

/// Return the median only when every independently authenticated fresh source is in band.
pub fn reference(mut prices: [u64; 3], tolerance_bps: u32) -> Result<u64, Denial> {
    if prices.contains(&0) || tolerance_bps > PRICE_SCALE as u32 {
        return Err(Denial::Oracle);
    }
    prices.sort_unstable();
    let middle = prices[1];
    if [prices[0], prices[2]].into_iter().any(|value| {
        u128::from(value.abs_diff(middle)) * u128::from(PRICE_SCALE) > u128::from(middle) * u128::from(tolerance_bps)
    }) {
        return Err(Denial::Oracle);
    }
    Ok(middle)
}

/// Convert a positive ask once at quote/clear, rounding up to a whole fixture unit.
pub fn conversion(ask: u64, reference: u64) -> Option<u64> {
    let value = (u128::from(ask) * u128::from(reference)).div_ceil(u128::from(PRICE_SCALE));
    u64::try_from(value).ok().filter(|price| *price > 0)
}

/// Priority for (maximum unit price, immutable request ID) pairs.
pub fn priority(a: (u64, u64), b: (u64, u64)) -> core::cmp::Ordering {
    b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1))
}

/// Split a reservation in its original accounting units, never at the current oracle price.
pub fn close(reserved: u32, measured: u32, fixed_price: u64) -> Result<(u32, u64, u64), Denial> {
    let released = reserved.checked_sub(measured).ok_or(Denial::Evidence)?;
    let cost = |units| u64::from(units).checked_mul(fixed_price).ok_or(Denial::Overflow);
    Ok((released, cost(measured)?, cost(released)?))
}