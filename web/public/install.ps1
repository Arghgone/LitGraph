# LitGraph 1-Click Offline Provisioner for Windows
# Usage:
#   irm https://getlitgraph.vercel.app/install.ps1 | iex
#   $env:LITGRAPH_PROFILE="cpu"; irm https://getlitgraph.vercel.app/install.ps1 | iex

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RepoUrl = "https://github.com/Arghgone/LitGraph.git"
$InstallDir = if ($env:LITGRAPH_DIR) { $env:LITGRAPH_DIR } else { Join-Path $env:USERPROFILE "LitGraph" }
$ReqProfile = if ($env:LITGRAPH_PROFILE) { $env:LITGRAPH_PROFILE.ToLower().Trim() } else { "auto" }

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [!]  $msg" -ForegroundColor Yellow }

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $user = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$machine;$user"
}

function Ensure-WingetPackage($cmdName, $pkgId, $label) {
    if (Get-Command $cmdName -ErrorAction SilentlyContinue) {
        Write-Ok "$label already installed."
        return
    }
    Write-Host "  Installing $label via winget ($pkgId)..." -ForegroundColor DarkGray
    winget install --id $pkgId -e --source winget --accept-package-agreements --accept-source-agreements --silent
    Refresh-Path
}

function Download-File($url, $dest) {
    if (Test-Path $dest) {
        Write-Ok "Cached: $(Split-Path $dest -Leaf)"
        return
    }
    Write-Host "  Downloading $(Split-Path $dest -Leaf)..." -ForegroundColor DarkGray
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        & curl.exe -L --fail --progress-bar -o $dest $url
        if ($LASTEXITCODE -ne 0) { throw "Download failed: $url" }
    } else {
        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing
    }
}

Write-Host "=====================================================" -ForegroundColor DarkCyan
Write-Host "  LitGraph :: Autonomous Offline Installer (Win64)   " -ForegroundColor White
Write-Host "=====================================================" -ForegroundColor DarkCyan

# 1. Hardware Detection
Write-Step "[1/7] Detecting Hardware Profile"
$hasGpu = $false
$vramMb = 0
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
    try {
        $raw = (& nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1).Trim()
        if ($raw -match '^\d+$') {
            $vramMb = [int]$raw
            if ($vramMb -ge 4096) { $hasGpu = $true }
        }
    } catch {}
}

$Profile = if ($ReqProfile -in @("gpu", "cpu")) { $ReqProfile } elseif ($hasGpu) { "gpu" } else { "cpu" }
Write-Ok "Resolved Profile: $($Profile.ToUpper()) (NVIDIA VRAM: ${vramMb} MB)"

# 2. Core Runtimes (Git, Python 3.12, Temurin JRE 17 for OpenDataLoader PDF)
Write-Step "[2/7] Verifying Runtimes (Git, Python 3.12, Java 17)"
Ensure-WingetPackage "git" "Git.Git" "Git"
Ensure-WingetPackage "java" "EclipseAdoptium.Temurin.17.JRE" "Java 17 JRE"

$pyExe = $null
if (Get-Command py -ErrorAction SilentlyContinue) {
    $ver = (& py -3.12 --version 2>$null)
    if ($LASTEXITCODE -eq 0) { $pyExe = "py -3.12" }
}
if (-not $pyExe) {
    Ensure-WingetPackage "python" "Python.Python.3.12" "Python 3.12"
    $pyExe = if ((& py -3.12 --version 2>$null) -and $LASTEXITCODE -eq 0) { "py -3.12" } else { "python" }
}
Write-Ok "Using Python launcher: $pyExe"

# 3. Clone or Update LitGraph Repository
Write-Step "[3/7] Syncing Repository -> $InstallDir"
if (Test-Path (Join-Path $InstallDir ".git")) {
    git -C $InstallDir pull --ff-only
} else {
    git clone $RepoUrl $InstallDir
}
Set-Location $InstallDir

# 4. Build Isolated Virtual Environment & Dependencies
Write-Step "[4/7] Building Python Environment ($($Profile.ToUpper()) Profile)"
$venvPy = Join-Path $InstallDir ".venv\Scripts\python.exe"
$venvPip = Join-Path $InstallDir ".venv\Scripts\pip.exe"
if (-not (Test-Path $venvPy)) {
    Invoke-Expression "$pyExe -m venv .venv"
}
& $venvPy -m pip install --upgrade pip --quiet
& $venvPip install -r requirements.txt

if ($Profile -eq "gpu") {
    Write-Host "  Installing CUDA PyTorch + OpenDataLoader Hybrid AI backend..." -ForegroundColor DarkGray
    & $venvPip install torch torchvision --index-url https://download.pytorch.org/whl/cu121
    & $venvPip install "opendataloader-pdf[hybrid]"
}
Write-Ok "Python dependencies installed."

# 5. Provision llama-server.exe & Offline GGUF Weights
Write-Step "[5/7] Downloading Offline LLM Runtime & GGUF Weights"
$modelsDir = Join-Path $InstallDir "models"
New-Item -ItemType Directory -Force -Path $modelsDir | Out-Null

$llamaBin = Join-Path $modelsDir "llama-server.exe"
if (-not (Test-Path $llamaBin)) {
    $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10" -Headers @{ "User-Agent" = "LitGraph-Installer" }
    $binAsset = $null
    $rtAsset  = $null

    foreach ($rel in $releases) {
        $assets = $rel.assets
        if ($Profile -eq "gpu") {
            $binAsset = $assets | Where-Object { $_.name -match "bin-win-cuda-12\.4-x64\.zip$" } | Select-Object -First 1
            $rtAsset  = $assets | Where-Object { $_.name -match "cudart-llama-bin-win-cuda-12\.4-x64\.zip$" } | Select-Object -First 1
            if (-not $binAsset) {
                $binAsset = $assets | Where-Object { $_.name -match "bin-win-cuda-12.*x64.*\.zip$" } | Select-Object -First 1
                $rtAsset  = $assets | Where-Object { $_.name -match "cudart-llama-bin-win-cuda-12.*x64.*\.zip$" } | Select-Object -First 1
            }
            if (-not $binAsset) {
                $binAsset = $assets | Where-Object { $_.name -match "bin-win-vulkan-x64\.zip$" } | Select-Object -First 1
                $rtAsset  = $null
            }
        } else {
            $binAsset = $assets | Where-Object { $_.name -match "bin-win-cpu-x64\.zip$" } | Select-Object -First 1
            if (-not $binAsset) {
                $binAsset = $assets | Where-Object { $_.name -match "win-avx2-x64\.zip$" } | Select-Object -First 1
            }
            $rtAsset = $null
        }
        if ($binAsset) { break }
    }

    if (-not $binAsset) { throw "Could not locate a compatible Windows llama.cpp release archive." }

    $tmpZip = Join-Path $env:TEMP $binAsset.name
    Download-File $binAsset.browser_download_url $tmpZip
    Expand-Archive -Path $tmpZip -DestinationPath $modelsDir -Force
    Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue

    if ($rtAsset) {
        $tmpRt = Join-Path $env:TEMP $rtAsset.name
        Download-File $rtAsset.browser_download_url $tmpRt
        Expand-Archive -Path $tmpRt -DestinationPath $modelsDir -Force
        Remove-Item $tmpRt -Force -ErrorAction SilentlyContinue
    }
    Write-Ok "Installed llama-server.exe ($($binAsset.name))."
} else {
    Write-Ok "llama-server.exe already present."
}

if ($Profile -eq "gpu") {
    $ggufName = "Qwen2.5-7B-Instruct-Q4_K_M.gguf"
    $ggufUrl  = "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF/resolve/main/Qwen2.5-7B-Instruct-Q4_K_M.gguf"
} else {
    $ggufName = "Qwen3-1.7B-Q4_K_M.gguf"
    $ggufUrl  = "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf"
}
Download-File $ggufUrl (Join-Path $modelsDir $ggufName)

# 6. Pre-warm FastEmbed ONNX Model & Write .env
Write-Step "[6/7] Pre-caching Embeddings & Writing Offline .env"
& $venvPy -c "from fastembed import TextEmbedding; list(TextEmbedding('BAAI/bge-small-en-v1.5').embed(['LitGraph offline warmup']))"
Write-Ok "BAAI/bge-small-en-v1.5 cached for air-gapped use."

$envPath = Join-Path $InstallDir ".env"
if (-not (Test-Path $envPath)) {
    @"
LITGRAPH_PROFILE=$Profile
LLM_HOST=127.0.0.1
LLM_PORT=1234
LM_STUDIO_BASE_URL=http://127.0.0.1:1234/v1
LITGRAPH_LLM_MODEL_FILE=$ggufName
EMBEDDING_MODEL=BAAI/bge-small-en-v1.5
LITGRAPH_VOICE_DEVICE=cpu

# LitGraph v4 uses zero-setup per-workspace embedded SQLite (corpus.db + user.db).
# No Neo4j or Docker required.
# Optional offline voice weights live under: data\models\voice\
"@ | Set-Content -Path $envPath -Encoding UTF8
    Write-Ok "Generated v4 .env (Profile=$Profile, Embedded SQLite corpus.db + user.db)."
}

# 7. Create Desktop Shortcut
Write-Step "[7/7] Creating Desktop Shortcut"
$desktop = [Environment]::GetFolderPath("Desktop")
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop "LitGraph.lnk"))
$shortcut.TargetPath = Join-Path $InstallDir "Start_Litgraph.bat"
$shortcut.WorkingDirectory = $InstallDir
$shortcut.Description = "LitGraph Offline Multi-Hop Research Assistant"
$shortcut.Save()
Write-Ok "Desktop shortcut created: LitGraph.lnk"

Write-Host "`n=====================================================" -ForegroundColor Green
Write-Host "  LitGraph is ready. Disconnect Wi-Fi anytime!       " -ForegroundColor White
Write-Host "  Launch from your Desktop shortcut: LitGraph        " -ForegroundColor Gray
Write-Host "=====================================================`n" -ForegroundColor Green
