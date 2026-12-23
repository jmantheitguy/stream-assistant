using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion.Tests;

public class WakeWordTests
{
    [Theory]
    [InlineData("Proto, what game is this?", "what game is this?")]
    [InlineData("Hey Proto what's up", "what's up")]
    [InlineData("Okay so, Pro-to: clip that.", "clip that.")]
    [InlineData("Pro to. Change the title to Late Night.", "Change the title to Late Night.")] // split in two
    [InlineData("proto", "")]
    [InlineData("Proto.", "")]
    [InlineData("Protow, what's the title?", "what's the title?")] // as Whisper wrote it under Wine
    [InlineData("Broto, clip that", "clip that")]
    [InlineData("Prodo, what's the stream title?", "what's the stream title?")] // as ElevenLabs wrote it
    [InlineData("Okay. Um, let's see here. Proto, what's the stream title?", "what's the stream title?")] // after a lead-in
    [InlineData("That's it! So Proto clip that", "clip that")]
    [InlineData("S- Proto, what's the stream title?", "what's the stream title?")] // a false start, as ElevenLabs wrote it
    [InlineData("Um, wh- Proto, clip that", "clip that")]
    public void FindsTheWakeWordAtTheStartOfASentence(string heard, string expected) =>
        Assert.Equal(expected, WakeWord.Match(heard, "Proto"));

    [Theory]
    [InlineData("I told Proto about it")] // mentioned, not addressed
    [InlineData("Photo of the day")] // one letter off a short wake word
    [InlineData("Pronto, guys")] // a letter added in the middle
    [InlineData("Protos2 is out")] // a trailing digit, not a slip
    [InlineData("Hey you, Proto, listen")] // "you" is not a filler
    [InlineData("Okay. I'm testing Proto for stream")] // mid-sentence after a lead-in
    [InlineData("Prado, guys")] // a vowel off is a different word
    [InlineData("Brodo, clip that")] // two sounds off
    [InlineData("Ask Proto")] // a whole word before it is not a false start
    [InlineData("")]
    public void IgnoresSpeechThatIsNotAddressedToIt(string heard) =>
        Assert.Null(WakeWord.Match(heard, "Proto"));

    [Fact]
    public void HandlesMultiWordWakeWords()
    {
        Assert.Equal("how's chat?", WakeWord.Match("Stream Assistant, how's chat?", "Stream Assistant"));
        Assert.Equal("how's chat?", WakeWord.Match("StreamAssistant how's chat?", "Stream Assistant"));
        Assert.Equal("hi", WakeWord.Match("Stream Asistant hi", "Stream Assistant")); // long ones allow a typo
        Assert.Equal("hi", WakeWord.Match("Synthia, hi", "Synthea"));
    }

    [Fact]
    public void ShortWakeWordsMustMatchExactly() =>
        Assert.Null(WakeWord.Match("Ali, hello", "Al"));
}
