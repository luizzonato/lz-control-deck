#!/usr/bin/env node
'use strict';

/**
 * LZ Control Deck — Unified Hook Bridge (Antigravity + Claude Code)
 *
 * Antigravity (~/.gemini/config/hooks.json -> PreToolUse):
 *   Receives camelCase JSON: { toolCall: { name, args: { CommandLine, toolSummary } }, cwd, hookEventName }
 *   Returns exact Antigravity contract: { "decision": "allow" | "deny" | "ask", "reason": "..." }
 *
 * Claude Code (~/.claude/settings.json -> hooks.PreToolUse):
 *   Receives snake_case JSON: { tool_name, tool_input: { command }, cwd }
 *   Returns Claude Code contract: { "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": ... } }
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

function loadPort(cliPort) {
  if (cliPort) return Number(cliPort);
  if (process.env.LZ_DECK_PORT) return Number(process.env.LZ_DECK_PORT);
  try {
    const cfgPath = path.resolve(__dirname, '..', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg && cfg.machineOverrides) {
      const hostLower = os.hostname().toLowerCase();
      const key = Object.keys(cfg.machineOverrides).find((k) => k.toLowerCase() === hostLower);
      if (key && cfg.machineOverrides[key] && cfg.machineOverrides[key].port) {
        return Number(cfg.machineOverrides[key].port);
      }
    }
    if (cfg && cfg.port) return Number(cfg.port);
  } catch {
    // ignore
  }
  return 3000;
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data.trim()));
    process.stdin.on('error', () => resolve(''));
  });
}

function extractCommandAndSummary(payload) {
  if (!payload || typeof payload !== 'object') return { command: '', summary: '' };

  // Antigravity PreToolUse camelCase format: { toolCall: { name, args: { CommandLine, toolSummary, Path } } }
  if (payload.toolCall && typeof payload.toolCall === 'object') {
    const a = payload.toolCall.args || {};
    const summary = a.toolSummary || a.Description || '';
    const cmd =
      a.CommandLine ||
      a.command ||
      a.Path ||
      (Object.keys(a).length ? JSON.stringify(a, null, 2).slice(0, 1200) : '');
    return { command: String(cmd || ''), summary: String(summary || '') };
  }

  // Direct / Claude Code snake_case format: { tool_name, tool_input: { command, description } }
  if (typeof payload.command === 'string' && payload.command) {
    return { command: payload.command, summary: payload.summary || '' };
  }

  const input = payload.tool_input || payload.input || payload.arguments;
  if (typeof input === 'string') return { command: input, summary: '' };
  if (input && typeof input === 'object') {
    const summary = input.description || input.toolSummary || '';
    const cmd =
      input.command ||
      input.CommandLine ||
      input.cmd ||
      input.file_path ||
      input.Path ||
      JSON.stringify(input, null, 2).slice(0, 1200);
    return { command: String(cmd || ''), summary: String(summary || '') };
  }

  return { command: '', summary: '' };
}

function postHookRequest(port, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/hook/request',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 125000
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw || '{}');
            resolve({ statusCode: res.statusCode, data: parsed });
          } catch {
            reject(new Error(`Resposta inválida do servidor: ${raw}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Tempo limite aguardando decisão no LZ Control Deck.'));
    });

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function emitDecision(isAntigravity, decision, reason) {
  if (isAntigravity) {
    // Exact Antigravity PreToolUse contract (docs/hooks.md)
    process.stdout.write(JSON.stringify({ decision, reason }) + '\n');
    process.exit(0);
  }

  // Claude Code PreToolUse contract
  const output = {
    decision,
    reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason
    }
  };
  process.stdout.write(JSON.stringify(output) + '\n');
  process.exit(0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const port = loadPort(args.port);
  const stdinRaw = args.command ? '' : await readStdin();

  let stdinJson = {};
  if (stdinRaw) {
    try {
      stdinJson = JSON.parse(stdinRaw);
    } catch {
      stdinJson = { command: stdinRaw };
    }
  }

  const detectedSource =
    args.source ||
    stdinJson.source ||
    (stdinJson.toolCall || stdinJson.conversationId ? 'Antigravity' : 'Claude');

  const isAntigravity = /antigravity/i.test(detectedSource);

  // Avoid double-approval: BypassSandbox commands always require Antigravity's native PC prompt,
  // so route them straight to the PC ("ask") instead of prompting on the phone first.
  const tcArgs = stdinJson.toolCall && stdinJson.toolCall.args;
  if (isAntigravity && tcArgs && (tcArgs.BypassSandbox === true || tcArgs.BypassSandbox === 'true')) {
    emitDecision(true, 'ask', 'Comando fora da sandbox: confirmar diretamente no PC (sem dupla aprovação).');
    return;
  }

  const tool =
    args.tool ||
    (stdinJson.toolCall && stdinJson.toolCall.name) ||
    stdinJson.tool_name ||
    stdinJson.tool ||
    stdinJson.name ||
    'Tool';

  const extracted = extractCommandAndSummary(stdinJson);
  const command = args.command || extracted.command || '(sem comando informado)';
  const summary = args.summary || extracted.summary || '';
  const cwd = args.cwd || stdinJson.cwd || process.cwd();

  try {
    const { statusCode, data } = await postHookRequest(port, {
      source: detectedSource,
      tool,
      summary,
      command,
      cwd
    });

    if (statusCode >= 200 && statusCode < 300 && data && data.decision) {
      const dec = ['allow', 'deny', 'ask'].includes(data.decision) ? data.decision : 'deny';
      emitDecision(
        isAntigravity,
        dec,
        data.reason || (dec === 'allow' ? 'Permitido via LZ Control Deck' : 'Negado via LZ Control Deck')
      );
      return;
    }

    throw new Error((data && data.error) || `HTTP ${statusCode}`);
  } catch (err) {
    // If LZ Control Deck server is offline, safely fall back to desktop prompt ("ask") or fail-open
    if (isAntigravity) {
      emitDecision(true, 'ask', `LZ Control Deck indisponível (${err.message}); confirmar no PC.`);
      return;
    }
    if (args['fail-open']) {
      emitDecision(false, 'allow', 'LZ Control Deck indisponível (fail-open).');
      return;
    }
    emitDecision(false, 'deny', `LZ Control Deck indisponível: ${err.message}`);
  }
}

main();
