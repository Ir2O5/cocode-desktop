# CoCode OCR - Windows backend.
#
# Uses the OCR engine that ships with Windows 10/11 (Windows.Media.Ocr), so
# there is nothing to install and no model to download. The language packs are
# whatever the user already has installed for Windows; zh-Hans and en-US are
# present on almost every system.
#
# Called by tools/lib/ocr.cjs. Kept as a separate script rather than inlined so
# it can be run by hand when something goes wrong:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\lib\ocr-windows.ps1 -Path shot.png
#   powershell ... -File tools\lib\ocr-windows.ps1 -Path shot.png -Json
#
# Output contract (must match the macOS binary):
#   default  one recognised line per row, plain text
#   -Json    a JSON array of { text }
#
# Note: WinRT async needs the Await helper below. PowerShell has no `await`, and
# .NET's Task.Wait is what every WinRT sample in the wild uses. Do not "simplify"
# it to .Result — that deadlocks on the UI-less pipeline this runs in.

param(
    [Parameter(Mandatory = $true)][string]$Path,
    [switch]$Json,
    [string]$Lang = ""
)

$ErrorActionPreference = "Stop"
# ocr.cjs reads stdout as UTF-8; the console default (GBK on Chinese Windows)
# turned every recognised Chinese line into mojibake.
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
} catch {
    Write-Error "System.Runtime.WindowsRuntime is unavailable; Windows 10 or newer is required."
    exit 1
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

$full = [System.IO.Path]::GetFullPath($Path)
if (-not (Test-Path -LiteralPath $full)) {
    Write-Error "no such file: $Path"
    exit 1
}

try {
    $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($full)) ([Windows.Storage.StorageFile])
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
} catch {
    Write-Error "cannot decode image: $($_.Exception.Message)"
    exit 1
}

# The engine only accepts Bgra8; PNGs decode to whatever the file says.
if ($bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
    $bitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert(
        $bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8)
}

if ($Lang -ne "") {
    $language = New-Object Windows.Globalization.Language($Lang)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
} else {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}

if ($null -eq $engine) {
    Write-Error "no OCR engine available. Install a language pack in Settings > Time & Language > Language."
    exit 1
}

try {
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
} catch {
    Write-Error "recognition failed: $($_.Exception.Message)"
    exit 1
}

$lines = @($result.Lines)
if ($lines.Count -eq 0) {
    if ($Json) { "[]" } else { Write-Error "no text found" }
    exit 0
}

if ($Json) {
    $rows = foreach ($line in $lines) { [pscustomobject]@{ text = $line.Text } }
    ConvertTo-Json -InputObject @($rows) -Depth 3
} else {
    foreach ($line in $lines) { $line.Text }
}
