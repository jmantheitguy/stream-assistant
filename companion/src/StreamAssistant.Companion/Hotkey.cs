using System.Runtime.InteropServices;

namespace StreamAssistant.Companion;

/// <summary>A system-wide hotkey that works while a game has focus (RegisterHotKey).</summary>
public sealed partial class Hotkey : NativeWindow, IDisposable
{
    const int WmHotkey = 0x0312;
    const int Id = 0x5A17;
    bool _registered;

    public event Action? Pressed;

    [LibraryImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool RegisterHotKey(IntPtr hWnd, int id, uint modifiers, uint vk);

    [LibraryImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UnregisterHotKey(IntPtr hWnd, int id);

    public Hotkey() => CreateHandle(new CreateParams());

    /// <summary>False when another app already uses this combination.</summary>
    public bool Register(Keys key, bool ctrl, bool alt, bool shift)
    {
        Unregister();
        uint mods = 0x4000; // no repeat while held
        if (alt) mods |= 1;
        if (ctrl) mods |= 2;
        if (shift) mods |= 4;
        _registered = RegisterHotKey(Handle, Id, mods, (uint)key);
        return _registered;
    }

    public void Unregister()
    {
        if (_registered) UnregisterHotKey(Handle, Id);
        _registered = false;
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmHotkey && m.WParam == Id) Pressed?.Invoke();
        base.WndProc(ref m);
    }

    public void Dispose()
    {
        Unregister();
        DestroyHandle();
    }
}
