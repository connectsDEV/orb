namespace Bagle.Evidence;

public sealed record RunEvidence(
    int SchemaVersion, EvidenceManifest Manifest, LedgerCapture Ledger,
    GatewayEvidence Gateway, OperatorEvidence Operator);

public sealed record EvidenceManifest(
    string Mode, string CaptureSource, string RunId, string CandidateRevision, DateTimeOffset CapturedAt,
    EvidenceInput[] Inputs);

public sealed record EvidenceInput(string Kind, string Sha256);

public sealed record LedgerCapture(
    string Origin, ChainConfiguration Chain, ChannelConfiguration Channel,
    LedgerTransaction[] Transactions, CapturedLedgerEntry[] Entries);

public sealed record ChainConfiguration(
    string NetworkPassphrase, ResetAnchor ResetAnchor, ulong EvidenceLedger, string EvidenceLedgerHash,
    string XlmSac, string ReceivingContract);

public sealed record ResetAnchor(ulong Ledger, string LedgerHash);

// CommitmentPublicKey is raw Ed25519 public-key hex; RefundDelay is the pinned contract's integer parameter.
public sealed record ChannelConfiguration(
    string Instance, string CodeHash, string Treasury, string Recipient,
    string CommitmentPublicKey, ulong RefundDelay, Int128 CapStroops);

public sealed record LedgerTransaction(
    string Hash, ulong Ledger, string EnvelopeXdr, string ResultXdr, string MetaXdr, ulong FeeStroops);

// The snapshot is at EvidenceLedger. KeyXdr and EntryXdr are the ledger API's key and entry-data XDR.
public sealed record CapturedLedgerEntry(string KeyXdr, string EntryXdr, ulong LastModifiedLedger);

// EventIndex is local to the selected XDR event array, not an index over filtered RPC events.
public sealed record LedgerEvent(
    string TransactionHash, string EventId, string Scope, uint? OperationIndex, uint EventIndex);

public sealed record GatewayEvidence(string Origin, UsageMeasurement[] Measurements);

public sealed record UsageMeasurement(string AttemptId, TokenTotals Totals);

public sealed record TokenTotals(ulong PromptTokens, ulong OutputTokens);

public sealed record OperatorEvidence(
    string Origin, string TariffVersion, CampaignRoute[] Routes, CampaignCredit[] Credits,
    ChannelAccounting Accounting, Decision[] Decisions, SponsoredAttempt[] Attempts,
    MeteredReceipt[] Receipts, ChannelAuthorization[] Authorizations, ConfirmedAction[] Actions);

public sealed record CampaignRoute(string CampaignId, ulong RouteId, string Treasury);

public sealed record CampaignCredit(string CampaignId, ulong RouteId, Int128 AmountStroops, LedgerEvent Deposit);

public sealed record ChannelAccounting(
    string CampaignId, Int128 AllocationStroops, LedgerEvent Release, ChannelMovement[] Movements,
    string? CloseTransactionHash, Int128 ResidualStroops, string RefundStatus);

public sealed record ChannelMovement(string Kind, Int128 AmountStroops, LedgerEvent Evidence);

public sealed record Decision(string DecisionId, string SeatId);

public sealed record SponsoredAttempt(
    string AttemptId, string DecisionId, string Status, Int128 ReservationStroops,
    TokenTotals MaximumTokens, UsdCost? ProviderCost);

// The optional provider bill assertion is separate from the player tariff and uses no floating point.
public sealed record UsdCost(Int128 Units, byte DecimalPlaces);

public sealed record MeteredReceipt(
    string ReceiptId, string AttemptId, Int128 ChargeStroops, string? AuthorizationId);

public sealed record ChannelAuthorization(string AuthorizationId, Int128 CumulativeStroops);

public sealed record ConfirmedAction(string ActionId, string DecisionId, string ReceiptId);
