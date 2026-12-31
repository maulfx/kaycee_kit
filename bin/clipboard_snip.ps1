param(
    [ValidateSet("paste", "snip")]
    [string]$Mode = "paste",
    [Parameter(Mandatory = $true)]
    [string]$OutFile,
    [int]$TimeoutSec = 45
)

$ErrorActionPreference = "Stop"

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
} catch {
    Write-Output (@{ ok = $false; error = "Failed to load .NET Windows Forms / Drawing: $($_.Exception.Message)" } | ConvertTo-Json -Compress)
    exit 0
}

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class KayceeClipNative {
    [DllImport("user32.dll")]
    public static extern uint GetClipboardSequenceNumber();
}
"@

function Save-ClipboardImageToPath([string]$destPath) {
    $parent = Split-Path -Parent $destPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }

    # 1. Direct bitmap image on clipboard (Win+Shift+S, PrintScreen, Browser Copy Image)
    if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
        $img = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -ne $img) {
            try {
                $w = $img.Width
                $h = $img.Height
                $img.Save($destPath, [System.Drawing.Imaging.ImageFormat]::Png)
                return @{ ok = $true; file = $destPath; width = $w; height = $h; source = "bitmap" }
            } finally {
                $img.Dispose()
            }
        }
    }

    # 2. Copied image file from Windows File Explorer (Ctrl+C on PNG/JPG/WEBP/BMP/GIF)
    if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
        $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
        $imgExts = @(".png", ".jpg", ".jpeg", ".bmp", ".gif", ".tif", ".tiff", ".webp")
        foreach ($f in $files) {
            if ($f -and (Test-Path -LiteralPath $f -PathType Leaf)) {
                $ext = [System.IO.Path]::GetExtension($f).ToLowerInvariant()
                if ($imgExts -contains $ext) {
                    try {
                        $loaded = [System.Drawing.Image]::FromFile($f)
                        try {
                            $w = $loaded.Width
                            $h = $loaded.Height
                            $loaded.Save($destPath, [System.Drawing.Imaging.ImageFormat]::Png)
                            return @{ ok = $true; file = $destPath; width = $w; height = $h; source = "file" }
                        } finally {
                            $loaded.Dispose()
                        }
                    } catch {
                        # Fallback for WebP or formats GDI+ cannot decode directly: copy as-is with original ext
                        $altDest = [System.IO.Path]::ChangeExtension($destPath, $ext)
                        Copy-Item -LiteralPath $f -Destination $altDest -Force
                        return @{ ok = $true; file = $altDest; width = 0; height = 0; source = "file_raw" }
                    }
                }
            }
        }
    }

    return $null
}

try {
    if ($Mode -eq "paste") {
        $saved = Save-ClipboardImageToPath $OutFile
        if ($null -ne $saved) {
            Write-Output ($saved | ConvertTo-Json -Compress)
        } else {
            Write-Output (@{ ok = $false; empty = $true; error = "Clipboard does not contain an image. Take a screenshot (Win+Shift+S) or copy an image first." } | ConvertTo-Json -Compress)
        }
        exit 0
    }

    # Mode = "snip": trigger Windows Snipping Tool overlay and wait for a new clipboard image
    $seqBefore = [KayceeClipNative]::GetClipboardSequenceNumber()
    Start-Process "ms-screenclip:"

    $deadline = (Get-Date).AddSeconds([Math]::Max(5, $TimeoutSec))
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 180
        $seqNow = [KayceeClipNative]::GetClipboardSequenceNumber()
        if ($seqNow -ne $seqBefore) {
            # Give Windows Snipping Tool a brief moment to finish writing the DIB/PNG stream
            Start-Sleep -Milliseconds 140
            $saved = Save-ClipboardImageToPath $OutFile
            if ($null -ne $saved) {
                Write-Output ($saved | ConvertTo-Json -Compress)
                exit 0
            }
            $seqBefore = $seqNow
        }
    }

    Write-Output (@{ ok = $false; cancelled = $true; error = "Snip timed out or was cancelled." } | ConvertTo-Json -Compress)
} catch {
    Write-Output (@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)
}
