// A single complete captured page in the pinned SDK's getEvents format.
export function snapshotEventSource({ token, fromLedger, throughLedger }, events) {
  // The SDK stops once cursorLedger(cursor) reaches latestLedger. This is an
  // end-of-scan cursor, not the last event (the terminal ledger may be empty).
  const endOfLedger = ((BigInt(throughLedger) + 1n) << 32n) - 1n;
  const terminalCursor = `${endOfLedger.toString().padStart(19, '0')}-0000000000`;
  return {
    async getHealth() { return { latestLedger: throughLedger }; },
    async getEvents({ filters, startLedger, cursor, limit }) {
      if (filters.length !== 1 || filters[0].type !== 'contract' || filters[0].contractIds.length !== 1 ||
          filters[0].contractIds[0] !== token || startLedger !== fromLedger || cursor !== undefined || limit < events.length) {
        throw new Error('Event request does not match the complete captured ledger interval.');
      }
      return { latestLedger: throughLedger, cursor: terminalCursor, events };
    },
  };
}
