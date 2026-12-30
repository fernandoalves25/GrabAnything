'use strict';

const fs = require('fs');
const path = require('path');
const { lerProxy } = require('./proxy');
const gestos = require('./gestos');

const ROOT = path.resolve(__dirname, '..');

// Onde ficam ajustes, sessões, perfil e downloads. ASTALA_DATA_DIR separa os
// dados do código: é o que permite testar sem encostar nos dados de verdade.
const DATA_DIR = process.env.ASTALA_DATA_DIR ? path.resolve(process.env.ASTALA_DATA_DIR) : ROOT;
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULTS = {
  // Pastas
  outputDir: path.join(DATA_DIR, 'downloads'),
  userDataDir: path.join(DATA_DIR, 'chrome-profile'),
  tempDir: path.join(DATA_DIR, '.tmp'),

  // Rede / download de arquivo sólido
  chunkSize: 4 * 1024 * 1024,      // tamanho de cada range
  threads: 4,                       // conexões paralelas por arquivo
  minChunkedSize: 2 * 1024 * 1024,  // abaixo disso baixa em conexão única
  downloadTimeout: 45000,           // ms por requisição de chunk
  streamIdleTimeout: 120000,        // ms sem receber bytes num stream contínuo
  retryAttempts: 5,
  retryDelay: 1500,                 // base do backoff exponencial

  // HLS / DASH
  segmentThreads: 6,                // segmentos HLS baixados em paralelo
  segmentRetries: 4,
  quality: 'highest',               // 'highest' | 'lowest'
  hlsMaxSegmentFailures: 3,         // segmentos podres tolerados antes de abortar

  // Captura
  minVideoSize: 100 * 1024,          // abaixo disso é prévia ou anúncio
  minAudioSize: 15 * 1024,           // recados de voz e efeitos são pequenos
  captureAudio: true,
  captureSubtitles: true,
  mimeWatch: true,                   // captura por Content-Type, sem depender de extensão
  mseCapture: true,                  // grava chunks de MediaSource na página
  mseMaxBytes: 1536 * 1024 * 1024,   // teto do gravador MSE (1.5 GB)

  // Página
  tirarBorrado: true,                // borrado aplicado pela página em vídeos e imagens
  tirarPopups: true,                 // popups na frente do conteúdo
  abasSobDemanda: true,              // abas reabertas só carregam quando ativadas
  atalhoPanico: true,                // toques rápidos trocam o navegador por uma tela de trabalho
  panicoTela: '',                    // página sua que aparece também, numa aba depois das telas (http://...)
  panicoTelas: ['editor', 'painel'], // telas de lib/telas/, uma por aba; a primeira fica na frente
  ...gestos.PADRAO,                  // cada gatilho e a sua sensibilidade

  // Nome dos arquivos: [title] [site] [quality] [type] [date] [time]
  filenameTemplate: '[title] - [site] - [quality]',

  // Execução
  maxConcurrentDownloads: 3,
  pollInterval: 400,
  progressThrottle: 400,             // ms entre updates de UI
  tray: true,                        // ícone na bandeja do sistema

  // Proxy só para abrir os sites da lista; os downloads nunca passam por ele
  proxies: [],                       // http://usuario:senha@host:porta ou socks5://..., em ordem de preferência
  proxy: null,                       // o mesmo que uma lista de um só (forma antiga, ainda aceita)
  proxyPorSite: {},                  // site -> qual proxy ele prefere (o programa preenche)
  proxyAuto: true,                   // site pediu verificação: recarrega pelo proxy
  proxySites: [],

  // Browser
  chromePath: null,                  // null = descoberta automática
  profileDirectory: null,            // perfil dentro do userDataDir ("Default", "Profile 1"...)
  debugPort: 9222,
  extraChromeArgs: [],

  // Binários
  ffmpegPath: null,
  ffmpegAuto: true,                  // sem ffmpeg, baixa sozinho na primeira vez (Windows)
  ffprobePath: null,
};

// Chaves que o usuário pode sobrescrever pelo settings.json
const USER_KEYS = Object.keys(DEFAULTS);

// Faixas aceitas. Um `threads: 0` no settings.json não baixaria nada e
// falharia com um erro que não aponta para a causa.
const LIMITES = {
  ...gestos.LIMITES,
  maxConcurrentDownloads: [1, 10],
  threads: [1, 16],
  segmentThreads: [1, 16],
  retryAttempts: [1, 15],
  segmentRetries: [1, 15],
  hlsMaxSegmentFailures: [0, 1000],
  chunkSize: [256 * 1024, 64 * 1024 * 1024],
  downloadTimeout: [1000, 600000],
  streamIdleTimeout: [1000, 3600000],
  retryDelay: [0, 60000],
  pollInterval: [100, 5000],
  progressThrottle: [50, 5000],
  debugPort: [1, 65535],
};

const CONFIG = { ...DEFAULTS };

// Problemas achados ao carregar, para quem inicia o programa poder mostrar
const avisos = [];

/** Valor utilizável para a chave, ou undefined quando não dá para aproveitar. */
/** Telas prontas de lib/telas/, na ordem das abas. */
const TELAS = ['editor', 'planilha', 'email', 'painel'];

function lerTelas(valor) {
  if (!Array.isArray(valor)) return undefined;
  return [...new Set(valor.map(String).filter(t => TELAS.includes(t)))];
}

function normalizar(key, valor) {
  if (key === 'panicoTelas') return lerTelas(valor);
  const padrao = DEFAULTS[key];
  if (typeof padrao === 'number') {
    const n = typeof valor === 'string' && valor.trim() === '' ? NaN : Number(valor);
    if (!Number.isFinite(n)) return undefined;
    const faixa = LIMITES[key];
    return faixa ? Math.max(faixa[0], Math.min(faixa[1], n)) : n;
  }
  if (typeof padrao === 'boolean') {
    if (typeof valor === 'boolean') return valor;
    if (/^(1|true|sim|yes|on)$/i.test(String(valor))) return true;
    if (/^(0|false|n[aã]o|no|off)$/i.test(String(valor))) return false;
    return undefined;
  }
  if (key === 'proxies') return Array.isArray(valor) ? valor.map(String).filter(lerProxy) : undefined;
  if (Array.isArray(padrao)) return Array.isArray(valor) ? valor.map(String) : undefined;
  if (padrao && typeof padrao === 'object') {
    if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return undefined;
    return Object.fromEntries(Object.entries(valor).filter(([, v]) => typeof v === 'string'));
  }
  if (key === 'panicoTela') return typeof valor === 'string' && /^https?:\/\/\S+$/i.test(valor.trim()) ? valor.trim() : undefined;
  if (key === 'quality') return ['highest', 'lowest'].includes(valor) ? valor : undefined;
  if (key === 'proxy') return lerProxy(valor) ? String(valor).trim() : undefined;
  return typeof valor === 'string' && valor.trim() ? valor : undefined;
}

// Chaves cujo valor veio de variável de ambiente nesta execução.
// Override de ambiente é temporário por definição: se ele fosse parar no
// settings.json na primeira vez que o usuário mexesse em qualquer ajuste,
// viraria permanente sem ninguém pedir.
const fromEnv = new Set();

/** ASTALA_OUTPUT_DIR, ASTALA_DEBUG_PORT, ASTALA_THREADS... sobrescrevem o settings.json. */
function applyEnv() {
  fromEnv.clear();
  for (const key of USER_KEYS) {
    const envName = 'ASTALA_' + key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
    const raw = process.env[envName];
    if (raw === undefined || raw === '') continue;
    const valor = normalizar(key, Array.isArray(DEFAULTS[key]) ? raw.split(',').map(s => s.trim()).filter(Boolean) : raw);
    if (valor === undefined) { avisos.push(`${envName}="${key === 'proxy' ? '•••' : raw}" não é um valor válido e foi ignorado`); continue; }
    fromEnv.add(key);
    CONFIG[key] = valor;
  }
}

function load() {
  avisos.length = 0;
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      // Editores no Windows gravam BOM, e o JSON.parse não aceita
      const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8').replace(/^\uFEFF/, '')) || {};
      // Antes havia só o editor, ligado ou não, na frente do painel
      if (raw.panicoTelas === undefined && raw.panicoCodigo === false) raw.panicoTelas = ['painel'];
      for (const key of USER_KEYS) {
        if (raw[key] === undefined || raw[key] === null) continue;
        const valor = normalizar(key, raw[key]);
        if (valor === undefined) avisos.push(`settings.json: "${key}" tem um valor inválido e foi ignorado`);
        else CONFIG[key] = valor;
      }
    }
  } catch (e) {
    // Segue com os padrões, mas guarda uma cópia: o próximo ajuste feito no
    // painel regrava o arquivo, e uma vírgula fora do lugar custaria tudo.
    const copia = SETTINGS_FILE + '.corrompido';
    try { fs.copyFileSync(SETTINGS_FILE, copia); } catch (e2) { /* sem permissão */ }
    avisos.push(`settings.json ilegível (${e.message}). Usando os padrões; cópia em ${path.basename(copia)}`);
  }

  applyEnv();

  // Caminhos relativos (do settings.json ou do env) valem a partir da raiz do projeto
  for (const key of ['outputDir', 'userDataDir', 'tempDir']) {
    if (CONFIG[key] && !path.isAbsolute(CONFIG[key])) CONFIG[key] = path.resolve(DATA_DIR, CONFIG[key]);
  }
  return CONFIG;
}

function save(partial) {
  const mudadas = Object.keys(partial || {});
  Object.assign(CONFIG, partial || {});

  // Mexer numa chave pelo painel tira ela do domínio do ambiente
  for (const key of mudadas) fromEnv.delete(key);

  try {
    // Preserva o que já estava no arquivo: um valor herdado do ambiente não
    // pode apagar o que o usuário tinha configurado.
    let existente = {};
    try {
      if (fs.existsSync(SETTINGS_FILE)) existente = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8').replace(/^\uFEFF/, '')) || {};
    } catch (e) { existente = {}; }

    const out = {};
    for (const key of USER_KEYS) {
      if (fromEnv.has(key)) {
        // Valor atual veio do ambiente: mantém no arquivo o que já havia lá
        if (existente[key] !== undefined) out[key] = existente[key];
        continue;
      }
      if (JSON.stringify(CONFIG[key]) !== JSON.stringify(DEFAULTS[key])) out[key] = CONFIG[key];
    }

    if (Object.keys(out).length === 0) {
      // Nada difere do padrão — não deixa um arquivo vazio para trás
      if (fs.existsSync(SETTINGS_FILE)) fs.unlinkSync(SETTINGS_FILE);
    } else {
      // Escrita atômica: um crash no meio não deixa o arquivo pela metade
      const tmp = SETTINGS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf-8');
      fs.renameSync(tmp, SETTINGS_FILE);
    }
  } catch (e) {
    // Sem permissão de escrita — mantém apenas em memória
  }
  return CONFIG;
}

function ensureDirs() {
  for (const dir of [CONFIG.outputDir, CONFIG.tempDir]) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch (e) { /* será reportado no primeiro write */ }
  }
}

/** Remove restos de downloads interrompidos com mais de 24h. */
function cleanTemp(maxAgeMs = 24 * 60 * 60 * 1000) {
  try {
    if (!fs.existsSync(CONFIG.tempDir)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(CONFIG.tempDir)) {
      const p = path.join(CONFIG.tempDir, name);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > maxAgeMs) {
          fs.rmSync(p, { recursive: true, force: true });
        }
      } catch (e) { /* em uso */ }
    }
  } catch (e) { /* ok */ }
}

/**
 * O que pode ser refeito (caches, a tela de pânico) fica no disco do sistema, em geral um SSD.
 * O projeto pode estar num HD, e é lá que o navegador e o programa disputavam cada leitura.
 */
const RAPIDA = process.env.ASTALA_DATA_DIR || !process.env.LOCALAPPDATA ? DATA_DIR : path.join(process.env.LOCALAPPDATA, 'GrabAnything');

module.exports = {
  RAPIDA, TELAS, normalizar, CONFIG, DEFAULTS, LIMITES, load, save, ensureDirs, cleanTemp, ROOT, DATA_DIR, SETTINGS_FILE, fromEnv, avisos,
};
