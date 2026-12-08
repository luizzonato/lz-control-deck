const os = require('os');

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatTimeBR(date = new Date()) {
  return date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function createTelegramService(opts = {}) {
  const token = String(opts.token || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(opts.chatId || process.env.TELEGRAM_CHAT_ID || '').trim();
  const escalationSeconds = Math.max(
    5,
    Number(opts.escalationSeconds || process.env.TELEGRAM_ESCALATION_SECONDS || 60) || 60
  );
  const hostname = opts.hostname || os.hostname();
  const enabled = Boolean(token && chatId);

  const apiBase = enabled ? `https://api.telegram.org/bot${token}` : '';

  // Map<requestId, { messages: Array<{ messageId: number, baseHtml: string }>, timer: NodeJS.Timeout | null }>
  const tracked = new Map();
  // Tracks early resolutions if user clicks on phone while sendMessage is still in-flight
  const resolvedEarly = new Map();
  let pollingActive = false;
  let updateOffset = 0;

  if (!enabled) {
    console.warn('[Telegram] Desativado (modo seguro): preencha TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID no .env para ativar aprovações e alertas via Telegram.');
  } else {
    console.log(`[Telegram] Ativo para chat_id=${chatId} (escalonamento em ${escalationSeconds}s).`);
  }

  async function tgCall(method, body = {}, timeoutMs = 15000) {
    if (!enabled) return { ok: false, disabled: true };
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${apiBase}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const data = await res.json().catch(() => ({ ok: false }));
      if (!data.ok) {
        console.warn(`[Telegram] ${method} falhou:`, data.description || res.status);
      }
      return data;
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        console.warn(`[Telegram] Erro em ${method}:`, err.message || err);
      }
      return { ok: false, error: err ? err.message : 'network error' };
    } finally {
      clearTimeout(t);
    }
  }

  function buildApprovalKeyboard(requestId) {
    return {
      inline_keyboard: [[
        { text: '✅ Permitir', callback_data: `allow:${requestId}` },
        { text: '❌ Negar', callback_data: `deny:${requestId}` }
      ]]
    };
  }

  function formatRequestHtml(hook, urgent = false) {
    const header = urgent
      ? `🚨 <b>APROVAÇÃO PENDENTE HÁ ${escalationSeconds}s</b>`
      : `🛡️ <b>LZ Control Deck — Aprovação Necessária</b>`;

    const cmdBlock = hook.cwd
      ? `cd ${hook.cwd}\n${hook.command}`
      : (hook.command || '(sem comando)');

    const lines = [
      header,
      '',
      `🤖 <b>Agente:</b> ${escapeHtml(hook.source || 'IA')}`,
      `💻 <b>PC:</b> <code>${escapeHtml(hostname)}</code>`,
      `🔧 <b>Ferramenta:</b> <code>${escapeHtml(hook.tool || 'Command')}</code>`
    ];
    if (hook.summary) {
      lines.push(`📝 <b>Resumo:</b> ${escapeHtml(hook.summary)}`);
    }
    lines.push('', `<pre>${escapeHtml(cmdBlock.slice(0, 1500))}</pre>`);
    return lines.join('\n');
  }

  async function sendApprovalRequest(hook) {
    if (!enabled || !hook || !hook.id) {
      return { ok: false, disabled: !enabled };
    }

    const baseHtml = formatRequestHtml(hook, false);
    const res = await tgCall('sendMessage', {
      chat_id: chatId,
      text: baseHtml,
      parse_mode: 'HTML',
      reply_markup: buildApprovalKeyboard(hook.id)
    });

    const msgId = res.ok && res.result && res.result.message_id ? res.result.message_id : null;

    // Race-condition guard: if already decided on phone while sendMessage was in-flight, edit immediately & do NOT schedule escalation!
    if (resolvedEarly.has(hook.id)) {
      const early = resolvedEarly.get(hook.id);
      resolvedEarly.delete(hook.id);
      if (msgId) {
        const statusLine = formatResolvedLine(early.decision, early.resolvedBy);
        await tgCall('editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: `${baseHtml}\n\n${statusLine}`,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] }
        });
      }
      return { ok: Boolean(res.ok), messageId: msgId, alreadyResolved: true };
    }

    const entry = tracked.get(hook.id) || { messages: [], timer: null };
    if (msgId) {
      entry.messages.push({ messageId: msgId, baseHtml });
    }

    // Schedule urgent escalation alert if still pending after escalationSeconds
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(async () => {
      const current = tracked.get(hook.id);
      if (!current) return; // already resolved
      current.timer = null;

      const urgentHtml = formatRequestHtml(hook, true);
      const escRes = await tgCall('sendMessage', {
        chat_id: chatId,
        text: urgentHtml,
        parse_mode: 'HTML',
        reply_markup: buildApprovalKeyboard(hook.id)
      });
      if (escRes.ok && escRes.result && escRes.result.message_id) {
        current.messages.push({ messageId: escRes.result.message_id, baseHtml: urgentHtml });
      }
    }, escalationSeconds * 1000);

    tracked.set(hook.id, entry);
    return { ok: Boolean(res.ok), messageId: msgId };
  }

  function formatResolvedLine(decision, resolvedBy) {
    const hora = formatTimeBR();
    const origem = resolvedBy === 'telegram' ? 'Telegram' : (resolvedBy === 'timeout' ? 'Timeout' : 'Painel LZ');
    if (decision === 'allow') return `✅ <b>Permitido via ${origem} às ${hora}</b>`;
    if (decision === 'ask') return `💻 <b>Enviado para o PC (${origem}) às ${hora}</b>`;
    return `❌ <b>Negado via ${origem} às ${hora}</b>`;
  }

  async function notifyResolved(requestId, decision, resolvedBy = 'panel') {
    const entry = tracked.get(requestId);
    if (!entry) {
      // Remember resolution briefly in case sendApprovalRequest is still in-flight
      resolvedEarly.set(requestId, { decision, resolvedBy });
      setTimeout(() => resolvedEarly.delete(requestId), 30000);
      return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    tracked.delete(requestId);

    if (!enabled || !entry.messages.length) return;

    const statusLine = formatResolvedLine(decision, resolvedBy);

    await Promise.all(entry.messages.map((m) =>
      tgCall('editMessageText', {
        chat_id: chatId,
        message_id: m.messageId,
        text: `${m.baseHtml}\n\n${statusLine}`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] }
      })
    ));
  }

  function startPolling(onDecision) {
    if (!enabled || pollingActive) return;
    pollingActive = true;

    const loop = async () => {
      while (pollingActive) {
        const res = await tgCall('getUpdates', {
          offset: updateOffset,
          timeout: 25,
          allowed_updates: ['callback_query']
        }, 35000);

        if (res.ok && Array.isArray(res.result)) {
          for (const upd of res.result) {
            updateOffset = Math.max(updateOffset, (upd.update_id || 0) + 1);
            const cq = upd.callback_query;
            if (!cq) continue;

            // Strict security: silently ignore any chat_id other than configured TELEGRAM_CHAT_ID
            const incomingChatId = String(
              (cq.message && cq.message.chat && cq.message.chat.id) ||
              (cq.from && cq.from.id) ||
              ''
            );
            if (incomingChatId !== chatId) {
              continue;
            }

            const rawData = String(cq.data || '');
            const sep = rawData.indexOf(':');
            if (sep === -1) {
              await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
              continue;
            }

            const decision = rawData.slice(0, sep);
            const requestId = rawData.slice(sep + 1);
            if (decision !== 'allow' && decision !== 'deny') {
              await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
              continue;
            }

            const resolved = typeof onDecision === 'function'
              ? await onDecision(requestId, decision, 'telegram')
              : null;

            await tgCall('answerCallbackQuery', {
              callback_query_id: cq.id,
              text: resolved
                ? (decision === 'allow' ? '✅ Permitido!' : '❌ Negado!')
                : 'ℹ️ Pedido já encerrado.'
            });
          }
        } else {
          // Backoff briefly on network error before retrying
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    };

    loop().catch((err) => {
      console.warn('[Telegram] Polling encerrado:', err.message || err);
      pollingActive = false;
    });
  }

  function stopPolling() {
    pollingActive = false;
    for (const entry of tracked.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    tracked.clear();
  }

  async function sendSystemAlert(title, details) {
    if (!enabled) return { ok: false, disabled: true };
    const text = [
      `⚠️ <b>LZ Control Deck — Alerta de Sistema</b>`,
      '',
      `💻 <b>PC:</b> <code>${escapeHtml(hostname)}</code>`,
      `🚨 <b>${escapeHtml(title)}</b>`,
      details ? `📊 ${escapeHtml(details)}` : ''
    ].filter(Boolean).join('\n');
    return tgCall('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML'
    });
  }

  async function sendWhatsappVipAlert(item) {
    if (!enabled || !item) return { ok: false, disabled: !enabled };
    const hora = formatTimeBR(item.timestamp ? new Date(item.timestamp) : new Date());
    const text = [
      `💬 <b>VIP WhatsApp — Mensagem Importante</b>`,
      '',
      `👤 <b>De:</b> ${escapeHtml(item.sender || 'Contato VIP')}`,
      `📱 <b>App:</b> ${escapeHtml(item.app || 'WhatsApp')}  •  🕒 ${hora}`,
      `💻 <b>Via:</b> <code>${escapeHtml(hostname)}</code>`,
      '',
      `<blockquote>${escapeHtml(String(item.message || '').slice(0, 1200))}</blockquote>`
    ].join('\n');
    return tgCall('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML'
    });
  }

  return {
    enabled,
    escalationSeconds,
    sendApprovalRequest,
    sendSystemAlert,
    sendWhatsappVipAlert,
    notifyResolved,
    startPolling,
    stopPolling,
    getStatus: () => ({ enabled, escalationSeconds })
  };
}

module.exports = { createTelegramService };
