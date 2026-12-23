using System.Text.RegularExpressions;

namespace StreamAssistant.Companion.Core;

/// <summary>Turns speech into text. In the app this is the server, which uses ElevenLabs.</summary>
public interface ITranscriber
{
    Task<string> TranscribeAsync(float[] samples, CancellationToken ct);
}

/// <summary>Reads an answer aloud: the ElevenLabs audio sent with it, or a Windows voice without it.</summary>
public interface ISpeaker
{
    Task SpeakAsync(Reply reply, CancellationToken ct);
}

/// <summary>Where questions go: the server connection.</summary>
public interface ITranscriptSink
{
    Task<bool> SendTranscriptAsync(string requestId, string text, string via, CancellationToken ct = default);
}

/// <summary>
/// Decides what to do with each utterance. Push-to-talk sends everything said. Otherwise only
/// speech that starts with the wake word is sent, minus the wake word; saying just the wake word
/// opens a short window for the question. Nothing is heard while an answer is being read aloud,
/// so the app never answers its own voice.
/// </summary>
public sealed partial class VoicePipeline(ITranscriber transcriber, ITranscriptSink sink, ISpeaker speaker, Func<string> wakeWord, Func<DateTimeOffset> now)
{
    public static readonly TimeSpan FollowUpWindow = TimeSpan.FromSeconds(12);

    DateTimeOffset _followUpUntil = DateTimeOffset.MinValue;
    int _speaking;

    /// <summary>The wake word was heard on its own; the app plays a sound.</summary>
    public event Action? Woke;
    /// <summary>What was written down for each utterance, before any wake word check (empty when it found no words).</summary>
    public event Action<string>? Heard;
    /// <summary>A question or command went to the server.</summary>
    public event Action<string>? Sent;
    /// <summary>Something to show the streamer, such as "Not connected".</summary>
    public event Action<string>? Notice;

    public bool Speaking => Volatile.Read(ref _speaking) > 0;

    // Speech to text writes tags like [BLANK_AUDIO], (music), or *laughs* for non-speech.
    [GeneratedRegex(@"\[[^\]]*\]|\([^)]*\)|\*[^*]*\*")]
    private static partial Regex NonSpeech();

    public async Task HandleUtteranceAsync(float[] samples, bool pushToTalk, CancellationToken ct = default)
    {
        if (Speaking) return;
        var text = NonSpeech().Replace(await transcriber.TranscribeAsync(samples, ct), " ").Trim();
        Heard?.Invoke(text);
        if (text.Length == 0 || !text.Any(char.IsLetterOrDigit)) return;

        string question;
        string via;
        if (pushToTalk)
        {
            (question, via) = (text, "push_to_talk");
        }
        else if (WakeWord.Match(text, wakeWord()) is { } after)
        {
            if (after.Length == 0)
            {
                _followUpUntil = now() + FollowUpWindow;
                Woke?.Invoke();
                return;
            }
            (question, via) = (after, "wake_word");
        }
        else if (now() <= _followUpUntil)
        {
            (question, via) = (text, "wake_word");
        }
        else return;

        _followUpUntil = DateTimeOffset.MinValue;
        if (await sink.SendTranscriptAsync(Guid.NewGuid().ToString("N"), question, via, ct)) Sent?.Invoke(question);
        else Notice?.Invoke("Not connected to Stream Assistant, so that wasn't sent.");
    }

    public async Task HandleReplyAsync(Reply reply, CancellationToken ct = default)
    {
        if (!reply.Speak) return;
        Interlocked.Increment(ref _speaking);
        try { await speaker.SpeakAsync(reply, ct); }
        finally { Interlocked.Decrement(ref _speaking); }
    }
}
