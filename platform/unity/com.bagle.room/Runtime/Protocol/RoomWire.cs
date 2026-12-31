#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Bagle.Room
{
    internal static class RoomWire
    {
        internal const long SafeInteger = 9007199254740991L;
        internal const int MaxMessage = 256 * 1024;
        internal const int MaxBatch = 512 * 1024;
        internal const string Version = "bagle/room/v2";
        internal static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private static readonly JsonLoadSettings LoadSettings = new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error };
        // Newtonsoft also reads JavaScript extensions. Gate its reader with the wire JSON grammar.
        private static readonly Regex Token = new Regex(@"\G[ \t\r\n]*(?:([{}\[\],:])|(""(?:[^""\\\x00-\x1f]|\\(?:[""\\/bfnrt]|u[0-9a-fA-F]{4}))*"")|(-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|(true|false|null))",
            RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(250));

        internal static bool Exact(JToken? value, params string[] keys)
        {
            if (!(value is JObject obj) || obj.Count != keys.Length) return false;
            foreach (var key in keys) if (!obj.ContainsKey(key)) return false;
            return true;
        }

        internal static string? Text(JToken? value) => value?.Type == JTokenType.String ? (string?)value : null;
        internal static bool Id(JToken? value) => !string.IsNullOrEmpty(Text(value));
        internal static bool Null(JToken? value) => value?.Type == JTokenType.Null;

        internal static bool Integer(JToken? value, long min = 0, long max = SafeInteger)
        {
            if (value?.Type != JTokenType.Integer && value?.Type != JTokenType.Float) return false;
            var number = (double)value!;
            return number >= min && number <= max && number == Math.Truncate(number);
        }

        internal static long Number(JToken value) => (long)(double)value;
        internal static void Require(bool condition) { if (!condition) throw new FormatException(); }

        internal static string Encode(JObject value)
        {
            var text = value.ToString(Formatting.None);
            Require(Utf8.GetByteCount(text) <= MaxMessage);
            new Grammar(text).Check();
            return text;
        }

        internal static List<JObject> ReadBatch(byte[] body)
        {
            Require(body.Length <= MaxBatch);
            var batch = new List<JObject>();
            var start = 0;
            for (var i = 0; i < body.Length; i++)
            {
                if (body[i] != '\n') continue;
                Require(i > start && i - start <= MaxMessage);
                var text = Utf8.GetString(body, start, i - start);
                start = i + 1;
                new Grammar(text).Check();
                using var reader = new JsonTextReader(new StringReader(text)) { DateParseHandling = DateParseHandling.None, MaxDepth = 49 };
                batch.Add(JObject.Load(reader, LoadSettings));
            }
            Require(start == body.Length);
            return batch;
        }

        private sealed class Grammar
        {
            private readonly string text;
            private Match match = Match.Empty;
            private int index;
            internal Grammar(string text) { this.text = text; }

            internal void Check()
            {
                Next();
                Value(0);
                Require(!match.Success);
                for (var i = index; i < text.Length; i++) Require(text[i] == ' ' || text[i] == '\t' || text[i] == '\r' || text[i] == '\n');
            }

            private void Next()
            {
                match = Token.Match(text, index);
                if (match.Success) index += match.Length;
            }

            private bool Take(char c)
            {
                var delimiter = match.Groups[1];
                if (!delimiter.Success || text[delimiter.Index] != c) return false;
                Next();
                return true;
            }

            private void Value(int depth)
            {
                Require(depth <= 48 && match.Success);
                if (Take('{'))
                {
                    if (Take('}')) return;
                    do
                    {
                        Require(match.Groups[2].Success);
                        Next();
                        Require(Take(':'));
                        Value(depth + 1);
                    } while (Take(','));
                    Require(Take('}'));
                }
                else if (Take('['))
                {
                    if (Take(']')) return;
                    do { Value(depth + 1); } while (Take(','));
                    Require(Take(']'));
                }
                else
                {
                    var digits = match.Groups[3];
                    Require(digits.Success || match.Groups[2].Success || match.Groups[4].Success);
                    if (digits.Success)
                    {
                        Require(double.TryParse(digits.Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) &&
                            !double.IsNaN(number) && !double.IsInfinity(number) && (number != Math.Truncate(number) || Math.Abs(number) <= SafeInteger));
                    }
                    Next();
                }
            }
        }
    }
}
