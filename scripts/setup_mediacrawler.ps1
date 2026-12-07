# ============================================================================
# 安装 MediaCrawler 采集引擎（固定上游 commit，克隆到项目根目录 MediaCrawler/）
#
# 用法（在仓库根目录执行）：
#   .\scripts\setup_mediacrawler.ps1
#
# 前置：
#   1. git
#   2. uv（Python 包管理器，官方安装：https://docs.astral.sh/uv/getting-started/installation/
#      或 winget install --id astral-sh.uv -e）
#   3. Python >= 3.11（uv 会自动准备解释器）
#
# 说明：
#   - 本项目通过 app/engine/patches.py 在运行时 patch MediaCrawler，
#     不修改其源码，因此这里只需上游原版源码 + 依赖环境。
#   - 默认使用系统 Edge（channel=msedge），无需 playwright install chromium。
#   - 需要代理时，请先设置 HTTPS_PROXY / ALL_PROXY 环境变量。
#   - 目录固定为 <仓库根>\MediaCrawler：app/scripts/dev.ps1、app/scripts/run_sidecar.ps1、
#     app/desktop/main.js 都硬编码了 MediaCrawler\.venv\Scripts\python.exe（这个 venv
#     同时是 sidecar 的 Python 运行时），不要改名或挪位置（可用 MC_PYTHON / MC_ROOT 覆盖）。
#   - 上游 pyproject.toml 把默认索引钉死为清华源，实测部分 wheel 会返回 403；
#     因此 uv sync 失败时会自动依次改用 -FallbackIndexes 中的索引重试。
# ============================================================================
[CmdletBinding()]
param(
    [string]$Ref = 'b059657a872614bc0cb887af801b753ff4587d12',
    [string]$RepoUrl = 'https://github.com/NanmiCoder/MediaCrawler.git',
    # 上游已永久停更并删除全部历史代码，默认地址现在必然失败。CI 与离线环境用下面两个来源之一：
    #   -ArchiveUrl <zip>：从任意可下载的源码压缩包安装（压缩包内可有单层顶层目录）
    #   -FromLocal <dir> ：直接从本机已有的 MediaCrawler 目录复制（跳过 clone/checkout）
    [string]$ArchiveUrl = '',
    [string]$FromLocal = '',
    # 私有仓库用 SSH 部署密钥拉取时，指向私钥文件（CI 里由 secret 落地成临时文件）
    [string]$SshKeyPath = '',
    [string[]]$FallbackIndexes = @(
        'https://mirrors.aliyun.com/pypi/simple',
        'https://pypi.org/simple'
    ),
    # 只准备源码、不装依赖（排查「源码对不对」或离线准备环境时用）
    [switch]$SkipSync
)

$ErrorActionPreference = 'Stop'

# 环境变量兜底：CI 里不想改命令行时，用 MC_ARCHIVE_URL / MC_FROM_LOCAL / MC_REPO_URL / MC_REF
if (-not $ArchiveUrl -and $env:MC_ARCHIVE_URL) { $ArchiveUrl = $env:MC_ARCHIVE_URL }
if (-not $FromLocal -and $env:MC_FROM_LOCAL) { $FromLocal = $env:MC_FROM_LOCAL }
if (-not $SshKeyPath -and $env:MC_SSH_KEY_PATH) { $SshKeyPath = $env:MC_SSH_KEY_PATH }
if ($env:MC_REPO_URL) { $RepoUrl = $env:MC_REPO_URL }
if ($env:MC_REF) { $Ref = $env:MC_REF }

$project = Split-Path -Parent $PSScriptRoot
$target  = Join-Path $project 'MediaCrawler'

if (Test-Path $target) {
    throw "目录已存在：$target。如需重装，请先删除该目录（注意其中可能保存着登录态与采集数据）。"
}
if (-not $SkipSync -and -not (Get-Command uv -ErrorAction SilentlyContinue)) {
    throw '未找到 uv。请安装：winget install --id astral-sh.uv -e（或参考 https://docs.astral.sh/uv/）'
}

if ($FromLocal) {
    # 离线/CI 场景：直接用现成目录，最省事也最稳（不联网、不受上游删库影响）
    if (-not (Test-Path (Join-Path $FromLocal 'main.py'))) {
        throw "FromLocal 目录里没有 main.py：$FromLocal"
    }
    Write-Host "[1/3] 从本地目录复制 MediaCrawler：$FromLocal" -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    # 只复制源码与依赖清单，跳过 venv / 登录态 / 数据库 / 缓存
    $exclude = @('.venv', 'browser_data', 'data', 'verification', 'webui', 'docs', '.git', '__pycache__')
    & robocopy.exe $FromLocal $target /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP /XD @exclude /XF *.pyc *sqlite_media_crawler.db | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy 复制失败（exit $LASTEXITCODE）" }
}
elseif ($ArchiveUrl) {
    Write-Host "[1/3] 下载源码压缩包：$ArchiveUrl" -ForegroundColor Cyan
    $zip = Join-Path $env:TEMP ("mediacrawler-" + [guid]::NewGuid().ToString('N') + ".zip")
    try {
        Invoke-WebRequest -Uri $ArchiveUrl -OutFile $zip -UseBasicParsing -TimeoutSec 300
    }
    catch {
        throw "下载失败：$ArchiveUrl —— $($_.Exception.Message)"
    }
    $extract = Join-Path $env:TEMP ("mediacrawler-" + [guid]::NewGuid().ToString('N'))
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    # 兼容「压缩包里带一层顶层目录」与「直接就是源码根」两种打包方式
    $root = $extract
    if (-not (Test-Path (Join-Path $root 'main.py'))) {
        $inner = Get-ChildItem -Path $extract -Directory | Select-Object -First 1
        if ($inner -and (Test-Path (Join-Path $inner.FullName 'main.py'))) { $root = $inner.FullName }
    }
    if (-not (Test-Path (Join-Path $root 'main.py'))) {
        throw "压缩包里找不到 main.py（解压到 $extract）"
    }
    Move-Item -Path $root -Destination $target
    Remove-Item $zip, $extract -Recurse -Force -ErrorAction SilentlyContinue
}
else {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        throw '未找到 git，请先安装 Git for Windows。'
    }
    Write-Host "[1/3] 克隆 MediaCrawler（$RepoUrl @ $Ref）..." -ForegroundColor Cyan
    # 私有仓库（git@github.com:...）用部署密钥：走 core.sshCommand 而不是把密钥写进 URL，
    # 避免密钥落进 .git/config 或日志。注意路径必须用正斜杠——git 会把反斜杠当转义。
    $gitExtra = @()
    if ($SshKeyPath) {
        if (-not (Test-Path $SshKeyPath)) { throw "SSH 私钥不存在：$SshKeyPath" }
        $keyForSsh = (Resolve-Path $SshKeyPath).Path.Replace('\', '/')
        $sshCmd = "ssh -i `"$keyForSsh`" -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -o BatchMode=yes"
        $gitExtra = @('-c', "core.sshCommand=$sshCmd")
        Write-Host "  使用 SSH 部署密钥：$keyForSsh" -ForegroundColor DarkGray
    }

    & git @gitExtra clone --no-checkout $RepoUrl $target
    if ($LASTEXITCODE -ne 0) { throw "git clone 失败：$RepoUrl" }

    # 浅克隆/历史被改写时 checkout 会失败；显式把该 commit 抓下来再试一次
    & git -C $target checkout $Ref
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  checkout $Ref 失败，尝试单独 fetch 该 commit..." -ForegroundColor Yellow
        & git -C $target @gitExtra fetch --depth 1 origin $Ref
        if ($LASTEXITCODE -eq 0) { git -C $target checkout FETCH_HEAD }
    }
    if ($LASTEXITCODE -ne 0) {
        Remove-Item $target -Recurse -Force -ErrorAction SilentlyContinue
        throw @"
git checkout $Ref 失败：$RepoUrl 里已经没有这个 commit。

上游 NanmiCoder/MediaCrawler 已于 2026-12 永久停止维护并删除全部历史代码（仓库已 archived，默认分支 deprecated）。
换一个来源即可，三选一：
  1) 自己镜像的上游仓库：  .\scripts\setup_mediacrawler.ps1 -RepoUrl <你的镜像> -Ref <commit>
  2) 源码压缩包：          .\scripts\setup_mediacrawler.ps1 -ArchiveUrl <zip 下载地址>
  3) 已有目录直接复制：    .\scripts\setup_mediacrawler.ps1 -FromLocal D:\path\to\MediaCrawler
（CI 可用仓库变量 MC_REPO_URL / MC_REF / MC_ARCHIVE_URL / MC_FROM_LOCAL 覆盖，无需改代码）
"@
    }
}

Write-Host '[2/3] uv sync 安装依赖（首次约 3-5 分钟）...' -ForegroundColor Cyan
if ($SkipSync) {
    Write-Host '  -SkipSync：跳过依赖安装' -ForegroundColor Yellow
}
else {
Push-Location $target
$usedIndex = '(上游默认索引)'
try {
    $syncOk = $false
    uv sync
    if ($LASTEXITCODE -eq 0) {
        $syncOk = $true
    }
    else {
        # 上游默认索引 = 清华源，实测对部分 wheel 返回 403 Forbidden。
        foreach ($index in $FallbackIndexes) {
            Write-Host "  uv sync 失败（exit $LASTEXITCODE），改用索引重试：$index" -ForegroundColor Yellow
            uv sync --default-index $index
            if ($LASTEXITCODE -eq 0) { $syncOk = $true; $usedIndex = $index; break }
        }
    }
    if (-not $syncOk) {
        throw ("uv sync 失败（已尝试上游默认索引与备用索引：{0}）。" -f ($FallbackIndexes -join ', ')) +
              "请检查网络/代理，或手动执行：cd `"$target`"; uv sync --default-index <可用索引>"
    }
}
finally {
    Pop-Location
}
}

Write-Host '[3/3] 校验环境...' -ForegroundColor Cyan
if ($SkipSync) {
    Write-Host '  -SkipSync：跳过 uv sync 与依赖校验，只准备了源码' -ForegroundColor Yellow
    Write-Host ''
    Write-Host "源码已就绪：$target"
    exit 0
}
$python = Join-Path $target '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
    throw "未生成虚拟环境：$python"
}
& $python -c "import playwright, httpx, pandas, openpyxl; print('MediaCrawler deps OK')"
if ($LASTEXITCODE -ne 0) { throw '依赖校验失败' }

Write-Host ''
Write-Host '完成。引擎已安装到：' -ForegroundColor Green
Write-Host "  $target"
Write-Host "Python 解释器：$python"
Write-Host "依赖索引：$usedIndex"
Write-Host ''
Write-Host '下一步：' -ForegroundColor Yellow
Write-Host '  cd app\desktop; npm install; cd ..\..'
Write-Host '  # 若 node_modules\electron\dist\electron.exe 不存在，补一次：'
Write-Host '  #   cd app\desktop; node .\node_modules\electron\install.js'
Write-Host '  .\app\scripts\dev.ps1'
