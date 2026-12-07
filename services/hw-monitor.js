const fs = require('fs');
const { spawn } = require('child_process');

function createHwMonitor() {
  let latest = {
    diskPct: 0,
    diskReadKB: 0,
    diskWriteKB: 0,
    cFreeGB: 0,
    cTotalGB: 0,
    netRxKbps: 0,
    netTxKbps: 0,
    gpuPct: 0,
    topRamProc: '',
    updatedAt: null
  };

  function updateDiskSpaceNative() {
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync('C:\\');
        const total = (st.blocks * st.bsize) / (1024 ** 3);
        const free = (st.bavail * st.bsize) / (1024 ** 3);
        latest.cTotalGB = Math.round(total * 10) / 10;
        latest.cFreeGB = Math.round(free * 10) / 10;
      }
    } catch {}
  }

  updateDiskSpaceNative();
  setInterval(updateDiskSpaceNative, 30000);

  // Single persistent hidden PowerShell worker (zero per-poll process spawn overhead!)
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$prevRx = 0; $prevTx = 0; $prevT = [DateTime]::UtcNow; $first = $true
while ($true) {
  $stats = Get-NetAdapterStatistics
  $rx = ($stats | Measure-Object ReceivedBytes -Sum).Sum
  $tx = ($stats | Measure-Object SentBytes -Sum).Sum
  $now = [DateTime]::UtcNow
  $dt = [Math]::Max(0.5, ($now - $prevT).TotalSeconds)
  $rxKbps = if (-not $first) { [Math]::Max(0, [Math]::Round((($rx - $prevRx) * 8) / 1000 / $dt, 1)) } else { 0 }
  $txKbps = if (-not $first) { [Math]::Max(0, [Math]::Round((($tx - $prevTx) * 8) / 1000 / $dt, 1)) } else { 0 }
  $prevRx = $rx; $prevTx = $tx; $prevT = $now; $first = $false

  $disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"
  $gpu = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object { $_.Name -like "*engtype_3D*" }
  $gpuPct = [Math]::Min(100, [int](($gpu | Measure-Object UtilizationPercentage -Sum).Sum))
  $topRam = Get-Process | Where-Object { $_.ProcessName -ne 'Memory Compression' } | Sort-Object WorkingSet64 -Descending | Select-Object -First 1

  $obj = @{
    diskPct = [Math]::Min(100, [int]($disk.PercentDiskTime))
    diskReadKB = [Math]::Round(($disk.DiskReadBytesPersec) / 1024, 1)
    diskWriteKB = [Math]::Round(($disk.DiskWriteBytesPersec) / 1024, 1)
    netRxKbps = $rxKbps
    netTxKbps = $txKbps
    gpuPct = $gpuPct
    topRamProc = if ($topRam) { "$($topRam.ProcessName) ($([Math]::Round($topRam.WorkingSet64 / 1MB)) MB)" } else { "" }
  }
  Write-Output ($obj | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 3
}
`;

  let child = null;

  function startWorker() {
    if (process.platform !== 'win32') return;
    child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });

    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          latest = {
            ...latest,
            ...parsed,
            updatedAt: new Date().toISOString()
          };
        } catch {}
      }
    });

    child.on('exit', () => {
      child = null;
      setTimeout(startWorker, 10000);
    });
  }

  startWorker();

  return {
    getMetrics: () => ({ ...latest }),
    stop: () => {
      if (child) {
        try { child.kill(); } catch {}
        child = null;
      }
    }
  };
}

module.exports = { createHwMonitor };
