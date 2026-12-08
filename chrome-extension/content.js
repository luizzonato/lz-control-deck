(() => {
  const ENDPOINTS = [
    'http://localhost:3333/api/ai-quota',
    'http://localhost:3000/api/ai-quota'
  ];

  let lastHash = '';

  function parseResetTimeToday(hhmm) {
    const m = String(hhmm || '').match(/(\d{1,2}):(\d{2})/);
    if (!m) return null;
    const now = new Date();
    const target = new Date(now);
    target.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target.toISOString();
  }

  function extractClaude(text) {
    // Matches full /settings/usage page ("Sessão atual ... 11% usado") AND compact popover ("Limite de 5 horas Redefine às 14:00 42%")
    const sessionMatch =
      text.match(/(?:Sess[aã]o atual|Current session)[\s\S]{0,220}?(\d{1,3})%\s*(?:usado|used)/i) ||
      text.match(/(?:Limite de 5 horas|5-hour limit)[\s\S]{0,120}?(\d{1,3})%/i);

    const weeklyMatch =
      text.match(/(?:Todos os modelos|All models|Limites semanais|Weekly limits)[\s\S]{0,280}?(\d{1,3})%\s*(?:usado|used)/i) ||
      text.match(/(?:Semanal\s*[·•\-]\s*todos os modelos|Weekly\s*[·•\-]\s*all models)[\s\S]{0,120}?(\d{1,3})%/i);

    if (!sessionMatch && !weeklyMatch) return null;

    const resetMatch = text.match(/(?:Redefine [àa]s|Resets at)\s*(\d{1,2}:\d{2})/i);
    return {
      provider: 'claude',
      sessionUsedPct: sessionMatch ? Number(sessionMatch[1]) : undefined,
      weeklyUsedPct: weeklyMatch ? Number(weeklyMatch[1]) : undefined,
      sessionResetAt: resetMatch ? parseResetTimeToday(resetMatch[1]) : undefined
    };
  }

  function extractGemini(text) {
    // Matches PT-BR ("Uso atual ... Quantidade usada: 14%", "Limite semanal ... Quantidade usada: 10%") and EN
    const sessionMatch = text.match(/(?:Uso atual|Current usage)[\s\S]{0,220}?(?:Quantidade usada|Amount used)[:\s]*(\d{1,3})%/i);
    const weeklyMatch = text.match(/(?:Limite semanal|Weekly limit)[\s\S]{0,220}?(?:Quantidade usada|Amount used)[:\s]*(\d{1,3})%/i);
    if (!sessionMatch && !weeklyMatch) return null;

    const resetMatch = text.match(/(\d{1,2}:\d{2})\s*:\s*(?:o limite de uso|usage limit)/i);
    return {
      provider: 'gemini',
      sessionUsedPct: sessionMatch ? Number(sessionMatch[1]) : undefined,
      weeklyUsedPct: weeklyMatch ? Number(weeklyMatch[1]) : undefined,
      sessionResetAt: resetMatch ? parseResetTimeToday(resetMatch[1]) : undefined
    };
  }

  async function pushQuota(payload) {
    const hash = JSON.stringify(payload);
    if (hash === lastHash) return;
    lastHash = hash;

    for (const url of ENDPOINTS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: hash
        });
        if (res.ok) {
          console.log('[LZ Deck Sync] Sincronizado:', payload);
          return;
        }
      } catch {}
    }
  }

  function scan() {
    const text = document.body ? document.body.innerText || '' : '';
    if (!text) return;
    const host = location.hostname;
    let payload = null;
    if (host.includes('claude.ai')) {
      payload = extractClaude(text);
    } else if (host.includes('gemini.google.com')) {
      payload = extractGemini(text);
    }
    if (payload) pushQuota(payload);
  }

  // Scan on load and periodically while page is open
  setTimeout(scan, 1500);
  setInterval(scan, 10000);
})();
