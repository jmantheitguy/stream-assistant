using NAudio.Wave;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>Reads the microphone at 16 kHz mono and hands finished utterances to <see cref="Utterance"/>.</summary>
public sealed class MicCapture : IDisposable
{
    readonly WaveIn _wave;
    readonly SpeechSegmenter _segmenter;
    readonly Func<bool> _ignore;
    bool _wasIgnoring;
    volatile bool _pushToTalk;

    /// <summary>An utterance, and whether it was spoken while push-to-talk was on.</summary>
    public event Action<float[], bool>? Utterance;

    public MicCapture(int device, int sensitivity, Func<bool> ignore)
    {
        _ignore = ignore;
        _segmenter = new SpeechSegmenter { Sensitivity = sensitivity };
        _wave = new WaveIn { DeviceNumber = device, WaveFormat = new WaveFormat(SpeechSegmenter.SampleRate, 16, 1), BufferMilliseconds = 50 };
        _wave.DataAvailable += OnData;
    }

    public static IReadOnlyList<string> Devices() =>
        Enumerable.Range(0, WaveIn.DeviceCount).Select(i => WaveIn.GetCapabilities(i).ProductName).ToList();

    public void Start() => _wave.StartRecording();

    /// <summary>The next utterance is a push-to-talk question.</summary>
    public void BeginPushToTalk()
    {
        lock (_segmenter) _segmenter.Reset();
        _pushToTalk = true;
    }

    /// <summary>Ends the push-to-talk utterance now.</summary>
    public void EndPushToTalk()
    {
        float[]? audio;
        lock (_segmenter) audio = _segmenter.Flush();
        if (audio is not null && _pushToTalk) Emit(audio);
        _pushToTalk = false;
    }

    public void CancelPushToTalk() => _pushToTalk = false;

    void OnData(object? sender, WaveInEventArgs e)
    {
        // While an answer is read aloud the mic hears it; drop that audio and start fresh after.
        if (_ignore())
        {
            _wasIgnoring = true;
            return;
        }
        var samples = new float[e.BytesRecorded / 2];
        for (var i = 0; i < samples.Length; i++) samples[i] = BitConverter.ToInt16(e.Buffer, i * 2) / 32768f;
        List<float[]> done;
        lock (_segmenter)
        {
            if (_wasIgnoring)
            {
                _segmenter.Reset();
                _wasIgnoring = false;
            }
            done = _segmenter.Push(samples);
        }
        foreach (var u in done) Emit(u);
    }

    void Emit(float[] audio)
    {
        var ptt = _pushToTalk;
        _pushToTalk = false;
        Utterance?.Invoke(audio, ptt);
    }

    public void Dispose()
    {
        _wave.DataAvailable -= OnData;
        try { _wave.StopRecording(); } catch (InvalidOperationException) { }
        _wave.Dispose();
    }
}
