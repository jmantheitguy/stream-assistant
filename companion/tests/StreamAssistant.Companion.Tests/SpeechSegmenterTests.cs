using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion.Tests;

public class SpeechSegmenterTests
{
    const int Rate = SpeechSegmenter.SampleRate;

    static float[] Noise(double seconds, float level = 0.002f)
    {
        var r = new Random(1);
        return Enumerable.Range(0, (int)(seconds * Rate)).Select(_ => (float)(r.NextDouble() * 2 - 1) * level).ToArray();
    }

    static float[] Voice(double seconds) =>
        Enumerable.Range(0, (int)(seconds * Rate)).Select(i => 0.2f * (float)Math.Sin(2 * Math.PI * 220 * i / Rate)).ToArray();

    static List<float[]> Run(SpeechSegmenter s, params float[][] parts) => parts.SelectMany(p => s.Push(p)).ToList();

    [Fact]
    public void OneUtteranceWithAShortLeadInAndTheTrailingPause()
    {
        var segments = Run(new SpeechSegmenter(), Noise(1), Voice(1), Noise(1.5));
        var seconds = Assert.Single(segments).Length / (double)Rate;
        // 0.3 s kept from before the first word, 1 s of speech, and the 0.7 s pause that ended it.
        Assert.InRange(seconds, 1.9, 2.1);
    }

    [Fact]
    public void ShortPausesStayInsideOneUtterance()
    {
        var segments = Run(new SpeechSegmenter(), Noise(1), Voice(0.8), Noise(0.3), Voice(0.8), Noise(1.5));
        Assert.Single(segments);
    }

    [Fact]
    public void ClicksAreNotSpeech() =>
        Assert.Empty(Run(new SpeechSegmenter(), Noise(1), Voice(0.1), Noise(1.5)));

    [Fact]
    public void LongSpeechIsCutAtTheLimit()
    {
        var segments = Run(new SpeechSegmenter { MaxUtteranceMs = 5_000 }, Noise(0.5), Voice(12), Noise(1.5));
        Assert.Equal(3, segments.Count);
        Assert.All(segments.Take(2), s => Assert.InRange(s.Length / (double)Rate, 4.9, 5.1));
    }

    [Fact]
    public void ALouderRoomNeedsLouderSpeech()
    {
        // Steady background (fans, game audio leaking in) raises the bar; the voice still clears it.
        var segments = Run(new SpeechSegmenter(), Noise(3, 0.03f), Voice(1), Noise(1.5, 0.03f));
        Assert.Single(segments);
        Assert.Empty(Run(new SpeechSegmenter(), Noise(5, 0.03f)));
    }

    [Fact]
    public void NoiseThatStartsLaterIsLearned()
    {
        // A fan turns on after the app started: after a while it stops counting as speech.
        var s = new SpeechSegmenter { MaxUtteranceMs = 15_000 };
        Run(s, Noise(1), Noise(120, 0.03f));
        Assert.Empty(Run(s, Noise(5, 0.03f)));
        Assert.Single(Run(s, Voice(1), Noise(1.5, 0.03f)));
    }

    [Fact]
    public void FlushEndsTheUtteranceForPushToTalk()
    {
        var s = new SpeechSegmenter();
        Assert.Empty(Run(s, Noise(1), Voice(1)));
        Assert.NotNull(s.Flush());
        Assert.Null(s.Flush());
    }
}
