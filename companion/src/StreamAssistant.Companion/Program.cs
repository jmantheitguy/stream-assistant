namespace StreamAssistant.Companion;

static class Program
{
    /// <summary>
    /// `StreamAssistant.exe` opens the tray app (settings first if not paired).
    /// `--background` starts quietly, as the Windows sign-in entry does.
    /// `--selftest report.txt [model]` runs the speech check used by CI and exits.
    /// </summary>
    [STAThread]
    static int Main(string[] args)
    {
        if (args is ["--selftest", var report, ..])
            return SelfTest.RunAsync(report, args.Length > 2 ? args[2] : "tiny.en").GetAwaiter().GetResult();

        using var single = new Mutex(true, @"Local\StreamAssistantCompanion", out var first);
        if (!first)
        {
            MessageBox.Show("Stream Assistant is already running. Look for its icon in the notification area.", "Stream Assistant");
            return 0;
        }
        ApplicationConfiguration.Initialize();
        Application.ThreadException += (_, e) => TrayApp.Log($"Unhandled: {e.Exception}");
        Application.Run(new TrayApp(background: args.Contains("--background")));
        return 0;
    }
}
