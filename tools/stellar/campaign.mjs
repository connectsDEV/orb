import { DatabaseSync } from 'node:sqlite';

const TESTNET = 'Test SDF Network ; September 2015';
const HASH = /^[a-f0-9]{64}$/;
const ACCOUNT = /^G[A-Z2-7]{55}$/;
const CONTRACT = /^C[A-Z2-7]{55}$/;
const ADDRESS = /^[CG][A-Z2-7]{55}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_LEDGER = (1n << 32n) - 1n;
const MAX_ROUTE = (1n << 64n) - 1n;
const MAX_TRANSFER = (1n << 127n) - 1n;

function text(value, pattern, name) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.includes('\0') ||
      (pattern && !pattern.test(value))) throw new Error(`Invalid ${name}`);
  return value;
}

function decimal(value, max, name, positive = false) {
  text(value, DECIMAL, name);
  if (value.length > max.toString().length || BigInt(value) > max || (positive && value === '0')) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function anchor(value) {
  return {
    ledger: decimal(value?.ledger, MAX_LEDGER, 'reset ledger', true),
    ledgerHash: text(value.ledgerHash, HASH, 'reset ledger hash'),
  };
}

function index(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid event coordinates');
  return value;
}

/**
 * Durable operator accounting, not a ledger client or signing authority. Opens `path` (a SQLite
 * filename or ':memory:') for one testnet reset epoch. `config` pins networkPassphrase,
 * resetAnchor {ledger, ledgerHash}, xlmSac, receivingContract, allowedSources (addresses),
 * and routes [{routeId, campaignId, treasury}]. Routes and campaign treasuries are one-to-one.
 * Reopen an epoch with the same configuration; another reset anchor has separate balances.
 *
 * The operator must call credit/confirmRelease only with transfers from the trusted XDR decoder
 * (verifyLedger(...).transfers), never with deserialized caller assertions. Reconciliation likewise
 * belongs to the operator after the channel verifier independently verifies funding and settlement.
 */
export class CampaignBook {
  #db;
  #epoch;
  #anchor;
  #xlmSac;
  #receiver;
  #sources;
  #routes;

  constructor(path, { networkPassphrase, resetAnchor, xlmSac, receivingContract, allowedSources, routes }) {
    if (networkPassphrase !== TESTNET) throw new Error('Campaign accounting requires Stellar testnet');
    this.#anchor = anchor(resetAnchor);
    this.#epoch = JSON.stringify([networkPassphrase, this.#anchor.ledger, this.#anchor.ledgerHash]);
    this.#xlmSac = text(xlmSac, CONTRACT, 'XLM SAC');
    this.#receiver = text(receivingContract, CONTRACT, 'receiving contract');
    if (!Array.isArray(allowedSources) || allowedSources.length === 0 || !Array.isArray(routes) || routes.length === 0) {
      throw new Error('Campaign accounting requires approved sources and routes');
    }
    this.#sources = new Set(allowedSources.map(source => text(source, ADDRESS, 'deposit source')));
    this.#routes = new Map();
    const campaigns = new Set();
    const treasuries = new Set();
    for (const route of routes) {
      const routeId = decimal(route.routeId, MAX_ROUTE, 'route ID');
      const campaignId = text(route.campaignId, null, 'campaign ID');
      const treasury = text(route.treasury, ACCOUNT, 'campaign treasury');
      if (this.#routes.has(routeId) || campaigns.has(campaignId) || treasuries.has(treasury)) {
        throw new Error('Ambiguous campaign route or treasury');
      }
      this.#routes.set(routeId, campaignId);
      campaigns.add(campaignId);
      treasuries.add(treasury);
    }
    const mapping = JSON.stringify([
      this.#xlmSac, this.#receiver, [...this.#sources].sort(),
      routes.map(({ routeId, campaignId, treasury }) => [routeId, campaignId, treasury]).sort(),
    ]);

    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS chain_epoch (
          epoch TEXT PRIMARY KEY, mapping TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS campaign (
          epoch TEXT NOT NULL, id TEXT NOT NULL, treasury TEXT NOT NULL,
          credited TEXT NOT NULL DEFAULT '0', available TEXT NOT NULL DEFAULT '0',
          reserved TEXT NOT NULL DEFAULT '0', released TEXT NOT NULL DEFAULT '0',
          spent TEXT NOT NULL DEFAULT '0', stopped INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (epoch, id), FOREIGN KEY (epoch) REFERENCES chain_epoch(epoch)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS allocation (
          epoch TEXT NOT NULL, id TEXT NOT NULL, campaign_id TEXT NOT NULL, amount TEXT NOT NULL,
          release_event TEXT, reconciliation TEXT,
          PRIMARY KEY (epoch, id),
          FOREIGN KEY (epoch, campaign_id) REFERENCES campaign(epoch, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS reconciled_campaign_allocations ON allocation (epoch, campaign_id)
          WHERE reconciliation IS NOT NULL;
        CREATE TABLE IF NOT EXISTS transfer (
          epoch TEXT NOT NULL, event_id TEXT NOT NULL, transaction_hash TEXT NOT NULL,
          scope TEXT NOT NULL, operation_index INTEGER NOT NULL, event_index INTEGER NOT NULL,
          kind TEXT NOT NULL, owner TEXT NOT NULL, evidence TEXT NOT NULL,
          PRIMARY KEY (epoch, event_id),
          UNIQUE (epoch, transaction_hash, scope, operation_index, event_index),
          FOREIGN KEY (epoch) REFERENCES chain_epoch(epoch)
        ) STRICT;
      `);
      this.#atomic(() => {
        const pinned = this.#db.prepare('SELECT mapping FROM chain_epoch WHERE epoch = ?').get(this.#epoch);
        if (pinned) {
          if (pinned.mapping !== mapping) throw new Error('Campaign configuration differs from the pinned epoch');
          return;
        }
        this.#db.prepare('INSERT INTO chain_epoch VALUES (?, ?)').run(this.#epoch, mapping);
        const insert = this.#db.prepare('INSERT INTO campaign (epoch, id, treasury) VALUES (?, ?, ?)');
        for (const { campaignId, treasury } of routes) insert.run(this.#epoch, campaignId, treasury);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /** Release the SQLite connection. */
  close() {
    this.#db.close();
  }

  [Symbol.dispose]() {
    this.close();
  }

  /**
   * Return decimal-string totals. Available credit includes refunds held by the treasury, but
   * only releasable credit is unreserved at the receiver. Released credit is still unreconciled.
   */
  balance(campaignId) {
    // Read the campaign totals and its reconciliations in one snapshot.
    return this.#atomic(() => {
      const row = this.#campaign(campaignId);
      const treasuryHeld = this.#treasuryHeld(campaignId);
      const receiverAvailable = BigInt(row.available) - treasuryHeld;
      return {
        creditedStroops: row.credited, availableStroops: row.available,
        treasuryHeldStroops: treasuryHeld.toString(),
        releasableStroops: receiverAvailable > 0n ? receiverAvailable.toString() : '0',
        reservedStroops: row.reserved, releasedStroops: row.released, spentStroops: row.spent, stopped: row.stopped === 1,
      };
    }, 'BEGIN');
  }

  allocation(releaseId) {
    return this.#atomic(() => {
      const allocation = this.#allocation(releaseId);
      return allocation ? this.#releaseView(allocation, this.#campaign(allocation.campaign_id), false) : null;
    }, 'BEGIN');
  }

  /** Credit a decoded deposit to its mapped campaign. Exact replays return applied: false. */
  credit(decoded) {
    const transfer = this.#transfer(decoded);
    const campaignId = this.#routes.get(transfer.routeId);
    if (!campaignId || !this.#sources.has(transfer.from) || transfer.to !== this.#receiver) {
      throw new Error('Deposit is not from an approved source to an approved receiving route');
    }
    return this.#atomic(() => {
      const applied = !this.#isReplay(transfer, 'credit', campaignId);
      if (applied) {
        const row = this.#campaign(campaignId);
        this.#requireRunning(row);
        const amount = BigInt(transfer.amountStroops);
        this.#record(transfer, 'credit', campaignId);
        this.#totals(row, { credited: amount, available: amount });
      }
      return { applied, campaignId, routeId: transfer.routeId, amountStroops: transfer.amountStroops };
    });
  }

  /**
   * Reserve a single allocation under an operator-chosen releaseId (e.g. the run ID). A retry
   * returns applied: false: do not send a second transfer. Only send from the returned `from` to
   * `to`, for exactly `amountStroops` of `asset`. No reservation itself proves movement of funds.
   * This reserves only funds still at the receiver, not any refunded to the treasury.
   */
  reserveRelease({ releaseId, campaignId, amountStroops }, pins) {
    text(releaseId, null, 'release ID');
    decimal(amountStroops, MAX_TRANSFER, 'release amount', true);
    return this.#atomic(() => {
      const row = this.#campaign(campaignId);
      this.#requireRunning(row);
      if (pins && (pins.networkPassphrase !== TESTNET || pins.xlmSac !== this.#xlmSac ||
          pins.receivingContract !== this.#receiver || pins.resetAnchor.ledger !== this.#anchor.ledger ||
          pins.resetAnchor.ledgerHash !== this.#anchor.ledgerHash || this.#routes.get(pins.routeId) !== campaignId ||
          pins.treasury !== row.treasury)) throw new Error('Channel pins differ from the campaign route or reset epoch.');
      const existing = this.#allocation(releaseId);
      if (existing) {
        if (existing.campaign_id !== campaignId) throw new Error('Release ID belongs to a different campaign');
        if (existing.amount !== amountStroops) return this.#stop(row, 'Reservation does not match existing release');
        return this.#releaseView(existing, row, false);
      }
      const amount = BigInt(amountStroops);
      if (BigInt(row.available) - this.#treasuryHeld(campaignId) < amount) {
        throw new Error('Insufficient campaign credit at the receiver');
      }
      this.#db.prepare('INSERT INTO allocation (epoch, id, campaign_id, amount) VALUES (?, ?, ?, ?)')
        .run(this.#epoch, releaseId, campaignId, amountStroops);
      this.#totals(row, { available: -amount, reserved: amount });
      return this.#releaseView({ id: releaseId, amount: amountStroops }, row, true);
    });
  }

  /** Confirm the actual untagged SAC transfer from the receiver to the reserved treasury. */
  confirmRelease(releaseId, decoded) {
    return this.#withRelease(releaseId, (allocation, row) => {
      let transfer;
      let replay;
      try {
        transfer = this.#transfer(decoded);
        if (transfer.from !== this.#receiver || transfer.to !== row.treasury || transfer.routeId !== null ||
            transfer.amountStroops !== allocation.amount) throw new Error('Unexpected release transfer');
        replay = this.#isReplay(transfer, 'release', releaseId);
        if (allocation.release_event !== null && !replay) throw new Error('Release already confirmed with another event');
      } catch (error) {
        return this.#stop(row, error.message);
      }
      if (replay) return this.#releaseView(allocation, row, false);
      this.#record(transfer, 'release', releaseId);
      this.#db.prepare('UPDATE allocation SET release_event = ? WHERE epoch = ? AND id = ?')
        .run(transfer.eventId, this.#epoch, releaseId);
      const amount = BigInt(allocation.amount);
      this.#totals(row, { reserved: -amount, released: amount });
      allocation.release_event = transfer.eventId;
      return this.#releaseView(allocation, row, true);
    });
  }

  /**
   * After the channel verifier establishes the treasury's funding and final payout, reconcile
   * {channel, paidStroops, returnedStroops, transfer}. The paid and returned totals must sum to the
   * allocation. Pass the decoded channel-to-treasury transfer for a positive return, or exactly
   * null for zero. Missing evidence for a positive return remains pending; discrepancies stop the
   * campaign durably. Fees are outside this accounting.
   * The refund restores available campaign credit, but remains at the treasury.
   */
  reconcileReturn(releaseId, result) {
    return this.#withRelease(releaseId, (allocation, row) => {
      if (allocation.release_event === null) throw new Error('Release must be confirmed before reconciliation');
      let refund;
      let settlement;
      let evidence;
      try {
        const { channel, paidStroops, returnedStroops, transfer } = result;
        text(channel, CONTRACT, 'channel contract');
        if (channel === this.#receiver) throw new Error('Channel must differ from the receiving contract');
        decimal(paidStroops, MAX_TRANSFER, 'payout amount');
        decimal(returnedStroops, MAX_TRANSFER, 'return amount');
        refund = BigInt(returnedStroops);
        if (BigInt(paidStroops) + refund !== BigInt(allocation.amount)) throw new Error('Allocation does not reconcile');
        if (refund === 0n && transfer !== null) throw new Error('Unexpected transfer for zero return');
        if (refund > 0n && transfer != null) {
          evidence = this.#transfer(transfer);
          const release = this.#db.prepare('SELECT evidence FROM transfer WHERE epoch = ? AND event_id = ?')
            .get(this.#epoch, allocation.release_event);
          if (evidence.from !== channel || evidence.to !== row.treasury || evidence.routeId !== null ||
              evidence.amountStroops !== returnedStroops || BigInt(evidence.ledger) < BigInt(JSON.parse(release.evidence).ledger)) {
            throw new Error('Unexpected return transfer');
          }
          this.#isReplay(evidence, 'return', releaseId);
        }
        settlement = JSON.stringify({ channel, paidStroops, returnedStroops, eventId: evidence?.eventId ?? null });
        if (allocation.reconciliation !== null) {
          if (allocation.reconciliation !== settlement) throw new Error('Release already reconciled with different evidence');
          return this.#releaseView(allocation, row, false);
        }
      } catch (error) {
        return this.#stop(row, error.message);
      }
      if (refund > 0n && !evidence) throw new Error('Verified treasury return is pending');
      if (evidence) this.#record(evidence, 'return', releaseId);
      this.#db.prepare('UPDATE allocation SET reconciliation = ? WHERE epoch = ? AND id = ?')
        .run(settlement, this.#epoch, releaseId);
      const amount = BigInt(allocation.amount);
      this.#totals(row, { released: -amount, available: refund, spent: amount - refund });
      allocation.reconciliation = settlement;
      return this.#releaseView(allocation, row, true);
    });
  }

  #withRelease(releaseId, apply) {
    text(releaseId, null, 'release ID');
    return this.#atomic(() => {
      const allocation = this.#allocation(releaseId);
      if (!allocation) throw new Error('Unknown release ID');
      const row = this.#campaign(allocation.campaign_id);
      this.#requireRunning(row);
      return apply(allocation, row);
    });
  }

  #releaseView(allocation, row, applied) {
    return {
      applied, releaseId: allocation.id, campaignId: row.id, amountStroops: allocation.amount,
      from: this.#receiver, to: row.treasury, asset: this.#xlmSac,
      state: allocation.reconciliation ? 'reconciled' : allocation.release_event ? 'released' : 'reserved',
    };
  }

  #transfer(decoded) {
    if (decoded?.successful !== true || decoded.networkPassphrase !== TESTNET || decoded.asset !== this.#xlmSac) {
      throw new Error('Transfer is not successful testnet XLM SAC evidence');
    }
    const reset = anchor(decoded.resetAnchor);
    if (reset.ledger !== this.#anchor.ledger || reset.ledgerHash !== this.#anchor.ledgerHash) {
      throw new Error('Transfer is from a different testnet reset');
    }
    const ledger = decimal(decoded.ledger, MAX_LEDGER, 'transfer ledger', true);
    if (BigInt(ledger) < BigInt(reset.ledger)) throw new Error('Transfer predates the reset anchor');
    const { scope, operationIndex } = decoded;
    if (scope !== 'operation' && (scope !== 'transaction' || operationIndex !== null)) {
      throw new Error('Invalid transfer scope or operation index');
    }
    return {
      transactionHash: text(decoded.transactionHash, HASH, 'transaction hash'),
      eventId: text(decoded.eventId, null, 'event ID'), scope,
      operationIndex: scope === 'operation' ? index(operationIndex) : null,
      eventIndex: index(decoded.eventIndex), ledger,
      from: text(decoded.from, ADDRESS, 'sender'), to: text(decoded.to, ADDRESS, 'recipient'),
      asset: decoded.asset, amountStroops: decimal(decoded.amountStroops, MAX_TRANSFER, 'transfer amount', true),
      routeId: decoded.routeId === null ? null : decimal(decoded.routeId, MAX_ROUTE, 'route ID'),
      networkPassphrase: TESTNET, resetAnchor: reset, successful: true,
    };
  }

  #isReplay(transfer, kind, owner) {
    const rows = this.#db.prepare(`SELECT kind, owner, evidence FROM transfer WHERE epoch = ? AND
      (event_id = ? OR (transaction_hash = ? AND scope = ? AND operation_index = ? AND event_index = ?))`)
      .all(this.#epoch, transfer.eventId, transfer.transactionHash, transfer.scope,
        transfer.operationIndex ?? -1, transfer.eventIndex);
    if (rows.length === 0) return false;
    const [existing] = rows;
    if (rows.length !== 1 || existing.kind !== kind || existing.owner !== owner ||
        existing.evidence !== JSON.stringify(transfer)) throw new Error('Conflicting ledger event identity or coordinates');
    return true;
  }

  #record(transfer, kind, owner) {
    this.#db.prepare('INSERT INTO transfer VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.#epoch, transfer.eventId, transfer.transactionHash, transfer.scope,
        transfer.operationIndex ?? -1, transfer.eventIndex, kind, owner, JSON.stringify(transfer));
  }

  #campaign(id) {
    text(id, null, 'campaign ID');
    const row = this.#db.prepare('SELECT * FROM campaign WHERE epoch = ? AND id = ?').get(this.#epoch, id);
    if (!row) throw new Error('Unknown campaign ID');
    return row;
  }

  #allocation(id) {
    return this.#db.prepare('SELECT * FROM allocation WHERE epoch = ? AND id = ?').get(this.#epoch, id);
  }

  #treasuryHeld(campaignId) {
    // Existing reconciliations are the durable record of refunds and store exact decimal strings.
    const returns = this.#db.prepare(`SELECT json_extract(reconciliation, '$.returnedStroops') AS amount
      FROM allocation WHERE epoch = ? AND campaign_id = ? AND reconciliation IS NOT NULL`);
    let total = 0n;
    for (const { amount } of returns.iterate(this.#epoch, campaignId)) total += BigInt(amount);
    return total;
  }

  #totals(row, delta) {
    const amounts = ['credited', 'available', 'reserved', 'released', 'spent']
      .map(key => delta[key] === undefined ? row[key] : (BigInt(row[key]) + delta[key]).toString());
    this.#db.prepare(`UPDATE campaign SET credited = ?, available = ?, reserved = ?, released = ?, spent = ?
      WHERE epoch = ? AND id = ?`).run(...amounts, this.#epoch, row.id);
  }

  #requireRunning(row) {
    if (row.stopped) throw new Error('Campaign stopped on an accounting discrepancy');
  }

  #stop(row, message) {
    this.#db.prepare('UPDATE campaign SET stopped = 1 WHERE epoch = ? AND id = ?').run(this.#epoch, row.id);
    return new Error(`Campaign stopped: ${message}`);
  }

  #atomic(action, begin = 'BEGIN IMMEDIATE') {
    this.#db.exec(begin);
    let result;
    try {
      result = action();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    // Discrepancies commit the stop marker before surfacing the failure to the caller.
    if (result instanceof Error) throw result;
    return result;
  }
}
