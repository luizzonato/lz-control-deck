# 🚀 LZ Control Deck

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Android ADB](https://img.shields.io/badge/Android-ADB%20USB%20Bridge-3DDC84?logo=android&logoColor=white)](https://developer.android.com/tools/adb)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Long%20Polling%20Bot-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![PWA](https://img.shields.io/badge/PWA-Fullscreen%20Cockpit-00e5ff?logo=googlechrome&logoColor=white)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-a855f7.svg)](LICENSE)

> **Transforme qualquer celular Android antigo em um Stream Deck profissional, Monitor de Telemetria em Tempo Real e Central de Aprovação de Agentes de IA (Claude Code / Antigravity) com sincronização bidirecional via Bot do Telegram — 100% Node.js nativo e ZERO dependências externas (`node_modules` não existe!).**

---

## 📸 Preview Real (Rodando em Tela Cheia no Android via USB)

| Aba Geral — Telemetria & Ações Rápidas | Aba IA — Quotas (AG / Claude / Gemini) & Hooks + Telegram |
| :---: | :---: |
| ![Aba Geral](docs/preview-geral.png) | ![Aba IA](docs/preview-ia.png) |

---

## ✨ Funcionalidades Principais

- **⚡ Telemetria Completa & Alertas de Monitoramento em Tempo Real (SSE):**
  - **CPU & RAM:** gauges circulares neon, status dinâmico, contagem de núcleos, GB usados/total e gráficos *sparkline*.
  - **SSD, Rede (Wi-Fi) & GPU 3D:** worker persistente ultraleve em segundo plano (`services/hw-monitor.js`) exibindo atividade do disco, espaço livre em `C:`, tráfego ao vivo `↓ Rx / ↑ Tx` e uso da GPU 3D.
  - **🚨 Alertas Inteligentes (no Painel + Telegram):** badge dinâmico (`🟢 Saudável` → `⚠️ Alerta` → `🔥 Crítico` pulsante) para picos sustentados de CPU (≥ 90%), RAM (≥ 90%), SSD/espaço livre em `C:` e GPU, com envio automático de alerta no Telegram (com cooldown de 15 min) informando o processo de maior consumo.
  - Uptime do PC e identificação automática do hostname (ideal para alternar entre notebook do trabalho e PC de casa).
- **🎛️ Stream Deck Pro (com Whitelist & Modo Toggle):**
  - Grid personalizável de atalhos para apps, pastas e URLs (`config.json`).
  - **Detecção ao vivo de apps abertos** (indicador verde em tempo real via `tasklist`).
  - **Modo Toggle ON/OFF:** toque em um app aberto para fechá-lo ou abra novamente com um toque.
  - **Controles de mídia e sistema:** Play/Pause, Anterior, Próxima, Volume +/-, Mudo e Bloquear PC (`Win + L`).
- **🤖 Central de IA & Aprovação de Hooks (Human-in-the-Loop):**
  - **Telemetria local real em tempo real:** lê diretamente os logs de sessão do **Antigravity** (`~/.gemini/antigravity/brain`) e do **Claude Code** (`~/.claude/projects`) exibindo tokens das últimas 5h, total do dia, turnos e detalhamento Input/Output/Cache — **sem estimativas artificiais de cota da nuvem** — com atalho **`🌐 Ver Cota Oficial`** para abrir os limites oficiais no PC com um toque.
  - **Fila de aprovação de comandos para Agentes de IA** (`scripts/hook-bridge.js` + `POST /api/hook/request` síncrono/assíncrono) com popup bloqueante em tela cheia (`✅ PERMITIR` / `⛔ NEGAR` / `💻 No PC`).
- **✈️ Aprovação Remota e Alerta Urgente via Bot do Telegram:**
  - Integração 100% gratuita usando `fetch` nativo + **Long Polling (`getUpdates`)** — não precisa de ngrok, Cloudflare Tunnel nem IP público.
  - **Sincronização bidirecional:**
    - Respondeu no **Telegram** (fora da mesa, pelo celular de bolso)? Destrava o agente imediatamente e limpa o popup do LZ Control Deck via SSE.
    - Respondeu no **LZ Control Deck** (na mesa)? Destrava o agente, cancela o timer de alerta e edita a mensagem no Telegram removendo os botões (`✅ Permitido via Painel LZ às HH:MM`).
  - **Escalonamento automático:** se um pedido ficar sem resposta por `TELEGRAM_ESCALATION_SECONDS` (padrão `60s`), o bot dispara um alerta urgente (`🚨 APROVAÇÃO PENDENTE HÁ 60s`) repetindo o comando e os botões.
- **💬 WhatsApp & WA Business ao Vivo + Alerta VIP no Telegram:**
  - Lê notificações em tempo real do Android conectado via ADB (compatível com Android 16 / HyperOS), exibindo badge de não lidas, heads-up banner ao vivo e atalho para abrir o app no celular ou WhatsApp Web no PC.
  - **Monitoramento VIP (`whatsappVipWatch` em `config.json`):** quando chega mensagem de contatos prioritários configurados, encaminha automaticamente um alerta instantâneo no Bot do Telegram com remetente, horário e prévia da mensagem.
- **🔌 Auto-Bridge USB (`adb reverse`) Multi-PC:**
  - O PWA no celular aponta sempre para `http://localhost:3000`.
  - O servidor no PC monitora a conexão USB a cada 5s e mantém automaticamente `adb reverse tcp:3000 tcp:<PORTA_PC>`. Plugou em outro notebook? Conecta sozinho, sem trocar IP!

---

## 🏗️ Arquitetura

```mermaid
flowchart LR
    subgraph PC["💻 PC / Notebook (Windows)"]
        SRV["server.js (Node.js Nativo • Zero Deps)"]
        TG["services/telegram.js (Long Polling)"]
        CFG["config.json + ai-quotas.json + .env"]
        AG["Agentes de IA (Claude Code / Antigravity)"]
        CFG --> SRV
        SRV <--> TG
        AG -- "POST /api/hook/request" --> SRV
    end

    subgraph DESK["📱 Celular na Mesa (Android PWA)"]
        PWA["LZ Control Deck (localhost:3000)"]
        WA["Notificações WhatsApp / WA Business"]
    end

    subgraph POCKET["📲 Celular de Bolso (Telegram)"]
        BOT["Bot Oficial (@BotFather)"]
    end

    SRV <-- "USB adb reverse + SSE (/events)" --> PWA
    WA -- "adb dumpsys notification" --> SRV
    TG <-- "HTTPS getUpdates / sendMessage" --> BOT
```

---

## 🔒 Decisões de Engenharia & Segurança

- **Zero dependências externas:** roda 100% em APIs nativas do Node.js (`http`, `fs`, `os`, `child_process`, `crypto`, `fetch`), eliminando riscos de *supply chain* e mantendo o consumo de RAM mínimo.
- **Execução estritamente por Whitelist:** o endpoint `POST /action` só executa IDs declarados explicitamente em `config.json` — nunca aceita comandos arbitrários do cliente.
- **Autorização rígida no Telegram:** qualquer `callback_query` ou mensagem vinda de um `chat_id` diferente do `TELEGRAM_CHAT_ID` configurado no `.env` é ignorada silenciosamente.
- **Modo Seguro (Graceful Degradation):** se o `.env` não tiver token do Telegram configurado, o servidor continua operando 100% localmente sem travar.
- **Segredos isolados:** `.env`, `config.json` e `ai-quotas.json` estão no `.gitignore`; o repositório publica apenas modelos de exemplo (`*.example.*`).

---

## 🚀 Como Instalar e Rodar (Passo a Passo)

### Pré-requisitos
1. **Node.js 18+** instalado no PC ([nodejs.org](https://nodejs.org/)).
2. **ADB (Android Platform Tools)** no `PATH` do Windows ([download oficial](https://developer.android.com/tools/releases/platform-tools)).
3. Celular Android com **Depuração USB** ativada (*Opções do desenvolvedor → Depuração USB*) conectado via cabo USB.

### 1. Clone o repositório e configure os arquivos locais
```powershell
git clone https://github.com/luizzonato/lz-control-deck.git
cd lz-control-deck

# Crie seus arquivos locais a partir dos modelos de exemplo
Copy-Item config.example.json config.json
Copy-Item ai-quotas.example.json ai-quotas.json
Copy-Item .env.example .env
```

> 💡 **Dica:** edite `config.json` com os caminhos dos seus aplicativos favoritos. Se usar em mais de um PC, use a seção `machineOverrides` com o nome (`hostname`) de cada máquina!

### 2. (Opcional) Configure o Bot do Telegram
1. No Telegram, fale com **`@BotFather`**, envie `/newbot` e copie o **Token**.
2. Abra a conversa com o seu novo bot e aperte em **Iniciar (Start)**.
3. Fale com **`@userinfobot`** para pegar o seu **`TELEGRAM_CHAT_ID`** numérico.
4. Preencha o arquivo `.env`:
   ```env
   TELEGRAM_BOT_TOKEN=seu_token_aqui
   TELEGRAM_CHAT_ID=seu_chat_id_numerico
   TELEGRAM_ESCALATION_SECONDS=60
   ```

### 3. Inicie o servidor
```powershell
npm start
# ou
node server.js
```
O servidor sobe em `http://localhost:3333` e cria automaticamente o túnel USB `adb reverse tcp:3000 tcp:3333` assim que o celular é detectado.

### 4. Instale como App em Tela Cheia no Android (PWA)
1. Com o celular conectado no USB, abra o **Google Chrome** no Android e acesse:
   ```
   http://localhost:3000
   ```
2. Toque no menu do Chrome (`⋮`) → **Adicionar à tela inicial / Instalar app**.
3. Pronto! O **LZ Control Deck** abrirá como aplicativo nativo em tela cheia horizontal, com *Wake Lock* (tela sempre ligada).

### 5. (Opcional) Sincronização exata de cotas de IA via Extensão do Chrome
Para que os percentuais de **Claude** e **Gemini** no celular batam exatamente com a sua tela oficial (sem estimativa):
1. No **Chrome do PC**, clique em **`⋮` → Extensões → Gerenciar extensões**.
2. Ative o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** e selecione a pasta `chrome-extension` dentro do repositório.
4. Pronto! Sempre que você abrir `https://claude.ai/settings/usage` ou a tela de limites em `https://gemini.google.com/`, a extensão lê apenas o texto visível na página e sincroniza automaticamente com `http://localhost:3333/api/ai-quota`.

### 6. (Opcional) Iniciar automaticamente em segundo plano no Windows
Use o script [start-deck.vbs](start-deck.vbs) em uma **Tarefa Agendada** (ao fazer logon) para manter o servidor rodando silenciosamente em segundo plano:
```powershell
$action   = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$PWD\start-deck.vbs`"" -WorkingDirectory "$PWD"
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
Register-ScheduledTask -TaskName "LZ-Control-Deck" -Action $action -Trigger $trigger -Settings $settings -Force
Start-ScheduledTask -TaskName "LZ-Control-Deck"
```

---

## 🧪 Testando os Endpoints da API

```powershell
# 1. Conferir status do servidor e do Telegram
Invoke-RestMethod http://localhost:3333/api/config

# 2. Disparar um pedido de aprovação de teste (Painel LZ + Telegram)
Invoke-RestMethod -Method Post -Uri http://localhost:3333/api/test-telegram

# 3. Enviar um hook real de agente (bloqueia até você aprovar no Painel ou no Telegram)
Invoke-RestMethod -Method Post -Uri http://localhost:3333/api/hook/request `
  -ContentType "application/json" `
  -Body '{"source":"Claude Code","tool":"Bash","summary":"Rodar migration","command":"npm run db:migrate"}'
```

---

## 📂 Estrutura do Projeto

```text
lz-control-deck/
├── server.js                 # Servidor HTTP + SSE + ADB Auto-Bridge + Whitelist + Hooks
├── services/
│   ├── telegram.js           # Bot Telegram nativo (Long Polling, escalonamento, alertas e sync)
│   └── hw-monitor.js         # Worker persistente de telemetria (SSD, Rede Rx/Tx, GPU 3D, Top RAM)
├── chrome-extension/
│   ├── manifest.json         # Extensão Manifest V3 (Claude + Gemini)
│   └── content.js            # Sincroniza percentuais e horários de reset com /api/ai-quota
├── public/
│   ├── index.html            # Cockpit PWA completo (Geral, IA, Deck, Zap)
│   ├── manifest.json         # Manifesto PWA fullscreen landscape
│   ├── sw.js                 # Service Worker para instalação WebAPK
│   └── icons/                # Ícones dos aplicativos do Deck
├── docs/                     # Imagens de preview do README
├── config.example.json       # Modelo de configuração multi-PC e atalhos
├── ai-quotas.example.json    # Modelo de estado de cotas de IA
├── .env.example              # Modelo de variáveis de ambiente do Telegram
├── start-deck.vbs            # Launcher silencioso em segundo plano para Windows
└── package.json
```

---

## 📄 Licença

Distribuído sob a licença **MIT**. Sinta-se à vontade para usar, adaptar e deixar uma ⭐ se o projeto te ajudou!
