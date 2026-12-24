using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace StreamAssistant.Companion;

/// <summary>
/// This PC's settings, in %APPDATA%\StreamAssistant\settings.json. The device secret is encrypted
/// with Windows DPAPI, so only this Windows account can read it.
/// </summary>
public sealed class LocalSettings
{
    public const string DefaultServer = "https://streambot.vtuberoffices.com";
    static readonly string Folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "StreamAssistant");
    static readonly string FilePath = Path.Combine(Folder, "settings.json");
    static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public string ServerUrl { get; set; } = DefaultServer;
    public string? DeviceId { get; set; }
    public string? ProtectedSecret { get; set; }
    public string? Channel { get; set; }
    /// <summary>-1 is the Windows default microphone.</summary>
    public int MicDevice { get; set; } = -1;
    public int Sensitivity { get; set; } = 5;
    public bool PushToTalkEnabled { get; set; } = true;
    public Keys PushToTalkKey { get; set; } = Keys.F9;
    public bool PushToTalkCtrl { get; set; } = true;
    public bool PushToTalkAlt { get; set; }
    public bool PushToTalkShift { get; set; }
    /// <summary>The Windows voice used when ElevenLabs audio is missing; null is the Windows default.</summary>
    public string? Voice { get; set; }
    public int VoiceRate { get; set; }
    public int VoiceVolume { get; set; } = 100;
    public bool Paused { get; set; }
    /// <summary>VTube Studio's API port (its default is 8001), and the plugin token it gave, encrypted like the secret.</summary>
    public int VtsPort { get; set; } = 8001;
    public string? ProtectedVtsToken { get; set; }

    public bool Paired => DeviceId is not null && ProtectedSecret is not null;

    public string? Secret
    {
        get
        {
            if (ProtectedSecret is null) return null;
            try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(ProtectedSecret), null, DataProtectionScope.CurrentUser)); }
            catch (CryptographicException) { return null; }
        }
        set => ProtectedSecret = value is null ? null : Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(value), null, DataProtectionScope.CurrentUser));
    }

    public string? VtsToken
    {
        get
        {
            if (ProtectedVtsToken is null) return null;
            try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(ProtectedVtsToken), null, DataProtectionScope.CurrentUser)); }
            catch (CryptographicException) { return null; }
        }
        set => ProtectedVtsToken = value is null ? null : Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(value), null, DataProtectionScope.CurrentUser));
    }

    public string HotkeyText =>
        string.Join("+", new[] { PushToTalkCtrl ? "Ctrl" : null, PushToTalkAlt ? "Alt" : null, PushToTalkShift ? "Shift" : null, PushToTalkKey.ToString() }.Where(s => s is not null));

    public static LocalSettings Load()
    {
        try { return File.Exists(FilePath) ? JsonSerializer.Deserialize<LocalSettings>(File.ReadAllText(FilePath)) ?? new() : new(); }
        catch (JsonException) { return new(); }
    }

    public void Save()
    {
        Directory.CreateDirectory(Folder);
        File.WriteAllText(FilePath, JsonSerializer.Serialize(this, Json));
    }

    public static string LogPath => Path.Combine(Folder, "companion.log");
}
