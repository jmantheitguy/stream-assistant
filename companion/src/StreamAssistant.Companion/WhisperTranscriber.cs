using StreamAssistant.Companion.Core;
using Whisper.net;

namespace StreamAssistant.Companion;

/// <summary>
/// Whisper (whisper.cpp) on this PC's CPU. The wake word is given to Whisper as a hint so it spells
/// the name the way the streamer chose. It uses a quarter of the CPU threads, leaving the rest to
/// the game and the encoder.
/// </summary>
public sealed class WhisperTranscriber : ITranscriber, IDisposable
{
    readonly WhisperFactory _factory;
    readonly SemaphoreSlim _lock = new(1, 1);
    WhisperProcessor? _processor;
    string _hint = "";

    public WhisperTranscriber(string modelPath) => _factory = WhisperFactory.FromPath(modelPath);

    public void SetHint(string wakeWord)
    {
        _lock.Wait();
        try
        {
            if (wakeWord == _hint && _processor is not null) return;
            _processor?.Dispose();
            _hint = wakeWord;
            _processor = _factory.CreateBuilder()
                .WithLanguage("en")
                .WithThreads(Math.Max(2, Environment.ProcessorCount / 4))
                .WithPrompt($"{wakeWord}, ")
                .WithNoContext()
                .Build();
        }
        finally { _lock.Release(); }
    }

    public async Task<string> TranscribeAsync(float[] samples, CancellationToken ct)
    {
        await _lock.WaitAsync(ct);
        try
        {
            if (_processor is null) throw new InvalidOperationException("Call SetHint first");
            var text = new System.Text.StringBuilder();
            await foreach (var segment in _processor.ProcessAsync(samples, ct)) text.Append(segment.Text);
            return text.ToString().Trim();
        }
        finally { _lock.Release(); }
    }

    public void Dispose()
    {
        _processor?.Dispose();
        _factory.Dispose();
    }
}
