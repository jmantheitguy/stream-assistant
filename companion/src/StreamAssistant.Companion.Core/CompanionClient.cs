using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace StreamAssistant.Companion.Core;

public sealed record VoiceSettings(
    [property: JsonPropertyName("wake_word")] string WakeWord,
    [property: JsonPropertyName("speak_replies")] bool SpeakReplies,
    [property: JsonPropertyName("post_to_chat")] bool PostToChat,
    // Set by the channel owner on the dashboard: also send the app's log to the server.
    [property: JsonPropertyName("share_log")] bool ShareLog = false);

public sealed record Reply(
    [property: JsonPropertyName("request_id")] string RequestId,
    [property: JsonPropertyName("text")] string Text,
    [property: JsonPropertyName("kind")] string Kind,
    [property: JsonPropertyName("speak")] bool Speak);

public sealed record PairResult(
    [property: JsonPropertyName("device_id")] string DeviceId,
    [property: JsonPropertyName("secret")] string Secret,
    [property: JsonPropertyName("channel")] string Channel);

public enum ConnectionState { Connecting, Connected, Offline, Unpaired }

public sealed class PairingException(string message) : Exception(message);

/// <summary>
/// The app's connection to the Stream Assistant server. It says hello with the device secret,
/// pings every 20 seconds, and reconnects with growing waits after any drop. The server closes
/// with 4401 when the device was removed or its secret is wrong; then it stops and asks to pair.
/// </summary>
public sealed class CompanionClient(Uri server, string deviceId, string secret, string version) : ITranscriptSink
{
    public const int CloseUnpaired = 4401;
    public static TimeSpan PingEvery { get; set; } = TimeSpan.FromSeconds(20);
    public static TimeSpan FirstBackoff { get; set; } = TimeSpan.FromSeconds(1);
    public static TimeSpan MaxBackoff { get; set; } = TimeSpan.FromSeconds(60);

    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    ClientWebSocket? _ws;
    readonly SemaphoreSlim _sendLock = new(1, 1);

    public event Action<ConnectionState, string?>? StateChanged;
    public event Action<VoiceSettings>? SettingsChanged;
    public event Action<Reply>? ReplyReceived;

    public VoiceSettings? Settings { get; private set; }
    public string? Channel { get; private set; }
    public ConnectionState State { get; private set; } = ConnectionState.Offline;

    /// <summary>Trades the code from the dashboard's Voice page for this device's ID and secret.</summary>
    public static async Task<PairResult> PairAsync(HttpClient http, Uri server, string code, string name, CancellationToken ct = default)
    {
        using var res = await http.PostAsJsonAsync(new Uri(server, "/api/companion/pair"), new { code, name }, ct);
        if (!res.IsSuccessStatusCode)
        {
            var detail = await res.Content.ReadFromJsonAsync<JsonElement>(ct).ContinueWith(t => t.IsCompletedSuccessfully && t.Result.ValueKind == JsonValueKind.Object && t.Result.TryGetProperty("detail", out var d) ? d.ToString() : null);
            throw new PairingException(detail ?? $"Pairing failed ({(int)res.StatusCode})");
        }
        return (await res.Content.ReadFromJsonAsync<PairResult>(Json, ct))!;
    }

    public static Uri SocketUri(Uri server) =>
        new UriBuilder(server) { Scheme = server.Scheme == "https" ? "wss" : "ws", Path = "/api/companion/ws" }.Uri;

    /// <summary>Stays connected until cancelled or the server says the device isn't paired.</summary>
    public async Task RunAsync(CancellationToken ct)
    {
        var backoff = FirstBackoff;
        while (!ct.IsCancellationRequested)
        {
            SetState(ConnectionState.Connecting, null);
            var welcomed = false;
            try
            {
                using var ws = new ClientWebSocket();
                await ws.ConnectAsync(SocketUri(server), ct);
                _ws = ws;
                await SendAsync("hello", new { device_id = deviceId, secret, version }, ct);
                using var pingStop = CancellationTokenSource.CreateLinkedTokenSource(ct);
                var pinger = PingAsync(pingStop.Token);
                try
                {
                    await foreach (var (type, payload) in Messages(ws, ct))
                    {
                        switch (type)
                        {
                            case "welcome":
                                Channel = payload.GetProperty("channel").GetString();
                                Settings = payload.GetProperty("settings").Deserialize<VoiceSettings>(Json);
                                welcomed = true;
                                backoff = FirstBackoff;
                                SetState(ConnectionState.Connected, Channel);
                                if (Settings is not null) SettingsChanged?.Invoke(Settings);
                                break;
                            case "settings":
                                Settings = payload.Deserialize<VoiceSettings>(Json);
                                if (Settings is not null) SettingsChanged?.Invoke(Settings);
                                break;
                            case "reply":
                                if (payload.Deserialize<Reply>(Json) is { } reply) ReplyReceived?.Invoke(reply);
                                break;
                        }
                    }
                }
                finally
                {
                    pingStop.Cancel();
                    await pinger.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
                    _ws = null;
                }
                if ((int?)ws.CloseStatus == CloseUnpaired)
                {
                    SetState(ConnectionState.Unpaired, ws.CloseStatusDescription);
                    return;
                }
                SetState(ConnectionState.Offline, ws.CloseStatusDescription ?? "Connection closed");
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex) when (ex is WebSocketException or HttpRequestException or IOException)
            {
                SetState(ConnectionState.Offline, ex.Message);
            }
            if (welcomed) backoff = FirstBackoff;
            var wait = backoff + TimeSpan.FromMilliseconds(Random.Shared.Next(0, (int)Math.Max(1, backoff.TotalMilliseconds / 4)));
            backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, MaxBackoff.Ticks));
            try { await Task.Delay(wait, ct); } catch (OperationCanceledException) { return; }
        }
    }

    /// <summary>Sends what the streamer said. False when not connected.</summary>
    public async Task<bool> SendTranscriptAsync(string requestId, string text, string via, CancellationToken ct = default)
    {
        if (State != ConnectionState.Connected) return false;
        try
        {
            await SendAsync("transcript", new { request_id = requestId, text, via }, ct);
            return true;
        }
        catch (Exception ex) when (ex is WebSocketException or InvalidOperationException or ObjectDisposedException)
        {
            return false;
        }
    }

    /// <summary>Sends a line of the app's log to the server's log. Dropped when not connected.</summary>
    public async Task SendLogAsync(string line)
    {
        if (State != ConnectionState.Connected) return;
        try { await SendAsync("log", new { line }, CancellationToken.None); }
        catch (Exception ex) when (ex is WebSocketException or InvalidOperationException or ObjectDisposedException) { }
    }

    void SetState(ConnectionState state, string? detail)
    {
        State = state;
        StateChanged?.Invoke(state, detail);
    }

    async Task PingAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            await Task.Delay(PingEvery, ct);
            await SendAsync("ping", new { }, ct);
        }
    }

    async Task SendAsync(string type, object payload, CancellationToken ct)
    {
        var ws = _ws ?? throw new InvalidOperationException("Not connected");
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new { type, payload }, Json);
        await _sendLock.WaitAsync(ct);
        try { await ws.SendAsync(bytes, WebSocketMessageType.Text, true, ct); }
        finally { _sendLock.Release(); }
    }

    static async IAsyncEnumerable<(string Type, JsonElement Payload)> Messages(ClientWebSocket ws, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        var buffer = new byte[16 * 1024];
        using var message = new MemoryStream();
        while (ws.State == WebSocketState.Open)
        {
            var result = await ws.ReceiveAsync(buffer, ct);
            if (result.MessageType == WebSocketMessageType.Close) yield break;
            message.Write(buffer, 0, result.Count);
            if (!result.EndOfMessage) continue;
            JsonElement root;
            try { root = JsonDocument.Parse(message.ToArray()).RootElement; }
            catch (JsonException) { message.SetLength(0); continue; }
            message.SetLength(0);
            if (root.TryGetProperty("type", out var type) && type.ValueKind == JsonValueKind.String)
                yield return (type.GetString()!, root.TryGetProperty("payload", out var p) ? p : default);
        }
    }
}
