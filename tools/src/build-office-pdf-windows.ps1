# Windows 10/11: rebuild the AnyCPU WinRT PDF helper with the in-box .NET Framework compiler.
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$metadata = Join-Path $env:WINDIR 'System32\WinMetadata'
$gac = Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL'
function ReferencePath($assembly) {
    $entry = Get-ChildItem -LiteralPath (Join-Path $gac $assembly) -Recurse -Filter "$assembly.dll" |
        Select-Object -First 1
    if ($null -eq $entry) { throw "$assembly was not found in the .NET Framework GAC" }
    $entry.FullName
}
$source = Join-Path $PSScriptRoot 'office-pdf-windows.cs'
$output = Join-Path (Split-Path -Parent $PSScriptRoot) 'bin\office-pdf-windows.exe'
$refs = 'Data','Foundation','Globalization','Graphics','Media','Storage' | ForEach-Object {
    '/reference:' + (Join-Path $metadata "Windows.$_.winmd")
}
& (Join-Path $framework 'csc.exe') /nologo /optimize+ /platform:anycpu /target:exe /codepage:65001 "/out:$output" `
    "/reference:$(ReferencePath 'System.Runtime.WindowsRuntime')" "/reference:$(ReferencePath 'System.Runtime')" `
    /reference:System.Web.Extensions.dll @refs $source
exit $LASTEXITCODE
