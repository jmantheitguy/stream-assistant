using System.Speech.Synthesis;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>Reads answers aloud with a voice built into Windows. Nothing is downloaded or sent anywhere.</summary>
public sealed class WindowsSpeaker : ISpeaker, IDisposable
{
    readonly SpeechSynthesizer _synth = new();

    public WindowsSpeaker() => _synth.SetOutputToDefaultAudioDevice();

    public static string[] Voices()
    {
        using var s = new SpeechSynthesizer();
        return s.GetInstalledVoices().Where(v => v.Enabled).Select(v => v.VoiceInfo.Name).ToArray();
    }

    public void Configure(string? voice, int rate, int volume)
    {
        if (voice is not null && Voices().Contains(voice)) _synth.SelectVoice(voice);
        _synth.Rate = Math.Clamp(rate, -10, 10);
        _synth.Volume = Math.Clamp(volume, 0, 100);
    }

    public Task SpeakAsync(string text, CancellationToken ct)
    {
        var done = new TaskCompletionSource();
        void Completed(object? s, SpeakCompletedEventArgs e) => done.TrySetResult();
        _synth.SpeakCompleted += Completed;
        var prompt = _synth.SpeakAsync(text);
        ct.Register(() => _synth.SpeakAsyncCancel(prompt));
        return done.Task.ContinueWith(_ => _synth.SpeakCompleted -= Completed, TaskScheduler.Default);
    }

    public void Dispose() => _synth.Dispose();
}
