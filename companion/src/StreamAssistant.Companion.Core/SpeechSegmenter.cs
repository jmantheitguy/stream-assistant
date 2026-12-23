namespace StreamAssistant.Companion.Core;

/// <summary>
/// Cuts microphone audio (16 kHz mono floats) into utterances, so speech is only sent to be
/// written down when someone talks. A frame counts as speech when it is clearly louder than the background noise, which is
/// tracked as it changes. An utterance ends after a pause, or at the length limit.
/// </summary>
public sealed class SpeechSegmenter
{
    public const int SampleRate = 16_000;
    const int FrameSamples = SampleRate * 30 / 1000; // 30 ms

    readonly List<float> _current = [];
    readonly Queue<float[]> _preRoll = new();
    readonly float[] _frame = new float[FrameSamples];
    int _frameFill;
    bool _inSpeech;
    int _silentFrames;
    int _speechFrames;
    float _noise;
    int _calibrationFrames;
    double _calibrationSum;
    const int CalibrationFrames = 17; // the first half second only measures the room

    /// <summary>Pause that ends an utterance.</summary>
    public int EndSilenceMs { get; set; } = 700;
    /// <summary>Utterances shorter than this are coughs and clicks.</summary>
    public int MinSpeechMs { get; set; } = 250;
    public int MaxUtteranceMs { get; set; } = 15_000;
    /// <summary>1 (least sensitive) to 10 (most). Lower needs louder speech over the background.</summary>
    public int Sensitivity { get; set; } = 5;

    /// <summary>Adds audio and returns any utterances it completed.</summary>
    public List<float[]> Push(ReadOnlySpan<float> samples)
    {
        var done = new List<float[]>();
        foreach (var s in samples)
        {
            _frame[_frameFill++] = s;
            if (_frameFill < FrameSamples) continue;
            _frameFill = 0;
            if (Frame(_frame) is { } utterance) done.Add(utterance);
        }
        return done;
    }

    /// <summary>Ends the current utterance now, such as when push-to-talk is released.</summary>
    public float[]? Flush()
    {
        if (!_inSpeech) return null;
        return Finish();
    }

    public void Reset()
    {
        _current.Clear();
        _preRoll.Clear();
        _inSpeech = false;
        _frameFill = _silentFrames = _speechFrames = 0;
    }

    float[]? Frame(float[] frame)
    {
        var sum = 0.0;
        foreach (var s in frame) sum += s * s;
        var rms = (float)Math.Sqrt(sum / frame.Length);
        if (_calibrationFrames < CalibrationFrames)
        {
            _calibrationSum += rms;
            _noise = (float)(_calibrationSum / ++_calibrationFrames);
            return null;
        }
        // Speech must stand out from the noise floor by a margin set by the sensitivity.
        var margin = 1.5f + (10 - Math.Clamp(Sensitivity, 1, 10)) * 0.5f;
        var speech = rms > Math.Max(0.004f, _noise * margin);
        // The floor drops quickly when the room gets quieter. It rises over seconds during quiet
        // stretches and over about a minute while someone talks, so steady new noise (a fan) is
        // learned but long talking doesn't raise the bar until speech counts as silence.
        var rise = speech ? 0.0005f : 0.005f;
        _noise = rms < _noise ? _noise * 0.9f + rms * 0.1f : _noise * (1 - rise) + rms * rise;

        if (!_inSpeech)
        {
            _preRoll.Enqueue((float[])frame.Clone());
            if (_preRoll.Count > 10) _preRoll.Dequeue(); // 300 ms before the first loud frame
            if (!speech) return null;
            _inSpeech = true;
            _speechFrames = _silentFrames = 0;
            foreach (var f in _preRoll) _current.AddRange(f);
            _preRoll.Clear();
            _speechFrames++;
            return null;
        }

        _current.AddRange(frame);
        if (speech)
        {
            _speechFrames++;
            _silentFrames = 0;
        }
        else _silentFrames++;
        var lengthMs = _current.Count * 1000 / SampleRate;
        if (_silentFrames * 30 >= EndSilenceMs || lengthMs >= MaxUtteranceMs) return Finish();
        return null;
    }

    float[]? Finish()
    {
        var enough = _speechFrames * 30 >= MinSpeechMs;
        var audio = _current.ToArray();
        _current.Clear();
        _inSpeech = false;
        _silentFrames = _speechFrames = 0;
        return enough ? audio : null;
    }
}
