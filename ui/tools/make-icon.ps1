# Generates the FragCut app icon (icon.ico + PNGs) from vector paths.
# Run with Windows PowerShell 5.1:  powershell -NoProfile -ExecutionPolicy Bypass -File make-icon.ps1
# Output goes to ..\src-tauri\icons
param(
    [string]$OutDir = (Join-Path $PSScriptRoot '..\src-tauri\icons')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$OutDir = [System.IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$VERMILION = [System.Drawing.Color]::FromArgb(255, 242, 84, 45)   # #F2542D
$CREAM     = [System.Drawing.Color]::FromArgb(255, 245, 239, 228)  # #F5EFE4

function New-Paths {
    # All geometry is authored on a 1024 x 1024 grid.
    $tile = New-Object System.Drawing.Drawing2D.GraphicsPath
    $m = 72.0; $e = 952.0; $r = 190.0; $c = 250.0; $gap = 30.0
    $tile.AddArc([single]$m, [single]$m, [single](2 * $r), [single](2 * $r), [single]180, [single]90)
    $tile.AddLine([single]($m + $r), [single]$m, [single]($e - $c), [single]$m)
    $tile.AddLine([single]($e - $c), [single]$m, [single]$e, [single]($m + $c))
    $tile.AddLine([single]$e, [single]($m + $c), [single]$e, [single]($e - $r))
    $tile.AddArc([single]($e - 2 * $r), [single]($e - 2 * $r), [single](2 * $r), [single](2 * $r), [single]0, [single]90)
    $tile.AddLine([single]($e - $r), [single]$e, [single]($m + $r), [single]$e)
    $tile.AddArc([single]$m, [single]($e - 2 * $r), [single](2 * $r), [single](2 * $r), [single]90, [single]90)
    $tile.CloseFigure()

    # The sliced-off top-right corner, separated from the tile by a thin gap.
    $leg = $c - $gap * [Math]::Sqrt(2)
    $rp = 28.0
    $corner = New-Object System.Drawing.Drawing2D.GraphicsPath
    $corner.AddLine([single]($e - $leg), [single]$m, [single]($e - $rp), [single]$m)
    $corner.AddArc([single]($e - 2 * $rp), [single]$m, [single](2 * $rp), [single](2 * $rp), [single]270, [single]90)
    $corner.AddLine([single]$e, [single]($m + $rp), [single]$e, [single]($m + $leg))
    $corner.CloseFigure()

    # Play triangle (inset, drawn with a round-join stroke to round the corners).
    $s = 1.0 - 34.0 / 129.6   # inset factor about the incenter
    $icx = 459.6; $icy = 522.0
    $tri = New-Object System.Drawing.Drawing2D.GraphicsPath
    $tri.AddPolygon([System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF([single]($icx + (330.0 - $icx) * $s), [single]($icy + (292.0 - $icy) * $s))),
        (New-Object System.Drawing.PointF([single]($icx + (330.0 - $icx) * $s), [single]($icy + (752.0 - $icy) * $s))),
        (New-Object System.Drawing.PointF([single]($icx + (710.0 - $icx) * $s), [single]$icy))
    ))
    $tri.CloseFigure()

    return @{ Tile = $tile; Corner = $corner; Tri = $tri }
}

$paths = New-Paths

function New-IconBitmap([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $scale = $size / 1024.0
    $g.ScaleTransform([single]$scale, [single]$scale)

    $bV = New-Object System.Drawing.SolidBrush($VERMILION)
    $bC = New-Object System.Drawing.SolidBrush($CREAM)
    $g.FillPath($bV, $paths.Tile)
    $g.FillPath($bV, $paths.Corner)
    $g.FillPath($bC, $paths.Tri)
    $pen = New-Object System.Drawing.Pen($CREAM, [single]68.0)
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $g.DrawPath($pen, $paths.Tri)
    $pen.Dispose(); $bV.Dispose(); $bC.Dispose(); $g.Dispose()
    return $bmp
}

function Get-PngBytes($bmp) {
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    return ,$ms.ToArray()
}

function Get-DibBytes($bmp) {
    # 32-bit BGRA DIB (bottom-up) followed by a zeroed 1bpp AND mask, as stored inside .ico files.
    $n = $bmp.Width
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $maskRow = [int]([Math]::Floor(($n + 31) / 32) * 4)
    $xorSize = $n * $n * 4
    $andSize = $maskRow * $n
    $bw.Write([int32]40)            # biSize
    $bw.Write([int32]$n)            # biWidth
    $bw.Write([int32]($n * 2))      # biHeight (XOR + AND)
    $bw.Write([int16]1)             # biPlanes
    $bw.Write([int16]32)            # biBitCount
    $bw.Write([int32]0)             # biCompression = BI_RGB
    $bw.Write([int32]($xorSize + $andSize))
    $bw.Write([int32]0); $bw.Write([int32]0); $bw.Write([int32]0); $bw.Write([int32]0)
    $rect = New-Object System.Drawing.Rectangle(0, 0, $n, $n)
    $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $stride = $data.Stride
        $row = New-Object byte[] ($n * 4)
        for ($y = $n - 1; $y -ge 0; $y--) {
            [System.Runtime.InteropServices.Marshal]::Copy([IntPtr]($data.Scan0.ToInt64() + $y * $stride), $row, 0, $n * 4)
            $bw.Write($row)
        }
    } finally {
        $bmp.UnlockBits($data)
    }
    $bw.Write((New-Object byte[] $andSize))
    $bw.Flush()
    return ,$ms.ToArray()
}

# ---- PNG files -------------------------------------------------------------
$pngTargets = @{ '32x32.png' = 32; '128x128.png' = 128; 'icon.png' = 512 }
foreach ($name in $pngTargets.Keys) {
    $b = New-IconBitmap $pngTargets[$name]
    [System.IO.File]::WriteAllBytes((Join-Path $OutDir $name), (Get-PngBytes $b))
    $b.Dispose()
}

# ---- icon.ico --------------------------------------------------------------
$icoSizes = @(16, 24, 32, 48, 64, 128, 256)
$entries = @()
foreach ($sz in $icoSizes) {
    $b = New-IconBitmap $sz
    if ($sz -ge 256) { $bytes = Get-PngBytes $b } else { $bytes = Get-DibBytes $b }
    $b.Dispose()
    $entries += ,@{ Size = $sz; Bytes = $bytes }
}
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([int16]0); $bw.Write([int16]1); $bw.Write([int16]$entries.Count)
$offset = 6 + 16 * $entries.Count
foreach ($en in $entries) {
    $sz = $en.Size
    if ($sz -ge 256) { $bw.Write([byte]0) } else { $bw.Write([byte]$sz) }
    if ($sz -ge 256) { $bw.Write([byte]0) } else { $bw.Write([byte]$sz) }
    $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([int16]1); $bw.Write([int16]32)
    $bw.Write([int32]$en.Bytes.Length)
    $bw.Write([int32]$offset)
    $offset += $en.Bytes.Length
}
foreach ($en in $entries) { $bw.Write($en.Bytes) }
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $OutDir 'icon.ico'), $ms.ToArray())
$ms.Dispose()

Get-ChildItem $OutDir | Select-Object Name, Length | Format-Table -AutoSize
