using System.Formats.Tar;
using ICSharpCode.SharpZipLib.BZip2;
using NAudio.Wave;
using SherpaOnnx;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>
/// The app's own neural voice, so answers sound the same on every PC whatever voices Windows has
/// (and under Wine, which has none). It is Piper's LibriTTS-R voice (CC BY 4.0) run by
/// sherpa-onnx on the CPU, downloaded once (about 80 MB) into %LOCALAPPDATA%\StreamAssistant\voices.
/// </summary>
public sealed class BuiltInVoice : ISpeaker, IDisposable
{
    const string Name = "vits-piper-en_US-libritts_r-medium";
    const string Url = $"https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/{Name}.tar.bz2";
    static readonly string Folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamAssistant", "voices");

    /// <summary>Settings values and the LibriTTS-R speakers they use. The first is the default.</summary>
    public static readonly (string Id, string Label, int Speaker)[] Choices =
    [
        ("builtin:female", "Built-in: Ava (female)", 20),
        ("builtin:male", "Built-in: Max (male)", 200),
    ];

    public static bool IsBuiltIn(string? voice) => voice is null || Choices.Any(c => c.Id == voice);
    public static int SpeakerFor(string? voice) => Choices.FirstOrDefault(c => c.Id == voice, Choices[0]).Speaker;

    readonly OfflineTts _tts;
    readonly int _speaker;
    readonly SemaphoreSlim _one = new(1, 1);
    float _speed = 1f;
    float _volume = 1f;

    BuiltInVoice(OfflineTts tts, int speaker) => (_tts, _speaker) = (tts, speaker);

    /// <summary>Downloads the voice the first time, then loads it. Progress is 0 to 1.</summary>
    public static async Task<BuiltInVoice> LoadAsync(int speaker, IProgress<double>? progress, CancellationToken ct)
    {
        var dir = await EnsureAsync(progress, ct);
        var config = new OfflineTtsConfig();
        config.Model.Vits.Model = Path.Combine(dir, "en_US-libritts_r-medium.onnx");
        config.Model.Vits.Tokens = Path.Combine(dir, "tokens.txt");
        config.Model.Vits.DataDir = Path.Combine(dir, "espeak-ng-data");
        config.Model.NumThreads = Math.Clamp(Environment.ProcessorCount / 2, 1, 4);
        return await Task.Run(() => new BuiltInVoice(new OfflineTts(config), speaker), ct);
    }

    static async Task<string> EnsureAsync(IProgress<double>? progress, CancellationToken ct)
    {
        var dir = Path.Combine(Folder, Name);
        var done = Path.Combine(dir, ".complete");
        if (File.Exists(done)) return dir;
        Directory.CreateDirectory(Folder);
        var partial = Path.Combine(Folder, Name + ".tar.bz2.part");
        using (var http = new HttpClient { Timeout = TimeSpan.FromMinutes(30) })
        using (var res = await http.GetAsync(Url, HttpCompletionOption.ResponseHeadersRead, ct))
        {
            res.EnsureSuccessStatusCode();
            var total = res.Content.Headers.ContentLength ?? 0;
            await using var source = await res.Content.ReadAsStreamAsync(ct);
            await using var file = File.Create(partial);
            var buffer = new byte[1 << 16];
            long read = 0;
            int n;
            while ((n = await source.ReadAsync(buffer, ct)) > 0)
            {
                await file.WriteAsync(buffer.AsMemory(0, n), ct);
                read += n;
                if (total > 0) progress?.Report((double)read / total);
            }
        }
        // Unpack next to the final folder, then swap it in, so a half-unpacked voice is never used.
        var staging = Path.Combine(Folder, ".unpacking");
        if (Directory.Exists(staging)) Directory.Delete(staging, true);
        Directory.CreateDirectory(staging);
        await Task.Run(() =>
        {
            using var bz = new BZip2InputStream(File.OpenRead(partial));
            TarFile.ExtractToDirectory(bz, staging, overwriteFiles: true);
        }, ct);
        if (Directory.Exists(dir)) Directory.Delete(dir, true);
        Directory.Move(Path.Combine(staging, Name), dir);
        Directory.Delete(staging, true);
        File.Delete(partial);
        File.WriteAllText(done, "");
        return dir;
    }

    /// <summary>Rate -10 to 10 and volume 0 to 100, as in the settings window.</summary>
    public void Configure(int rate, int volume)
    {
        _speed = 1f + Math.Clamp(rate, -10, 10) * 0.05f;
        _volume = Math.Clamp(volume, 0, 100) / 100f;
    }

    /// <summary>The spoken text as 16-bit-ready float samples, and their sample rate.</summary>
    public (float[] Samples, int SampleRate) Render(string text)
    {
        var audio = _tts.Generate(text, _speed, _speaker);
        var samples = audio.Samples;
        for (var i = 0; i < samples.Length; i++) samples[i] = Math.Clamp(samples[i] * _volume, -1f, 1f);
        return (samples, audio.SampleRate);
    }

    public async Task SpeakAsync(string text, CancellationToken ct)
    {
        await _one.WaitAsync(ct);
        try
        {
            var (samples, rate) = await Task.Run(() => Render(text), ct);
            if (samples.Length == 0) return;
            // Audio devices drop the first moment while they wake (Bluetooth headsets, PulseAudio
            // under Wine), which cut off the first words in testing; lead in with silence.
            var lead = rate / 2 * sizeof(float);
            var bytes = new byte[lead + samples.Length * sizeof(float)];
            Buffer.BlockCopy(samples, 0, bytes, lead, samples.Length * sizeof(float));
            using var stream = new RawSourceWaveStream(new MemoryStream(bytes), WaveFormat.CreateIeeeFloatWaveFormat(rate, 1));
            using var output = new WaveOut();
            var finished = new TaskCompletionSource();
            output.PlaybackStopped += (_, _) => finished.TrySetResult();
            output.Init(stream);
            output.Play();
            using (ct.Register(() => output.Stop())) await finished.Task;
        }
        finally { _one.Release(); }
    }

    public void Dispose() => _tts.Dispose();
}
