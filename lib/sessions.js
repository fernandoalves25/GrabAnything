'use strict';

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./config');
const { debug, logError } = require('./logger');

const DIR = path.join(DATA_DIR, 'sessions');
const FILE = path.join(DIR, 'sessions.json');

// Digitais de sessões que a consolidação absorveu. Sem esta lista, reimportar o
// mesmo backup ressuscitaria tudo que já foi consolidado — e a limpeza teria de
// ser refeita a cada importação. Fica num arquivo à parte para não mudar o
// formato do sessions.json.
const ABSORVIDAS_FILE = path.join(DIR, 'absorvidas.json');
const MAX_ABSORVIDAS = 2000;

// Tetos para o arquivo não crescer sem limite
const MAX_SESSOES = 200;
const MAX_AUTOMATICAS = 10;
const MAX_ABAS_POR_SESSAO = 500;

/** Páginas internas do navegador não valem a pena guardar. */
function marcaDe(janela) {
  return janela && janela.anonima ? { anonima: true } : {};
}

function abaUtil(url) {
  if (!url || typeof url !== 'string') return false;
  return /^https?:\/\//i.test(url);
}

function lerArquivo() {
  try {
    if (!fs.existsSync(FILE)) return [];
    const dados = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
    return Array.isArray(dados) ? dados : [];
  } catch (e) {
    // Arquivo corrompido não pode derrubar o programa — guarda os restos e recomeça.
    // Com data no nome: um segundo problema não apaga a cópia do primeiro.
    try {
      const backup = `${FILE}.${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.corrompido`;
      fs.renameSync(FILE, backup);
      logError('sessions', new Error(`sessions.json ilegível, movido para ${path.basename(backup)}`));
    } catch (e2) { /* ok */ }
    return [];
  }
}

/**
 * Escrita atômica, e com a certeza de ter chegado ao disco: sem o fsync, uma queda de
 * luz logo depois pode deixar o arquivo com o nome certo e vazio.
 */
function gravarSeguro(arquivo, texto) {
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
  const tmp = arquivo + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, texto); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, arquivo);
}

// As guias abertas agora. Só existe enquanto o navegador está aberto: achá-lo ao
// iniciar quer dizer que o computador ou o programa caiu sem salvar a sessão.
const RETRATO_FILE = path.join(DIR, 'abertas.json');
let ultimoRetrato = '';

function gravarRetrato(janelas) {
  if (!janelas.length) { apagarRetrato(); return; }
  const texto = JSON.stringify(janelas);
  if (texto === ultimoRetrato) return;
  try {
    gravarSeguro(RETRATO_FILE, texto);
    ultimoRetrato = texto;
  } catch (e) {
    debug(`retrato das abas não gravado: ${e.message}`);
  }
}

function apagarRetrato() {
  ultimoRetrato = '';
  try { fs.unlinkSync(RETRATO_FILE); } catch (e) { /* já não existe */ }
}

/** Transforma em sessão as guias de uma execução que caiu. Devolve a sessão, ou null. */
function recuperarRetrato() {
  let janelas, quando;
  try {
    quando = fs.statSync(RETRATO_FILE).mtime;
    janelas = JSON.parse(fs.readFileSync(RETRATO_FILE, 'utf-8'));
  } catch (e) {
    apagarRetrato();
    return null;
  }
  const r = Array.isArray(janelas) ? save(janelas, { auto: true, name: `Recuperada — ${quando.toLocaleString('pt-BR')}` }) : { ok: false };
  if (r.ok || !Array.isArray(janelas)) apagarRetrato();
  return r.ok ? r.sessao : null;
}

function gravarArquivo(sessoes) {
  try {
    gravarSeguro(FILE, JSON.stringify(sessoes, null, 2));
    return true;
  } catch (e) {
    logError('sessions', e);
    return false;
  }
}

function lerAbsorvidas() {
  try {
    if (!fs.existsSync(ABSORVIDAS_FILE)) return new Set();
    const dados = JSON.parse(fs.readFileSync(ABSORVIDAS_FILE, 'utf-8'));
    return new Set(Array.isArray(dados) ? dados : []);
  } catch (e) {
    return new Set();
  }
}

function gravarAbsorvidas(conjunto) {
  try {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    const lista = [...conjunto].slice(-MAX_ABSORVIDAS);
    fs.writeFileSync(ABSORVIDAS_FILE, JSON.stringify(lista), 'utf-8');
  } catch (e) {
    logError('sessions', e);
  }
}

/** Esquece as absorções — o que foi consolidado volta a poder ser importado. */
function clearAbsorvidas() {
  try { fs.unlinkSync(ABSORVIDAS_FILE); } catch (e) { /* já não existe */ }
  return true;
}

function novoId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** Nome padrão a partir do que há nas abas. */
function nomeAutomatico(janelas) {
  const abas = janelas.flatMap(j => j.tabs);
  if (!abas.length) return 'Sessão vazia';

  const hosts = new Map();
  for (const aba of abas) {
    try {
      const h = new URL(aba.url).hostname.replace(/^www\./, '');
      hosts.set(h, (hosts.get(h) || 0) + 1);
    } catch (e) { /* url estranha */ }
  }

  const principais = [...hosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0]);
  if (!principais.length) return `${abas.length} abas`;
  const extra = hosts.size > 2 ? ` +${hosts.size - 2}` : '';
  return `${principais.join(', ')}${extra}`;
}

/** Lista as sessões salvas, da mais recente para a mais antiga. */
function list() {
  return lerArquivo()
    .slice()
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

function get(id) {
  return lerArquivo().find(s => s.id === id) || null;
}

/**
 * Salva um conjunto de janelas/abas.
 * @param {Array} janelas  [{ tabs: [{ url, title, mediaCount }] }]
 */
function save(janelas, options = {}) {
  const limpas = (janelas || [])
    .map(j => ({ ...marcaDe(j), tabs: (j.tabs || []).filter(t => abaUtil(t.url)).slice(0, MAX_ABAS_POR_SESSAO) }))
    .filter(j => j.tabs.length);

  if (!limpas.length) return { ok: false, erro: 'Nenhuma aba com endereço válido para salvar' };

  const abas = limpas.flatMap(j => j.tabs);
  const sessao = {
    id: novoId(),
    name: options.name || nomeAutomatico(limpas),
    auto: Boolean(options.auto),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    tabCount: abas.length,
    mediaCount: abas.reduce((acc, t) => acc + (t.mediaCount || 0), 0),
    windows: limpas,
  };

  const sessoes = lerArquivo();

  // Fechar e abrir com as mesmas abas não pode gastar as vagas de automáticas:
  // dez cópias iguais expulsariam as que têm algo diferente.
  if (sessao.auto) {
    const ultima = sessoes.find(s => s.auto);
    if (ultima && fingerprint(ultima) === fingerprint(sessao)) {
      Object.assign(ultima, { name: sessao.name, updatedAt: sessao.updatedAt, windows: sessao.windows, mediaCount: sessao.mediaCount });
      if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar o arquivo de sessões' };
      return { ok: true, sessao: ultima, repetida: true };
    }
  }

  sessoes.unshift(sessao);

  // Poda: automáticas são descartáveis, as salvas à mão têm prioridade
  const automaticas = sessoes.filter(s => s.auto);
  if (automaticas.length > MAX_AUTOMATICAS) {
    const excedente = new Set(automaticas.slice(MAX_AUTOMATICAS).map(s => s.id));
    for (let i = sessoes.length - 1; i >= 0; i--) if (excedente.has(sessoes[i].id)) sessoes.splice(i, 1);
  }
  if (sessoes.length > MAX_SESSOES) sessoes.length = MAX_SESSOES;

  if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar o arquivo de sessões' };
  debug(`sessão salva: ${sessao.name} (${sessao.tabCount} abas)`);
  return { ok: true, sessao };
}

function rename(id, nome) {
  const sessoes = lerArquivo();
  const s = sessoes.find(x => x.id === id);
  if (!s) return { ok: false, erro: 'Sessão não encontrada' };

  const limpo = String(nome || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!limpo) return { ok: false, erro: 'O nome não pode ficar vazio' };

  s.name = limpo;
  s.auto = false;          // renomear na mão promove a sessão: não é mais descartável
  s.updatedAt = Date.now();
  if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar' };
  return { ok: true, sessao: s };
}

/** Troca as abas de uma sessão salva pelas que forem passadas. */
function replaceTabs(id, janelas) {
  const sessoes = lerArquivo();
  const s = sessoes.find(x => x.id === id);
  if (!s) return { ok: false, erro: 'Sessão não encontrada' };

  const limpas = (janelas || [])
    .map(j => ({ ...marcaDe(j), tabs: (j.tabs || []).filter(t => abaUtil(t.url)).slice(0, MAX_ABAS_POR_SESSAO) }))
    .filter(j => j.tabs.length);
  if (!limpas.length) return { ok: false, erro: 'Nenhuma aba com endereço válido' };

  const antes = s.tabCount;
  const abas = limpas.flatMap(j => j.tabs);
  s.windows = limpas;
  s.tabCount = abas.length;
  s.mediaCount = abas.reduce((acc, t) => acc + (t.mediaCount || 0), 0);
  s.updatedAt = Date.now();
  s.auto = false;              // atualizar à mão promove a sessão

  if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar' };
  return { ok: true, sessao: s, antes };
}

/** Tira uma aba de uma sessão salva. */
function removeTab(id, url) {
  const sessoes = lerArquivo();
  const s = sessoes.find(x => x.id === id);
  if (!s) return { ok: false, erro: 'Sessão não encontrada' };

  const alvo = normalizarUrl(url);
  let removeu = 0;
  s.windows = (s.windows || [])
    .map(j => ({
      ...marcaDe(j),
      tabs: (j.tabs || []).filter(t => {
        const bate = normalizarUrl(t.url) === alvo;
        if (bate) removeu += 1;
        return !bate;
      }),
    }))
    .filter(j => j.tabs.length);

  if (!removeu) return { ok: false, erro: 'Aba não encontrada na sessão' };

  // Sessão sem aba nenhuma não tem por que continuar existindo
  if (!s.windows.length) {
    const i = sessoes.findIndex(x => x.id === id);
    sessoes.splice(i, 1);
    if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar' };
    return { ok: true, sessao: { ...s, tabCount: 0 }, esvaziou: true };
  }

  s.tabCount = s.windows.flatMap(j => j.tabs).length;
  s.updatedAt = Date.now();
  if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar' };
  return { ok: true, sessao: s };
}

function remove(id) {
  const sessoes = lerArquivo();
  const i = sessoes.findIndex(s => s.id === id);
  if (i === -1) return { ok: false, erro: 'Sessão não encontrada' };
  const [removida] = sessoes.splice(i, 1);
  if (!gravarArquivo(sessoes)) return { ok: false, erro: 'Não foi possível gravar' };
  return { ok: true, sessao: removida };
}

/** Remove abas repetidas dentro de uma sessão, preservando a ordem. */
function dedupe(janelas) {
  const vistas = new Set();
  return janelas.map(j => ({
    ...marcaDe(j),
    tabs: j.tabs.filter(t => {
      // A mesma página numa guia anônima é outra visita, e não uma repetição
      const chave = (j.anonima ? 'anonima ' : '') + t.url;
      if (vistas.has(chave)) return false;
      vistas.add(chave);
      return true;
    }),
  })).filter(j => j.tabs.length);
}

// =============================================
// IMPORTAÇÃO DE BACKUPS
// =============================================

const crypto = require('crypto');

/** URL normalizada para comparação: sem fragmento e sem barra final. */
function normalizarUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    let s = u.href;
    if (s.endsWith('/') && u.pathname === '/') s = s.slice(0, -1);
    return s;
  } catch (e) {
    return String(url || '').trim();
  }
}

/** Conjunto de URLs de uma sessão — é o que define a identidade dela. */
function urlsDe(sessao) {
  const out = new Set();
  for (const j of sessao.windows || []) {
    for (const t of j.tabs || []) {
      const u = normalizarUrl(t.url);
      if (u) out.add(u);
    }
  }
  return out;
}

/** Impressão digital estável: mesmas abas, mesma digital, independente da ordem. */
function fingerprint(sessao) {
  const urls = [...urlsDe(sessao)].sort();
  if (!urls.length) return null;
  return crypto.createHash('sha1').update(urls.join('\n')).digest('hex').slice(0, 20);
}

/** Converte uma data em qualquer formato plausível para epoch ms. */
function paraEpoch(valor) {
  if (typeof valor === 'number' && isFinite(valor)) {
    // Segundos ou milissegundos? Antes de 2001 em ms é quase certeza segundos.
    return valor < 1e11 ? Math.round(valor * 1000) : Math.round(valor);
  }
  if (typeof valor === 'string') {
    const n = Date.parse(valor);
    if (!isNaN(n)) return n;
  }
  return 0;
}

function primeiro(obj, chaves) {
  for (const k of chaves) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

/** Uma aba, em qualquer das grafias que os formatos usam. */
function lerAba(bruto) {
  if (typeof bruto === 'string') {
    return abaUtil(bruto) ? { url: bruto, title: bruto } : null;
  }
  if (!bruto || typeof bruto !== 'object') return null;
  const url = primeiro(bruto, ['url', 'href', 'u', 'link', 'address']);
  if (!abaUtil(url)) return null;
  const title = primeiro(bruto, ['title', 'name', 't', 'text']) || url;
  return { url: String(url), title: String(title).slice(0, 300) };
}

/**
 * Extrai sessões de qualquer JSON onde exista algo com `windows[].tabs[]` ou
 * `tabs[]`. Cobre Session Buddy 3 (`sessions`), Session Buddy 4 (`collections`,
 * `format: "nxs.json.v2"`) e o formato deste app. Procura-se a estrutura, não
 * o rótulo — formato desconhecido não é motivo para recusar o arquivo.
 */
function parseJsonTree(raiz) {
  const encontradas = [];
  const visitados = new Set();

  const tentarSessao = obj => {
    if (!obj || typeof obj !== 'object') return false;

    // Janelas explícitas
    let janelas = null;
    const w = primeiro(obj, ['windows', 'folders', 'wins', 'groups']);
    if (Array.isArray(w)) {
      janelas = w
        .map(j => {
          const tabs = Array.isArray(j) ? j : primeiro(j, ['tabs', 'links', 'items', 'urls']);
          if (!Array.isArray(tabs)) return null;
          return { tabs: tabs.map(lerAba).filter(Boolean) };
        })
        .filter(j => j && j.tabs.length);
    }

    // Sessão de janela única
    if (!janelas || !janelas.length) {
      const t = primeiro(obj, ['tabs', 'links', 'items', 'urls']);
      if (Array.isArray(t)) {
        const tabs = t.map(lerAba).filter(Boolean);
        if (tabs.length) janelas = [{ tabs }];
      }
    }

    if (!janelas || !janelas.length) return false;

    const nome = primeiro(obj, ['name', 'title', 'label']);
    const quando = paraEpoch(primeiro(obj, ['modified', 'updated', 'updatedAt', 'created', 'createdAt', 'date', 'savedAt', 'time']));

    encontradas.push({
      name: nome ? String(nome).slice(0, 80) : nomeAutomatico(janelas),
      createdAt: quando || Date.now(),
      windows: janelas,
    });
    return true;
  };

  const andar = (no, profundidade) => {
    if (!no || typeof no !== 'object' || profundidade > 8) return;
    if (visitados.has(no)) return;
    visitados.add(no);

    if (Array.isArray(no)) {
      for (const item of no) andar(item, profundidade + 1);
      return;
    }

    // Se este nó é uma sessão, não desce mais: as abas não são sessões
    if (tentarSessao(no)) return;

    for (const chave of Object.keys(no)) andar(no[chave], profundidade + 1);
  };

  andar(raiz, 0);
  return encontradas;
}

/**
 * Leitor dedicado ao backup do Session Buddy (`format: "nxs.json.v2"`).
 *
 * O walker genérico daria conta das abas, mas erraria o agrupamento: no v4 a
 * sessão é `collections[]`, a janela é `folders[]` e a aba é `links[]`. Sem
 * saber disso, cada pasta viraria uma sessão separada.
 *
 * `history[]` fica de fora por padrão. São instantâneos automáticos — num
 * backup real são centenas deles, com dezenas de milhares de abas, e importá-los
 * junto afogaria as sessões que a pessoa salvou de propósito.
 */
function parseSessionBuddy(raiz, opcoes = {}) {
  const sessoes = [];

  const montarJanelas = (lista, chaveAbas) => (lista || [])
    .map(j => ({ tabs: (j[chaveAbas] || j.tabs || j.links || []).map(lerAba).filter(Boolean) }))
    .filter(j => j.tabs.length);

  for (const c of raiz.collections || []) {
    const janelas = montarJanelas(c.folders, 'links');
    if (!janelas.length) continue;
    sessoes.push({
      name: String(c.title || '').trim().slice(0, 80) || nomeAutomatico(janelas),
      createdAt: paraEpoch(c.updated || c.touched || c.created) || Date.now(),
      windows: janelas,
    });
  }

  // Compatibilidade com backups do Session Buddy 3
  for (const c of raiz.sessions || []) {
    const janelas = montarJanelas(c.windows, 'tabs');
    if (!janelas.length) continue;
    sessoes.push({
      name: String(c.name || c.title || '').trim().slice(0, 80) || nomeAutomatico(janelas),
      createdAt: paraEpoch(c.modified || c.created) || Date.now(),
      windows: janelas,
    });
  }

  const historico = raiz.history || [];
  if (opcoes.incluirHistorico) {
    for (const h of historico) {
      const janelas = montarJanelas(h.windows, 'tabs');
      if (!janelas.length) continue;
      const quando = paraEpoch(h.created || h.instant) || Date.now();
      const rotulo = h.type === 'browser-closed' ? 'Ao fechar o navegador' : 'Instantâneo';
      sessoes.push({
        name: `${rotulo} — ${new Date(quando).toLocaleString('pt-BR')}`,
        createdAt: quando,
        windows: janelas,
      });
    }
  }

  return { sessoes, historicoDisponivel: historico.length };
}

// ---------------------------------------------
// Formatos que não são JSON
// ---------------------------------------------

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/i;

// Link no estilo Markdown: [Título](https://url)
const MD_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/;

/** Agrupa linhas em sessões: linha em branco separa, linha sem URL vira nome. */
function agruparLinhas(linhas) {
  const sessoes = [];
  let nome = null;
  let tabs = [];

  const fechar = () => {
    if (!tabs.length) return;   // grupo vazio: o nome ainda vale para o próximo bloco
    sessoes.push({ name: nome || nomeAutomatico([{ tabs }]), createdAt: Date.now(), windows: [{ tabs }] });
    nome = null;
    tabs = [];
  };

  for (const bruta of linhas) {
    const linha = bruta.replace(/\s+$/, '');
    if (!linha.trim()) { fechar(); continue; }

    // Markdown vem primeiro: o título está entre colchetes, não antes da URL
    const md = linha.match(MD_LINK_RE);
    if (md) {
      const aba = lerAba({ url: md[2], title: md[1].trim() || md[2] });
      if (aba) tabs.push(aba);
      continue;
    }

    const m = linha.match(URL_RE);
    if (!m) {
      // Texto sem URL: é título de grupo enquanto não começamos a listar abas.
      // Um cabeçalho seguido de linha em branco continua valendo.
      if (!tabs.length) nome = linha.trim().replace(/^#+\s*/, '').replace(/[*_`]/g, '').slice(0, 80);
      continue;
    }

    const url = m[0].replace(/[.,;:]+$/, '');
    const titulo = linha.slice(0, m.index).replace(/^[-*\d.\s|\t]+/, '').replace(/[|\t-]+$/, '').trim();
    const aba = lerAba({ url, title: titulo || url });
    if (aba) tabs.push(aba);
  }
  fechar();
  return sessoes;
}

/** HTML: cobre o export do Session Buddy e o de favoritos do Chrome/Firefox. */
function parseHtml(texto) {
  const sessoes = [];
  let nome = null;
  let tabs = [];

  const fechar = () => {
    if (tabs.length) sessoes.push({ name: nome || nomeAutomatico([{ tabs }]), createdAt: Date.now(), windows: [{ tabs }] });
    tabs = [];
  };

  // Cabeçalhos e âncoras na ordem em que aparecem no documento
  const re = /<(h[1-6])[^>]*>([\s\S]*?)<\/\1>|<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const limpar = t => String(t).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').trim();

  let m;
  while ((m = re.exec(texto)) !== null) {
    if (m[1]) {                       // cabeçalho: começa um grupo novo
      fechar();
      nome = limpar(m[2]).slice(0, 80) || null;
      continue;
    }
    const aba = lerAba({ url: m[3], title: limpar(m[4]) });
    if (aba) tabs.push(aba);
  }
  fechar();
  return sessoes;
}

/** CSV/TSV: acha a coluna de URL pelo cabeçalho ou pelo conteúdo. */
function parseCsv(texto) {
  const linhas = texto.split(/\r?\n/).filter(l => l.trim());
  if (!linhas.length) return [];

  const sep = (linhas[0].match(/\t/g) || []).length > (linhas[0].match(/,/g) || []).length ? '\t' : ',';

  // Split ingênuo por separador quebra em `"Um, com vírgula"`. Precisa respeitar
  // aspas, e `""` dentro de aspas é uma aspa literal.
  const celulas = linha => {
    const out = [];
    let atual = '';
    let dentroAspas = false;
    for (let i = 0; i < linha.length; i++) {
      const c = linha[i];
      if (dentroAspas) {
        if (c === '"') {
          if (linha[i + 1] === '"') { atual += '"'; i += 1; }
          else dentroAspas = false;
        } else atual += c;
      } else if (c === '"') {
        dentroAspas = true;
      } else if (c === sep) {
        out.push(atual); atual = '';
      } else {
        atual += c;
      }
    }
    out.push(atual);
    return out.map(c => c.trim());
  };

  const cab = celulas(linhas[0]).map(c => c.toLowerCase());
  let colUrl = cab.findIndex(c => /^(url|link|address|href)$/.test(c));
  let colTitulo = cab.findIndex(c => /^(title|name|t[ií]tulo|nome)$/.test(c));
  let inicio = 1;

  if (colUrl === -1) {
    // Sem cabeçalho reconhecível: usa a primeira coluna que contenha uma URL
    const amostra = celulas(linhas[0]);
    colUrl = amostra.findIndex(c => URL_RE.test(c));
    if (colUrl === -1) return [];
    colTitulo = colUrl === 0 ? 1 : 0;
    inicio = 0;
  }

  const tabs = [];
  for (let i = inicio; i < linhas.length; i++) {
    const c = celulas(linhas[i]);
    const aba = lerAba({ url: c[colUrl], title: colTitulo >= 0 ? c[colTitulo] : '' });
    if (aba) tabs.push(aba);
  }
  return tabs.length ? [{ name: nomeAutomatico([{ tabs }]), createdAt: Date.now(), windows: [{ tabs }] }] : [];
}

/**
 * Ponto de entrada da leitura de backups.
 * Reconhece o formato pelo conteúdo, não pela extensão do arquivo.
 */
function parseBackup(texto, opcoes = {}) {
  const t = String(texto || '').trim();
  if (!t) return { sessoes: [], erro: 'Arquivo vazio' };

  // --- JSON ---
  if (t[0] === '{' || t[0] === '[') {
    let raiz = null;
    try {
      raiz = JSON.parse(t);
    } catch (e) {
      // Pode ser NDJSON: um objeto JSON por linha
      const objetos = [];
      for (const linha of t.split(/\r?\n/)) {
        const l = linha.trim();
        if (!l || (l[0] !== '{' && l[0] !== '[')) continue;
        try { objetos.push(JSON.parse(l)); } catch (e2) { /* linha solta */ }
      }
      if (!objetos.length) return { sessoes: [], erro: 'Arquivo não é um JSON válido' };
      raiz = objetos;
    }

    const ehSessionBuddy = raiz && !Array.isArray(raiz) &&
      (String(raiz.format || '').startsWith('nxs') || Array.isArray(raiz.collections) || Array.isArray(raiz.sessions));

    if (ehSessionBuddy) {
      const r = parseSessionBuddy(raiz, opcoes);
      if (r.sessoes.length) return { sessoes: r.sessoes, erro: null, historicoDisponivel: r.historicoDisponivel };
      // Sem coleções aproveitáveis: ainda vale tentar o walker genérico
    }

    const achadas = parseJsonTree(raiz);
    if (achadas.length) return { sessoes: achadas, erro: null };
    return { sessoes: [], erro: 'Nenhuma sessão com abas foi encontrada neste arquivo' };
  }

  // --- HTML ---
  if (/<a\s[^>]*href\s*=/i.test(t)) {
    const achadas = parseHtml(t);
    if (achadas.length) return { sessoes: achadas, erro: null };
  }

  // --- CSV / TSV ---
  const primeiraLinha = t.split(/\r?\n/)[0] || '';
  if (/[,\t]/.test(primeiraLinha) && (/\b(url|link|href)\b/i.test(primeiraLinha) || URL_RE.test(primeiraLinha))) {
    const achadas = parseCsv(t);
    if (achadas.length) return { sessoes: achadas, erro: null };
  }

  // --- Markdown e texto puro caem na mesma leitura por linhas ---
  const achadas = agruparLinhas(t.split(/\r?\n/));
  if (achadas.length) return { sessoes: achadas, erro: null };

  return { sessoes: [], erro: 'Nenhum endereço http(s) foi encontrado neste arquivo' };
}

/**
 * Importa vários backups de uma vez, somando ao que já existe.
 * Nada é sobrescrito: sessões já conhecidas (mesmo conjunto de abas) são
 * ignoradas, então pode-se importar o mesmo arquivo duas vezes sem estragar nada.
 */
function importFiles(caminhos, opcoes = {}) {
  const sessoes = lerArquivo();
  const conhecidas = new Map();
  for (const s of sessoes) {
    const fp = fingerprint(s);
    if (fp) conhecidas.set(fp, s);
  }

  const absorvidas = lerAbsorvidas();

  const resultado = {
    importadas: 0,
    duplicadas: 0,
    absorvidas: 0,
    abas: 0,
    arquivos: 0,
    historicoIgnorado: 0,
    erros: [],
  };

  for (const caminho of caminhos || []) {
    let texto;
    try {
      texto = fs.readFileSync(caminho, 'utf-8');
    } catch (e) {
      resultado.erros.push(`${path.basename(caminho)}: não foi possível ler`);
      continue;
    }

    const { sessoes: achadas, erro, historicoDisponivel } = parseBackup(texto, opcoes);
    if (erro) {
      resultado.erros.push(`${path.basename(caminho)}: ${erro}`);
      continue;
    }
    resultado.arquivos += 1;
    if (historicoDisponivel && !opcoes.incluirHistorico) resultado.historicoIgnorado += historicoDisponivel;

    for (const bruta of achadas) {
      const janelas = dedupe(bruta.windows)
        .map(j => ({ tabs: j.tabs.slice(0, MAX_ABAS_POR_SESSAO) }))
        .filter(j => j.tabs.length);
      if (!janelas.length) continue;

      const candidata = { windows: janelas };
      const fp = fingerprint(candidata);
      if (!fp) continue;

      if (conhecidas.has(fp)) { resultado.duplicadas += 1; continue; }
      // Já foi consolidada uma vez: não volta pela porta dos fundos
      if (absorvidas.has(fp)) { resultado.absorvidas += 1; continue; }

      const abas = janelas.flatMap(j => j.tabs);
      const nova = {
        id: novoId(),
        name: bruta.name,
        auto: false,
        importada: true,
        origem: path.basename(caminho),
        createdAt: bruta.createdAt || Date.now(),
        updatedAt: bruta.createdAt || Date.now(),
        tabCount: abas.length,
        mediaCount: 0,
        windows: janelas,
      };

      sessoes.push(nova);
      conhecidas.set(fp, nova);
      resultado.importadas += 1;
      resultado.abas += abas.length;
    }
  }

  if (resultado.importadas && !gravarArquivo(sessoes)) {
    return { ...resultado, importadas: 0, erros: [...resultado.erros, 'Não foi possível gravar o arquivo de sessões'] };
  }

  debug(`import: ${resultado.importadas} novas, ${resultado.duplicadas} duplicadas, ${resultado.arquivos} arquivo(s)`);
  return resultado;
}

/**
 * Junta sessões redundantes: quando as abas de uma estão todas contidas em
 * outra, a menor é descartada. É o caso típico de vários backups do mesmo
 * conjunto de abas feitos em dias diferentes.
 */
function consolidate() {
  const sessoes = lerArquivo();
  if (sessoes.length < 2) return { removidas: 0, restantes: sessoes.length };

  const comUrls = sessoes.map(s => ({ s, urls: urlsDe(s) }));
  // Maiores primeiro: um conjunto só pode absorver quem for menor ou igual
  comUrls.sort((a, b) => b.urls.size - a.urls.size);

  const mantidas = [];
  const descartadas = new Set();
  const novasAbsorvidas = lerAbsorvidas();

  for (const atual of comUrls) {
    if (!atual.urls.size) { mantidas.push(atual); continue; }

    const contida = mantidas.find(m => {
      if (m.urls.size < atual.urls.size) return false;
      for (const u of atual.urls) if (!m.urls.has(u)) return false;
      return true;
    });

    if (contida) {
      descartadas.add(atual.s.id);
      const fp = fingerprint(atual.s);
      if (fp) novasAbsorvidas.add(fp);
      // O nome escolhido à mão vale mais que o automático
      if (contida.s.auto && !atual.s.auto && atual.s.name) {
        contida.s.name = atual.s.name;
        contida.s.auto = false;
      }
      // A sessão que sobra herda a data mais recente das duas
      contida.s.updatedAt = Math.max(contida.s.updatedAt || 0, atual.s.updatedAt || 0);
    } else {
      mantidas.push(atual);
    }
  }

  if (!descartadas.size) return { removidas: 0, restantes: sessoes.length };

  const finais = sessoes.filter(s => !descartadas.has(s.id));
  if (!gravarArquivo(finais)) return { removidas: 0, restantes: sessoes.length, erro: 'Não foi possível gravar' };
  gravarAbsorvidas(novasAbsorvidas);

  debug(`consolidação: ${descartadas.size} sessões redundantes removidas`);
  return { removidas: descartadas.size, restantes: finais.length };
}

module.exports = {
  list, get, save, rename, remove, replaceTabs, removeTab, dedupe, nomeAutomatico, abaUtil,
  parseBackup, parseSessionBuddy, parseJsonTree, importFiles, consolidate, clearAbsorvidas,
  fingerprint, normalizarUrl, urlsDe,
  gravarRetrato, apagarRetrato, recuperarRetrato,
  FILE, DIR, ABSORVIDAS_FILE, MAX_ABAS_POR_SESSAO,
};
