# child-session-frame-bridge.ps1
# W3-B shared-memory frame bridge for cross-session preview (pure ASCII).
# Companion: src/desktop/sessionPreview.ts (buildFrameBufferBridgeArgs builds this argument list).
#
# Actions:
#   describe  print shared-memory layout constants as JSON; no side effects.
#   plan      validate all arguments and print names, SDDL and sizes as JSON; no side effects.
#   host      create [Global|Local]\evocu_<id>_frames + event and read frame JSON lines from stdin.
#
# Namespace permission boundary:
#   Global\ named objects require SeCreateGlobalPrivilege. A Medium IL process (normal
#   non-elevated host) does NOT have it, so CreateFileMappingW/CreateEventW for
#   Global\evocu_<id>_frames fails with Win32 error 5 (ERROR_ACCESS_DENIED).
#   -Namespace Auto (default from sessionPreview.ts) tries Global\ first and falls back
#   to Local\evocu_<id>_frames + Local\evocu_<id>_event on Win32 5. Local\ objects are
#   only visible inside the current logon session, so cross-session preview (for example
#   the main desktop reading a Session 2 child session) requires the elevated side
#   (admin/SYSTEM host or elevated helper) to create the Global\ objects first; an
#   unelevated bridge cannot create Global\ by itself.
#
# Exit codes: 0 ok; 2 invalid argument / validation error; 3 host command error.
# This file must stay pure ASCII (asserted by tests/sessionFrameBuffer.test.ts).

[CmdletBinding()]
param(
    [string]$Action = 'describe',
    [string]$Id = '',
    [string]$Width = '',
    [string]$Height = '',
    [string]$Fps = '60',
    [string]$UserSid = '',
    [string]$Namespace = 'Global'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:InvalidIdMessage = 'FRAME_BUFFER_INVALID_ID: id must be 1-64 ASCII letters, digits, underscore or hyphen and start with a letter or digit.'
$script:InvalidDimensionsMessage = 'FRAME_BUFFER_INVALID_DIMENSIONS: width must be an integer in 1..7680 and height must be an integer in 1..4320.'
$script:InvalidFpsMessage = 'FRAME_BUFFER_INVALID_FPS: fps must be one of 30, 60, 120.'
$script:InvalidSidMessage = 'FRAME_BUFFER_INVALID_SID: user SID must look like S-1-... .'
$script:InvalidActionMessage = 'FRAME_BUFFER_INVALID_ACTION: action must be describe, plan or host.'
$script:InvalidNamespaceMessage = 'FRAME_BUFFER_INVALID_NAMESPACE: namespace must be Global, Local or Auto.'
$script:LineTooLargeMessage = 'FRAME_BUFFER_LINE_TOO_LARGE: stdin line exceeds {0} bytes.'

function Stop-Invalid {
    param([Parameter(Mandatory = $true)][string]$Message)
    [Console]::Error.WriteLine($Message)
    exit 2
}

function Assert-FrameBufferId {
    param([string]$Value)
    if ($Value.Length -lt 1 -or $Value.Length -gt 64 -or $Value -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$') {
        Stop-Invalid $script:InvalidIdMessage
    }
    return $Value
}

function Assert-FrameBufferDimensions {
    param([string]$WidthText, [string]$HeightText)
    if ($WidthText -notmatch '^[0-9]+$' -or $HeightText -notmatch '^[0-9]+$') {
        Stop-Invalid $script:InvalidDimensionsMessage
    }
    $w = 0
    $h = 0
    if (-not [int]::TryParse($WidthText, [ref]$w) -or -not [int]::TryParse($HeightText, [ref]$h)) {
        Stop-Invalid $script:InvalidDimensionsMessage
    }
    if ($w -lt 1 -or $w -gt 7680 -or $h -lt 1 -or $h -gt 4320) {
        Stop-Invalid $script:InvalidDimensionsMessage
    }
    return @($w, $h)
}

function Assert-FrameBufferFps {
    param([string]$Value)
    if ($Value -notin @('30', '60', '120')) {
        Stop-Invalid $script:InvalidFpsMessage
    }
    return [int]$Value
}

function Assert-FrameBufferSid {
    param([string]$Value)
    if ($Value.Length -gt 200 -or $Value -cnotmatch '^S-1-[0-9]+(-[0-9]+)+$') {
        Stop-Invalid $script:InvalidSidMessage
    }
    return $Value
}

function Get-DescribeObject {
    return [ordered]@{
        ok = $true
        action = 'describe'
        magic = 0x42465645
        version = 1
        headerSize = 4096
        slotCount = 3
        slotHeaderOffset = 64
        slotHeaderSize = 64
        pixelFormat = 'BGRA'
        pixelFormatId = 1
        maxWidth = 7680
        maxHeight = 4320
        fpsOptions = @(30, 60, 120)
        defaultFps = 60
        frameBytes1080p = 8294400
        totalBytes1080p = 24887296
        maxLineOverheadBytes = 4096
        maxLineBytes1080p = 22373720
        framesNamePattern = 'Global\evocu_<id>_frames'
        eventNamePattern = 'Global\evocu_<id>_event'
        sddlPrefix = 'D:(A;;GA;;;SY)(A;;GA;;;BA)'
        headerFields = [ordered]@{
            magic = 0; version = 4; headerSize = 8; slotCount = 12; latestSequence = 16
            slotCapacity = 20; width = 24; height = 28; stride = 32; pixelFormat = 36
            fps = 40; writerPid = 44; flags = 48; reserved = 52; latestTimestampUs = 56
            slotHeaderOffset = 64; slotHeaderSize = 64
        }
        slotHeaderFields = [ordered]@{
            sequence = 0; width = 4; height = 8; stride = 12; pixelFormat = 16
            byteLength = 20; timestampUs = 24; flags = 32; reserved = 36
        }
    }
}

function Get-PlanObject {
    $validId = Assert-FrameBufferId $Id
    $dims = Assert-FrameBufferDimensions $Width $Height
    $w = [int]$dims[0]
    $h = [int]$dims[1]
    $validFps = Assert-FrameBufferFps $Fps
    $validSid = Assert-FrameBufferSid $UserSid
    $stride = $w * 4
    $slotCapacity = $stride * $h
    $totalSize = 4096 + $slotCapacity * 3
    return [ordered]@{
        ok = $true
        action = 'plan'
        id = $validId
        framesName = ('Global\evocu_{0}_frames' -f $validId)
        eventName = ('Global\evocu_{0}_event' -f $validId)
        userSid = $validSid
        sddl = ('D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{0})' -f $validSid)
        width = $w
        height = $h
        stride = $stride
        slotCapacity = $slotCapacity
        totalSize = $totalSize
        fps = $validFps
        pixelFormat = 'BGRA'
        pixelFormatId = 1
        headerSize = 4096
        slotCount = 3
        slotHeaderOffset = 64
        slotHeaderSize = 64
    }
}

$csharpSource = @'
using System;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class EvocuFrameBridge : IDisposable
{
    public const int HeaderSize = 4096;
    public const int SlotCount = 3;
    public const int SlotHeaderOffset = 64;
    public const int SlotHeaderSize = 64;
    public const uint Magic = 0x42465645;
    public const uint Version = 1;
    public const uint PixelFormatBgra = 1;
    public const int MaxPngBytes = 16 * 1024 * 1024;
    public const int MaxLineOverheadBytes = 4096;
    private const int ErrorAlreadyExists = 183;
    private const int LatestSequenceOffset = 16;
    private const int LatestTimestampOffset = 56;

    private SafeFileHandle _mapping;
    private IntPtr _view;
    private SafeWaitHandle _event;
    private int _nextSequence;
    private bool _disposed;

    public int Width { get; private set; }
    public int Height { get; private set; }
    public int Stride { get; private set; }
    public int SlotCapacity { get; private set; }
    public int Fps { get; private set; }

    // Upper bound for one stdin JSON line: the base64 payload of the largest
    // accepted frame (PNG or raw BGRA for this buffer) plus JSON field overhead.
    // The host reads stdin through EvocuBoundedLineReader and rejects anything
    // larger before the bytes become a string or reach ConvertFrom-Json.
    public static int MaxLineBytes(int width, int height)
    {
        if (width < 1 || width > 7680 || height < 1 || height > 4320)
            throw new ArgumentOutOfRangeException("width");
        long rawChars = (((long)width * height * 4 + 2) / 3) * 4;
        long pngChars = (((long)MaxPngBytes + 2) / 3) * 4;
        long payload = rawChars > pngChars ? rawChars : pngChars;
        return checked((int)(payload + MaxLineOverheadBytes));
    }

    public static EvocuFrameBridge Create(string id, int width, int height, int fps, string userSid)
    {
        return Create(id, width, height, fps, userSid, "Global");
    }

    public static EvocuFrameBridge Create(string id, int width, int height, int fps, string userSid, string nsPrefix)
    {
        string prefix = string.Equals(nsPrefix, "Local", StringComparison.OrdinalIgnoreCase) ? "Local" : "Global";
        if (width < 1 || width > 7680 || height < 1 || height > 4320)
            throw new ArgumentOutOfRangeException("width");
        if (fps != 30 && fps != 60 && fps != 120)
            throw new ArgumentOutOfRangeException("fps");
        int stride = checked(width * 4);
        int slotCapacity = checked(stride * height);
        long totalLong = HeaderSize + (long)slotCapacity * SlotCount;
        int total = checked((int)totalLong);
        string sddl = "D:(A;;GA;;;SY)(A;;GA;;;BA)" + "(A;;GA;;;" + userSid + ")";
        IntPtr descriptor;
        uint descriptorSize;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, out descriptorSize))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            SecurityAttributes attrs = new SecurityAttributes();
            attrs.Length = Marshal.SizeOf(typeof(SecurityAttributes));
            attrs.Descriptor = descriptor;
            string framesName = prefix + "\\evocu_" + id + "_frames";
            string eventName = prefix + "\\evocu_" + id + "_event";
            SafeFileHandle mapping = CreateFileMappingW(new IntPtr(-1), ref attrs, PAGE_READWRITE, 0, (uint)total, framesName);
            int mappingError = Marshal.GetLastWin32Error();
            if (mapping.IsInvalid) throw new Win32Exception(mappingError);
            if (mappingError == ErrorAlreadyExists)
            {
                mapping.Dispose();
                throw new InvalidOperationException("FRAME_BUFFER_NAME_CONFLICT: shared frame buffer already exists.");
            }
            SafeWaitHandle frameEvent = CreateEventW(ref attrs, false, false, eventName);
            int eventError = Marshal.GetLastWin32Error();
            if (frameEvent.IsInvalid)
            {
                mapping.Dispose();
                throw new Win32Exception(eventError);
            }
            if (eventError == ErrorAlreadyExists)
            {
                mapping.Dispose();
                frameEvent.Dispose();
                throw new InvalidOperationException("FRAME_BUFFER_NAME_CONFLICT: shared frame buffer event already exists.");
            }
            IntPtr view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, UIntPtr.Zero);
            if (view == IntPtr.Zero)
            {
                int err = Marshal.GetLastWin32Error();
                mapping.Dispose();
                frameEvent.Dispose();
                throw new Win32Exception(err);
            }
            byte[] zero = new byte[HeaderSize];
            Marshal.Copy(zero, 0, view, HeaderSize);
            Marshal.WriteInt32(view, 0, unchecked((int)Magic));
            Marshal.WriteInt32(view, 4, unchecked((int)Version));
            Marshal.WriteInt32(view, 8, HeaderSize);
            Marshal.WriteInt32(view, 12, SlotCount);
            Marshal.WriteInt32(view, 16, 0);
            Marshal.WriteInt32(view, 20, slotCapacity);
            Marshal.WriteInt32(view, 24, width);
            Marshal.WriteInt32(view, 28, height);
            Marshal.WriteInt32(view, 32, stride);
            Marshal.WriteInt32(view, 36, unchecked((int)PixelFormatBgra));
            Marshal.WriteInt32(view, 40, fps);
            Marshal.WriteInt32(view, 44, 0);
            Marshal.WriteInt32(view, 48, 0);
            Marshal.WriteInt32(view, 52, 0);
            Marshal.WriteInt64(view, LatestTimestampOffset, 0L);
            for (int i = 0; i < SlotCount; i++)
                Marshal.WriteInt32(view, SlotHeaderOffset + i * SlotHeaderSize, -1);
            EvocuFrameBridge bridge = new EvocuFrameBridge();
            bridge._mapping = mapping;
            bridge._view = view;
            bridge._event = frameEvent;
            bridge._nextSequence = 1;
            bridge.Width = width;
            bridge.Height = height;
            bridge.Stride = stride;
            bridge.SlotCapacity = slotCapacity;
            bridge.Fps = fps;
            return bridge;
        }
        finally
        {
            LocalFree(descriptor);
        }
    }

    public int WriteFrame(byte[] pixels, int width, int height, long timestampUs)
    {
        if (_disposed) throw new ObjectDisposedException("EvocuFrameBridge");
        if (width < 1 || width > Width || height < 1 || height > Height)
            throw new ArgumentOutOfRangeException("width");
        int stride = width * 4;
        int byteLength = stride * height;
        if (pixels == null || pixels.Length < byteLength) throw new ArgumentException("pixels");
        int sequence = _nextSequence++;
        int slot = (sequence - 1) % SlotCount;
        int sh = SlotHeaderOffset + slot * SlotHeaderSize;
        Marshal.WriteInt32(_view, sh, -1);
        Thread.MemoryBarrier();
        Marshal.WriteInt32(_view, sh + 4, width);
        Marshal.WriteInt32(_view, sh + 8, height);
        Marshal.WriteInt32(_view, sh + 12, stride);
        Marshal.WriteInt32(_view, sh + 16, unchecked((int)PixelFormatBgra));
        Marshal.WriteInt32(_view, sh + 20, byteLength);
        Marshal.WriteInt64(_view, sh + 24, timestampUs);
        Marshal.WriteInt32(_view, sh + 32, 0);
        int dataOffset = HeaderSize + slot * SlotCapacity;
        Marshal.Copy(pixels, 0, new IntPtr(_view.ToInt64() + dataOffset), byteLength);
        Thread.MemoryBarrier();
        Marshal.WriteInt32(_view, sh, sequence);
        Marshal.WriteInt32(_view, LatestSequenceOffset, sequence);
        Marshal.WriteInt64(_view, LatestTimestampOffset, timestampUs);
        Thread.MemoryBarrier();
        SetEvent(_event);
        return sequence;
    }

    public void SetFps(int fps)
    {
        if (_disposed) throw new ObjectDisposedException("EvocuFrameBridge");
        if (fps != 30 && fps != 60 && fps != 120) throw new ArgumentOutOfRangeException("fps");
        Marshal.WriteInt32(_view, 40, fps);
    }

    public int WritePng(byte[] pngBytes, long timestampUs)
    {
        if (_disposed) throw new ObjectDisposedException("EvocuFrameBridge");
        if (pngBytes == null || pngBytes.Length == 0) throw new ArgumentException("Empty PNG frame.", "pngBytes");
        if (pngBytes.Length > MaxPngBytes) throw new ArgumentException("FRAME_BUFFER_PNG_TOO_LARGE: PNG frame exceeds MaxPngBytes.", "pngBytes");
        using (MemoryStream ms = new MemoryStream(pngBytes, false))
        using (Bitmap src = new Bitmap(ms))
        {
            int tw = src.Width;
            int th = src.Height;
            if (tw > Width || th > Height)
            {
                double scale = Math.Min((double)Width / (double)tw, (double)Height / (double)th);
                tw = Math.Max(1, Math.Min(Width, (int)Math.Round(tw * scale)));
                th = Math.Max(1, Math.Min(Height, (int)Math.Round(th * scale)));
            }
            using (Bitmap bgra = new Bitmap(tw, th, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bgra))
                {
                    g.InterpolationMode = InterpolationMode.Bilinear;
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.DrawImage(src, 0, 0, tw, th);
                }
                Rectangle rect = new Rectangle(0, 0, tw, th);
                BitmapData data = bgra.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    int rowBytes = tw * 4;
                    byte[] pixels = new byte[rowBytes * th];
                    for (int row = 0; row < th; row++)
                    {
                        IntPtr srcPtr = IntPtr.Add(data.Scan0, row * data.Stride);
                        Marshal.Copy(srcPtr, pixels, row * rowBytes, rowBytes);
                    }
                    return WriteFrame(pixels, tw, th, timestampUs);
                }
                finally
                {
                    bgra.UnlockBits(data);
                }
            }
        }
    }

    public bool TryReadLatest(byte[] destination, out int sequence, out int width, out int height, out long timestampUs)
    {
        sequence = 0; width = 0; height = 0; timestampUs = 0;
        if (_disposed) throw new ObjectDisposedException("EvocuFrameBridge");
        int latest = Marshal.ReadInt32(_view, LatestSequenceOffset);
        if (latest <= 0) return false;
        int slot = (latest - 1) % SlotCount;
        int sh = SlotHeaderOffset + slot * SlotHeaderSize;
        int before = Marshal.ReadInt32(_view, sh);
        if (before != latest) return false;
        width = Marshal.ReadInt32(_view, sh + 4);
        height = Marshal.ReadInt32(_view, sh + 8);
        int stride = Marshal.ReadInt32(_view, sh + 12);
        int byteLength = Marshal.ReadInt32(_view, sh + 20);
        timestampUs = Marshal.ReadInt64(_view, sh + 24);
        if (width < 1 || height < 1 || stride != width * 4 || byteLength != stride * height) return false;
        if (destination == null || destination.Length < byteLength) return false;
        int dataOffset = HeaderSize + slot * SlotCapacity;
        Marshal.Copy(new IntPtr(_view.ToInt64() + dataOffset), destination, 0, byteLength);
        int after = Marshal.ReadInt32(_view, sh);
        int latestAfter = Marshal.ReadInt32(_view, LatestSequenceOffset);
        if (after != before || latestAfter != before) return false;
        sequence = latest;
        return true;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_view != IntPtr.Zero) UnmapViewOfFile(_view);
        if (_mapping != null) _mapping.Dispose();
        if (_event != null) _event.Dispose();
        _view = IntPtr.Zero;
    }

    private const uint PAGE_READWRITE = 0x04;
    private const uint FILE_MAP_ALL_ACCESS = 0xF001F;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr Descriptor;
        public int InheritHandle;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, out uint size);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileMappingW(IntPtr file, ref SecurityAttributes attributes, uint protect, uint sizeHigh, uint sizeLow, string name);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeWaitHandle CreateEventW(ref SecurityAttributes attributes, bool manualReset, bool initialState, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr MapViewOfFile(SafeFileHandle mapping, uint access, uint offsetHigh, uint offsetLow, UIntPtr bytes);

    [DllImport("kernel32.dll")]
    private static extern bool UnmapViewOfFile(IntPtr view);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetEvent(SafeWaitHandle handle);
}

// Reads newline-delimited UTF-8 commands from stdin with a hard byte cap.
// A line that would exceed the cap is refused as soon as the cap is crossed,
// so an oversized line never gets buffered, decoded or parsed in full.
public sealed class EvocuBoundedLineReader
{
    private readonly Stream _input;
    private readonly byte[] _chunk = new byte[65536];
    private int _offset;
    private int _count;
    private bool _eof;

    public EvocuBoundedLineReader(Stream input)
    {
        if (input == null) throw new ArgumentNullException("input");
        _input = input;
    }

    // Returns null at end of input. Sets tooLarge and returns null when the next
    // line is longer than maxBytes; the caller must stop reading at that point.
    public string ReadLine(int maxBytes, out bool tooLarge)
    {
        tooLarge = false;
        if (maxBytes < 1) throw new ArgumentOutOfRangeException("maxBytes");
        byte[] buffer = new byte[Math.Min(maxBytes, 4096)];
        int length = 0;
        bool sawAny = false;
        while (true)
        {
            if (_offset >= _count)
            {
                if (_eof) break;
                _count = _input.Read(_chunk, 0, _chunk.Length);
                _offset = 0;
                if (_count <= 0) { _count = 0; _eof = true; break; }
            }
            sawAny = true;
            int newline = Array.IndexOf(_chunk, (byte)10, _offset, _count - _offset);
            int take = (newline >= 0 ? newline : _count) - _offset;
            if (length + take > maxBytes) { tooLarge = true; return null; }
            if (length + take > buffer.Length)
            {
                long wanted = Math.Max((long)buffer.Length * 2, (long)length + take);
                if (wanted > maxBytes) wanted = maxBytes;
                byte[] grown = new byte[wanted];
                Buffer.BlockCopy(buffer, 0, grown, 0, length);
                buffer = grown;
            }
            Buffer.BlockCopy(_chunk, _offset, buffer, length, take);
            length += take;
            if (newline >= 0)
            {
                _offset = newline + 1;
                break;
            }
            _offset = _count;
        }
        if (!sawAny) return null;
        if (length > 0 && buffer[length - 1] == 13) length--;
        return new UTF8Encoding(false, true).GetString(buffer, 0, length);
    }
}
'@

function Invoke-Host {
    $validId = Assert-FrameBufferId $Id
    $dims = Assert-FrameBufferDimensions $Width $Height
    $w = [int]$dims[0]
    $h = [int]$dims[1]
    $validFps = Assert-FrameBufferFps $Fps
    $validSid = Assert-FrameBufferSid $UserSid
    if ($Namespace -notin @('Global', 'Local', 'Auto')) { Stop-Invalid $script:InvalidNamespaceMessage }
    Add-Type -TypeDefinition $csharpSource -Language CSharp -ReferencedAssemblies 'System.Drawing'
    $actualNs = if ($Namespace -eq 'Local') { 'Local' } else { 'Global' }
    # Auto: try Global\ first. Medium IL without SeCreateGlobalPrivilege fails with Win32 5
    # (ERROR_ACCESS_DENIED), so fall back to Local\ (current logon session only).
    # Cross-session sharing needs an elevated host to create the Global\ objects; this
    # fallback never escalates privileges and never reports a fake Global\ name.
    if ($Namespace -eq 'Auto') {
        try {
            $bridge = [EvocuFrameBridge]::Create($validId, $w, $h, $validFps, $validSid, 'Global')
            $actualNs = 'Global'
        } catch {
            $inner = $_.Exception
            while ($null -ne $inner.InnerException) { $inner = $inner.InnerException }
            if ($inner -is [System.ComponentModel.Win32Exception] -and $inner.NativeErrorCode -eq 5) {
                $bridge = [EvocuFrameBridge]::Create($validId, $w, $h, $validFps, $validSid, 'Local')
                $actualNs = 'Local'
            } else {
                throw
            }
        }
    } else {
        $bridge = [EvocuFrameBridge]::Create($validId, $w, $h, $validFps, $validSid, $actualNs)
    }
    try {
        $ready = [ordered]@{
            ok = $true; action = 'host'; state = 'ready'; id = $validId; namespace = $actualNs
            framesName = ('{0}\evocu_{1}_frames' -f $actualNs, $validId)
            eventName = ('{0}\evocu_{1}_event' -f $actualNs, $validId)
            width = $w; height = $h; fps = $validFps
            totalSize = 4096 + ($w * 4 * $h) * 3
        }
        [Console]::Out.WriteLine(($ready | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
        $maxLineBytes = [EvocuFrameBridge]::MaxLineBytes($w, $h)
        $lineReader = [EvocuBoundedLineReader]::new([Console]::OpenStandardInput())
        while ($true) {
            $lineTooLarge = $false
            try {
                $line = $lineReader.ReadLine($maxLineBytes, [ref]$lineTooLarge)
            } catch {
                [Console]::Error.WriteLine(('FRAME_BRIDGE_BAD_COMMAND: ' + $_.Exception.Message))
                exit 3
            }
            if ($lineTooLarge) {
                [Console]::Error.WriteLine(('FRAME_BRIDGE_BAD_COMMAND: ' + ($script:LineTooLargeMessage -f $maxLineBytes)))
                exit 3
            }
            if ($null -eq $line) { break }
            $line = $line.Trim()
            if ($line -eq '') { continue }
            if ($line -eq 'quit') { break }
            if ($line -eq 'status') {
                [Console]::Out.WriteLine(([ordered]@{ ok = $true; action = 'host'; event = 'status' } | ConvertTo-Json -Compress))
                continue
            }
            try {
                $cmd = $line | ConvertFrom-Json
                $fpsProp = $cmd.PSObject.Properties['fps']
                $pngProp = $cmd.PSObject.Properties['pngBase64']
                $rawProp = $cmd.PSObject.Properties['dataBase64']
                if ($null -ne $fpsProp -and $null -eq $rawProp -and $null -eq $pngProp) {
                    $newFps = Assert-FrameBufferFps ([string]$fpsProp.Value)
                    $bridge.SetFps($newFps)
                    [Console]::Out.WriteLine(([ordered]@{ ok = $true; action = 'host'; event = 'fps'; fps = $newFps } | ConvertTo-Json -Compress))
                    continue
                }
                $tsProp = $cmd.PSObject.Properties['timestampUs']
                $ts = if ($null -ne $tsProp) { [long]$tsProp.Value } else { 0L }
                if ($null -ne $pngProp -and ([string]$pngProp.Value).Length -gt 0) {
                    $pngText = [string]$pngProp.Value
                    $maxPngChars = [int]([Math]::Ceiling([EvocuFrameBridge]::MaxPngBytes / 3.0) * 4)
                    if ($pngText.Length -gt $maxPngChars) { throw ("FRAME_BUFFER_PNG_TOO_LARGE: PNG frame exceeds {0} bytes." -f [EvocuFrameBridge]::MaxPngBytes) }
                    $pngBytes = [Convert]::FromBase64String($pngText)
                    if ($pngBytes.Length -gt [EvocuFrameBridge]::MaxPngBytes) { throw ("FRAME_BUFFER_PNG_TOO_LARGE: PNG frame exceeds {0} bytes." -f [EvocuFrameBridge]::MaxPngBytes) }
                    $seq = $bridge.WritePng($pngBytes, $ts)
                    [Console]::Out.WriteLine(([ordered]@{ ok = $true; action = 'host'; event = 'frame'; sequence = $seq } | ConvertTo-Json -Compress))
                    continue
                }
                $bytes = [Convert]::FromBase64String([string]$rawProp.Value)
                $fw = [int]$cmd.width
                $fh = [int]$cmd.height
                $seq = $bridge.WriteFrame($bytes, $fw, $fh, $ts)
                [Console]::Out.WriteLine(([ordered]@{ ok = $true; action = 'host'; event = 'frame'; sequence = $seq } | ConvertTo-Json -Compress))
            } catch {
                [Console]::Error.WriteLine(('FRAME_BRIDGE_BAD_COMMAND: ' + $_.Exception.Message))
                exit 3
            }
        }
    } finally {
        $bridge.Dispose()
    }
}

switch ($Action.ToLowerInvariant()) {
    'describe' {
        [Console]::Out.WriteLine((Get-DescribeObject | ConvertTo-Json -Compress -Depth 5))
        exit 0
    }
    'plan' {
        [Console]::Out.WriteLine((Get-PlanObject | ConvertTo-Json -Compress -Depth 5))
        exit 0
    }
    'host' {
        Invoke-Host
        exit 0
    }
    default {
        Stop-Invalid $script:InvalidActionMessage
    }
}
