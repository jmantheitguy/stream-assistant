using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion.Tests;

/// <summary>A stand-in for the Stream Assistant server's pairing route and companion socket.</summary>
sealed class FakeServer : IAsyncDisposable
{
    readonly WebApplication _app;
    public readonly ConcurrentQueue<JsonElement> Received = new();
    public readonly ConcurrentQueue<WebSocket> Sockets = new();
    public int Connections;
    /// <summary>What the server does with a hello: reply with welcome, or close as unpaired.</summary>
    public bool AcceptHello = true;
    public Uri Url { get; }

    public FakeServer()
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        _app = builder.Build();
        _app.UseWebSockets();
        _app.MapPost("/api/companion/pair", async (HttpContext c) =>
        {
            var body = await JsonSerializer.DeserializeAsync<JsonElement>(c.Request.Body);
            if (body.GetProperty("code").GetString() != "ABCD-EFGH")
            {
                c.Response.StatusCode = 400;
                await c.Response.WriteAsJsonAsync(new { detail = "That code is wrong or expired." });
                return;
            }
            c.Response.StatusCode = 201;
            await c.Response.WriteAsJsonAsync(new { device_id = "dev-1", secret = "s3cret", channel = "synthe" });
        });
        _app.Map("/api/companion/ws", async (HttpContext c) =>
        {
            using var ws = await c.WebSockets.AcceptWebSocketAsync();
            Interlocked.Increment(ref Connections);
            Sockets.Enqueue(ws);
            var buffer = new byte[8192];
            using var whole = new MemoryStream();
            while (ws.State == WebSocketState.Open)
            {
                WebSocketReceiveResult r;
                try { r = await ws.ReceiveAsync(buffer, CancellationToken.None); }
                catch (WebSocketException) { break; }
                if (r.MessageType == WebSocketMessageType.Close) break;
                whole.Write(buffer, 0, r.Count);
                if (!r.EndOfMessage) continue;
                var msg = JsonDocument.Parse(whole.ToArray()).RootElement.Clone();
                whole.SetLength(0);
                Received.Enqueue(msg);
                var type = msg.GetProperty("type").GetString();
                if (type == "hello")
                {
                    if (!AcceptHello || msg.GetProperty("payload").GetProperty("secret").GetString() != "s3cret")
                    {
                        await ws.CloseAsync((WebSocketCloseStatus)CompanionClient.CloseUnpaired, "Not paired", CancellationToken.None);
                        break;
                    }
                    await Send(ws, "welcome", new { channel = "synthe", settings = new { wake_word = "Proto", speak_replies = true, post_to_chat = false } });
                }
                else if (type == "transcript")
                {
                    var p = msg.GetProperty("payload");
                    await Send(ws, "reply", new { request_id = p.GetProperty("request_id").GetString(), text = $"You said: {p.GetProperty("text").GetString()}", kind = "answer", speak = true });
                }
                else if (type == "audio")
                {
                    // Like the server: write down the speech, or say why not.
                    var p = msg.GetProperty("payload");
                    var pcm = Convert.FromBase64String(p.GetProperty("pcm").GetString()!);
                    var id = p.GetProperty("request_id").GetString();
                    if (pcm.Length < 3_200) await Send(ws, "heard", new { request_id = id, text = "", error = "That was too short or too long to write down." });
                    else await Send(ws, "heard", new { request_id = id, text = $"Proto, I said {pcm.Length} bytes" });
                }
                else if (type == "ping") await Send(ws, "pong", new { });
            }
        });
        _app.StartAsync().GetAwaiter().GetResult();
        Url = new Uri(_app.Urls.First());
    }

    public static Task Send(WebSocket ws, string type, object payload) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { type, payload })), WebSocketMessageType.Text, true, CancellationToken.None);

    public async ValueTask DisposeAsync() => await _app.DisposeAsync();
}

public class CompanionClientTests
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
    public async Task PairsWithTheCodeAndReportsAWrongOne()
    {
        await using var server = new FakeServer();
        using var http = new HttpClient();
        var paired = await CompanionClient.PairAsync(http, server.Url, "ABCD-EFGH", "Streaming PC");
        Assert.Equal(new PairResult("dev-1", "s3cret", "synthe"), paired);
        var wrong = await Assert.ThrowsAsync<PairingException>(() => CompanionClient.PairAsync(http, server.Url, "WRONG", "PC"));
        Assert.Equal("That code is wrong or expired.", wrong.Message);
    }

    [Fact]
    public async Task SaysHelloSendsQuestionsAndGetsRepliesAndSettings()
    {
        await using var server = new FakeServer();
        var client = new CompanionClient(server.Url, "dev-1", "s3cret", "0.1.0");
        var replies = new ConcurrentQueue<Reply>();
        var settings = new ConcurrentQueue<VoiceSettings>();
        client.ReplyReceived += replies.Enqueue;
        client.SettingsChanged += settings.Enqueue;
        using var cts = new CancellationTokenSource();
        var run = client.RunAsync(cts.Token);

        await Until(() => client.State == ConnectionState.Connected);
        Assert.Equal("synthe", client.Channel);
        Assert.Equal(new VoiceSettings("Proto", true, false), client.Settings);
        var hello = server.Received.First().GetProperty("payload");
        Assert.Equal("dev-1", hello.GetProperty("device_id").GetString());
        Assert.Equal("0.1.0", hello.GetProperty("version").GetString());

        // Speech goes to the server as 16-bit PCM and the words come back; an error explains itself.
        var second = Enumerable.Range(0, 16_000).Select(i => MathF.Sin(i / 10f) * 0.5f).ToArray();
        Assert.Equal("Proto, I said 32000 bytes", await client.TranscribeAsync(second, CancellationToken.None));
        var tooShort = await Assert.ThrowsAsync<TranscriptionException>(() => client.TranscribeAsync(new float[100], CancellationToken.None));
        Assert.Contains("too short", tooShort.Message);
        Assert.Equal(new byte[] { 0xFF, 0x7F, 0x01, 0x80, 0x00, 0x00, 0x00, 0x40 }, CompanionClient.ToPcm16([1f, -1f, 0f, 0.5f]));

        Assert.True(await client.SendTranscriptAsync("r1", "what game is this?", "wake_word"));
        await Until(() => !replies.IsEmpty);
        Assert.Equal(new Reply("r1", "You said: what game is this?", "answer", true), replies.Single());

        server.Sockets.TryPeek(out var ws);
        await FakeServer.Send(ws!, "settings", new { wake_word = "Synthe", speak_replies = false, post_to_chat = true, share_log = true });
        await Until(() => settings.Count == 2);
        Assert.Equal(new VoiceSettings("Synthe", false, true, ShareLog: true), client.Settings);

        // A shared log line reaches the server as a "log" message.
        await client.SendLogAsync("Heard: \"Protow\"");
        await Until(() => server.Received.Any(m => m.GetProperty("type").GetString() == "log"));
        Assert.Equal("Heard: \"Protow\"", server.Received.Single(m => m.GetProperty("type").GetString() == "log").GetProperty("payload").GetProperty("line").GetString());

        cts.Cancel();
        await run;
    }

    [Fact]
    public async Task ReconnectsAfterADropAndStopsWhenNoLongerPaired()
    {
        CompanionClient.FirstBackoff = TimeSpan.FromMilliseconds(50);
        await using var server = new FakeServer();
        var client = new CompanionClient(server.Url, "dev-1", "s3cret", "0.1.0");
        var states = new ConcurrentQueue<ConnectionState>();
        client.StateChanged += (s, _) => states.Enqueue(s);
        var run = client.RunAsync(CancellationToken.None);
        await Until(() => client.State == ConnectionState.Connected);

        // The server restarts (a deploy): the app comes back by itself.
        server.Sockets.TryDequeue(out var first);
        first!.Abort();
        await Until(() => server.Connections == 2 && client.State == ConnectionState.Connected);

        // The device was removed on the dashboard: after the next drop the server answers the
        // hello with 4401, and the app stops instead of retrying.
        server.AcceptHello = false;
        server.Sockets.TryDequeue(out var second);
        second!.Abort();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(ConnectionState.Unpaired, client.State);
        Assert.False(await client.SendTranscriptAsync("r9", "hello?", "push_to_talk"));
        await Assert.ThrowsAsync<TranscriptionException>(() => client.TranscribeAsync(new float[16_000], CancellationToken.None));
    }
}
