using System.Diagnostics;
using System.Media;
using System.Threading.Channels;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>
/// Lives in the notification area. Listens to the mic, sends each stretch of speech to the server
/// (which has ElevenLabs write it down), sends questions after the wake word, and plays the
/// answers, in ElevenLabs audio the server sends with them.
/// </summary>
public sealed class TrayApp : ApplicationContext
{
    static readonly string Version = typeof(TrayApp).Assembly.GetName().Version?.ToString(3) ?? "0.0.0";

    readonly SynchronizationContext _ui;
    readonly NotifyIcon _tray;
    readonly ToolStripMenuItem _status = new("Starting…") { Enabled = false };
    readonly ToolStripMenuItem _pause = new("Pause listening");
    readonly Hotkey _hotkey = new();
    LocalSettings _settings = LocalSettings.Load();

    CancellationTokenSource? _run;
    CompanionClient? _client;
    IDisposable? _speaker;
    MicCapture? _mic;
    VoicePipeline? _pipeline;
    Channel<(float[] Audio, bool PushToTalk)>? _queue;
    bool _pttActive;
    System.Windows.Forms.Timer? _pttTimer;
    SettingsForm? _settingsForm;
    VtsClient? _vts;
    CancellationTokenSource? _vtsRun;
    readonly object _vtsLock = new();

    public TrayApp(bool background)
    {
        _ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        using var iconStream = typeof(TrayApp).Assembly.GetManifestResourceStream("StreamAssistant.Companion.app.ico");
        var menu = new ContextMenuStrip();
        _pause.Click += (_, _) => TogglePause();
        menu.Items.AddRange([
            _status,
            new ToolStripSeparator(),
            _pause,
            new ToolStripMenuItem("Settings…", null, (_, _) => ShowSettings()),
            new ToolStripMenuItem("Open dashboard", null, (_, _) => Open(_settings.ServerUrl)),
            new ToolStripMenuItem("Open log", null, (_, _) => Open(LocalSettings.LogPath)),
            new ToolStripSeparator(),
            new ToolStripMenuItem("Quit", null, (_, _) => Quit()),
        ]);
        _tray = new NotifyIcon
        {
            Icon = iconStream is null ? SystemIcons.Application : new Icon(iconStream),
            Text = "Stream Assistant",
            ContextMenuStrip = menu,
            Visible = true,
        };
        _tray.DoubleClick += (_, _) => ShowSettings();
        _hotkey.Pressed += PushToTalk;

        // Earlier versions heard and spoke on this PC; their downloaded models are no longer used.
        try
        {
            var freed = AnswerSpeaker.RemoveOldModels();
            if (freed > 0) Log($"Removed old speech and voice models ({freed} MB)");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { Log($"Couldn't remove old models: {ex.Message}"); }

        if (!_settings.Paired) ShowSettings();
        else
        {
            if (!background) Balloon("Stream Assistant is running", "It's in the notification area. Right-click the icon for settings.");
            _ = StartAsync();
        }
    }

    async Task StartAsync()
    {
        Stop();
        if (!_settings.Paired) { SetStatus("Not paired. Open Settings to pair."); return; }
        var cts = _run = new CancellationTokenSource();
        try
        {
            var backup = new WindowsSpeaker();
            backup.Configure(_settings.Voice, _settings.VoiceRate, _settings.VoiceVolume);
            var speaker = new AnswerSpeaker(backup, _settings.VoiceVolume);
            _speaker = speaker;

            var client = _client = new CompanionClient(new Uri(_settings.ServerUrl), _settings.DeviceId!, _settings.Secret ?? "", Version);
            var pipeline = _pipeline = new VoicePipeline(client, client, speaker, () => client.Settings?.WakeWord ?? "Assistant", () => DateTimeOffset.UtcNow);
            pipeline.Woke += () => SystemSounds.Asterisk.Play();
            // Shows whether the mic or the wake word is the problem when nothing gets asked.
            pipeline.Heard += h => Log(h.Length == 0 ? "Heard speech, but no words" : $"Heard: \"{h}\"");
            pipeline.Sent += q => { Log($"Asked: {q}"); SetTip($"Asked: {q}"); };
            pipeline.Notice += n => Balloon("Stream Assistant", n);
            _shareTo = client;
            // VTube Studio: connected only while the dashboard has it on.
            client.SettingsChanged += s => SyncVts(client, s, cts.Token);
            client.StateChanged += (state, _) => { if (state == ConnectionState.Connected && _vts is { } v) client.SendVtsStatusAsync(v.State, v.Model, v.Hotkeys); };
            client.VtsTriggerReceived += t => _ = RunVtsAsync(client, t, cts.Token);
            client.StateChanged += (state, _) => { if (state == ConnectionState.Connected) FlushShared(); };
            client.StateChanged += (state, detail) => OnState(state, detail);
            client.ReplyReceived += reply =>
            {
                Log($"Answer ({reply.Kind}{(reply.Speak && reply.Audio is null ? ", Windows voice" : "")}): {reply.Text}");
                SetTip(reply.Text);
                _ = pipeline.HandleReplyAsync(reply, cts.Token);
            };

            // Speech goes to the server from a worker, one utterance at a time; the mic callback never waits on it.
            var queue = _queue = Channel.CreateBounded<(float[], bool)>(new BoundedChannelOptions(2) { FullMode = BoundedChannelFullMode.DropOldest });
            _ = Task.Run(async () =>
            {
                await foreach (var (audio, ptt) in queue.Reader.ReadAllAsync(cts.Token))
                {
                    try { await pipeline.HandleUtteranceAsync(audio, ptt, cts.Token); }
                    catch (TranscriptionException ex) { Log($"Not written down: {ex.Message}"); SetTip(ex.Message); }
                    catch (Exception ex) when (ex is not OperationCanceledException) { Log($"Transcription failed: {ex.Message}"); }
                }
            }, cts.Token);

            _mic = new MicCapture(_settings.MicDevice, _settings.Sensitivity, () => _settings.Paused || pipeline.Speaking);
            _mic.Utterance += (audio, ptt) =>
            {
                if (ptt) _ui.Post(_ => EndPushToTalkUi(), null);
                queue.Writer.TryWrite((audio, ptt));
            };
            _mic.Start();

            if (_settings.PushToTalkEnabled && !_hotkey.Register(_settings.PushToTalkKey, _settings.PushToTalkCtrl, _settings.PushToTalkAlt, _settings.PushToTalkShift))
                Balloon("Push-to-talk key unavailable", $"Another app already uses {_settings.HotkeyText}. Pick a different key in Settings.");

            _ = client.RunAsync(cts.Token);
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            Log($"Start failed: {ex}");
            SetStatus("Couldn't start. See the log.");
            Balloon("Stream Assistant couldn't start", ex.Message);
        }
    }

    void SyncVts(CompanionClient client, VoiceSettings settings, CancellationToken appStopping)
    {
        lock (_vtsLock)
        {
            if (settings.VtsEnabled && _vts is null)
            {
                var run = _vtsRun = CancellationTokenSource.CreateLinkedTokenSource(appStopping);
                var vts = _vts = new VtsClient(new Uri($"ws://localhost:{_settings.VtsPort}"), () => _settings.VtsToken, token =>
                {
                    _settings.VtsToken = token;
                    _settings.Save();
                });
                var last = VtsState.Off;
                vts.Changed += v =>
                {
                    if (v.State != last)
                    {
                        last = v.State;
                        Log(v.State switch
                        {
                            VtsState.NeedsApproval => "VTube Studio: waiting for you to click Allow in VTube Studio",
                            VtsState.Denied => "VTube Studio: the plugin was denied. Turn it off and on again on the dashboard to ask again.",
                            VtsState.NotRunning => "VTube Studio: not running, or its API is off (Settings > Start API)",
                            VtsState.Connected => $"VTube Studio: connected ({v.Hotkeys.Count} hotkeys)",
                            _ => $"VTube Studio: {v.State}",
                        });
                        if (v.State == VtsState.NeedsApproval) Balloon("Allow Stream Assistant in VTube Studio", "VTube Studio is asking whether to let Stream Assistant run your hotkeys.");
                    }
                    _ = client.SendVtsStatusAsync(v.State, v.Model, v.Hotkeys);
                };
                _ = vts.RunAsync(run.Token);
            }
            else if (!settings.VtsEnabled && _vts is not null)
            {
                _vtsRun?.Cancel();
                _vts = null;
                _vtsRun = null;
            }
        }
    }

    async Task RunVtsAsync(CompanionClient client, VtsTrigger trigger, CancellationToken ct)
    {
        // The server can only ask for hotkeys the dashboard allowed; check again here anyway.
        var allowed = VtsClient.MayRun(client.Settings, trigger.Hotkey);
        var ok = allowed && _vts is { } vts && await vts.TriggerAsync(trigger.Hotkey, ct);
        Log(allowed ? $"VTube Studio: {(ok ? "ran" : "couldn't run")} {trigger.Hotkey}" : $"VTube Studio: refused {trigger.Hotkey}, it isn't on the allowed list");
        await client.SendVtsResultAsync(trigger.RequestId, ok);
    }

    void Stop()
    {
        _run?.Cancel();
        lock (_vtsLock)
        {
            _vtsRun?.Cancel();
            _vts = null;
            _vtsRun = null;
        }
        _run = null;
        _hotkey.Unregister();
        _mic?.Dispose();
        _mic = null;
        _queue?.Writer.TryComplete();
        _speaker?.Dispose();
        _speaker = null;
        _client = null;
        _pipeline = null;
    }

    void OnState(ConnectionState state, string? detail) => _ui.Post(_ =>
    {
        switch (state)
        {
            case ConnectionState.Connected:
                Log($"Connected to {detail}");
                SetStatus(_settings.Paused ? "Paused" : $"Listening for “{_client?.Settings?.WakeWord}” · {detail}");
                break;
            case ConnectionState.Connecting:
                SetStatus("Connecting…");
                break;
            case ConnectionState.Offline:
                Log($"Offline: {detail}");
                SetStatus("Offline. Retrying…");
                break;
            case ConnectionState.Unpaired:
                Log("This PC is no longer paired");
                _settings.DeviceId = null;
                _settings.Secret = null;
                _settings.Save();
                Stop();
                SetStatus("Not paired. Open Settings to pair.");
                Balloon("Pair this PC again", "It was removed from the Stream Assistant dashboard.");
                break;
        }
    }, null);

    void PushToTalk()
    {
        if (_mic is null || _settings.Paused) return;
        if (_pttActive)
        {
            _mic.EndPushToTalk();
            EndPushToTalkUi();
            return;
        }
        _pttActive = true;
        _mic.BeginPushToTalk();
        SystemSounds.Beep.Play();
        SetTip("Listening… (press the key again when done)");
        _pttTimer?.Dispose();
        _pttTimer = new System.Windows.Forms.Timer { Interval = 15_000 };
        _pttTimer.Tick += (_, _) =>
        {
            _mic?.EndPushToTalk();
            EndPushToTalkUi();
        };
        _pttTimer.Start();
    }

    void EndPushToTalkUi()
    {
        _pttActive = false;
        _pttTimer?.Dispose();
        _pttTimer = null;
    }

    void TogglePause()
    {
        _settings.Paused = !_settings.Paused;
        _settings.Save();
        _pause.Checked = _settings.Paused;
        SetStatus(_settings.Paused ? "Paused" : "Listening");
    }

    void ShowSettings()
    {
        if (_settingsForm is { IsDisposed: false })
        {
            _settingsForm.Activate();
            return;
        }
        _settingsForm = new SettingsForm(LocalSettings.Load());
        _settingsForm.Saved += saved =>
        {
            _settings = saved;
            _pause.Checked = saved.Paused;
            _ = StartAsync();
        };
        _settingsForm.Show();
    }

    void SetStatus(string text) => _ui.Post(_ =>
    {
        _status.Text = text;
        SetTip(text);
    }, null);

    void SetTip(string text) => _ui.Post(_ => _tray.Text = text.Length > 63 ? text[..60] + "…" : text, null);

    void Balloon(string title, string text) => _ui.Post(_ => _tray.ShowBalloonTip(5000, title, text, ToolTipIcon.Info), null);

    static void Open(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or FileNotFoundException) { }
    }

    // Lines waiting for the connection when sharing the log is on; the oldest go first when full.
    static readonly System.Collections.Concurrent.ConcurrentQueue<string> Pending = new();
    static CompanionClient? _shareTo;
    /// <summary>The dashboard's "Send the app's log" switch, as the server last sent it.</summary>
    static bool Sharing => _shareTo?.Settings?.ShareLog == true;

    /// <summary>Sends queued lines once the connection is up.</summary>
    static void FlushShared()
    {
        if (_shareTo is not { State: ConnectionState.Connected } client) return;
        while (Pending.TryDequeue(out var line)) _ = client.SendLogAsync(line);
    }

    internal static void Log(string line)
    {
        if (Sharing)
        {
            Pending.Enqueue(line);
            while (Pending.Count > 100) Pending.TryDequeue(out _);
            FlushShared();
        }
        try
        {
            var path = LocalSettings.LogPath;
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            if (File.Exists(path) && new FileInfo(path).Length > 1_000_000) File.Delete(path);
            // With a byte order mark, so Notepad shows curly quotes and emoji correctly.
            File.AppendAllText(path, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {line}{Environment.NewLine}", new System.Text.UTF8Encoding(true));
        }
        catch (IOException) { }
    }

    void Quit()
    {
        Stop();
        _hotkey.Dispose();
        _tray.Visible = false;
        _tray.Dispose();
        ExitThread();
    }
}
