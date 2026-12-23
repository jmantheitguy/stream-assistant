namespace StreamAssistant.Companion;

/// <summary>
/// Whisper models, downloaded once from the whisper.cpp project on Hugging Face into
/// %LOCALAPPDATA%\StreamAssistant\models. Bigger models hear better and use more CPU.
/// </summary>
public static class ModelStore
{
    public static readonly (string Name, string Label, int SizeMb)[] Models =
    [
        ("tiny.en", "Fastest (tiny, 75 MB)", 75),
        ("base.en", "Balanced (base, 142 MB)", 142),
        ("small.en", "Most accurate (small, 466 MB)", 466),
    ];

    static readonly string Folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamAssistant", "models");

    public static string PathFor(string model) => Path.Combine(Folder, $"ggml-{model}.bin");

    /// <summary>Returns the model file, downloading it first if needed. Progress is 0 to 1.</summary>
    public static async Task<string> EnsureAsync(string model, IProgress<double>? progress, CancellationToken ct)
    {
        if (!Models.Any(m => m.Name == model)) model = "base.en";
        var path = PathFor(model);
        if (File.Exists(path)) return path;
        Directory.CreateDirectory(Folder);
        var partial = path + ".part";
        using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(30) };
        using var res = await http.GetAsync($"https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{model}.bin", HttpCompletionOption.ResponseHeadersRead, ct);
        res.EnsureSuccessStatusCode();
        var total = res.Content.Headers.ContentLength ?? 0;
        await using (var source = await res.Content.ReadAsStreamAsync(ct))
        await using (var file = File.Create(partial))
        {
            var buffer = new byte[1 << 16];
            long done = 0;
            int read;
            while ((read = await source.ReadAsync(buffer, ct)) > 0)
            {
                await file.WriteAsync(buffer.AsMemory(0, read), ct);
                done += read;
                if (total > 0) progress?.Report((double)done / total);
            }
        }
        File.Move(partial, path, overwrite: true);
        return path;
    }
}
