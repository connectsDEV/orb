using System.Buffers.Text;
using System.Diagnostics.CodeAnalysis;
using System.Text.Json;

namespace Bagle.Evidence;

internal static class EvidenceValidation
{
    internal static void Validate(RunEvidence run)
    {
        Check(run.SchemaVersion == EvidenceCodec.SchemaVersion, "Unsupported evidence schema version.");
        var manifest = Required(run.Manifest);
        var ledger = Required(run.Ledger);
        var gateway = Required(run.Gateway);
        var assertions = Required(run.Operator);
        Check(manifest.Mode switch
        {
            "synthetic" => manifest.CaptureSource == "synthetic" &&
                ledger.Origin == "synthetic" && gateway.Origin == "synthetic" && assertions.Origin == "synthetic",
            "recorded" => manifest.CaptureSource is "stellar-rpc" or "stellar-core" &&
                ledger.Origin == "ledger-capture" && gateway.Origin == "gateway-report" && assertions.Origin == "operator-assertion",
            _ => false
        }, "Invalid evidence mode or section origin.");
        OpaqueId(manifest.RunId);
        Check(IsHex(manifest.CandidateRevision, 40) || IsHex(manifest.CandidateRevision, 64), "Invalid candidate revision.");
        Check(manifest.CapturedAt != default && manifest.CapturedAt.Offset == TimeSpan.Zero, "Capture time must be UTC.");
        var inputs = Required(manifest.Inputs);
        Check(inputs.Length > 0, "Missing manifest inputs.");
        var inputKinds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var input in inputs)
        {
            Check(input is not null && input.Kind is "crew-lock" or "game-harness" or "ledger-capture" or "gateway-report" or "operator-record" or "operator-config",
                "Invalid manifest input kind.");
            Check(IsHex(input.Sha256, 64) && inputKinds.Add(input.Kind), "Invalid input digest or duplicate input kind.");
        }

        ValidateLedger(ledger, assertions);
        ValidateUsage(gateway, assertions);
    }

    private static void ValidateLedger(LedgerCapture ledger, OperatorEvidence assertions)
    {
        var chain = Required(ledger.Chain);
        var anchor = Required(chain.ResetAnchor);
        Check(chain.NetworkPassphrase == EvidenceCodec.TestnetPassphrase, "Expected the Stellar test network.");
        Check(anchor.Ledger > 0 && chain.EvidenceLedger >= anchor.Ledger && IsHex(anchor.LedgerHash, 64) &&
            IsHex(chain.EvidenceLedgerHash, 64), "Invalid ledger or reset anchor.");
        Check(IsAddress(chain.XlmSac, 'C') && IsAddress(chain.ReceivingContract, 'C'), "Invalid asset or receiving contract address.");
        var channel = Required(ledger.Channel);
        Check(IsAddress(channel.Instance, 'C') && IsHex(channel.CodeHash, 64) && IsAddress(channel.Treasury, 'G') &&
            (IsAddress(channel.Recipient, 'G') || IsAddress(channel.Recipient, 'C')) && IsHex(channel.CommitmentPublicKey, 64) &&
            channel.CapStroops > 0, "Invalid channel configuration.");

        var transactions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var tx in Required(ledger.Transactions))
        {
            Check(tx is not null && IsHex(tx.Hash, 64) && transactions.Add(tx.Hash), "Invalid or duplicate transaction hash.");
            Check(tx.Ledger >= anchor.Ledger && tx.Ledger <= chain.EvidenceLedger, "Transaction outside capture ledger range.");
            Xdr(tx.EnvelopeXdr);
            Xdr(tx.ResultXdr);
            Xdr(tx.MetaXdr);
        }
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in Required(ledger.Entries))
        {
            Check(entry is not null && entry.LastModifiedLedger > 0 && entry.LastModifiedLedger <= chain.EvidenceLedger,
                "Ledger entry outside capture ledger range.");
            Xdr(entry.KeyXdr);
            Xdr(entry.EntryXdr);
            Check(keys.Add(entry.KeyXdr), "Duplicate ledger entry key.");
        }

        var routes = Required(assertions.Routes);
        var credits = Required(assertions.Credits);
        Check(routes.Length == 2 && credits.Length == 2, "Expected two campaign routes and credits.");
        var byCampaign = new Dictionary<string, CampaignRoute>(StringComparer.Ordinal);
        var routeIds = new HashSet<ulong>();
        foreach (var route in routes)
        {
            Check(route is not null, "Missing campaign route.");
            OpaqueId(route.CampaignId);
            Check(IsAddress(route.Treasury, 'G') && byCampaign.TryAdd(route.CampaignId, route) && routeIds.Add(route.RouteId),
                "Invalid or duplicate campaign route.");
        }
        var eventIds = new HashSet<string>(StringComparer.Ordinal);
        var positions = new HashSet<(string Transaction, uint? Operation, uint Event)>();
        var credited = new HashSet<string>(StringComparer.Ordinal);
        foreach (var credit in credits)
        {
            Check(credit is not null && credit.CampaignId is not null && byCampaign.TryGetValue(credit.CampaignId, out var route)
                && credit.RouteId == route.RouteId && credit.AmountStroops > 0 && credited.Add(credit.CampaignId), "Invalid campaign credit or route join.");
            Event(credit.Deposit);
        }

        var accounting = Required(assertions.Accounting);
        Check(accounting.CampaignId is not null && byCampaign.TryGetValue(accounting.CampaignId, out var fundedRoute) && fundedRoute.Treasury == channel.Treasury &&
            accounting.AllocationStroops > 0 && accounting.ResidualStroops >= 0, "Invalid allocation or channel treasury join.");
        Event(accounting.Release);
        bool funding = false;
        bool refund = false;
        foreach (var movement in Required(accounting.Movements))
        {
            Check(movement is not null && movement.Kind is "funding" or "payout" or "refund" or "other-inflow" or "other-outflow" &&
                movement.AmountStroops > 0, "Invalid channel movement.");
            Event(movement.Evidence);
            funding |= movement.Kind == "funding";
            refund |= movement.Kind == "refund";
        }
        Check(funding, "Missing channel funding evidence.");
        bool closed = accounting.CloseTransactionHash is not null;
        Check(!closed || transactions.Contains(accounting.CloseTransactionHash!), "Missing close transaction capture.");
        Check(accounting.RefundStatus switch
        {
            "confirmed" => closed && refund && accounting.ResidualStroops == 0,
            "not-needed" => closed && !refund && accounting.ResidualStroops == 0,
            "pending" => closed && accounting.ResidualStroops > 0,
            "unknown" => true,
            _ => false
        }, "Missing or inconsistent refund status.");
        return;

        void Event(LedgerEvent evidence)
        {
            Check(evidence is not null && evidence.TransactionHash is not null && transactions.Contains(evidence.TransactionHash) &&
                IsEventId(evidence.EventId) && (evidence.Scope switch
                {
                    "transaction" => evidence.OperationIndex is null,
                    "operation" => evidence.OperationIndex.HasValue,
                    _ => false
                }), "Invalid event coordinates or missing transaction capture.");
            Check(eventIds.Add(evidence.EventId) && positions.Add((evidence.TransactionHash, evidence.OperationIndex, evidence.EventIndex)),
                "Duplicate ledger event identity or coordinates.");
        }
    }

    private static void ValidateUsage(GatewayEvidence gateway, OperatorEvidence assertions)
    {
        Check(assertions.TariffVersion == EvidenceCodec.TariffVersion, "Unsupported tariff version.");
        var decisions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var decision in Required(assertions.Decisions))
        {
            Check(decision is not null, "Missing decision.");
            OpaqueId(decision.SeatId);
            OpaqueId(decision.DecisionId);
            Check(decisions.Add(decision.DecisionId), "Duplicate decision identity.");
        }
        var attempts = new Dictionary<string, SponsoredAttempt>(StringComparer.Ordinal);
        foreach (var attempt in Required(assertions.Attempts))
        {
            Check(attempt is not null, "Missing attempt.");
            OpaqueId(attempt.AttemptId);
            Check(attempts.TryAdd(attempt.AttemptId, attempt), "Duplicate attempt identity.");
            Check(decisions.Contains(attempt.DecisionId) && attempt.Status is "measured" or "failed" or "unmeasurable" or "uncertain" &&
                attempt.ReservationStroops >= 0 && attempt.MaximumTokens is not null &&
                (attempt.ProviderCost is null || attempt.ProviderCost.Units >= 0), "Invalid attempt or decision join.");
        }
        var measured = new HashSet<string>(StringComparer.Ordinal);
        foreach (var measurement in Required(gateway.Measurements))
        {
            Check(measurement is not null && measurement.AttemptId is not null && attempts.ContainsKey(measurement.AttemptId) &&
                measured.Add(measurement.AttemptId) && measurement.Totals is not null, "Invalid or duplicate attempt measurement.");
        }
        var authorizations = new HashSet<string>(StringComparer.Ordinal);
        foreach (var authorization in Required(assertions.Authorizations))
        {
            Check(authorization is not null, "Missing authorization.");
            OpaqueId(authorization.AuthorizationId);
            Check(authorizations.Add(authorization.AuthorizationId) && authorization.CumulativeStroops > 0, "Invalid or duplicate authorization.");
        }
        var receipts = new Dictionary<string, SponsoredAttempt>(StringComparer.Ordinal);
        var receiptedAttempts = new HashSet<string>(StringComparer.Ordinal);
        foreach (var receipt in Required(assertions.Receipts))
        {
            Check(receipt is not null, "Missing metered receipt.");
            OpaqueId(receipt.ReceiptId);
            if (receipt.AttemptId is null || !attempts.TryGetValue(receipt.AttemptId, out var attempt) || attempt.Status != "measured" ||
                !measured.Contains(receipt.AttemptId) || !receiptedAttempts.Add(receipt.AttemptId) || !receipts.TryAdd(receipt.ReceiptId, attempt))
                throw new JsonException("Duplicate receipt or missing eligible attempt and measurement.");
            Check(receipt.ChargeStroops >= 0 && (receipt.ChargeStroops == 0 ? receipt.AuthorizationId is null :
                receipt.AuthorizationId is not null && authorizations.Remove(receipt.AuthorizationId)), "Invalid or duplicate receipt authorization join.");
        }
        Check(authorizations.Count == 0, "Authorization without a metered receipt.");
        foreach (var attempt in attempts.Values)
            Check(attempt.Status != "measured" || receiptedAttempts.Contains(attempt.AttemptId), "Measured attempt without a metered receipt.");

        var actions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var action in Required(assertions.Actions))
        {
            Check(action is not null, "Missing confirmed action.");
            OpaqueId(action.ActionId);
            Check(actions.Add(action.ActionId) && action.ReceiptId is not null && receipts.TryGetValue(action.ReceiptId, out var attempt) &&
                attempt.DecisionId == action.DecisionId, "Duplicate action or broken decision-to-receipt join.");
        }
    }

    private static void OpaqueId(string id) => Check(IsHex(id, 32), "Expected a run-local opaque ID (32 lowercase hex digits).");

    private static bool IsHex(string? value, int length)
    {
        if (value?.Length != length)
            return false;
        foreach (char digit in value)
            if (digit is not (>= '0' and <= '9' or >= 'a' and <= 'f'))
                return false;
        return true;
    }

    private static bool IsAddress(string? address, char prefix)
    {
        if (address?.Length != 56 || address[0] != prefix)
            return false;
        foreach (char digit in address.AsSpan(1))
            if (digit is not (>= 'A' and <= 'Z' or >= '2' and <= '7'))
                return false;
        return true;
    }

    private static bool IsEventId(string? value)
    {
        if (value is null || value.Length is < 3 or > 64) return false;
        int separator = value.IndexOf('-');
        return separator > 0 && separator < value.Length - 1 &&
            !value.AsSpan(0, separator).ContainsAnyExceptInRange('0', '9') &&
            !value.AsSpan(separator + 1).ContainsAnyExceptInRange('0', '9');
    }

    private static void Xdr(string value)
    {
        Check(value is not null && value.Length % 4 == 0 &&
            !value.AsSpan().ContainsAny(" \t\r\n") && Base64.IsValid(value.AsSpan(), out int length) && length > 0 && length % 4 == 0,
            "Expected nonempty base64 XDR.");
        // Padding bits must be zero, otherwise one XDR key can have multiple encodings.
        if (value.EndsWith("==", StringComparison.Ordinal))
            Check("AQgw".Contains(value[^3]), "Noncanonical base64 XDR.");
        else if (value[^1] == '=')
            Check("AEIMQUYcgkosw048".Contains(value[^2]), "Noncanonical base64 XDR.");
    }

    private static T Required<T>(T? value) where T : class => value ?? throw new JsonException("Missing required evidence record or array.");

    private static void Check([DoesNotReturnIf(false)] bool condition, string message)
    {
        if (!condition)
            throw new JsonException(message);
    }
}
