using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Bagle.Evidence;

/// <summary>Reads and writes the versioned evidence contract without verifying ledger or provider claims.</summary>
/// <remarks>
/// Malformed or incompatible evidence throws <see cref="JsonException"/>. Streams remain open.
/// Producers must review raw XDR (including transaction memos and arguments) before publication.
/// </remarks>
public static class EvidenceCodec
{
    public const int SchemaVersion = 1;
    public const string TestnetPassphrase = "Test SDF Network ; September 2015";
    public const string TariffVersion = "xlm-stroops-tokens-v1";

    public static RunEvidence Read(Stream stream)
    {
        ArgumentNullException.ThrowIfNull(stream);
        var evidence = JsonSerializer.Deserialize(stream, EvidenceJson.Default.RunEvidence)
            ?? throw new JsonException("Expected an evidence object.");
        EvidenceValidation.Validate(evidence);
        return evidence;
    }

    public static void Write(Stream stream, RunEvidence evidence)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(evidence);
        EvidenceValidation.Validate(evidence);
        JsonSerializer.Serialize(stream, evidence, EvidenceJson.Default.RunEvidence);
    }
}

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    WriteIndented = true,
    AllowDuplicateProperties = false,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    RespectRequiredConstructorParameters = true,
    RespectNullableAnnotations = true,
    Converters = [typeof(UnsignedDecimalConverter), typeof(SignedDecimalConverter), typeof(UtcTimestampConverter)])]
[JsonSerializable(typeof(RunEvidence))]
internal sealed partial class EvidenceJson : JsonSerializerContext;

internal sealed class UtcTimestampConverter : JsonConverter<DateTimeOffset>
{
    public override DateTimeOffset Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String && reader.GetString() is { } text &&
            (text.EndsWith('Z') || text.EndsWith("+00:00", StringComparison.Ordinal)) &&
            reader.TryGetDateTimeOffset(out var timestamp))
            return timestamp;
        throw new JsonException("An explicit UTC capture time is required.");
    }

    public override void Write(Utf8JsonWriter writer, DateTimeOffset value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value);
}

internal sealed class UnsignedDecimalConverter : JsonConverter<ulong>
{
    public override ulong Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String && !reader.ValueIsEscaped)
        {
            string? text = reader.GetString();
            if (CanonicalDecimal.IsValid(text) &&
                ulong.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var value))
                return value;
        }
        throw new JsonException("Expected a canonical unsigned 64-bit decimal string.");
    }

    public override void Write(Utf8JsonWriter writer, ulong value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToString(CultureInfo.InvariantCulture));
}

internal sealed class SignedDecimalConverter : JsonConverter<Int128>
{
    public override Int128 Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String && !reader.ValueIsEscaped)
        {
            string? text = reader.GetString();
            var digits = text.AsSpan();
            if (digits.StartsWith("-", StringComparison.Ordinal) && digits.Length > 1 && digits[1] != '0')
                digits = digits[1..];
            if (CanonicalDecimal.IsValid(digits) &&
                Int128.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var value))
                return value;
        }
        throw new JsonException("Expected a canonical signed 128-bit decimal string.");
    }

    public override void Write(Utf8JsonWriter writer, Int128 value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToString(CultureInfo.InvariantCulture));
}

internal static class CanonicalDecimal
{
    internal static bool IsValid(ReadOnlySpan<char> digits) => !digits.IsEmpty &&
        (digits.Length == 1 || digits[0] != '0') && !digits.ContainsAnyExceptInRange('0', '9');
}
