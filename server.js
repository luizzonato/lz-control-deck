const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFile, spawn } = require('child_process');
const crypto = require('crypto');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CONFIG_PATH = path.join(ROOT_DIR, 'config.json');
const CONFIG_EXAMPLE_PATH = path.join(ROOT_DIR, 'config.example.json');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const AI_QUOTAS_PATH = path.join(ROOT_DIR, 'ai-quotas.json');
const AI_QUOTAS_EXAMPLE_PATH = path.join(ROOT_DIR, 'ai-quotas.example.json');

// Zero-dependency .env loader
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}
loadEnvFile(ENV_PATH);

const { createTelegramService } = require('./services/telegram');
const { createHwMonitor } = require('./services/hw-monitor');

const HOSTNAME = os.hostname();
const telegram = createTelegramService({ hostname: HOSTNAME });
const hwMonitor = createHwMonitor();

function expandEnv(str) {
  if (!str || typeof str !== 'string') return str;
  return str.replace(/%([^%]+)%/g, (_, key) => process.env[key] || `%${key}%`);
}

function findMachineOverride(overrides, hostname) {
  if (!overrides || typeof overrides !== 'object') return {};
  if (overrides[hostname]) return overrides[hostname];
  const lower = String(hostname || '').toLowerCase();
  const key = Object.keys(overrides).find((k) => k.toLowerCase() === lower);
  return key ? overrides[key] : {};
}

function loadConfig() {
  const srcPath = fs.existsSync(CONFIG_PATH) ? CONFIG_PATH : CONFIG_EXAMPLE_PATH;
  const raw = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
  const override = findMachineOverride(raw.machineOverrides, HOSTNAME);
  const shortcutOverrides = override.shortcutOverrides || {};
  const shortcuts = (raw.shortcuts || []).map((s) =>
    shortcutOverrides[s.id] ? { ...s, ...shortcutOverrides[s.id] } : s
  );
  const merged = {
    ...raw,
    ...override,
    shortcuts,
    hostname: HOSTNAME,
    pcName: override.pcName || raw.pcName || HOSTNAME
  };
  return merged;
}

let config = loadConfig();
const PORT = Number(process.env.PORT || config.port || 3333);
const PHONE_PORT = Number(process.env.PHONE_PORT || config.phonePort || 3000);

// ---------------- SSE Clients ----------------
const sseClients = new Set();

function broadcastSSE(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// ---------------- CPU & System Telemetry ----------------
let prevCpuInfo = os.cpus();

function getCpuPercent() {
  const curr = os.cpus();
  let idleDiff = 0;
  let totalDiff = 0;
  for (let i = 0; i < curr.length; i++) {
    const p = prevCpuInfo[i] ? prevCpuInfo[i].times : curr[i].times;
    const c = curr[i].times;
    const pTotal = p.user + p.nice + p.sys + p.idle + p.irq;
    const cTotal = c.user + c.nice + c.sys + c.idle + c.irq;
    idleDiff += Math.max(0, c.idle - p.idle);
    totalDiff += Math.max(0, cTotal - pTotal);
  }
  prevCpuInfo = curr;
  if (totalDiff === 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((totalDiff - idleDiff) / totalDiff) * 100)));
}

// Sustained alert tracker (avoids 1-second spike noise)
const alertStreaks = { cpu: 0, ram: 0, disk: 0, gpu: 0 };
const lastTgAlertAt = { cpu: 0, ram: 0, disk: 0 };
const TG_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

function evaluateSystemAlerts(sys) {
  const alerts = [];
  const now = Date.now();

  alertStreaks.cpu = sys.cpuPercent >= 90 ? alertStreaks.cpu + 1 : 0;
  alertStreaks.ram = sys.memPercent >= 90 ? alertStreaks.ram + 1 : 0;
  alertStreaks.disk = sys.diskPct >= 95 ? alertStreaks.disk + 1 : 0;
  alertStreaks.gpu = sys.gpuPct >= 90 ? alertStreaks.gpu + 1 : 0;

  if (alertStreaks.cpu >= 3) {
    alerts.push({ level: 'critical', metric: 'cpu', text: `🔥 CPU Crítica (${sys.cpuPercent}%)` });
    if (sys.cpuPercent >= 93 && now - lastTgAlertAt.cpu > TG_ALERT_COOLDOWN_MS) {
      lastTgAlertAt.cpu = now;
      telegram.sendSystemAlert(`CPU em ${sys.cpuPercent}%`, `RAM: ${sys.memPercent}% • Top: ${sys.topRamProc || 'N/A'}`).catch(() => {});
    }
  } else if (sys.cpuPercent >= 80) {
    alerts.push({ level: 'warn', metric: 'cpu', text: `⚡ CPU Alta (${sys.cpuPercent}%)` });
  }

  if (alertStreaks.ram >= 2) {
    alerts.push({ level: 'critical', metric: 'ram', text: `🧠 RAM Crítica (${sys.memPercent}% • ${sys.topRamProc || ''})` });
    if (sys.memPercent >= 92 && now - lastTgAlertAt.ram > TG_ALERT_COOLDOWN_MS) {
      lastTgAlertAt.ram = now;
      telegram.sendSystemAlert(`RAM em ${sys.memPercent}%`, `${sys.memUsedGB.toFixed(1)}/${sys.memTotalGB.toFixed(1)} GB • Top: ${sys.topRamProc || 'N/A'}`).catch(() => {});
    }
  } else if (sys.memPercent >= 82) {
    alerts.push({ level: 'warn', metric: 'ram', text: `⚠️ RAM Elevada (${sys.memPercent}%)` });
  }

  if (sys.cFreeGB > 0 && sys.cFreeGB < 15) {
    alerts.push({ level: 'critical', metric: 'disk', text: `💿 Disco C: Quase Cheio (${sys.cFreeGB} GB livre)` });
    if (sys.cFreeGB < 10 && now - lastTgAlertAt.disk > TG_ALERT_COOLDOWN_MS) {
      lastTgAlertAt.disk = now;
      telegram.sendSystemAlert(`Disco C: com apenas ${sys.cFreeGB} GB livres`, `Total: ${sys.cTotalGB} GB`).catch(() => {});
    }
  } else if (alertStreaks.disk >= 3) {
    alerts.push({ level: 'warn', metric: 'disk', text: `💿 SSD em ${sys.diskPct}% de atividade` });
  }

  if (alertStreaks.gpu >= 3) {
    alerts.push({ level: 'warn', metric: 'gpu', text: `🎮 GPU em ${sys.gpuPct}%` });
  }

  return alerts;
}

function getSystemMetrics() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const hw = hwMonitor.getMetrics();
  const sys = {
    hostname: HOSTNAME,
    pcName: config.pcName || HOSTNAME,
    cpuCores: os.cpus().length,
    cpuPercent: getCpuPercent(),
    memTotalGB: totalMem / (1024 ** 3),
    memUsedGB: usedMem / (1024 ** 3),
    memPercent: Math.round((usedMem / totalMem) * 100),
    uptimeSec: os.uptime(),
    diskPct: hw.diskPct || 0,
    diskReadKB: hw.diskReadKB || 0,
    diskWriteKB: hw.diskWriteKB || 0,
    cFreeGB: hw.cFreeGB || 0,
    cTotalGB: hw.cTotalGB || 0,
    netRxKbps: hw.netRxKbps || 0,
    netTxKbps: hw.netTxKbps || 0,
    gpuPct: hw.gpuPct || 0,
    topRamProc: hw.topRamProc || ''
  };
  sys.alerts = evaluateSystemAlerts(sys);
  return sys;
}

// ---------------- Running Apps Detection (Interactive Session > 0 PIDs) ----------------
let runningApps = {};
let runningAppPids = {};

function pollRunningApps() {
  execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 4000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
    if (err || !stdout) return;
    const pidsByName = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      if (!line || line[0] !== '"') continue;
      const parts = line.split('","');
      if (parts.length < 4) continue;
      const procName = parts[0].replace(/^"/, '').toLowerCase();
      const pid = parts[1].trim();
      const sessionName = (parts[2] || '').toLowerCase();
      const sessionNum = parseInt(parts[3], 10);
      if (sessionName === 'services' || sessionNum === 0) continue;
      if (!pidsByName.has(procName)) pidsByName.set(procName, []);
      pidsByName.get(procName).push(pid);
    }
    const next = {};
    const nextPids = {};
    for (const s of (config.shortcuts || [])) {
      if (s.processName) {
        const list = pidsByName.get(s.processName.toLowerCase()) || [];
        next[s.id] = list.length > 0;
        nextPids[s.id] = list;
      }
    }
    runningApps = next;
    runningAppPids = nextPids;
  });
}

// ---------------- AI Usage Scanner (Antigravity & Claude) ----------------
let cachedAiUsage = {
  antigravity: {
    available: true,
    filesScanned: 0,
    lastModel: 'Antigravity',
    goal5h: 500000,
    goalDaily: 2000000,
    progress5hPercent: 0,
    progressDailyPercent: 0,
    window5h: { total: 0, input: 0, output: 0, cacheRead: 0, requests: 0 },
    today: { total: 0, input: 0, output: 0, cacheRead: 0, requests: 0 }
  },
  claude: {
    available: false,
    filesScanned: 0,
    goal5h: 500000,
    goalDaily: 2000000,
    progress5hPercent: 0,
    progressDailyPercent: 0,
    window5h: { total: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
    today: { total: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }
  }
};

function scanClaudeLogs() {
  const baseDir = path.join(os.homedir(), '.claude', 'projects');
  const now = Date.now();
  const fiveH = now - 5 * 3600 * 1000;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const dayMs = startOfDay.getTime();

  const w5 = { total: 0, weighted: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, requests: 0 };
  const td = { total: 0, weighted: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, requests: 0 };
  let filesScanned = 0;

  if (!fs.existsSync(baseDir)) {
    return { available: false, filesScanned: 0, goal5h: 500000, goalDaily: 2000000, progress5hPercent: 0, progressDailyPercent: 0, window5h: w5, today: td };
  }

  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < Math.min(fiveH, dayMs)) continue;
          filesScanned++;
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          for (const line of lines) {
            if (!line || !line.includes('"usage"')) continue;
            try {
              const obj = JSON.parse(line);
              const ts = obj.timestamp ? Date.parse(obj.timestamp) : st.mtimeMs;
              const u = (obj.message && obj.message.usage) || obj.usage;
              if (!u) continue;
              const inp = Number(u.input_tokens) || 0;
              const out = Number(u.output_tokens) || 0;
              const cr = Number(u.cache_read_input_tokens) || 0;
              const cc = Number(u.cache_creation_input_tokens) || 0;
              const tot = inp + out + cr + cc;
              const wgt = Math.round(inp + (out * 5) + (cc * 1.25) + (cr * 0.1));
              if (ts >= fiveH) {
                w5.input += inp; w5.output += out; w5.cacheRead += cr; w5.cacheCreate += cc; w5.total += tot; w5.weighted += wgt; w5.requests++;
              }
              if (ts >= dayMs) {
                td.input += inp; td.output += out; td.cacheRead += cr; td.cacheCreate += cc; td.total += tot; td.weighted += wgt; td.requests++;
              }
            } catch {}
          }
        } catch {}
      }
    }
  }

  walk(baseDir);
  const goal5h = 500000;
  const goalDaily = 2000000;
  return {
    available: true,
    filesScanned,
    goal5h,
    goalDaily,
    progress5hPercent: Math.min(100, Math.round((w5.total / goal5h) * 100)),
    progressDailyPercent: Math.min(100, Math.round((td.total / goalDaily) * 100)),
    window5h: w5,
    today: td
  };
}

function scanAntigravityLogs() {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const now = Date.now();
  const fiveH = now - 5 * 3600 * 1000;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const dayMs = startOfDay.getTime();

  const w5 = { total: 0, input: 0, output: 0, cacheRead: 0, requests: 0 };
  const td = { total: 0, input: 0, output: 0, cacheRead: 0, requests: 0 };
  let filesScanned = 0;

  if (fs.existsSync(brainDir)) {
    let entries = [];
    try { entries = fs.readdirSync(brainDir, { withFileTypes: true }); } catch {}
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(tPath)) continue;
      try {
        const st = fs.statSync(tPath);
        if (st.mtimeMs < Math.min(fiveH, dayMs)) continue;
        filesScanned++;
        const lines = fs.readFileSync(tPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          const approxTokens = Math.max(10, Math.round(line.length / 4));
          let ts = st.mtimeMs;
          try {
            const o = JSON.parse(line);
            if (o.timestamp) ts = Date.parse(o.timestamp) || ts;
            const isModel = o.role === 'model' || o.type === 'model';
            if (ts >= fiveH) {
              if (isModel) { w5.output += approxTokens; w5.requests++; }
              else w5.input += approxTokens;
              w5.total += approxTokens;
            }
            if (ts >= dayMs) {
              if (isModel) { td.output += approxTokens; td.requests++; }
              else td.input += approxTokens;
              td.total += approxTokens;
            }
          } catch {}
        }
      } catch {}
    }
  }

  const goal5h = 500000;
  const goalDaily = 2000000;
  return {
    available: filesScanned > 0,
    filesScanned,
    lastModel: 'Antigravity',
    goal5h,
    goalDaily,
    progress5hPercent: Math.min(100, Math.round((w5.total / goal5h) * 100)),
    progressDailyPercent: Math.min(100, Math.round((td.total / goalDaily) * 100)),
    window5h: w5,
    today: td
  };
}

function loadAiQuotas() {
  try {
    const srcPath = fs.existsSync(AI_QUOTAS_PATH) ? AI_QUOTAS_PATH : AI_QUOTAS_EXAMPLE_PATH;
    if (fs.existsSync(srcPath)) {
      return JSON.parse(fs.readFileSync(srcPath, 'utf8'));
    }
  } catch {}
  return {
    claude: { plan: 'Team', sessionUsedPct: 0, sessionResetAt: null, weeklyUsedPct: 0, weeklyResetAt: null, tokensPerPct5h: 120000, baseLocalTokens5h: 0 },
    gemini: { plan: 'PRO', sessionUsedPct: 0, sessionResetAt: null, weeklyUsedPct: 0, weeklyResetAt: null },
    antigravity: {
      gemini: { fiveHourRemainingPct: 100, fiveHourResetAt: null, weeklyRemainingPct: 100, weeklyResetAt: null },
      claudeGpt: { fiveHourRemainingPct: 100, fiveHourResetAt: null, weeklyRemainingPct: 100, weeklyResetAt: null },
      tokensPerPct5h: 80000,
      baseLocalTokens5h: 0
    }
  };
}

let aiQuotas = loadAiQuotas();

function saveAiQuotas() {
  try {
    fs.writeFileSync(AI_QUOTAS_PATH, JSON.stringify(aiQuotas, null, 2), 'utf8');
  } catch {}
}

function computeLiveAiQuotas() {
  const now = Date.now();
  const FIVE_H_MS = 5 * 3600 * 1000;
  const cl = aiQuotas.claude || {};
  const gm = aiQuotas.gemini || {};
  const ag = aiQuotas.antigravity || { gemini: {}, claudeGpt: {} };
  const agG = ag.gemini || {};
  const agC = ag.claudeGpt || {};
  let dirty = false;

  const clLocalTok = (cachedAiUsage.claude && cachedAiUsage.claude.window5h && cachedAiUsage.claude.window5h.total) || 0;
  const clWeightedTok = (cachedAiUsage.claude && cachedAiUsage.claude.window5h && cachedAiUsage.claude.window5h.weighted) || clLocalTok;
  const agLocalTok = (cachedAiUsage.antigravity && cachedAiUsage.antigravity.window5h && cachedAiUsage.antigravity.window5h.total) || 0;

  // 1. Auto-roll expired Claude session/weekly windows so counters resume counting after reset
  if (cl.sessionResetAt && now >= Date.parse(cl.sessionResetAt)) {
    cl.sessionUsedPct = 0;
    cl.sessionResetAt = null;
    cl.baseLocalTokens5h = clWeightedTok;
    dirty = true;
  }
  if (cl.weeklyResetAt && now >= Date.parse(cl.weeklyResetAt)) {
    cl.weeklyUsedPct = 0;
    cl.weeklyResetAt = new Date(now + 7 * 86400 * 1000).toISOString();
    dirty = true;
  }

  // 2. Auto-roll expired Gemini PRO windows
  if (gm.sessionResetAt && now >= Date.parse(gm.sessionResetAt)) {
    gm.sessionUsedPct = 0;
    gm.sessionResetAt = null;
    dirty = true;
  }
  if (gm.weeklyResetAt && now >= Date.parse(gm.weeklyResetAt)) {
    gm.weeklyUsedPct = 0;
    gm.weeklyResetAt = new Date(now + 7 * 86400 * 1000).toISOString();
    dirty = true;
  }

  // 3. Auto-roll expired Antigravity 5h/weekly windows
  if (agG.fiveHourResetAt && now >= Date.parse(agG.fiveHourResetAt)) {
    agG.fiveHourRemainingPct = 100;
    agG.fiveHourResetAt = null;
    ag.baseLocalTokens5h = agLocalTok;
    dirty = true;
  }
  if (agG.weeklyResetAt && now >= Date.parse(agG.weeklyResetAt)) {
    agG.weeklyRemainingPct = 100;
    agG.weeklyResetAt = new Date(now + 7 * 86400 * 1000).toISOString();
    dirty = true;
  }

  // Compute live deltas since last calibration/reset (capped so local estimate never inflates to fake 100%)
  const clBase = Number(cl.baseLocalTokens5h || 0);
  const clDeltaTok = Math.max(0, clWeightedTok - clBase);
  const clRate = Math.max(800000, Number(cl.tokensPerPct5h || 800000));
  const clDelta5h = Math.min(15, Math.floor(clDeltaTok / clRate));
  const clDeltaWk = Math.min(5, Math.floor(clDeltaTok / (clRate * 6)));
  if (!cl.sessionResetAt && clDeltaTok > 5000) {
    cl.sessionResetAt = new Date(now + FIVE_H_MS).toISOString();
    dirty = true;
  }

  const agBase = Number(ag.baseLocalTokens5h || 0);
  const agDeltaTok = Math.max(0, agLocalTok - agBase);
  const agRate = Math.max(120000, Number(ag.tokensPerPct5h || 120000));
  const agDelta5h = Math.min(15, Math.floor(agDeltaTok / agRate));
  const agDeltaWk = Math.min(5, Math.floor(agDeltaTok / (agRate * 5)));
  if (!agG.fiveHourResetAt && agDeltaTok > 5000) {
    agG.fiveHourResetAt = new Date(now + FIVE_H_MS).toISOString();
    dirty = true;
  }

  if (dirty) {
    saveAiQuotas();
  }

  return {
    claude: {
      plan: cl.plan || 'Team',
      sessionUsedPct: Math.min(100, Math.max(0, Number(cl.sessionUsedPct || 0) + clDelta5h)),
      sessionResetAt: cl.sessionResetAt || null,
      weeklyUsedPct: Math.min(100, Math.max(0, Number(cl.weeklyUsedPct || 0) + clDeltaWk)),
      weeklyResetAt: cl.weeklyResetAt || null,
      local5hTokens: clLocalTok,
      updatedAt: cl.updatedAt
    },
    gemini: {
      plan: gm.plan || 'PRO',
      sessionUsedPct: Math.min(100, Math.max(0, Number(gm.sessionUsedPct || 0))),
      sessionResetAt: gm.sessionResetAt || null,
      weeklyUsedPct: Math.min(100, Math.max(0, Number(gm.weeklyUsedPct || 0))),
      weeklyResetAt: gm.weeklyResetAt || null,
      updatedAt: gm.updatedAt
    },
    antigravity: {
      gemini: {
        fiveHourRemainingPct: Math.max(0, Math.min(100, Number(agG.fiveHourRemainingPct ?? 100) - agDelta5h)),
        fiveHourResetAt: agG.fiveHourResetAt || null,
        weeklyRemainingPct: Math.max(0, Math.min(100, Number(agG.weeklyRemainingPct ?? 100) - agDeltaWk)),
        weeklyResetAt: agG.weeklyResetAt || null
      },
      claudeGpt: {
        fiveHourRemainingPct: Number(agC.fiveHourRemainingPct ?? 100),
        fiveHourResetAt: agC.fiveHourResetAt || null,
        weeklyRemainingPct: Number(agC.weeklyRemainingPct ?? 100),
        weeklyResetAt: agC.weeklyResetAt || null
      },
      local5hTokens: agLocalTok,
      updatedAt: ag.updatedAt
    }
  };
}

function pollAiUsage() {
  try {
    cachedAiUsage = {
      claude: scanClaudeLogs(),
      antigravity: scanAntigravityLogs()
    };
    // Initialize baseLocalTokens5h only once when unset (persisted to ai-quotas.json)
    let initDirty = false;
    if (aiQuotas.antigravity && !aiQuotas.antigravity._baseInit) {
      aiQuotas.antigravity.baseLocalTokens5h = cachedAiUsage.antigravity.window5h.total || 0;
      aiQuotas.antigravity._baseInit = true;
      initDirty = true;
    }
    if (aiQuotas.claude && !aiQuotas.claude._baseInit) {
      aiQuotas.claude.baseLocalTokens5h = cachedAiUsage.claude.window5h.weighted || 0;
      aiQuotas.claude._baseInit = true;
      initDirty = true;
    }
    if (initDirty) saveAiQuotas();
  } catch {}
}

// ---------------- ADB Auto-Bridge & WhatsApp Notifications ----------------
let adbConnected = false;
let whatsappState = { adbConnected: false, count: 0, items: [] };
let seenWaKeys = new Set();

function resolveAdbPath() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [];
  if (localAppData) {
    const wingetPkgs = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of fs.readdirSync(wingetPkgs)) {
        if (d.startsWith('Google.PlatformTools')) {
          candidates.push(path.join(wingetPkgs, d, 'platform-tools', 'adb.exe'));
        }
      }
    } catch {}
    candidates.push(path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
  }
  candidates.push('C:\\platform-tools\\adb.exe');
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return 'adb';
}

const ADB_BIN = resolveAdbPath();

function runAdb(args, timeoutMs = 6000) {
  return new Promise((resolve) => {
    execFile(ADB_BIN, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function pollAdbAndWhatsapp() {
  const dev = await runAdb(['devices']);
  const connected = dev.ok && dev.stdout.split(/\r?\n/).some((l) => /\tdevice\s*$/.test(l));
  adbConnected = connected;

  if (connected) {
    // Ensure reverse tunnel from PHONE_PORT -> PC PORT is always active!
    const rev = await runAdb(['reverse', '--list']);
    if (!rev.stdout.includes(`tcp:${PHONE_PORT} tcp:${PORT}`)) {
      await runAdb(['reverse', `tcp:${PHONE_PORT}`, `tcp:${PORT}`]);
    }

    // Read WhatsApp & WA Business notifications only when a panel client is connected
    if (sseClients.size === 0) {
      whatsappState = { ...whatsappState, adbConnected: true };
      return;
    }

    const notif = await runAdb(['shell', 'dumpsys', 'notification', '--noredact'], 5000);
    if (notif.ok && notif.stdout) {
      const items = parseWhatsappNotifications(notif.stdout);
      const prevKeys = new Set(seenWaKeys);
      const isInitialScan = seenWaKeys.size === 0;
      const vipWatch = Array.isArray(config.whatsappVipWatch) ? config.whatsappVipWatch : [];
      const normalize = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const isVipSender = (sender) => {
        if (!vipWatch.length) return false;
        const normSender = normalize(sender);
        return vipWatch.some((name) => {
          const n = normalize(name).trim();
          return n && normSender.includes(n);
        });
      };

      let newest = null;
      for (const it of items) {
        const key = `${it.pkg}|${it.sender}|${it.message}`;
        if (!prevKeys.has(key) && !isInitialScan) {
          newest = it;
          if (isVipSender(it.sender)) {
            telegram.sendWhatsappVipAlert(it).catch(() => {});
          }
        }
        seenWaKeys.add(key);
      }
      if (seenWaKeys.size > 200) seenWaKeys = new Set([...seenWaKeys].slice(-100));
      whatsappState = { adbConnected: true, count: items.length, items };
      if (newest) {
        broadcastSSE('whatsapp_new', { state: whatsappState, latest: newest });
      }
    } else {
      whatsappState = { ...whatsappState, adbConnected: true };
    }
  } else {
    whatsappState = { adbConnected: false, count: 0, items: [] };
  }
}

function parseWhatsappNotifications(raw) {
  const items = [];
  const blocks = raw.split(/NotificationRecord\(/);
  for (const b of blocks) {
    const pkgMatch = b.match(/pkg=(com\.whatsapp(?:\.w4b)?)\b/);
    if (!pkgMatch) continue;
    if (/flags=[^\r\n]*GROUP_SUMMARY/.test(b)) continue;
    const pkg = pkgMatch[1];

    const titleMatch = b.match(/android\.title=(?:Spannable)?String\s*\((.+)\)\s*$/m);
    const textMatch = b.match(/android\.text=(?:Spannable)?String\s*\((.+)\)\s*$/m);
    if (!titleMatch || !textMatch) continue;

    const clean = (s) => s.replace(/[\u200e\u200f]/g, '').trim();
    const sender = clean(titleMatch[1]);
    const message = clean(textMatch[1]);
    if (!sender || !message) continue;
    if (/mensagens novas|novas mensagens|verificando novas|backup|whatsapp web/i.test(message)) continue;

    const whenMatch = b.match(/when=(\d{12,15})/);
    const tsMs = whenMatch ? Number(whenMatch[1]) : Date.now();

    items.push({
      pkg,
      app: pkg === 'com.whatsapp.w4b' ? 'WA Business' : 'WhatsApp',
      sender,
      message,
      tsMs,
      timestamp: new Date(tsMs).toISOString()
    });
  }

  // Sort newest first & deduplicate
  items.sort((a, b) => b.tsMs - a.tsMs);
  const uniq = [];
  const seen = new Set();
  for (const it of items) {
    const k = `${it.pkg}|${it.sender}|${it.message}`;
    if (!seen.has(k)) {
      seen.add(k);
      uniq.push({
        pkg: it.pkg,
        app: it.app,
        sender: it.sender,
        message: it.message,
        timestamp: it.timestamp
      });
    }
  }
  return uniq.slice(0, 20);
}

// ---------------- Hooks & Telegram Approval Sync ----------------
let pendingHooks = [];
let hookHistory = [];
const hookResolvers = new Map();
const hookTimers = new Map();

function resolveHook(id, decision, resolvedBy = 'panel') {
  const idx = pendingHooks.findIndex((h) => h.id === id);
  if (idx === -1) return null;
  const [hook] = pendingHooks.splice(idx, 1);

  const expireTimer = hookTimers.get(id);
  if (expireTimer) {
    clearTimeout(expireTimer);
    hookTimers.delete(id);
  }

  const record = { ...hook, decision, resolvedBy, resolvedAt: new Date().toISOString() };
  hookHistory.unshift(record);
  if (hookHistory.length > 20) hookHistory.pop();

  const resolver = hookResolvers.get(id);
  if (resolver) {
    hookResolvers.delete(id);
    resolver(decision);
  }

  broadcastSSE('hook_resolved', { hook: record, pending: pendingHooks, history: hookHistory });
  telegram.notifyResolved(id, decision, resolvedBy).catch(() => {});
  return record;
}

function enqueueHookRequest(body = {}) {
  const timeoutSec = Math.max(10, Math.min(300, Number(body.timeoutSec) || 120));
  const now = Date.now();
  const id = crypto.randomUUID();

  const hook = {
    id,
    source: body.source || 'Antigravity',
    tool: body.tool || 'run_command',
    summary: body.summary || 'Aprovação necessária',
    command: body.command || '',
    cwd: body.cwd || '',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + timeoutSec * 1000).toISOString()
  };

  pendingHooks.push(hook);

  const expireTimer = setTimeout(() => resolveHook(id, 'ask', 'timeout'), timeoutSec * 1000);
  hookTimers.set(id, expireTimer);

  broadcastSSE('hook_request', { hook, pending: pendingHooks });
  const tgPromise = telegram.sendApprovalRequest(hook).catch(() => ({ ok: false }));
  return { hook, tgPromise };
}

// Start Telegram Long Polling (safe no-op if token/chat_id not set)
telegram.startPolling((requestId, decision, via) => resolveHook(requestId, decision, via));

// ---------------- Actions Runner (Whitelist + Toggle + Media) ----------------
const MEDIA_VK = {
  media_play_pause: 0xB3,
  media_next: 0xB0,
  media_prev: 0xB1,
  vol_up: 0xAF,
  vol_down: 0xAE,
  vol_mute: 0xAD
};

function sendMediaKey(vk) {
  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class KeySim {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
[KeySim]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)
[KeySim]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)
`;
  spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore'
  }).unref();
}

function launchTarget(target) {
  const expanded = expandEnv(target);
  spawn('cmd.exe', ['/c', 'start', '""', expanded], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore'
  }).unref();
}

async function executeAction(actionId, toggle) {
  if (MEDIA_VK[actionId]) {
    sendMediaKey(MEDIA_VK[actionId]);
    return { ok: true, state: 'triggered', label: actionId };
  }

  if (actionId === 'whatsapp_web') {
    launchTarget('https://web.whatsapp.com');
    return { ok: true, state: 'opened', label: 'WhatsApp Web' };
  }

  if (actionId === 'claude_usage_web') {
    launchTarget('https://claude.ai/settings/usage');
    return { ok: true, state: 'opened', label: 'Limites Claude' };
  }

  if (actionId === 'gemini_usage_web') {
    launchTarget('https://gemini.google.com/app');
    return { ok: true, state: 'opened', label: 'Limites Gemini' };
  }

  const shortcut = (config.shortcuts || []).find((s) => s.id === actionId);
  if (!shortcut) {
    throw new Error(`Ação "${actionId}" não está na whitelist`);
  }

  if (shortcut.special === 'lock_pc') {
    spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    return { ok: true, state: 'locked', label: shortcut.label };
  }

  // Toggle close if already running (exact interactive Session > 0 PIDs only)
  if (toggle && shortcut.processName && runningApps[actionId] && actionId !== 'explorer') {
    const pids = runningAppPids[actionId] || [];
    if (pids.length > 0) {
      const pidArgs = [];
      for (const pid of pids) pidArgs.push('/PID', pid);
      execFile('taskkill.exe', [...pidArgs, '/T'], { windowsHide: true, timeout: 3000 }, (err) => {
        if (err) {
          execFile('taskkill.exe', [...pidArgs, '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {
            setTimeout(pollRunningApps, 500);
          });
        } else {
          setTimeout(() => {
            execFile('taskkill.exe', [...pidArgs, '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {
              setTimeout(pollRunningApps, 400);
            });
          }, 650);
        }
      });
    } else {
      execFile('taskkill.exe', ['/IM', shortcut.processName, '/T', '/F'], { windowsHide: true }, () => {
        setTimeout(pollRunningApps, 600);
      });
    }
    runningApps[actionId] = false;
    return { ok: true, state: 'closed', label: shortcut.label };
  }

  // Open Chrome App ID, Chrome App URL, Store AppID, or exe/folder/URL
  if (shortcut.chromeAppId) {
    const proxy = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome_proxy.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome_proxy.exe'].find((p) => fs.existsSync(p));
    if (proxy) {
      spawn(proxy, ['--profile-directory=Default', `--app-id=${shortcut.chromeAppId}`], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    } else {
      launchTarget('chrome');
    }
  } else if (shortcut.chromeAppUrl) {
    const chrome = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
    if (chrome) {
      spawn(chrome, [`--app=${shortcut.chromeAppUrl}`], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    } else {
      launchTarget(shortcut.chromeAppUrl);
    }
  } else if (shortcut.appId) {
    launchTarget(`shell:AppsFolder\\${shortcut.appId}`);
  } else if (shortcut.command) {
    const target = expandEnv(shortcut.command);
    if (/^https?:\/\//i.test(target) || fs.existsSync(target) || !target.includes('\\')) {
      launchTarget(target);
    } else if (shortcut.fallbackUrl) {
      launchTarget(shortcut.fallbackUrl);
    } else {
      throw new Error(`Arquivo não encontrado: ${target}`);
    }
  } else if (shortcut.fallbackUrl) {
    launchTarget(shortcut.fallbackUrl);
  }

  setTimeout(pollRunningApps, 1200);
  return { ok: true, state: 'opened', label: shortcut.label };
}

// ---------------- HTTP Helpers ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// ---------------- HTTP Server ----------------
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  // SSE endpoint
  if (req.method === 'GET' && pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive'
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    hwMonitor.setActive(true);
    pollRunningApps();

    // Push immediate initial state
    res.write(`event: telemetry\ndata: ${JSON.stringify({
      system: getSystemMetrics(),
      runningApps,
      whatsapp: whatsappState,
      claude: cachedAiUsage.claude,
      antigravity: cachedAiUsage.antigravity,
      aiQuotas: computeLiveAiQuotas()
    })}\n\n`);
    res.write(`event: hook_sync\ndata: ${JSON.stringify({ pending: pendingHooks, history: hookHistory })}\n\n`);

    req.on('close', () => {
      sseClients.delete(res);
      if (sseClients.size === 0) hwMonitor.setActive(false);
    });
    return;
  }

  // Config endpoint
  if (req.method === 'GET' && pathname === '/api/config') {
    try { config = loadConfig(); } catch {}
    return sendJson(res, 200, {
      hostname: HOSTNAME,
      pcName: config.pcName || HOSTNAME,
      quickActions: config.quickActions || [],
      shortcuts: config.shortcuts || [],
      telegram: telegram.getStatus()
    });
  }

  // CORS preflight for local Chrome Extension sync
  if (req.method === 'OPTIONS' && pathname === '/api/ai-quota') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  // AI Quotas GET / POST (calibrate)
  if (req.method === 'GET' && pathname === '/api/ai-quota') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    return sendJson(res, 200, { ok: true, aiQuotas: computeLiveAiQuotas() });
  }

  if (req.method === 'POST' && pathname === '/api/ai-quota') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const body = await readJsonBody(req);
    const provider = body.provider;
    const nowIso = new Date().toISOString();

    if (provider === 'claude') {
      aiQuotas.claude = {
        ...aiQuotas.claude,
        sessionUsedPct: Number(body.sessionUsedPct ?? aiQuotas.claude.sessionUsedPct ?? 0),
        weeklyUsedPct: Number(body.weeklyUsedPct ?? aiQuotas.claude.weeklyUsedPct ?? 0),
        sessionResetAt: body.sessionResetAt !== undefined ? body.sessionResetAt : aiQuotas.claude.sessionResetAt,
        weeklyResetAt: body.weeklyResetAt !== undefined ? body.weeklyResetAt : aiQuotas.claude.weeklyResetAt,
        baseLocalTokens5h: (cachedAiUsage.claude && cachedAiUsage.claude.window5h && cachedAiUsage.claude.window5h.weighted) || 0,
        _baseInit: true,
        updatedAt: nowIso
      };
    } else if (provider === 'gemini') {
      aiQuotas.gemini = {
        ...aiQuotas.gemini,
        sessionUsedPct: Number(body.sessionUsedPct ?? aiQuotas.gemini.sessionUsedPct ?? 0),
        weeklyUsedPct: Number(body.weeklyUsedPct ?? aiQuotas.gemini.weeklyUsedPct ?? 0),
        sessionResetAt: body.sessionResetAt !== undefined ? body.sessionResetAt : aiQuotas.gemini.sessionResetAt,
        weeklyResetAt: body.weeklyResetAt !== undefined ? body.weeklyResetAt : aiQuotas.gemini.weeklyResetAt,
        updatedAt: nowIso
      };
    } else if (provider === 'antigravity') {
      aiQuotas.antigravity = {
        ...aiQuotas.antigravity,
        gemini: {
          ...(aiQuotas.antigravity.gemini || {}),
          fiveHourRemainingPct: Number(body.fiveHourRemainingPct ?? aiQuotas.antigravity.gemini.fiveHourRemainingPct ?? 100),
          weeklyRemainingPct: Number(body.weeklyRemainingPct ?? aiQuotas.antigravity.gemini.weeklyRemainingPct ?? 100),
          fiveHourResetAt: body.fiveHourResetAt !== undefined ? body.fiveHourResetAt : aiQuotas.antigravity.gemini.fiveHourResetAt,
          weeklyResetAt: body.weeklyResetAt !== undefined ? body.weeklyResetAt : aiQuotas.antigravity.gemini.weeklyResetAt
        },
        claudeGpt: {
          ...(aiQuotas.antigravity.claudeGpt || {}),
          fiveHourRemainingPct: Number(body.claudeFiveHourRemainingPct ?? aiQuotas.antigravity.claudeGpt.fiveHourRemainingPct ?? 100),
          weeklyRemainingPct: Number(body.claudeWeeklyRemainingPct ?? aiQuotas.antigravity.claudeGpt.weeklyRemainingPct ?? 100)
        },
        baseLocalTokens5h: (cachedAiUsage.antigravity && cachedAiUsage.antigravity.window5h && cachedAiUsage.antigravity.window5h.total) || 0,
        _baseInit: true,
        updatedAt: nowIso
      };
    } else {
      return sendJson(res, 400, { error: 'provider inválido (use claude, gemini ou antigravity)' });
    }

    saveAiQuotas();
    const live = computeLiveAiQuotas();
    broadcastSSE('telemetry', {
      system: getSystemMetrics(),
      runningApps,
      whatsapp: whatsappState,
      claude: cachedAiUsage.claude,
      antigravity: cachedAiUsage.antigravity,
      aiQuotas: live
    });
    return sendJson(res, 200, { ok: true, aiQuotas: live });
  }

  // Action endpoint
  if (req.method === 'POST' && pathname === '/action') {
    const body = await readJsonBody(req);
    try {
      const result = await executeAction(body.action, Boolean(body.toggle));
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // WhatsApp test banner
  if (req.method === 'POST' && pathname === '/api/whatsapp/test') {
    const fake = {
      pkg: 'com.whatsapp',
      app: 'WhatsApp',
      sender: `Teste (${HOSTNAME})`,
      message: 'Conexão ao vivo funcionando perfeitamente! 🚀',
      timestamp: new Date().toISOString()
    };
    const tempState = {
      adbConnected,
      count: whatsappState.count + 1,
      items: [fake, ...whatsappState.items]
    };
    broadcastSSE('whatsapp_new', { state: tempState, latest: fake });
    return sendJson(res, 200, { ok: true });
  }

  // Open WhatsApp on phone
  if (req.method === 'POST' && pathname === '/api/whatsapp/open') {
    const body = await readJsonBody(req);
    const pkg = body.pkg === 'com.whatsapp.w4b' ? 'com.whatsapp.w4b' : 'com.whatsapp';
    await runAdb(['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
    return sendJson(res, 200, { ok: true, pkg });
  }

  // Test Telegram approval request
  if (req.method === 'POST' && pathname === '/api/test-telegram') {
    const body = await readJsonBody(req);
    const { hook, tgPromise } = enqueueHookRequest({
      source: body.source || 'Antigravity',
      tool: body.tool || 'run_command',
      summary: body.summary || 'Teste de aprovação via Telegram + Painel LZ',
      command: body.command || 'npm run deploy -- --env=production',
      cwd: body.cwd || ROOT_DIR,
      timeoutSec: body.timeoutSec || 120
    });
    const tgRes = await tgPromise;
    return sendJson(res, 200, {
      ok: true,
      id: hook.id,
      telegram: telegram.getStatus(),
      sent: Boolean(tgRes && tgRes.ok)
    });
  }

  // Hook request (async or blocking)
  if (req.method === 'POST' && pathname === '/api/hook/request') {
    const body = await readJsonBody(req);
    const isAsync = urlObj.searchParams.get('async') === '1';
    const { hook } = enqueueHookRequest(body);

    if (isAsync) {
      return sendJson(res, 200, { ok: true, id: hook.id });
    }

    const decision = await new Promise((resolve) => hookResolvers.set(hook.id, resolve));
    return sendJson(res, 200, { ok: true, id: hook.id, decision });
  }

  // Hook decision (from LZ Control Deck panel)
  if (req.method === 'POST' && pathname === '/api/hook/decision') {
    const body = await readJsonBody(req);
    const rec = resolveHook(body.id, body.decision || 'deny', 'panel');
    if (!rec) return sendJson(res, 404, { error: 'Hook não encontrado ou já resolvido' });
    return sendJson(res, 200, { ok: true, hook: rec });
  }

  // Static files from public/
  let relPath = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const fullPath = path.normalize(path.join(PUBLIC_DIR, relPath));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

// ---------------- Background Loops ----------------
pollRunningApps();
pollAiUsage();
pollAdbAndWhatsapp();

setInterval(() => {
  if (sseClients.size > 0) {
    broadcastSSE('telemetry', {
      system: getSystemMetrics(),
      runningApps,
      whatsapp: whatsappState,
      claude: cachedAiUsage.claude,
      antigravity: cachedAiUsage.antigravity,
      aiQuotas: computeLiveAiQuotas()
    });
  }
}, 2000);

setInterval(() => { if (sseClients.size > 0) pollRunningApps(); }, 8000);
setInterval(pollAiUsage, 15000);
setInterval(pollAdbAndWhatsapp, 8000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[LZ Control Deck] Online em http://localhost:${PORT} (PC: ${config.pcName} / ${HOSTNAME}, PhonePort: ${PHONE_PORT})`);
});
