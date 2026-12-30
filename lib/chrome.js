'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, spawnSync, execFile } = require('child_process');
const { CONFIG } = require('./config');
const { log, debug } = require('./logger');

const WIN = process.platform === 'win32';

/** Caminhos onde navegadores baseados em Chromium costumam estar instalados. */
function browserCandidates() {
  const out = [];
  if (WIN) {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const lad = process.env['LOCALAPPDATA'] || '';
    const add = (label, ...parts) => out.push({ label, path: path.join(...parts) });

    for (const root of [pf, pf86, lad ? path.join(lad, 'Programs') : null, lad].filter(Boolean)) {
      add('Google Chrome', root, 'Google', 'Chrome', 'Application', 'chrome.exe');
      add('Chrome Beta', root, 'Google', 'Chrome Beta', 'Application', 'chrome.exe');
      add('Chrome Dev', root, 'Google', 'Chrome Dev', 'Application', 'chrome.exe');
      add('Chrome Canary', root, 'Google', 'Chrome SxS', 'Application', 'chrome.exe');
      add('Brave', root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');
      add('Microsoft Edge', root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      add('Chromium', root, 'Chromium', 'Application', 'chrome.exe');
    }
  } else if (process.platform === 'darwin') {
    out.push(
      { label: 'Google Chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { label: 'Brave', path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' },
      { label: 'Chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
      { label: 'Microsoft Edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    );
  } else {
    for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge']) {
      out.push({ label: bin, path: `/usr/bin/${bin}` });
      out.push({ label: bin, path: `/usr/local/bin/${bin}` });
      out.push({ label: bin, path: `/snap/bin/${bin}` });
    }
  }
  return out;
}

let _cached = undefined;

/**
 * Descobre o executável do navegador.
 * Corrige o caminho fixo em "C:\Program Files\..." que quebrava em instalações
 * x86, por-usuário, ou quando o usuário só tem Edge/Brave.
 */
function findBrowser() {
  if (_cached !== undefined) return _cached;

  if (CONFIG.chromePath && fs.existsSync(CONFIG.chromePath)) {
    _cached = { label: 'configurado', path: CONFIG.chromePath };
    return _cached;
  }

  // Registro do Windows: fonte mais confiável quando existe
  if (WIN) {
    try {
      const r = spawnSync('reg', [
        'query',
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
        '/ve',
      ], { encoding: 'utf-8', windowsHide: true });
      const m = (r.stdout || '').match(/REG_SZ\s+(.+chrome\.exe)/i);
      if (m && fs.existsSync(m[1].trim())) {
        _cached = { label: 'Google Chrome', path: m[1].trim() };
        return _cached;
      }
    } catch (e) { /* ok */ }
  }

  for (const candidate of browserCandidates()) {
    if (fs.existsSync(candidate.path)) { _cached = candidate; return candidate; }
  }

  _cached = null;
  return null;
}

/** Testa se há algo escutando na porta (sem falar CDP ainda). */
function isPortOpen(port, host = '127.0.0.1', timeout = 800) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    const finish = value => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

/** Lê /json/version do CDP — dá o User-Agent real sem precisar abrir aba. */
function debuggerInfo(port, timeout = 1500) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function waitForDebugger(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await debuggerInfo(port);
    if (info) return info;
    await new Promise(r => setTimeout(r, 400));
  }
  return null;
}

/** Detecta se o perfil já está travado por outra instância do navegador. */
function isProfileLocked(userDataDir) {
  try {
    for (const name of ['lockfile', 'SingletonLock', 'SingletonCookie']) {
      if (fs.existsSync(path.join(userDataDir, name))) return true;
    }
  } catch (e) { /* ok */ }
  return false;
}

/** Versão major do navegador encontrado (0 se não der para saber). */
function browserMajor(executable) {
  try {
    if (WIN) {
      const r = spawnSync('powershell', [
        '-NoProfile', '-Command',
        `(Get-Item ${JSON.stringify(executable)}).VersionInfo.ProductVersion`,
      ], { encoding: 'utf-8', windowsHide: true });
      const m = (r.stdout || '').match(/^(\d+)\./);
      return m ? parseInt(m[1], 10) : 0;
    }
    const r = spawnSync(executable, ['--version'], { encoding: 'utf-8' });
    const m = (r.stdout || '').match(/(\d+)\./);
    return m ? parseInt(m[1], 10) : 0;
  } catch (e) {
    return 0;
  }
}

// A partir do Chrome 137 a linha de comando não instala mais extensões
// desempacotadas — o switch é simplesmente ignorado. Verificado na prática no
// Chrome 151: nem com --disable-features=DisableLoadExtensionCommandLineSwitch,
// nem com developer_mode ligado no perfil.
const PRIMEIRA_VERSAO_SEM_LOAD_EXTENSION = 137;

function baseArgs(userDataDir, port, executable) {
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    // Sem --remote-allow-origins=*: ele deixaria páginas abertas no navegador
    // conectarem na porta de depuração. O Playwright não manda Origin e não precisa.
    '--start-maximized',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=IsolateOrigins,site-per-process,Translate',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
  ];

  // Perfil nomeado dentro do user-data-dir. É assim que se aproveita um perfil
  // do Chrome já existente, com as extensões e logins que ele já tem.
  if (CONFIG.profileDirectory) args.push(`--profile-directory=${CONFIG.profileDirectory}`);

  const extensionsDir = path.resolve(__dirname, '..', 'extensions');
  if (fs.existsSync(extensionsDir)) {
    const dirs = fs.readdirSync(extensionsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => path.join(extensionsDir, d.name))
      .filter(d => fs.existsSync(path.join(d, 'manifest.json')));

    if (dirs.length) {
      const major = executable ? browserMajor(executable) : 0;
      if (major >= PRIMEIRA_VERSAO_SEM_LOAD_EXTENSION) {
        // Passar o switch aqui não daria erro — só não faria nada. Avisar é
        // melhor do que deixar o usuário achando que a extensão subiu.
        log(`   ⚠️  ${dirs.length} extensão(ões) em extensions/ NÃO serão carregadas:`, 'yellow');
        log(`      o Chrome ${major} ignora --load-extension (removido na versão ${PRIMEIRA_VERSAO_SEM_LOAD_EXTENSION}).`, 'yellow');
        log('      Para usar extensões, aponte "userDataDir" para um perfil que já as tenha instaladas.', 'yellow');
      } else {
        args.push(`--load-extension=${dirs.join(',')}`);
        log(`   🧩 ${dirs.length} extensão(ões) carregada(s)`, 'gray');
      }
    }
  }

  if (Array.isArray(CONFIG.extraChromeArgs)) args.push(...CONFIG.extraChromeArgs);
  return args;
}

/**
 * Garante um navegador com CDP disponível.
 * Retorna { info, process, reused, executable }.
 */
async function ensureBrowser(options = {}) {
  const port = options.port || CONFIG.debugPort;
  const userDataDir = options.userDataDir || CONFIG.userDataDir;

  // 1. Já há um navegador com debug port ativo?
  const existing = await debuggerInfo(port);
  if (existing) {
    debug(`CDP já disponível na porta ${port}: ${existing.Browser}`);
    return { info: existing, process: null, reused: true, executable: null };
  }

  // 2. Porta ocupada por outra coisa?
  if (await isPortOpen(port)) {
    throw new Error(
      `A porta ${port} está ocupada por um processo que não fala CDP. ` +
      `Feche esse programa ou mude "debugPort" no settings.json.`
    );
  }

  const browser = findBrowser();
  if (!browser) {
    throw new Error(
      'Nenhum navegador baseado em Chromium foi encontrado.\n' +
      'Instale o Google Chrome, ou informe o caminho em settings.json → "chromePath".'
    );
  }

  // 3. Perfil travado por outra instância? O spawn sairia na hora sem subir o CDP.
  if (isProfileLocked(userDataDir)) {
    debug('Perfil parece travado; tentando mesmo assim');
  }

  log(`   Iniciando ${browser.label}...`, 'gray');
  const child = spawn(browser.path, [...baseArgs(userDataDir, port, browser.path), ...(options.args || [])], {
    stdio: 'ignore',
    detached: true,
    windowsHide: false,
  });
  child.unref();

  let exitedEarly = false;
  child.once('exit', () => { exitedEarly = true; });

  const info = await waitForDebugger(port, options.timeout || 25000);
  if (info) return { info, process: child, reused: false, executable: browser.path };

  if (exitedEarly) {
    throw new Error(
      `O ${browser.label} abriu numa instância já em execução e não expôs a porta de depuração.\n` +
      'Feche TODAS as janelas do navegador (verifique o Gerenciador de Tarefas) e tente de novo,\n' +
      'ou configure um "userDataDir" exclusivo no settings.json.'
    );
  }

  throw new Error(`${browser.label} não expôs a porta de depuração ${port} a tempo.`);
}

/** O processo ainda existe? */
function vivo(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Este processo usa o nosso perfil? É o caso do navegador que sobrou de uma execução que caiu. */
function usaPerfil(pid, userDataDir) {
  if (!WIN || !pid) return Promise.resolve(false);
  return new Promise(resolve => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`],
      { encoding: 'utf-8', windowsHide: true, timeout: 10000 }, (e, saida) => {
        const m = String(saida || '').match(/--user-data-dir=(?:"([^"]+)"|([^"]+?)(?="|\s--|\s*$))/);
        resolve(!!m && path.resolve(m[1] || m[2]).toLowerCase() === path.resolve(userDataDir).toLowerCase());
      });
  });
}

/**
 * Fecha o navegador que nós iniciamos pedindo licença primeiro.
 * Matar o processo direto perde os cookies ainda não gravados e faz o Chrome
 * abrir reclamando que "não foi encerrado corretamente".
 * O pedido vai por uma ligação nova: a antiga pode ter caído (o computador dormiu).
 */
async function fecharNavegador(port, pid, tetoMs = 20000) {   // com cem abas carregadas, cinco segundos não bastam
  if (!vivo(pid)) return;
  const info = await debuggerInfo(port);
  let ws = null;
  if (info && info.webSocketDebuggerUrl && typeof WebSocket !== 'undefined') {
    ws = new WebSocket(info.webSocketDebuggerUrl);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    ws.onerror = () => {};
    const limite = Date.now() + tetoMs;
    while (vivo(pid) && Date.now() < limite) await new Promise(r => setTimeout(r, 50));
  }
  if (vivo(pid)) { debug('fechamento limpo do navegador falhou'); killProcess({ pid }); }
}

/** Encerra à força o navegador que nós iniciamos, sem tocar em outras janelas do usuário. */
function killProcess(child) {
  if (!child || !child.pid) return;
  try {
    if (WIN) spawnSync('taskkill', ['/F', '/PID', String(child.pid), '/T'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-child.pid, 'SIGTERM');
  } catch (e) { /* já morreu */ }
}

module.exports = { findBrowser, browserMajor, PRIMEIRA_VERSAO_SEM_LOAD_EXTENSION, ensureBrowser, debuggerInfo, waitForDebugger, isPortOpen, isProfileLocked, vivo, usaPerfil, fecharNavegador, killProcess };
