# 安装 campus-agent 的 Python 依赖（Windows）。
# 插件按需启动本服务时使用 campus-agent\.venv\Scripts\python.exe，
# 因此这里创建 .venv 并安装本目录的依赖；重复运行是安全的。
# 用法：setup.bat            安装默认依赖
#       setup.bat --with-mcp 额外安装可选的 MCP 客户端
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Find-Python {
    $candidates = @(
        @{ exe = 'py'; args = @('-3.11') },
        @{ exe = 'py'; args = @('-3') },
        @{ exe = 'python'; args = @() }
    )
    $probe = 'import sys; raise SystemExit(0 if (3, 11) <= sys.version_info[:2] < (3, 15) else 1)'
    foreach ($candidate in $candidates) {
        try {
            & $candidate.exe @($candidate.args) -c $probe 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { return $candidate }
        } catch {
            # 候选不存在，继续尝试下一个。
        }
    }
    return $null
}

Write-Host '[campus-agent] 检查 Python 版本'
$python = Find-Python
if ($null -eq $python) {
    Write-Host '[错误] 未找到 Python 3.11 到 3.14。请先安装 Python 3.11 或更高版本，再重新运行本脚本。' -ForegroundColor Red
    exit 1
}

$venvPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $venvPython)) {
    Write-Host '[campus-agent] 创建虚拟环境 .venv'
    & $python.exe @($python.args) -m venv .venv
    if ($LASTEXITCODE -ne 0) {
        Write-Host '[错误] 创建虚拟环境失败。' -ForegroundColor Red
        exit 1
    }
}

$target = '.'
if ($args -contains '--with-mcp') { $target = '.[mcp]' }

Write-Host "[campus-agent] 安装依赖（$target）"
& $venvPython -m pip install --disable-pip-version-check -e $target
if ($LASTEXITCODE -ne 0) {
    Write-Host '[campus-agent] 默认源安装失败，改用清华镜像重试'
    & $venvPython -m pip install --disable-pip-version-check -e $target -i https://pypi.tuna.tsinghua.edu.cn/simple
    if ($LASTEXITCODE -ne 0) {
        Write-Host '[错误] 安装未完成。网络受限时可设置 PIP_INDEX_URL 后重试。' -ForegroundColor Red
        exit 1
    }
}

Write-Host '[campus-agent] 核对安装结果'
# 内层只用单引号：Windows PowerShell 会吞掉传给原生程序的双引号。
$check = "import eit_campus, fastapi, uvicorn, httpx, bs4, playwright, keyring, filelock; print('campus-agent ready')"
& $venvPython -c $check
if ($LASTEXITCODE -ne 0) {
    Write-Host '[错误] 依赖核对失败，请检查上面的输出。' -ForegroundColor Red
    exit 1
}

Write-Host '[campus-agent] 完成。插件会在需要时自动启动本服务，用完自动关闭。'
exit 0
