#!/usr/bin/env bash
set -euo pipefail

# One-click sync (and optional dependency install / restart) for the isolated
# Windows dsh-stage0 debugging environment. Never touches the Windows Desktop profile.

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

win_host=${WIN_STAGE0_HOST:-10.255.0.85}
win_user=${WIN_STAGE0_USER:-'jacksonz\jackson'}
win_key=${WIN_STAGE0_KEY:-"$HOME/.ssh/outcomego-win11-test"}
win_repo=${WIN_STAGE0_REPO:-'C:\Code\dsh-codingns'}
win_port=${WIN_STAGE0_PORT:-17891}
win_lan_port=${WIN_STAGE0_LAN_PORT:-17892}

do_install=0
do_restart=0
status_only=0

usage() {
  cat <<'EOF'
Usage: scripts/sync-win-stage0.sh [options]

Sync local source & build config files to Windows dsh-stage0 (default: 10.255.0.85).
Windows dev:watch + DSH HMR will automatically recompile and reload after sync.

Options:
  --install   Run `pnpm install --frozen-lockfile` on Windows after syncing
  --restart   Restart only the Windows dsh-stage0 process tree after syncing
              (useful after adding new .ts files when tsc --watch caches old dirs)
  --status    Check Windows dsh-stage0 ports and recent logs without syncing
  -h, --help  Show this help message

Environment overrides:
  WIN_STAGE0_HOST      Target IP/hostname   (default: 10.255.0.85)
  WIN_STAGE0_USER      SSH username         (default: jacksonz\jackson)
  WIN_STAGE0_KEY       SSH private key path (default: ~/.ssh/outcomego-win11-test)
  WIN_STAGE0_REPO      Windows repo path    (default: C:\Code\dsh-codingns)
  WIN_STAGE0_PORT      Stage0 loopback port (default: 17891)
  WIN_STAGE0_LAN_PORT  Stage0 LAN port      (default: 17892)
EOF
}

for arg in "$@"; do
  case "$arg" in
    --install) do_install=1 ;;
    --restart) do_restart=1 ;;
    --status) status_only=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf 'Unknown option: %s\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$win_key" ]]; then
  printf 'SSH key not found: %s\n' "$win_key" >&2
  exit 1
fi

ssh_opts=(
  -i "$win_key"
  -o BatchMode=yes
  -o ConnectTimeout=8
)

run_remote_ps() {
  local script=$1
  # PowerShell `-Command -` executes `& { ... }` once a trailing blank line is sent.
  ssh "${ssh_opts[@]}" "${win_user}@${win_host}" 'powershell -NoProfile -ExecutionPolicy Bypass -Command -' <<EOF
& {
  \$ErrorActionPreference = "Stop"
  \$ProgressPreference = "SilentlyContinue"
${script}
}

EOF
}

if (( status_only == 1 )); then
  run_remote_ps "
  Write-Output '=== Listening ports (Stage0 ${win_port}/${win_lan_port}) ==='
  Get-NetTCPConnection -LocalPort ${win_port},${win_lan_port} -State Listen -ErrorAction SilentlyContinue | Format-Table LocalAddress,LocalPort,OwningProcess -AutoSize
  \$dshPid = (Get-NetTCPConnection -LocalPort ${win_port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)
  if (\$dshPid) {
    Write-Output \"=== All listening ports of Stage0 PID \$dshPid ===\"
    Get-NetTCPConnection -OwningProcess \$dshPid -State Listen -ErrorAction SilentlyContinue | Format-Table LocalAddress,LocalPort,OwningProcess -AutoSize
  }
  Write-Output '=== stage0.stdout.log (last 15 lines) ==='
  Get-Content C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\logs\\stage0.stdout.log -Tail 15 -ErrorAction SilentlyContinue
  Write-Output '=== stage0.stderr.log (last 15 lines) ==='
  Get-Content C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\logs\\stage0.stderr.log -Tail 15 -ErrorAction SilentlyContinue
"
  exit 0
fi

cd "$repo_root"

# Collect sync targets that exist in the repo root.
sync_items=()
for item in \
  src \
  assets \
  profile \
  scripts \
  bin \
  package.json \
  pnpm-lock.yaml \
  version.json \
  tsconfig.json \
  tsdown.config.ts \
  tsdown.h5.config.ts \
  dsh-stage0.patch.yml \
  dsh.bundle.patch; do
  if [[ -e "$item" ]]; then
    sync_items+=("$item")
  fi
done

printf 'Syncing %d paths to %s:%s ...\n' "${#sync_items[@]}" "$win_host" "$win_repo"
COPYFILE_DISABLE=1 tar -czf - \
  --exclude='._*' \
  --exclude='.DS_Store' \
  "${sync_items[@]}" \
  | ssh "${ssh_opts[@]}" "${win_user}@${win_host}" "tar -xzf - -C ${win_repo}"
printf 'Sync complete.\n'

if (( do_install == 1 )); then
  printf 'Running pnpm install --frozen-lockfile on %s ...\n' "$win_host"
  run_remote_ps "
  \$env:PATH = 'C:\\Users\\jackson\\.local\\share\\codingns\\node24;C:\\Users\\jackson\\AppData\\Local\\nodejs-22.23.3;' + \$env:PATH
  Set-Location '${win_repo}'
  & pnpm install --frozen-lockfile
"
fi

if (( do_restart == 1 )); then
  printf 'Restarting Windows dsh-stage0 on %s (leaving Desktop untouched) ...\n' "$win_host"
  run_remote_ps "
  \$stage0Procs = Get-CimInstance Win32_Process | Where-Object {
    (
      \$_.CommandLine -like '*dsh-stage0*' -or
      \$_.CommandLine -like '*stage0-runtime.mjs*' -or
      \$_.CommandLine -like '*dev-watch.mjs*' -or
      \$_.CommandLine -like '*dsh-codingns\\node_modules*' -or
      (\$_.CommandLine -like '*deepseek-harness*' -and \$_.CommandLine -like '*--profile stage0*')
    ) -and \$_.CommandLine -notlike '*profiles\\desktop*' -and \$_.ProcessId -ne \$PID
  }
  foreach (\$p in \$stage0Procs) {
    Stop-Process -Id \$p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Seconds 2

  \$logDir = 'C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\logs'
  New-Item -ItemType Directory -Force -Path \$logDir | Out-Null
  \$stdoutLog = Join-Path \$logDir 'stage0.stdout.log'
  \$stderrLog = Join-Path \$logDir 'stage0.stderr.log'
  \$cmdLine = \"cmd.exe /c \`\"C:\\Users\\jackson\\.local\\bin\\dsh-stage0.cmd > \`\"\$stdoutLog\`\" 2> \`\"\$stderrLog\`\"\`\"\"
  \$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = \$cmdLine; CurrentDirectory = '${win_repo}' }
  Write-Output \"Started Win-Stage0 wrapper PID=\$(\$res.ProcessId) (rc=\$(\$res.ReturnValue))\"

  \$ready = \$false
  for (\$i = 0; \$i -lt 45; \$i++) {
    Start-Sleep -Seconds 1
    \$c1 = Get-NetTCPConnection -LocalPort ${win_port} -State Listen -ErrorAction SilentlyContinue
    \$c2 = Get-NetTCPConnection -LocalPort ${win_lan_port} -State Listen -ErrorAction SilentlyContinue
    if (\$c1 -and \$c2) {
      Write-Output \"Win-Stage0 ready in \${i}s\"
      \$ready = \$true
      break
    }
  }
  if (-not \$ready) {
    Write-Output 'Win-Stage0 did not bind both ports within 45s; tailing logs:'
    Get-Content \$stdoutLog -Tail 20 -ErrorAction SilentlyContinue
    Get-Content \$stderrLog -Tail 20 -ErrorAction SilentlyContinue
    exit 1
  }
  Get-NetTCPConnection -LocalPort ${win_port},${win_lan_port} -State Listen -ErrorAction SilentlyContinue | Format-Table LocalAddress,LocalPort,OwningProcess -AutoSize
"
else
  printf 'Win-Stage0 dev:watch + HMR will auto-rebuild shortly. Use --restart if you added new .ts files or want a clean restart.\n'
fi
