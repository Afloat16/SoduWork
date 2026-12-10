param(
    [ValidateSet('analyze', 'test', 'build', 'serve')]
    [string]$Mode = 'serve',
    [string]$ToolchainRoot = 'C:\Program Files\SoduWorkMobile',
    [switch]$Preview,
    [switch]$Connected,
    [ValidateRange(1024,65535)][int]$Port = 18889
)

# Deliberately call the already-cached Dart/Flutter tools directly: never invoke
# flutter.bat, SDK bootstrap, pub resolution, Java, Gradle or Android discovery.
$ErrorActionPreference = 'Stop'
# Dart native-hook command quoting cannot reliably handle Program Files spaces.
# The DOS alias points to the same existing installation; do not move or install it.
if ($ToolchainRoot -eq 'C:\Program Files\SoduWorkMobile' -and
    (Test-Path -LiteralPath 'C:\PROGRA~1\SoduWorkMobile\flutter\bin\cache\dart-sdk\bin\dart.exe')) {
    $ToolchainRoot = 'C:\PROGRA~1\SoduWorkMobile'
}
if ($Preview -and $Connected) { throw 'Preview与Connected不能同时启用。' }
$mobileRoot = Split-Path $PSScriptRoot -Parent
if ($Mode -eq 'serve') {
    if ($Connected) {
        $connectedPort = if ($PSBoundParameters.ContainsKey('Port')) { $Port } else { 18890 }
        & node (Join-Path $PSScriptRoot 'web-dev-server.cjs') "$connectedPort"
        exit $LASTEXITCODE
    }
    $viewMode = if ($Preview) { 'preview' } else { 'app' }
    & node (Join-Path $PSScriptRoot 'serve-web.cjs') "$Port" $viewMode
    exit $LASTEXITCODE
}
$flutterRoot = Join-Path $ToolchainRoot 'flutter'
$dart = Join-Path $flutterRoot 'bin\cache\dart-sdk\bin\dart.exe'
$snapshot = Join-Path $flutterRoot 'bin\cache\flutter_tools.snapshot'
foreach ($file in @($dart, $snapshot, (Join-Path $mobileRoot '.dart_tool\package_config.json'))) {
    if (-not (Test-Path -LiteralPath $file)) { throw "缺少已有网页开发缓存：$file。请勿自动安装。" }
}
$names = @('FLUTTER_ROOT','PUB_CACHE','FLUTTER_SUPPRESS_ANALYTICS','TEMP','TMP')
$saved = @{}
foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
    $env:FLUTTER_ROOT = $flutterRoot
    $env:PUB_CACHE = Join-Path $ToolchainRoot 'pub-cache'
    $env:FLUTTER_SUPPRESS_ANALYTICS = 'true'
    $env:TEMP = Join-Path $ToolchainRoot 'temp'
    $env:TMP = $env:TEMP
    $target = if ($Connected) { 'lib/web_dev_main.dart' } elseif ($Preview) { 'lib/preview_main.dart' } else { 'lib/main.dart' }
    Push-Location $mobileRoot
    try {
            $arguments = @('--suppress-analytics', '--no-version-check')
            switch ($Mode) {
                'analyze' { $arguments += @('analyze','--no-pub') }
                'test' { $arguments += @('test','--no-pub','--reporter','expanded') }
                'build' {
                    $arguments += @('build','web','--no-pub','--release',
                        '--no-web-resources-cdn','--pwa-strategy=none','--base-href=/mobile-preview/',
                        "--target=$target")
                    if ($Connected) { $arguments += '--dart-define=SODUWORK_SHARED_CONVERSATION=true' }
                }

            }
            & $dart $snapshot @arguments
        $result = $LASTEXITCODE
        if ($result -eq 0 -and $Mode -eq 'build' -and -not $Preview) {
            & node (Join-Path $PSScriptRoot 'build-shared-conversation.cjs')
            $result = $LASTEXITCODE
            if ($result -eq 0) {
                & node (Join-Path $PSScriptRoot 'build-shared-automation.cjs')
                $result = $LASTEXITCODE
            }
        }
    } finally { Pop-Location }
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
}
exit $result
