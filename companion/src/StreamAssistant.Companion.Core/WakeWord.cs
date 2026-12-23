using System.Text.RegularExpressions;

namespace StreamAssistant.Companion.Core;

/// <summary>
/// Finds the wake word at the start of what Whisper wrote down, such as "Hey Proto, what game is this?".
/// Whisper may split or hyphenate a name ("Pro-to", "Pro to"), and longer wake words may come out
/// a letter off. Short ones must match exactly, or everyday words would set it off ("photo" for
/// "Proto"); the app gives Whisper the wake word as a hint so it spells it right.
/// </summary>
public static partial class WakeWord
{
    static readonly HashSet<string> Fillers = ["hey", "hi", "hello", "okay", "ok", "yo", "so", "um", "uh", "oh"];

    [GeneratedRegex(@"[\p{L}\p{N}][\p{L}\p{N}'’\-]*")]
    private static partial Regex Word();

    static string Clean(string word) => new(word.ToLowerInvariant().Where(char.IsLetterOrDigit).ToArray());

    /// <summary>
    /// The words after the wake word; an empty string when only the wake word was said;
    /// null when the utterance doesn't start with it.
    /// </summary>
    public static string? Match(string transcript, string wakeWord)
    {
        var target = string.Concat(Word().Matches(wakeWord).Select(m => Clean(m.Value)));
        if (target.Length == 0) return null;
        var wakeWords = Word().Matches(wakeWord).Count;
        var words = Word().Matches(transcript);
        // Up to two fillers before it ("Hey", "Okay so").
        for (var start = 0; start <= Math.Min(2, words.Count - 1); start++)
        {
            if (start > 0 && !Fillers.Contains(Clean(words[start - 1].Value))) break;
            var joined = "";
            // The wake word may come out split ("Pro to") or as one word ("StreamAssistant").
            for (var end = start; end < Math.Min(words.Count, start + wakeWords + 1); end++)
            {
                joined += Clean(words[end].Value);
                if (Close(joined, target))
                {
                    var after = words[end].Index + words[end].Length;
                    return transcript[after..].TrimStart(' ', ',', '.', '!', '?', ':', ';', '-', '…').Trim();
                }
            }
        }
        return null;
    }

    static bool Close(string heard, string target)
    {
        if (heard == target) return true;
        var allowed = target.Length >= 10 ? 2 : target.Length >= 6 ? 1 : 0;
        return allowed > 0 && Math.Abs(heard.Length - target.Length) <= allowed && Distance(heard, target) <= allowed;
    }

    static int Distance(string a, string b)
    {
        var row = Enumerable.Range(0, b.Length + 1).ToArray();
        for (var i = 1; i <= a.Length; i++)
        {
            var diagonal = row[0];
            row[0] = i;
            for (var j = 1; j <= b.Length; j++)
            {
                var above = row[j];
                row[j] = Math.Min(Math.Min(row[j] + 1, row[j - 1] + 1), diagonal + (a[i - 1] == b[j - 1] ? 0 : 1));
                diagonal = above;
            }
        }
        return row[b.Length];
    }
}
