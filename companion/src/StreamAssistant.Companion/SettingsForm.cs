using Microsoft.Win32;
using StreamAssistant.Companion.Core;

namespace StreamAssistant.Companion;

/// <summary>
/// The settings window: pair with a code from the dashboard's Voice page, then pick the mic,
/// speech model, push-to-talk key, and voice. Wake word and reply options live on the dashboard.
/// </summary>
public sealed class SettingsForm : Form
{
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "StreamAssistant";

    readonly LocalSettings _s;
    readonly TextBox _server = new() { Width = 320 };
    readonly Label _pairState = new() { AutoSize = true, MaximumSize = new Size(320, 0) };
    readonly TextBox _code = new() { Width = 120, CharacterCasing = CharacterCasing.Upper, PlaceholderText = "Code" };
    readonly Button _pair = new() { Text = "Pair", AutoSize = true };
    readonly Button _unpair = new() { Text = "Unpair this PC", AutoSize = true };
    readonly ComboBox _mic = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 320 };
    readonly ComboBox _model = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 320 };
    readonly TrackBar _sensitivity = new() { Minimum = 1, Maximum = 10, Width = 320, TickFrequency = 1 };
    readonly CheckBox _pttOn = new() { Text = "Push-to-talk key", AutoSize = true };
    readonly CheckBox _ctrl = new() { Text = "Ctrl", AutoSize = true };
    readonly CheckBox _alt = new() { Text = "Alt", AutoSize = true };
    readonly CheckBox _shift = new() { Text = "Shift", AutoSize = true };
    readonly ComboBox _key = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 80 };
    readonly ComboBox _voice = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 320 };
    readonly TrackBar _rate = new() { Minimum = -10, Maximum = 10, Width = 320, TickFrequency = 2 };
    readonly TrackBar _volume = new() { Minimum = 0, Maximum = 100, Width = 320, TickFrequency = 10 };
    readonly CheckBox _startup = new() { Text = "Start when I sign in to Windows", AutoSize = true };

    public event Action<LocalSettings>? Saved;

    public SettingsForm(LocalSettings settings)
    {
        _s = settings;
        Text = "Stream Assistant settings";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Font = new Font("Segoe UI", 9.5f);
        using (var icon = typeof(SettingsForm).Assembly.GetManifestResourceStream("StreamAssistant.Companion.app.ico"))
            if (icon is not null) Icon = new Icon(icon);

        var grid = new TableLayoutPanel { ColumnCount = 2, AutoSize = true, Padding = new Padding(16), Dock = DockStyle.Fill };
        grid.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        grid.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        void Row(string label, Control control)
        {
            grid.Controls.Add(new Label { Text = label, AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(0, 8, 12, 4) });
            control.Margin = new Padding(0, 4, 0, 4);
            grid.Controls.Add(control);
        }
        static FlowLayoutPanel Flow(params Control[] items)
        {
            var f = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = Padding.Empty };
            f.Controls.AddRange(items);
            return f;
        }
        void Heading(string text)
        {
            var h = new Label { Text = text, AutoSize = true, Font = new Font(Font, FontStyle.Bold), Margin = new Padding(0, 14, 0, 2) };
            grid.Controls.Add(h);
            grid.SetColumnSpan(h, 2);
        }

        Heading("Connection");
        Row("Server", _server);
        Row("Status", _pairState);
        Row("Pairing code", Flow(_code, _pair, _unpair));
        var help = new Label { Text = "Get a code on your dashboard: Voice → Pair a PC.", AutoSize = true, ForeColor = SystemColors.GrayText };
        Row("", help);

        Heading("Listening");
        Row("Microphone", _mic);
        Row("Speech model", _model);
        Row("Sensitivity", _sensitivity);
        Row("", Flow(_pttOn, _ctrl, _alt, _shift, _key));

        Heading("Speaking");
        Row("Voice", _voice);
        Row("Speed", _rate);
        Row("Volume", _volume);
        Row("", new Label { Text = "Built-in voices: Piper LibriTTS-R (CC BY 4.0), run on this PC.", AutoSize = true, ForeColor = SystemColors.GrayText });

        Heading("Windows");
        Row("", _startup);

        var save = new Button { Text = "Save", AutoSize = true, DialogResult = DialogResult.None };
        var cancel = new Button { Text = "Cancel", AutoSize = true };
        save.Click += (_, _) => Save();
        cancel.Click += (_, _) => Close();
        var buttons = Flow(save, cancel);
        buttons.Anchor = AnchorStyles.Right;
        buttons.Margin = new Padding(0, 16, 0, 0);
        grid.Controls.Add(new Label { AutoSize = true });
        grid.Controls.Add(buttons);
        AcceptButton = save;
        CancelButton = cancel;
        Controls.Add(grid);

        _pair.Click += async (_, _) => await PairAsync();
        _unpair.Click += (_, _) => Unpair();
        _pttOn.CheckedChanged += (_, _) => _ctrl.Enabled = _alt.Enabled = _shift.Enabled = _key.Enabled = _pttOn.Checked;
        Fill();
    }

    void Fill()
    {
        _server.Text = _s.ServerUrl;
        _mic.Items.Add("Windows default");
        try { _mic.Items.AddRange([.. MicCapture.Devices()]); } catch (Exception ex) { TrayApp.Log($"Listing microphones failed: {ex.Message}"); }
        _mic.SelectedIndex = Math.Clamp(_s.MicDevice + 1, 0, _mic.Items.Count - 1);

        foreach (var m in ModelStore.Models) _model.Items.Add(m.Label);
        _model.SelectedIndex = Math.Max(0, Array.FindIndex(ModelStore.Models, m => m.Name == _s.Model));
        _sensitivity.Value = Math.Clamp(_s.Sensitivity, 1, 10);

        _key.Items.AddRange([.. Enumerable.Range(1, 12).Select(i => (object)$"F{i}")]);
        _key.SelectedItem = _s.PushToTalkKey.ToString();
        if (_key.SelectedIndex < 0) _key.SelectedItem = "F9";
        _ctrl.Checked = _s.PushToTalkCtrl;
        _alt.Checked = _s.PushToTalkAlt;
        _shift.Checked = _s.PushToTalkShift;
        _pttOn.Checked = _s.PushToTalkEnabled;

        foreach (var v in BuiltInVoice.Choices) _voice.Items.Add(v.Label);
        _voice.Items.AddRange([.. WindowsSpeaker.Voices()]);
        var builtIn = Array.FindIndex(BuiltInVoice.Choices, v => v.Id == _s.Voice);
        _voice.SelectedIndex = builtIn >= 0 ? builtIn : _s.Voice is not null && _voice.Items.Contains(_s.Voice) ? _voice.Items.IndexOf(_s.Voice) : 0;
        _rate.Value = Math.Clamp(_s.VoiceRate, -10, 10);
        _volume.Value = Math.Clamp(_s.VoiceVolume, 0, 100);

        using (var run = Registry.CurrentUser.OpenSubKey(RunKey))
            _startup.Checked = run?.GetValue(RunName) is not null;
        ShowPairing();
    }

    void ShowPairing()
    {
        _pairState.Text = _s.Paired ? $"Paired with {_s.Channel ?? "your channel"}" : "Not paired yet";
        _pairState.ForeColor = _s.Paired ? Color.SeaGreen : SystemColors.ControlText;
        _code.Visible = _pair.Visible = !_s.Paired;
        _unpair.Visible = _s.Paired;
    }

    bool TryServer(out Uri server)
    {
        if (Uri.TryCreate(_server.Text.Trim(), UriKind.Absolute, out server!) && server.Scheme is "https" or "http") return true;
        MessageBox.Show(this, "Enter the dashboard address, like https://streambot.vtuberoffices.com", "Stream Assistant", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return false;
    }

    async Task PairAsync()
    {
        if (!TryServer(out var server)) return;
        var code = _code.Text.Trim();
        if (code.Length == 0) { _code.Focus(); return; }
        _pair.Enabled = false;
        _pairState.Text = "Pairing…";
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
            var result = await CompanionClient.PairAsync(http, server, code, Environment.MachineName);
            _s.ServerUrl = server.GetLeftPart(UriPartial.Authority);
            _s.DeviceId = result.DeviceId;
            _s.Secret = result.Secret;
            _s.Channel = result.Channel;
            _s.Save();
            _code.Text = "";
            TrayApp.Log($"Paired with {result.Channel}");
        }
        catch (Exception ex) when (ex is PairingException or HttpRequestException or TaskCanceledException)
        {
            MessageBox.Show(this, ex is PairingException ? ex.Message : "Couldn't reach the server. Check the address and your internet connection.", "Pairing failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally
        {
            _pair.Enabled = true;
            ShowPairing();
        }
    }

    void Unpair()
    {
        if (MessageBox.Show(this, "Stop using this PC for voice? You can pair it again later.", "Unpair", MessageBoxButtons.YesNo) != DialogResult.Yes) return;
        _s.DeviceId = null;
        _s.Secret = null;
        _s.Channel = null;
        _s.Save();
        ShowPairing();
    }

    void Save()
    {
        if (!TryServer(out var server)) return;
        _s.ServerUrl = server.GetLeftPart(UriPartial.Authority);
        _s.MicDevice = _mic.SelectedIndex - 1;
        _s.Model = ModelStore.Models[Math.Max(0, _model.SelectedIndex)].Name;
        _s.Sensitivity = _sensitivity.Value;
        _s.PushToTalkEnabled = _pttOn.Checked;
        _s.PushToTalkKey = Enum.Parse<Keys>((string)_key.SelectedItem!);
        _s.PushToTalkCtrl = _ctrl.Checked;
        _s.PushToTalkAlt = _alt.Checked;
        _s.PushToTalkShift = _shift.Checked;
        _s.Voice = _voice.SelectedIndex < BuiltInVoice.Choices.Length ? BuiltInVoice.Choices[Math.Max(0, _voice.SelectedIndex)].Id : (string)_voice.SelectedItem!;
        _s.VoiceRate = _rate.Value;
        _s.VoiceVolume = _volume.Value;
        _s.Save();

        using (var run = Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (_startup.Checked) run.SetValue(RunName, $"\"{Environment.ProcessPath}\" --background");
            else run.DeleteValue(RunName, throwOnMissingValue: false);
        }
        Saved?.Invoke(_s);
        Close();
    }
}
