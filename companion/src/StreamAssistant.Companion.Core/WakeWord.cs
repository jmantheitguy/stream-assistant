using System.Text.RegularExpressions;

namespace StreamAssistant.Companion.Core;

/// <summary>
/// Finds the wake word at the start of what speech to text wrote down, such as "Hey Proto, what
/// game is this?". A name may come out split or hyphenated ("Pro-to", "Pro to"), and longer wake
/// words may come out a letter off. Short ones only allow the slips seen most, a trailing letter
/// ("Protow") or a voiced first sound ("Broto"), since other near misses are everyday words
/// ("photo" for "Proto").
/// </summary>
public static partial class WakeWord
{
    static readonly HashSet<string> Fillers = ["hey", "hi", "hello", "okay", "ok", "yo", "so", "um", "uh", "oh"];

    [GeneratedRegex(@"[\p{L}\p{N}][\p{L}\p{N}'’\-]*")]
    private static partial Regex Word();

    static string Clean(string word) => new(word.ToLowerInvariant().Where(char.IsLetterOrDigit).ToArray());

    /// <summary>
    /// The words after the wake word; an empty string when only the wake word was said;
    /// null when no sentence in the utterance starts with it. A sentence counts, not only the
    /// first, since one utterance often holds a lead-in: "Okay, let's see. Proto, what's the title?"
    /// </summary>
    public static string? Match(string transcript, string wakeWord)
    {
        var target = string.Concat(Word().Matches(wakeWord).Select(m => Clean(m.Value)));
        if (target.Length == 0) return null;
        var wakeWords = Word().Matches(wakeWord).Count;
        var words = Word().Matches(transcript);
        for (var sentence = 0; sentence < words.Count; sentence++)
        {
            var between = transcript[(sentence == 0 ? 0 : words[sentence - 1].Index + words[sentence - 1].Length)..words[sentence].Index];
            if (sentence > 0 && between.IndexOfAny(['.', '!', '?']) < 0) continue;
            if (MatchAt(transcript, words, sentence, target, wakeWords) is { } after) return after;
        }
        return null;
    }

    static string? MatchAt(string transcript, MatchCollection words, int sentence, string target, int wakeWords)
    {
        // Up to two fillers before it ("Hey", "Okay so"), or false starts cut off mid-word ("S- Proto").
        for (var start = sentence; start <= Math.Min(sentence + 2, words.Count - 1); start++)
        {
            var before = start > sentence ? words[start - 1].Value : "";
            if (start > sentence && !Fillers.Contains(Clean(before)) && !before.EndsWith('-')) break;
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

    static readonly string[] SoundAlikes = ["pb", "td", "kg", "cg", "fv", "sz"];

    static bool Close(string heard, string target)
    {
        if (heard == target) return true;
        if (target.Length is >= 4 and < 6)
        {
            if (heard.Length == target.Length + 1 && heard.StartsWith(target) && char.IsLetter(heard[^1])) return true;
            // One sound written as its voiced or unvoiced twin: "Broto", "Prodo".
            var differ = Enumerable.Range(0, Math.Min(heard.Length, target.Length)).Where(i => heard[i] != target[i]).ToList();
            if (heard.Length == target.Length && differ is [var at] && SoundAlikes.Any(p => p.Contains(heard[at]) && p.Contains(target[at]))) return true;
        }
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
