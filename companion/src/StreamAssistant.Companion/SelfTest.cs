using System.Speech.AudioFormat;
using System.Speech.Synthesis;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>
/// `StreamAssistant.exe --selftest report.txt [model]`: speaks a question with a Windows voice,
/// runs it through the same speech detection, Whisper, and wake word steps as the microphone,
/// and writes what would have been sent. Used by CI on a Windows machine.
/// </summary>
static class SelfTest
{
    sealed class Capture : ITranscriptSink, ISpeaker
    {
        public readonly List<string> Sent = [];
        public Task<bool> SendTranscriptAsync(string requestId, string text, string via, CancellationToken ct = default)
        {
            Sent.Add($"{via}: {text}");
            return Task.FromResult(true);
        }
        public Task SpeakAsync(string text, CancellationToken ct) => Task.CompletedTask;
    }

    public static async Task<int> RunAsync(string reportPath, string model)
    {
        var report = new List<string>();
        try
        {
            var modelPath = await ModelStore.EnsureAsync(model, null, CancellationToken.None);
            report.Add($"model: {Path.GetFileName(modelPath)}");
            report.Add($"voices: {string.Join(", ", WindowsSpeaker.Voices())}");

            var audio = Speak("Proto, what game are we playing today?");
            report.Add($"spoken audio: {audio.Length / (double)SpeechSegmenter.SampleRate:0.0} s");
            var r = new Random(7);
            float[] Quiet(double s) => Enumerable.Range(0, (int)(s * SpeechSegmenter.SampleRate)).Select(_ => (float)(r.NextDouble() * 2 - 1) * 0.001f).ToArray();

            var segmenter = new SpeechSegmenter();
            var utterances = new[] { Quiet(1), audio, Quiet(2) }.SelectMany(p => segmenter.Push(p)).ToList();
            report.Add($"utterances: {utterances.Count}");

            using var whisper = new WhisperTranscriber(modelPath);
            whisper.SetHint("Proto");
            var capture = new Capture();
            var pipeline = new VoicePipeline(new Logging(whisper, report), capture, capture, () => "Proto", () => DateTimeOffset.UtcNow);
            foreach (var u in utterances) await pipeline.HandleUtteranceAsync(u, pushToTalk: false);
            report.AddRange(capture.Sent.Select(s => $"sent {s}"));

            // The built-in voice must say an answer clearly enough for Whisper to write it back down.
            using var voice = await BuiltInVoice.LoadAsync(BuiltInVoice.SpeakerFor(null), null, CancellationToken.None);
            var (spoken, rate) = voice.Render("Title updated: late night ranked.");
            report.Add($"built-in voice: {spoken.Length / (double)rate:0.0} s at {rate} Hz");
            var heardBack = await whisper.TranscribeAsync(Resample(spoken, rate, SpeechSegmenter.SampleRate), CancellationToken.None);
            report.Add($"whisper heard the voice: {heardBack}");

            var ok = capture.Sent.Count == 1 && capture.Sent[0].StartsWith("wake_word: ") && capture.Sent[0].Contains("game", StringComparison.OrdinalIgnoreCase)
                && heardBack.Contains("late night", StringComparison.OrdinalIgnoreCase);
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

    sealed class Logging(ITranscriber inner, List<string> report) : ITranscriber
    {
        public async Task<string> TranscribeAsync(float[] samples, CancellationToken ct)
        {
            var text = await inner.TranscribeAsync(samples, ct);
            report.Add($"whisper heard: {text}");
            return text;
        }
    }

    static float[] Resample(float[] input, int from, int to)
    {
        var output = new float[(int)((long)input.Length * to / from)];
        for (var i = 0; i < output.Length; i++)
        {
            var x = (double)i * from / to;
            var j = (int)x;
            var next = Math.Min(j + 1, input.Length - 1);
            output[i] = (float)(input[j] + (input[next] - input[j]) * (x - j));
        }
        return output;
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
