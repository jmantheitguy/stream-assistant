using System.Speech.AudioFormat;
using System.Speech.Synthesis;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>
/// `StreamAssistant.exe --selftest report.txt`: speaks a question with a Windows voice, runs it
/// through the same speech detection as the microphone, checks the audio fits what the server
/// accepts, and runs the wake word step on the words the server would send back. It also plays
/// answer audio through the speaker's decoding and removes old models from a scratch folder.
/// Used by CI on a Windows machine; nothing here needs the network.
/// </summary>
static class SelfTest
{
    sealed class Capture(List<string> report) : ITranscriber, ITranscriptSink, ISpeaker
    {
        public readonly List<string> Sent = [];
        public Task<string> TranscribeAsync(float[] samples, CancellationToken ct)
        {
            var bytes = CompanionClient.ToPcm16(samples).Length;
            report.Add($"audio sent: {bytes} bytes ({samples.Length / (double)SpeechSegmenter.SampleRate:0.0} s)");
            // What ElevenLabs writes for the spoken question; the server sends it back as is.
            return Task.FromResult(bytes is >= 3_200 and <= 640_000 ? "Proto, what game are we playing today?" : "");
        }
        public Task<bool> SendTranscriptAsync(string requestId, string text, string via, CancellationToken ct = default)
        {
            Sent.Add($"{via}: {text}");
            return Task.FromResult(true);
        }
        public Task SpeakAsync(Reply reply, CancellationToken ct) => Task.CompletedTask;
    }

    public static async Task<int> RunAsync(string reportPath)
    {
        var report = new List<string>();
        try
        {
            report.Add($"voices: {string.Join(", ", WindowsSpeaker.Voices())}");
            var audio = Speak("Proto, what game are we playing today?");
            report.Add($"spoken audio: {audio.Length / (double)SpeechSegmenter.SampleRate:0.0} s");
            var r = new Random(7);
            float[] Quiet(double s) => Enumerable.Range(0, (int)(s * SpeechSegmenter.SampleRate)).Select(_ => (float)(r.NextDouble() * 2 - 1) * 0.001f).ToArray();

            var segmenter = new SpeechSegmenter();
            var utterances = new[] { Quiet(1), audio, Quiet(2) }.SelectMany(p => segmenter.Push(p)).ToList();
            report.Add($"utterances: {utterances.Count}");

            var capture = new Capture(report);
            var pipeline = new VoicePipeline(capture, capture, capture, () => "Proto", () => DateTimeOffset.UtcNow);
            foreach (var u in utterances) await pipeline.HandleUtteranceAsync(u, pushToTalk: false);
            report.AddRange(capture.Sent.Select(s => $"sent {s}"));

            // Answer audio arrives as 16-bit PCM; half volume halves every sample.
            using var speaker = new AnswerSpeaker(new WindowsSpeaker(), 50);
            var decoded = speaker.Samples([0x00, 0x40, 0x00, 0xC0]);
            report.Add($"answer audio decoded: {string.Join(", ", decoded)}");

            var scratch = Path.Combine(Path.GetTempPath(), $"sa-selftest-{Guid.NewGuid():N}");
            Directory.CreateDirectory(Path.Combine(scratch, "models"));
            File.WriteAllBytes(Path.Combine(scratch, "models", "ggml-base.en.bin"), new byte[2 * 1024 * 1024]);
            Directory.CreateDirectory(Path.Combine(scratch, "voices", "piper"));
            var freed = AnswerSpeaker.RemoveOldModels(scratch);
            var leftover = Directory.EnumerateFileSystemEntries(scratch).Count();
            Directory.Delete(scratch, true);
            report.Add($"old models removed: {freed} MB, {leftover} left");

            var ok = utterances.Count == 1 && capture.Sent is ["wake_word: what game are we playing today?"]
                && decoded is [0.25f, -0.25f] && freed == 2 && leftover == 0;
            report.Add(ok ? "PASS" : "FAIL");
            return ok ? 0 : 1;
        }
        catch (Exception ex)
        {
            report.Add($"FAIL: {ex}");
            return 1;
        }
        finally
        {
            File.WriteAllLines(reportPath, report);
        }
    }

    static float[] Speak(string text)
    {
        using var synth = new SpeechSynthesizer();
        using var stream = new MemoryStream();
        synth.SetOutputToAudioStream(stream, new SpeechAudioFormatInfo(SpeechSegmenter.SampleRate, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
        synth.Speak(text);
        var bytes = stream.ToArray();
        var samples = new float[bytes.Length / 2];
        for (var i = 0; i < samples.Length; i++) samples[i] = BitConverter.ToInt16(bytes, i * 2) / 32768f;
        return samples;
    }
}
