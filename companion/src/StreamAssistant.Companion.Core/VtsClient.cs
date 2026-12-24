using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;

namespace StreamAssistant.Companion.Core;

public enum VtsState { Off, Connecting, NeedsApproval, Denied, NotRunning, Connected }

/// <summary>VTube Studio answered a request with an error, such as an unknown hotkey.</summary>
public sealed class VtsException(int errorId, string message) : Exception(message)
{
    public int ErrorId { get; } = errorId;
}

/// <summary>
/// A VTube Studio plugin, through its public API on this PC (ws://localhost:8001 by default).
/// The first time, VTube Studio asks the streamer to allow it; the token it then gives is kept
/// and reused. It lists the current model's hotkeys and runs them by name. When VTube Studio
/// isn't running or its API is off, it tries again every few seconds.
/// Docs: https://github.com/DenchiSoft/VTubeStudio
/// </summary>
public sealed class VtsClient(Uri endpoint, Func<string?> loadToken, Action<string?> saveToken)
{
    public const string PluginName = "Stream Assistant";
    public const string PluginDeveloper = "Johnathan The IT Guy";
    /// <summary>VTube Studio's error when the streamer clicks Deny on the plugin prompt.</summary>
    public const int ErrorUserDenied = 50;

    public static TimeSpan RetryEvery { get; set; } = TimeSpan.FromSeconds(10);
    public static TimeSpan RefreshEvery { get; set; } = TimeSpan.FromSeconds(15);
    public static TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(10);

    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> _waiting = new();
    readonly SemaphoreSlim _sendLock = new(1, 1);
    ClientWebSocket? _ws;

    /// <summary>Whether the server may have this hotkey run: only names on the allowed list it sent, exactly.</summary>
    public static bool MayRun(VoiceSettings? settings, string hotkey) =>
        settings is { VtsEnabled: true, VtsHotkeys: { } allowed } && allowed.Contains(hotkey, StringComparer.Ordinal);

    public VtsState State { get; private set; } = VtsState.Off;
    public string? Model { get; private set; }
    public IReadOnlyList<string> Hotkeys { get; private set; } = [];

    /// <summary>The connection, model, or hotkey list changed.</summary>
    public event Action<VtsClient>? Changed;

    /// <summary>Stays connected until cancelled. After the streamer denies it, it waits to be restarted.</summary>
    public async Task RunAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                Set(VtsState.Connecting, null, []);
                try
                {
                    using var ws = new ClientWebSocket();
                    await ws.ConnectAsync(endpoint, ct);
                    _ws = ws;
                    var reader = ReadAsync(ws, ct);
                    try
                    {
                        if (!await AuthenticateAsync(ct))
                        {
                            Set(VtsState.Denied, null, []);
                            await Task.Delay(Timeout.Infinite, ct);
                        }
                        while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                        {
                            await RefreshAsync(ct);
                            await Task.WhenAny(reader, Task.Delay(RefreshEvery, ct));
                            if (reader.IsCompleted) break;
                        }
                    }
                    finally { _ws = null; }
                }
                // Not running, closed, or an answer this version doesn't understand: try again later.
                catch (Exception ex) when (ex is WebSocketException or HttpRequestException or IOException or TimeoutException or VtsException or InvalidOperationException or KeyNotFoundException) { }
                if (ct.IsCancellationRequested) break;
                Set(VtsState.NotRunning, null, []);
                await Task.Delay(RetryEvery, ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        Set(VtsState.Off, null, []);
    }

    /// <summary>Runs a hotkey of the current model by name. False when VTube Studio isn't connected or refuses.</summary>
    public async Task<bool> TriggerAsync(string hotkey, CancellationToken ct)
    {
        if (State != VtsState.Connected) return false;
        try
        {
            await RequestAsync("HotkeyTriggerRequest", new { hotkeyID = hotkey }, ct);
            return true;
        }
        catch (Exception ex) when (ex is VtsException or WebSocketException or InvalidOperationException or TimeoutException) { return false; }
    }

    /// <summary>Uses the saved token, or asks the streamer once in VTube Studio. False when they denied it.</summary>
    async Task<bool> AuthenticateAsync(CancellationToken ct)
    {
        var token = loadToken();
        if (token is not null)
        {
            var auth = await RequestAsync("AuthenticationRequest", new { pluginName = PluginName, pluginDeveloper = PluginDeveloper, authenticationToken = token }, ct);
            if (auth.TryGetProperty("authenticated", out var ok) && ok.GetBoolean()) return true;
            saveToken(null); // revoked in VTube Studio: ask again
        }
        Set(VtsState.NeedsApproval, null, []);
        JsonElement granted;
        try
        {
            // VTube Studio shows its prompt and answers once the streamer clicks, however long that takes.
            granted = await RequestAsync("AuthenticationTokenRequest", new { pluginName = PluginName, pluginDeveloper = PluginDeveloper }, ct, Timeout.InfiniteTimeSpan);
        }
        catch (VtsException ex) when (ex.ErrorId == ErrorUserDenied) { return false; }
        token = granted.GetProperty("authenticationToken").GetString()!;
        saveToken(token);
        var again = await RequestAsync("AuthenticationRequest", new { pluginName = PluginName, pluginDeveloper = PluginDeveloper, authenticationToken = token }, ct);
        return again.TryGetProperty("authenticated", out var yes) && yes.GetBoolean();
    }

    async Task RefreshAsync(CancellationToken ct)
    {
        var data = await RequestAsync("HotkeysInCurrentModelRequest", new { }, ct);
        var loaded = data.TryGetProperty("modelLoaded", out var l) && l.GetBoolean();
        var model = loaded && data.TryGetProperty("modelName", out var n) ? n.GetString() : null;
        var hotkeys = loaded && data.TryGetProperty("availableHotkeys", out var list)
            ? list.EnumerateArray().Select(h => h.GetProperty("name").GetString() ?? "").Where(h => h.Length > 0).Distinct().ToList()
            : [];
        Set(VtsState.Connected, model, hotkeys);
    }

    async Task<JsonElement> RequestAsync(string type, object data, CancellationToken ct, TimeSpan? timeout = null)
    {
        var ws = _ws ?? throw new InvalidOperationException("Not connected to VTube Studio");
        var id = Guid.NewGuid().ToString("N");
        var done = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _waiting[id] = done;
        try
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new { apiName = "VTubeStudioPublicAPI", apiVersion = "1.0", requestID = id, messageType = type, data }, Json);
            await _sendLock.WaitAsync(ct);
            try { await ws.SendAsync(bytes, WebSocketMessageType.Text, true, ct); }
            finally { _sendLock.Release(); }
            return await done.Task.WaitAsync(timeout ?? RequestTimeout, ct);
        }
        finally { _waiting.TryRemove(id, out _); }
    }

    async Task ReadAsync(ClientWebSocket ws, CancellationToken ct)
    {
        var buffer = new byte[16 * 1024];
        using var message = new MemoryStream();
        try
        {
            while (ws.State == WebSocketState.Open)
            {
                var result = await ws.ReceiveAsync(buffer, ct);
                if (result.MessageType == WebSocketMessageType.Close) return;
                message.Write(buffer, 0, result.Count);
                if (!result.EndOfMessage) continue;
                JsonElement root;
                try { root = JsonDocument.Parse(message.ToArray()).RootElement.Clone(); }
                catch (JsonException) { message.SetLength(0); continue; }
                message.SetLength(0);
                if (!root.TryGetProperty("requestID", out var rid) || rid.GetString() is not { } id || !_waiting.TryGetValue(id, out var waiting)) continue;
                var data = root.TryGetProperty("data", out var d) ? d : default;
                if (root.TryGetProperty("messageType", out var mt) && mt.GetString() == "APIError")
                    waiting.TrySetException(new VtsException(data.TryGetProperty("errorID", out var e) ? e.GetInt32() : -1, data.TryGetProperty("message", out var m) ? m.GetString() ?? "" : ""));
                else waiting.TrySetResult(data);
            }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException) { }
        finally
        {
            // Nothing more will answer, including a prompt the streamer hasn't clicked yet.
            foreach (var id in _waiting.Keys)
                if (_waiting.TryRemove(id, out var w)) w.TrySetException(new WebSocketException("VTube Studio disconnected"));
        }
    }

    void Set(VtsState state, string? model, IReadOnlyList<string> hotkeys)
    {
        var changed = state != State || model != Model || !hotkeys.SequenceEqual(Hotkeys);
        State = state;
        Model = model;
        Hotkeys = hotkeys;
        if (changed) Changed?.Invoke(this);
    }
}
