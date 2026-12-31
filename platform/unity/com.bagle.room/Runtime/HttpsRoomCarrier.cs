#nullable enable
using System;
using System.Buffers;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading;
using System.Threading.Tasks;

namespace Bagle.Room
{
    internal static class HttpsRoomCarrier
    {
        private static readonly HttpClient Client = new HttpClient(new HttpClientHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            UseDefaultCredentials = false,
            UseProxy = false,
        });

        internal sealed class Reply
        {
            internal long Status { get; }
            internal string? ContentType { get; }
            internal byte[] Body { get; }
            internal Reply(long status, string? contentType, byte[] body) { Status = status; ContentType = contentType; Body = body; }
        }

        internal static bool IsCredential(string credential)
        {
            if (credential == null || credential.Length != 43) return false;
            foreach (var c in credential)
                if (!(c >= 'A' && c <= 'Z') && !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '_' && c != '-') return false;
            return true;
        }

        internal static async Task<Reply?> SendAsync(RoomBinding binding, string credential, RoomRequest command, CancellationToken cancellation)
        {
            using var request = new HttpRequestMessage(command.Method == "GET" ? HttpMethod.Get : HttpMethod.Post, new Uri(binding.Origin, command.Path));
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
            request.Headers.CacheControl = new CacheControlHeaderValue { NoStore = true };
            if (command.Body != null) request.Content = new StringContent(command.Body, RoomWire.Utf8, "application/json");
            try
            {
                using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation).ConfigureAwait(false);
                var status = (int)response.StatusCode;
                if (status >= 300 && status < 400) return null;
                var length = response.Content.Headers.ContentLength;
                if (length > RoomWire.MaxBatch) return null;
                using var stream = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
                using var body = new MemoryStream(length.HasValue ? (int)length.Value : 0);
                var chunk = ArrayPool<byte>.Shared.Rent(8192);
                try
                {
                    int count;
                    while ((count = await stream.ReadAsync(chunk, 0, chunk.Length, cancellation).ConfigureAwait(false)) != 0)
                    {
                        if (body.Length + count > RoomWire.MaxBatch) return null;
                        body.Write(chunk, 0, count);
                    }
                    return new Reply(status, response.Content.Headers.ContentType?.ToString(), body.ToArray());
                }
                finally { ArrayPool<byte>.Shared.Return(chunk, clearArray: true); }
            }
            catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException)
            {
                return null;
            }
        }
    }
}
