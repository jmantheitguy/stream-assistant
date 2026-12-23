using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion.Tests;

public class VoicePipelineTests
{
    sealed class Fake : ITranscriber, ITranscriptSink, ISpeaker
    {
        public Queue<string> Heard = new();
        public List<(string Text, string Via)> Sent = [];
        public bool Connected = true;
        public TaskCompletionSource? Talking;
        public List<string> Spoken = [];

        public Task<string> TranscribeAsync(float[] samples, CancellationToken ct) => Task.FromResult(Heard.Dequeue());
        public Task<bool> SendTranscriptAsync(string requestId, string text, string via, CancellationToken ct = default)
        {
            if (Connected) Sent.Add((text, via));
            return Task.FromResult(Connected);
        }
        public async Task SpeakAsync(Reply reply, CancellationToken ct)
        {
            Spoken.Add(reply.Text);
            if (Talking is not null) await Talking.Task;
        }
    }

    readonly Fake _fake = new();
    DateTimeOffset _now = new(2026, 12, 23, 20, 0, 0, TimeSpan.Zero);
    VoicePipeline Pipeline() => new(_fake, _fake, _fake, () => "Proto", () => _now);

    async Task Say(VoicePipeline p, string heard, bool pushToTalk = false)
    {
        _fake.Heard.Enqueue(heard);
        await p.HandleUtteranceAsync([0f], pushToTalk);
    }

    [Fact]
    public async Task OnlySpeechAddressedToTheBotIsSent()
    {
        var p = Pipeline();
        List<string> heard = [];
        p.Heard += heard.Add;
        await Say(p, "This boss is so hard.");
        await Say(p, "[BLANK_AUDIO]");
        await Say(p, "Proto, what's the best way to beat this boss?");
        Assert.Equal([("what's the best way to beat this boss?", "wake_word")], _fake.Sent);
        // Everything heard is reported, so a missed wake word shows up in the log.
        Assert.Equal(["This boss is so hard.", "", "Proto, what's the best way to beat this boss?"], heard);
    }

    [Fact]
    public async Task TheWakeWordAloneOpensAShortWindowForTheQuestion()
    {
        var p = Pipeline();
        var woke = 0;
        p.Woke += () => woke++;
        await Say(p, "Proto?");
        _now += TimeSpan.FromSeconds(3);
        await Say(p, "Clip that.");
        // The window closes after one question, and after twelve seconds.
        await Say(p, "and say hi to chat");
        await Say(p, "Proto.");
        _now += TimeSpan.FromSeconds(10); // as long as a real pause in testing took
        await Say(p, "What's the stream title?");
        await Say(p, "Proto.");
        _now += TimeSpan.FromSeconds(13);
        await Say(p, "never mind");
        Assert.Equal(3, woke);
        Assert.Equal([("Clip that.", "wake_word"), ("What's the stream title?", "wake_word")], _fake.Sent);
    }

    [Fact]
    public async Task PushToTalkSendsEverythingWithoutTheWakeWord()
    {
        var p = Pipeline();
        await Say(p, "Set the category to Just Chatting.", pushToTalk: true);
        Assert.Equal([("Set the category to Just Chatting.", "push_to_talk")], _fake.Sent);
    }

    [Fact]
    public async Task WhisperNonSpeechTagsAreDropped()
    {
        var p = Pipeline();
        await Say(p, "[BLANK_AUDIO]", pushToTalk: true);
        await Say(p, "(music) *laughs*", pushToTalk: true);
        Assert.Empty(_fake.Sent);
    }

    [Fact]
    public async Task NothingIsHeardWhileAnAnswerIsReadAloud()
    {
        var p = Pipeline();
        _fake.Talking = new TaskCompletionSource();
        var speaking = p.HandleReplyAsync(new Reply("r1", "Proto here, we are playing Celeste.", "answer", true));
        Assert.True(p.Speaking);
        await Say(p, "Proto here, we are playing Celeste."); // its own voice through the mic
        _fake.Talking.SetResult();
        await speaking;
        Assert.False(p.Speaking);
        Assert.Empty(_fake.Sent);
        Assert.Equal(["Proto here, we are playing Celeste."], _fake.Spoken);
    }

    [Fact]
    public async Task RepliesTheServerSaysNotToSpeakStayQuiet()
    {
        await Pipeline().HandleReplyAsync(new Reply("r1", "Title updated", "command", false));
        Assert.Empty(_fake.Spoken);
    }

    [Fact]
    public async Task OfflineQuestionsAreReported()
    {
        var p = Pipeline();
        string? notice = null;
        p.Notice += n => notice = n;
        _fake.Connected = false;
        await Say(p, "Proto, are you there?");
        Assert.Contains("Not connected", notice);
    }
}
