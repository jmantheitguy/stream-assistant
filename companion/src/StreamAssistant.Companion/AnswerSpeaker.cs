using NAudio.Wave;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>
/// Plays the ElevenLabs audio the server sends with each answer. When an answer comes without
/// audio (ElevenLabs failed or has no key), a Windows voice reads the text instead.
/// </summary>
public sealed class AnswerSpeaker(WindowsSpeaker backup, int volume) : ISpeaker, IDisposable
{
    readonly SemaphoreSlim _one = new(1, 1);
    readonly float _volume = Math.Clamp(volume, 0, 100) / 100f;

    public async Task SpeakAsync(Reply reply, CancellationToken ct)
    {
        await _one.WaitAsync(ct);
        try
        {
            if (reply.Audio is { Length: > 0 } audio && reply.SampleRate > 0) await PlayAsync(Convert.FromBase64String(audio), reply.SampleRate, ct);
            else await backup.SpeakAsync(reply.Text, ct);
        }
        finally { _one.Release(); }
    }

    /// <summary>16-bit mono PCM, as float samples scaled by the volume setting.</summary>
    public float[] Samples(byte[] pcm)
    {
        var samples = new float[pcm.Length / 2];
        for (var i = 0; i < samples.Length; i++) samples[i] = BitConverter.ToInt16(pcm, i * 2) / 32768f * _volume;
        return samples;
    }

    async Task PlayAsync(byte[] pcm, int rate, CancellationToken ct)
    {
        var samples = Samples(pcm);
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

    /// <summary>
    /// Deletes the Whisper speech models and the built-in voice that earlier versions downloaded
    /// into %LOCALAPPDATA%\StreamAssistant. Returns the megabytes freed.
    /// </summary>
    public static long RemoveOldModels(string? root = null)
    {
        root ??= Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamAssistant");
        long bytes = 0;
        foreach (var name in new[] { "models", "voices" })
        {
            var dir = new DirectoryInfo(Path.Combine(root, name));
            if (!dir.Exists) continue;
            bytes += dir.EnumerateFiles("*", SearchOption.AllDirectories).Sum(f => f.Length);
            dir.Delete(recursive: true);
        }
        return bytes / (1024 * 1024);
    }

    public void Dispose() => backup.Dispose();
}
