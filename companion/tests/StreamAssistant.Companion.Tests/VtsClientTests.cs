using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion.Tests;

/// <summary>A stand-in for VTube Studio's plugin API, answering the way its docs describe.</summary>
sealed class FakeVts : IAsyncDisposable
{
    readonly WebApplication _app;
    public readonly ConcurrentQueue<JsonElement> Requests = new();
    public readonly string[] Hotkeys = ["Spin", "Laugh"];
    /// <summary>What the streamer clicks on the plugin prompt.</summary>
    public bool Allow = true;
    /// <summary>Tokens VTube Studio still accepts.</summary>
    public readonly HashSet<string> Valid = [];
    public int Prompts;
    public Uri Url { get; }

    public FakeVts()
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        _app = builder.Build();
        _app.UseWebSockets();
        _app.Map("/", async (HttpContext c) =>
        {
            using var ws = await c.WebSockets.AcceptWebSocketAsync();
            var buffer = new byte[8192];
            while (ws.State == WebSocketState.Open)
            {
                WebSocketReceiveResult r;
                try { r = await ws.ReceiveAsync(buffer, CancellationToken.None); }
                catch (WebSocketException) { break; }
                if (r.MessageType == WebSocketMessageType.Close) break;
                var msg = JsonDocument.Parse(buffer.AsMemory(0, r.Count)).RootElement.Clone();
                Requests.Enqueue(msg);
                var id = msg.GetProperty("requestID").GetString()!;
                var data = msg.GetProperty("data");
                switch (msg.GetProperty("messageType").GetString())
                {
                    case "AuthenticationTokenRequest":
                        Prompts++;
                        if (Allow)
                        {
                            Valid.Add("token-1");
                            await Answer(ws, id, "AuthenticationTokenResponse", new { authenticationToken = "token-1" });
                        }
                        else await Answer(ws, id, "APIError", new { errorID = VtsClient.ErrorUserDenied, message = "User has denied API access for your plugin." });
                        break;
                    case "AuthenticationRequest":
                        var ok = Valid.Contains(data.GetProperty("authenticationToken").GetString()!);
                        await Answer(ws, id, "AuthenticationResponse", new { authenticated = ok, reason = ok ? "Token valid." : "Token invalid." });
                        break;
                    case "HotkeysInCurrentModelRequest":
                        await Answer(ws, id, "HotkeysInCurrentModelResponse", new
                        {
                            modelLoaded = true,
                            modelName = "Proto v3",
                            modelID = "m1",
                            availableHotkeys = Hotkeys.Select((h, i) => new { name = h, type = "ToggleExpression", hotkeyID = $"id{i}" }),
                        });
                        break;
                    case "HotkeyTriggerRequest":
                        var hotkey = data.GetProperty("hotkeyID").GetString()!;
                        if (Hotkeys.Contains(hotkey, StringComparer.OrdinalIgnoreCase)) await Answer(ws, id, "HotkeyTriggerResponse", new { hotkeyID = hotkey });
                        else await Answer(ws, id, "APIError", new { errorID = 202, message = "No hotkey with that name" });
                        break;
                }
            }
        });
        _app.StartAsync().GetAwaiter().GetResult();
        var http = new Uri(_app.Urls.First());
        Url = new UriBuilder(http) { Scheme = "ws" }.Uri;
    }

    static Task Answer(WebSocket ws, string id, string type, object data) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { apiName = "VTubeStudioPublicAPI", apiVersion = "1.0", requestID = id, messageType = type, data })), WebSocketMessageType.Text, true, CancellationToken.None);

    public string[] Types() => Requests.Select(r => r.GetProperty("messageType").GetString()!).ToArray();

    public async ValueTask DisposeAsync() => await _app.DisposeAsync();
}

public class VtsClientTests
{
    static async Task Until(Func<bool> check)
    {
        var end = DateTime.UtcNow.AddSeconds(5);
        while (!check())
        {
            if (DateTime.UtcNow > end) throw new TimeoutException();
            await Task.Delay(20);
        }
    }

    [Fact]
    public async Task AsksOnceToBeAllowedThenListsAndRunsHotkeys()
    {
        await using var vts = new FakeVts();
        string? saved = null;
        var client = new VtsClient(vts.Url, () => saved, t => saved = t);
        using var cts = new CancellationTokenSource();
        var run = client.RunAsync(cts.Token);

        await Until(() => client.State == VtsState.Connected);
        Assert.Equal("token-1", saved);
        Assert.Equal("Proto v3", client.Model);
        Assert.Equal(["Spin", "Laugh"], client.Hotkeys);
        // Every request names the plugin the same way, so VTube Studio shows one entry for it.
        var prompt = vts.Requests.First().GetProperty("data");
        Assert.Equal(VtsClient.PluginName, prompt.GetProperty("pluginName").GetString());

        Assert.True(await client.TriggerAsync("Spin", CancellationToken.None));
        Assert.False(await client.TriggerAsync("Self Destruct", CancellationToken.None));
        var triggered = vts.Requests.Where(r => r.GetProperty("messageType").GetString() == "HotkeyTriggerRequest").Select(r => r.GetProperty("data").GetProperty("hotkeyID").GetString());
        Assert.Equal(["Spin", "Self Destruct"], triggered);

        cts.Cancel();
        await run;
        Assert.Equal(VtsState.Off, client.State);
        Assert.False(await client.TriggerAsync("Spin", CancellationToken.None));

        // Next start: the saved token is used, and VTube Studio doesn't ask again.
        var again = new VtsClient(vts.Url, () => saved, t => saved = t);
        using var cts2 = new CancellationTokenSource();
        var run2 = again.RunAsync(cts2.Token);
        await Until(() => again.State == VtsState.Connected);
        Assert.Equal(1, vts.Prompts);
        cts2.Cancel();
        await run2;
    }

    [Fact]
    public async Task ARevokedTokenAsksAgainAndADenialStopsAsking()
    {
        await using var vts = new FakeVts { Allow = false };
        string? saved = "revoked";
        var client = new VtsClient(vts.Url, () => saved, t => saved = t);
        using var cts = new CancellationTokenSource();
        var run = client.RunAsync(cts.Token);
        await Until(() => client.State == VtsState.Denied);
        Assert.Null(saved);
        Assert.Equal(["AuthenticationRequest", "AuthenticationTokenRequest"], vts.Types());
        // It doesn't keep showing the prompt after a denial.
        await Task.Delay(200);
        Assert.Equal(1, vts.Prompts);
        cts.Cancel();
        await run;
    }

    [Fact]
    public async Task WithoutVTubeStudioItKeepsTrying()
    {
        VtsClient.RetryEvery = TimeSpan.FromMilliseconds(50);
        // A port nothing listens on, like VTube Studio closed or its API turned off.
        var client = new VtsClient(new Uri("ws://127.0.0.1:9"), () => null, _ => { });
        var states = new ConcurrentQueue<VtsState>();
        client.Changed += c => states.Enqueue(c.State);
        using var cts = new CancellationTokenSource();
        var run = client.RunAsync(cts.Token);
        await Until(() => states.Count(s => s == VtsState.NotRunning) >= 2);
        cts.Cancel();
        await run;
    }

    [Fact]
    public void OnlyHotkeysOnTheAllowedListMayRun()
    {
        var on = new VoiceSettings("Proto", true, false, VtsEnabled: true, VtsHotkeys: ["Spin"]);
        Assert.True(VtsClient.MayRun(on, "Spin"));
        Assert.False(VtsClient.MayRun(on, "spin"));
        Assert.False(VtsClient.MayRun(on, "Laugh"));
        Assert.False(VtsClient.MayRun(on with { VtsEnabled = false }, "Spin"));
        Assert.False(VtsClient.MayRun(null, "Spin"));
    }

    [Fact]
    public async Task TheServerConnectionCarriesTriggersAndTheVtsStatus()
    {
        await using var server = new FakeServer();
        var client = new CompanionClient(server.Url, "dev-1", "s3cret", "0.3.0");
        var triggers = new ConcurrentQueue<VtsTrigger>();
        client.VtsTriggerReceived += triggers.Enqueue;
        using var cts = new CancellationTokenSource();
        var run = client.RunAsync(cts.Token);
        await Until(() => client.State == ConnectionState.Connected);

        server.Sockets.TryPeek(out var ws);
        await FakeServer.Send(ws!, "settings", new { wake_word = "Proto", speak_replies = true, post_to_chat = false, vts_enabled = true, vts_hotkeys = new[] { "Spin" } });
        await Until(() => client.Settings?.VtsEnabled == true);
        Assert.Equal(["Spin"], client.Settings!.VtsHotkeys!);
        await FakeServer.Send(ws!, "vts_trigger", new { request_id = "t1", hotkey = "Spin" });
        await Until(() => !triggers.IsEmpty);
        Assert.Equal(new VtsTrigger("t1", "Spin"), triggers.Single());

        await client.SendVtsStatusAsync(VtsState.NeedsApproval, null, []);
        await client.SendVtsResultAsync("t1", true);
        await Until(() => server.Received.Any(m => m.GetProperty("type").GetString() == "vts_result"));
        var status = server.Received.Single(m => m.GetProperty("type").GetString() == "vts_status").GetProperty("payload");
        Assert.Equal("needs_approval", status.GetProperty("state").GetString());
        var result = server.Received.Single(m => m.GetProperty("type").GetString() == "vts_result").GetProperty("payload");
        Assert.True(result.GetProperty("ok").GetBoolean());
        cts.Cancel();
        await run;
    }
}
