function Invoke-EeveeBootstrap {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $base = '@@BASE@@'
    $version = '@@VERSION@@'
    $installSha = '@@INSTALL_SHA256@@'
    $runtimeSha = '@@RUNTIME_win32-x64@@'

    if ($env:OS -ne 'Windows_NT') {
        throw 'The PowerShell installer supports Windows only. Use install.sh on Linux or macOS.'
    }
    $architecture = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $architecture = $env:PROCESSOR_ARCHITEW6432 }
    try { $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } catch {}
    if ($architecture -notin @('X64', 'AMD64')) {
        throw "Unsupported architecture: $architecture. The Windows runtime requires x64."
    }
    $target = 'win32-x64'
    if ($env:EEVEE_INSTALL_DIR) {
        $prefix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:EEVEE_INSTALL_DIR)
    } else {
        if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not set; set EEVEE_INSTALL_DIR to an install directory.' }
        $prefix = Join-Path $env:LOCALAPPDATA 'Eevee'
    }

    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('eevee-install-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $installMjs = Join-Path $tmp 'install.mjs'
        $archive = Join-Path $tmp "runtime-$target.tar.gz"
        Invoke-WebRequest -UseBasicParsing -Uri "$base/install.mjs" -OutFile $installMjs
        Invoke-WebRequest -UseBasicParsing -Uri "$base/runtime-$target.tar.gz" -OutFile $archive

        $hasher = [System.Security.Cryptography.SHA256]::Create()
        try {
            foreach ($item in @(@($installMjs, $installSha), @($archive, $runtimeSha))) {
                $stream = [System.IO.File]::OpenRead($item[0])
                try { $bytes = $hasher.ComputeHash($stream) } finally { $stream.Dispose() }
                $actual = ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
                if ($actual -ne $item[1]) { throw "SHA256 verification failed for $($item[0])." }
            }
        } finally {
            $hasher.Dispose()
        }

        $runtimeDir = Join-Path $tmp 'runtime'
        New-Item -ItemType Directory -Path $runtimeDir | Out-Null
        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw 'The Windows system tar.exe is required.' }
        & $tar -xzf $archive -C $runtimeDir
        if ($LASTEXITCODE -ne 0) { throw "tar failed with exit code $LASTEXITCODE." }
        $node = Join-Path $runtimeDir 'node.exe'
        if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw 'Runtime archive did not contain node.exe at its root.' }

        $savedNodeOptions = [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
        $savedNodePath = [Environment]::GetEnvironmentVariable('NODE_PATH', 'Process')
        try {
            Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
            Remove-Item Env:NODE_PATH -ErrorAction SilentlyContinue
            & $node $installMjs $prefix $version $archive
            if ($LASTEXITCODE -ne 0) { throw "Eevee installer failed with exit code $LASTEXITCODE." }
        } finally {
            if ($null -ne $savedNodeOptions) { $env:NODE_OPTIONS = $savedNodeOptions } else { Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue }
            if ($null -ne $savedNodePath) { $env:NODE_PATH = $savedNodePath } else { Remove-Item Env:NODE_PATH -ErrorAction SilentlyContinue }
        }

        $binDir = (Join-Path $prefix 'bin').TrimEnd('\')
        if ($env:EEVEE_NO_MODIFY_PATH -ne '1') {
            try {
                $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
                $userEntries = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() })
                if (-not ($userEntries | Where-Object { $_.Trim().TrimEnd('\') -ieq $binDir })) {
                    $newPath = if ([string]::IsNullOrWhiteSpace($userPath)) { $binDir } else { $binDir + ';' + $userPath }
                    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
                }
                if (-not (($env:Path -split ';') | Where-Object { $_.Trim().TrimEnd('\') -ieq $binDir })) {
                    $env:Path = "$binDir;$env:Path"
                }
                Write-Host "Added $binDir to PATH. Open a new terminal for it to take effect everywhere."
            } catch {
                Write-Host "Could not update user PATH automatically: $($_.Exception.Message)" -ForegroundColor Yellow
                Write-Host "Add $binDir to your user Path environment variable manually."
            }
        }

        Write-Host "Eevee $version installed to $prefix"
        Write-Host "Run 'ev --help' in a new terminal, or '$binDir\ev.cmd --help' here."
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

try {
    Invoke-EeveeBootstrap
} catch {
    Write-Host "Eevee installation failed: $($_.Exception.Message)" -ForegroundColor Red
    throw
}
