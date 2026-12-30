'use strict';

/**
 * Painel injetado na página.
 *
 * Duas restrições moldam este arquivo:
 *
 *  1. Ele roda DENTRO de páginas de terceiros. O CSS do site pode ter regras
 *     agressivas (`button { font-size: 2em !important }`, `* { box-sizing: ... }`)
 *     que destruiriam o layout. Por isso tudo vive num Shadow DOM: nada entra,
 *     nada vaza.
 *  2. Ele é serializado e avaliado num mundo isolado da página (ver mundo.js),
 *     então cada função exportada precisa ser autossuficiente — sem fechar sobre
 *     nada do escopo do módulo.
 *
 * A comunicação com o Node é por `window[QUEUE]`, uma fila de ações drenada por
 * polling. Esse `window` é o do mundo isolado: o site não enxerga a fila.
 */

const QUEUE = '_pdl';
const HOST_ID = 'vdl-host';

// =============================================
// ÍCONES
// =============================================

// Traçados do Lucide (MIT), 24x24, stroke 2, linecap/linejoin round.
//
// São dados, não HTML: sites com `require-trusted-types-for 'script'` na CSP
// rejeitam qualquer atribuição a innerHTML, e o painel inteiro deixava de
// existir nesses sites. Aqui os ícones são montados com createElementNS.
const ICONS = {
  download: [["path",{"d":"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"}],["path",{"d":"m7 10 5 5 5-5"}],["path",{"d":"M12 15V3"}]],
  close: [["path",{"d":"M18 6 6 18"}],["path",{"d":"m6 6 12 12"}]],
  check: [["path",{"d":"M20 6 9 17l-5-5"}]],
  alert: [["circle",{"cx":"12","cy":"12","r":"10"}],["path",{"d":"M12 8v4"}],["path",{"d":"M12 16h.01"}]],
  spinner: [["path",{"d":"M21 12a9 9 0 1 1-6.219-8.56"}]],
  clock: [["circle",{"cx":"12","cy":"12","r":"10"}],["path",{"d":"M12 6v6l4 2"}]],
  retry: [["path",{"d":"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"}],["path",{"d":"M3 3v5h5"}]],
  film: [["rect",{"width":"18","height":"18","x":"3","y":"3","rx":"2"}],["path",{"d":"M7 3v18M17 3v18M3 7.5h4M17 7.5h4M3 12h18M3 16.5h4M17 16.5h4"}]],
  stream: [["path",{"d":"M2 20h.01"}],["path",{"d":"M7 20v-4"}],["path",{"d":"M12 20v-8"}],["path",{"d":"M17 20V8"}],["path",{"d":"M22 4v16"}]],
  music: [["path",{"d":"M9 18V5l12-2v13"}],["circle",{"cx":"6","cy":"18","r":"3"}],["circle",{"cx":"18","cy":"16","r":"3"}]],
  captions: [["rect",{"width":"18","height":"14","x":"3","y":"5","rx":"2"}],["path",{"d":"M7 15h4M15 15h2M7 11h2M13 11h4"}]],
  video: [["path",{"d":"m22 8-6 4 6 4V8Z"}],["rect",{"width":"14","height":"12","x":"2","y":"6","rx":"2"}]],
  plus: [["path",{"d":"M5 12h14M12 5v14"}]],
  inbox: [["path",{"d":"M22 12h-6l-2 3h-4l-2-3H2"}],["path",{"d":"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"}]],
  settings: [["path",{"d":"M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"}],["circle",{"cx":"12","cy":"12","r":"3"}]],
  folder: [["path",{"d":"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"}]],
  back: [["path",{"d":"m12 19-7-7 7-7"}],["path",{"d":"M19 12H5"}]],
  external: [["path",{"d":"M15 3h6v6"}],["path",{"d":"M10 14 21 3"}],["path",{"d":"M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"}]],
  layers: [["path",{"d":"m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"}],["path",{"d":"m6.08 10.37-3.48 1.6a1 1 0 0 0 0 1.81l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9a1 1 0 0 0 0-1.83l-3.5-1.59"}],["path",{"d":"m6.08 15.87-3.48 1.6a1 1 0 0 0 0 1.81l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9a1 1 0 0 0 0-1.83l-3.5-1.59"}]],
  trash: [["path",{"d":"M3 6h18"}],["path",{"d":"M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"}],["path",{"d":"M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"}],["path",{"d":"M10 11v6"}],["path",{"d":"M14 11v6"}]],
  save: [["path",{"d":"M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"}],["path",{"d":"M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"}],["path",{"d":"M7 3v4a1 1 0 0 0 1 1h7"}]],
  restore: [["path",{"d":"M9 14 4 9l5-5"}],["path",{"d":"M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"}]],
  importar: [["path",{"d":"M12 3v12"}],["path",{"d":"m8 11 4 4 4-4"}],["path",{"d":"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"}]],
  merge: [["path",{"d":"M8 6 4 10l4 4"}],["path",{"d":"M4 10h9a5 5 0 0 1 5 5v5"}],["path",{"d":"M18 4v5"}],["circle",{"cx":"18","cy":"20","r":"2"}]],
  gravar: [["circle",{"cx":"12","cy":"12","r":"10"}],["circle",{"cx":"12","cy":"12","r":"3"}]],
  imagem: [["rect",{"width":"18","height":"18","x":"3","y":"3","rx":"2"}],["circle",{"cx":"9","cy":"9","r":"2"}],["path",{"d":"m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"}]],
  chevron: [["path",{"d":"m9 18 6-6-6-6"}]],
  janela: [["rect",{"width":"18","height":"14","x":"3","y":"5","rx":"2"}],["path",{"d":"M3 9h18"}]],
  selecionarTudo: [["path",{"d":"M8 3H5a2 2 0 0 0-2 2v3"}],["path",{"d":"M21 8V5a2 2 0 0 0-2-2h-3"}],["path",{"d":"M3 16v3a2 2 0 0 0 2 2h3"}],["path",{"d":"M16 21h3a2 2 0 0 0 2-2v-3"}],["path",{"d":"m9 12 2 2 4-4"}]],
  novaJanela: [["rect",{"width":"18","height":"14","x":"3","y":"5","rx":"2"}],["path",{"d":"M3 9h18"}],["path",{"d":"M12 12v4"}],["path",{"d":"M10 14h4"}]],
  substituir: [["path",{"d":"M21 2v6h-6"}],["path",{"d":"M3 12a9 9 0 0 1 15-6.7L21 8"}],["path",{"d":"M3 22v-6h6"}],["path",{"d":"M21 12a9 9 0 0 1-15 6.7L3 16"}]],
  atualizar: [["path",{"d":"M12 3v12"}],["path",{"d":"m8 7 4-4 4 4"}],["path",{"d":"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"}]],
  copiar: [["rect",{"width":"14","height":"14","x":"8","y":"8","rx":"2"}],["path",{"d":"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"}]],
};


/** Ícone por tipo de mídia. */
const KIND_ICONS = {
  HLS: 'stream', DASH: 'stream', VIDEO: 'film',
  AUDIO: 'music', SUBTITLE: 'captions', MSE: 'video', REC: 'gravar',
};

// =============================================
// ESTILO
// =============================================

// Tokens semânticos em vez de hex espalhado. Só tema escuro: o painel flutua
// sobre sites de fundo imprevisível, e um contraste fixo e alto é o único jeito
// de garantir legibilidade em cima de qualquer coisa.
//
// Contrastes verificados sobre --bg (#0f172a):
//   --fg        #f1f5f9  15.5:1  (AAA)
//   --fg-muted  #94a3b8   6.3:1  (AA)
//   branco sobre --accent  (#047857)  5.5:1  (AA)
//   branco sobre --accent-hover (#05865f) 4.6:1 (AA — o hover não pode cair abaixo)
//   branco sobre --danger  (#dc2626)  4.9:1  (AA)
const STYLE = `
:host { all: initial; }

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

/* O Shadow DOM barra seletores do site, mas NÃO barra herança: uma regra como
   \`* { font-family: X !important }\` casa com o elemento host (que vive no
   documento) e as propriedades herdáveis descem para cá. A defesa é redeclarar
   essas propriedades em elementos internos — o site não consegue selecioná-los.
   :where() zera a especificidade para não atrapalhar as regras de verdade. */
:where(#fab-wrap, #toasts, #original, #fab-wrap *, #toasts *, #original *) {
  font-family: -apple-system, "Segoe UI Variable Text", "Segoe UI", system-ui, Roboto, Arial, sans-serif;
  font-size: 13px;
  font-weight: 400;
  font-style: normal;
  line-height: 1.5;
  letter-spacing: normal;
  word-spacing: normal;
  text-transform: none;
  text-indent: 0;
  text-align: left;
  text-shadow: none;
  white-space: normal;
  direction: ltr;
  visibility: visible;
  cursor: default;
  list-style: none;
}

:host {
  --bg: #0f172a;
  --surface: #172035;
  --surface-hover: #1d2842;
  --border: rgba(148, 163, 184, .18);
  --border-strong: rgba(148, 163, 184, .32);
  --fg: #f1f5f9;
  --fg-muted: #94a3b8;
  --accent: #047857;
  --accent-hover: #05865f;
  --accent-glow: rgba(16, 185, 129, .35);
  --primary: #4f46e5;
  --primary-2: #7c3aed;
  --danger: #dc2626;
  --danger-hover: #ef4444;
  --danger-soft: rgba(220, 38, 38, .14);
  --warn: #f59e0b;

  --r-sm: 8px;
  --r-md: 12px;
  --r-lg: 16px;
  --r-full: 999px;

  --dur: 180ms;
  --ease: cubic-bezier(.2, .8, .3, 1);

  font-family: -apple-system, "Segoe UI Variable Text", "Segoe UI", system-ui, Roboto, Arial, sans-serif;
  font-size: 13px;
  line-height: 1.5;
  color: var(--fg);
  -webkit-font-smoothing: antialiased;
}

button, select, input { font: inherit; color: inherit; }

svg { display: block; flex: none; }

/* Foco visível em tudo que é operável — sem isso o painel é inutilizável
   por teclado. O anel fica por fora para nunca alterar o layout. */
:where(button, select, input, [tabindex]):focus-visible {
  outline: 2px solid #818cf8;
  outline-offset: 2px;
  border-radius: var(--r-sm);
}

.sr-only {
  position: absolute; width: 1px; height: 1px;
  padding: 0; margin: -1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}

/* ---------- Botão flutuante ---------- */

#fab-wrap { position: fixed; top: 12px; right: 12px; z-index: 1; }

#fab {
  width: 48px; height: 48px;
  display: grid; place-items: center;
  border: none; border-radius: var(--r-full);
  background: linear-gradient(135deg, var(--primary), var(--primary-2));
  color: #fff; cursor: grab;
  box-shadow: 0 4px 16px rgba(0, 0, 0, .4), 0 0 0 1px rgba(255, 255, 255, .06) inset;
  transition: transform var(--dur) var(--ease), box-shadow var(--dur) var(--ease);
  touch-action: none;
  -webkit-user-select: none;
  user-select: none;
}
#fab:hover { transform: scale(1.06); box-shadow: 0 6px 22px rgba(79, 70, 229, .5); }
#fab:active { cursor: grabbing; transform: scale(.97); }
#fab[data-busy="1"] { background: linear-gradient(135deg, var(--accent), var(--accent-hover)); }
#fab[data-has="1"]::after {
  content: ''; position: absolute; inset: 0;
  border-radius: var(--r-full);
  box-shadow: 0 0 0 0 var(--accent-glow);
  animation: pulse 2.4s ease-out infinite;
  pointer-events: none;
}
@keyframes pulse {
  0% { box-shadow: 0 0 0 0 var(--accent-glow); }
  70% { box-shadow: 0 0 0 14px rgba(16, 185, 129, 0); }
  100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
}

#badge {
  position: absolute; top: -3px; right: -3px;
  min-width: 20px; height: 20px; padding: 0 5px;
  display: none; align-items: center; justify-content: center;
  border-radius: var(--r-full);
  background: var(--danger); color: #fff;
  font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums;
  box-shadow: 0 0 0 2px var(--bg);
  pointer-events: none;
}
#badge[data-show="1"] { display: flex; }
#badge.bump { animation: bump 320ms var(--ease); }
@keyframes bump { 50% { transform: scale(1.35); } }

/* ---------- Painel ---------- */

#panel {
  position: absolute; top: 60px; right: 0;
  width: 420px; max-width: calc(100vw - 24px);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  box-shadow: 0 24px 64px rgba(0, 0, 0, .6);
  overflow: hidden;
  opacity: 0; transform: translateY(-6px) scale(.98);
  pointer-events: none;
  transition: opacity var(--dur) var(--ease), transform var(--dur) var(--ease);
}
#panel[data-open="1"] { opacity: 1; transform: none; pointer-events: auto; }

#head {
  display: flex; align-items: center; gap: 8px;
  padding: 12px 12px 6px 14px;
  background: var(--surface);
}
/* Quem empurra os botões para a direita é o título: o contador some nas outras telas */
#head h2 { margin-right: auto; font-size: 13.5px; font-weight: 600; letter-spacing: .01em; }
#count {
  min-width: 18px; padding: 0 6px; border-radius: var(--r-full);
  background: rgba(129, 140, 248, .22); color: #e0e7ff;
  font-size: 11px; font-weight: 700; line-height: 18px; text-align: center; font-variant-numeric: tabular-nums;
}
#count:empty { display: none; }

/* 44px de alvo de toque sem 44px de área visual: o padding faz o trabalho. */
.icon-btn {
  width: 44px; height: 44px; margin: -10px -8px -10px 0;
  display: grid; place-items: center;
  background: none; border: none; border-radius: var(--r-sm);
  color: var(--fg-muted); cursor: pointer;
  transition: color var(--dur) var(--ease), background var(--dur) var(--ease);
}
.icon-btn:hover { color: var(--fg); background: rgba(148, 163, 184, .12); }

/* Abas do painel: nome e ícone, e a da tela atual marcada */
#nav {
  display: flex; gap: 2px; padding: 0 6px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.nav-aba {
  flex: 1; min-width: 0; min-height: 42px; padding: 0 6px;
  display: flex; align-items: center; justify-content: center; gap: 6px;
  background: none; border: none; border-bottom: 2px solid transparent;
  color: var(--fg-muted); font-size: 12.5px; white-space: nowrap; cursor: pointer;
  transition: color var(--dur) var(--ease), border-color var(--dur) var(--ease);
}
.nav-aba:hover { color: var(--fg); }
.nav-aba[aria-selected="true"] { color: var(--fg); font-weight: 600; border-bottom-color: #818cf8; }
.nav-aba[aria-selected="true"] svg { color: #a5b4fc; }

/* ---------- Lista ---------- */

#list { max-height: min(58vh, 480px); overflow-y: auto; overscroll-behavior: contain; padding: 10px; }
#list::-webkit-scrollbar { width: 8px; }
#list::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: var(--r-full); border: 2px solid var(--bg); }
#list::-webkit-scrollbar-track { background: transparent; }

.item {
  padding: 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  transition: border-color var(--dur) var(--ease), background var(--dur) var(--ease);
}
.item + .item { margin-top: 8px; }

/* Prévias, anúncios e repetidos: recolhidos, para o vídeo da página não se perder */
.outros {
  display: flex; align-items: center; gap: 6px;
  width: 100%; min-height: 36px; margin-top: 8px; padding: 8px 10px;
  background: transparent; color: var(--fg-muted);
  border: 1px dashed var(--border); border-radius: var(--r-md);
  font: inherit; font-size: 12px; text-align: left; cursor: pointer;
}
.outros:hover { color: var(--fg); border-color: var(--border-strong); }
.outros svg { transition: transform var(--dur) var(--ease); }
.outros[aria-expanded="true"] svg { transform: rotate(90deg); }
.grupo-outros { margin-top: 8px; }
.grupo-outros[hidden] { display: none; }
.item:hover { background: var(--surface-hover); border-color: var(--border-strong); }
.item[data-state="done"] { border-color: rgba(16, 185, 129, .45); }
.item[data-state="error"] { border-color: rgba(220, 38, 38, .5); }

.item-head { display: flex; align-items: flex-start; gap: 9px; }
.kind-icon { color: #a5b4fc; margin-top: 1px; }
.item[data-state="done"] .kind-icon { color: #34d399; }
.item[data-state="error"] .kind-icon { color: #f87171; }

.title {
  flex: 1; min-width: 0;
  font-size: 13px; font-weight: 600; color: var(--fg);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.meta {
  display: flex; flex-wrap: wrap; gap: 2px 8px;
  margin: 5px 0 10px 25px;
  color: var(--fg-muted); font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.meta span + span::before { content: '·'; margin-right: 8px; opacity: .55; }
.meta .tipo {
  padding: 0 7px; border-radius: var(--r-full);
  background: rgba(129, 140, 248, .16); color: #c7d2fe; font-weight: 600; cursor: help;
}
.meta .tipo + span::before { content: none; }
.meta .tipo + span { margin-left: 2px; }

.row { display: flex; gap: 6px; }

select.quality {
  flex: 0 1 auto; min-width: 0; max-width: 45%; height: 38px;
  padding: 0 8px;
  background: rgba(148, 163, 184, .1);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  color: var(--fg); cursor: pointer;
  font-size: 12px;
}
select.quality:hover:not(:disabled) { border-color: var(--border-strong); }
select.quality option { background: var(--surface); color: var(--fg); }

.action {
  flex: 1; height: 38px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: none; border-radius: var(--r-sm);
  background: var(--accent); color: #fff;
  font-size: 12.5px; font-weight: 600;
  cursor: pointer;
  transition: background var(--dur) var(--ease), transform var(--dur) var(--ease);
  font-variant-numeric: tabular-nums;
}
.action:hover:not(:disabled) { background: var(--accent-hover); }
.action:active:not(:disabled) { transform: scale(.985); }
.action[data-variant="retry"] { background: var(--danger); }
.action[data-variant="retry"]:hover { background: var(--danger-hover); }

/* Desabilitado precisa parecer desabilitado — e não apenas por opacidade. */
.action:disabled {
  background: rgba(148, 163, 184, .14);
  color: var(--fg-muted);
  cursor: default;
}

.cancel {
  flex: none; width: 44px; height: 38px;
  display: grid; place-items: center;
  background: var(--danger-soft);
  border: 1px solid rgba(220, 38, 38, .4);
  border-radius: var(--r-sm);
  color: #fca5a5; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
.cancel:hover { background: rgba(220, 38, 38, .26); }
.item:not([data-state="downloading"]):not([data-state="queued"]) .cancel { display: none; }

/* ---------- Progresso ---------- */

.progress { display: none; height: 5px; margin-top: 10px; background: rgba(148, 163, 184, .16); border-radius: var(--r-full); overflow: hidden; }
.item[data-state="downloading"] .progress { display: block; }
.bar {
  height: 100%; width: 0;
  background: linear-gradient(90deg, var(--accent-hover), #34d399);
  border-radius: var(--r-full);
  transition: width 320ms var(--ease);
}
.bar[data-indeterminate="1"] {
  width: 35%;
  background: linear-gradient(90deg, transparent, var(--accent-hover), transparent);
  animation: slide 1.4s ease-in-out infinite;
}
@keyframes slide { 0% { transform: translateX(-120%); } 100% { transform: translateX(340%); } }

.status { display: none; margin-top: 7px; color: var(--fg-muted); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.status[data-show="1"] { display: block; }

/* Erro nunca só por cor: vem com ícone e texto. */
.error {
  display: none; align-items: flex-start; gap: 6px;
  margin-top: 8px; color: #fca5a5; font-size: 11.5px; line-height: 1.45;
  word-break: break-word;
}
.error[data-show="1"] { display: flex; }
.error svg { margin-top: 1px; }

.spin { animation: spin 900ms linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* ---------- Vazio ---------- */

#empty { padding: 28px 24px 24px; color: var(--fg-muted); }
#empty svg { margin: 0 auto 10px; color: var(--border-strong); }
#empty p { font-size: 13.5px; font-weight: 600; color: var(--fg); text-align: center; }
#empty .passos { margin: 14px auto 0; max-width: 300px; padding: 0; counter-reset: passo; }
#empty .passos li {
  display: flex; align-items: center; gap: 10px; padding: 5px 0;
  font-size: 12.5px; color: var(--fg); counter-increment: passo;
}
#empty .passos li::before {
  content: counter(passo); flex: none;
  width: 22px; height: 22px; border-radius: var(--r-full);
  display: grid; place-items: center;
  background: rgba(129, 140, 248, .2); color: #c7d2fe; font-size: 11px; font-weight: 700;
}
#empty small { display: block; margin-top: 14px; font-size: 11.5px; text-align: center; }

/* ---------- Configurações ---------- */

#settings { display: none; padding: 12px; max-height: min(58vh, 480px); overflow-y: auto; overscroll-behavior: contain; }
#settings::-webkit-scrollbar { width: 8px; }
#settings::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: var(--r-full); border: 2px solid var(--bg); }
:host([data-view="settings"]) #settings { display: block; }

/* Cada grupo num cartão, com título legível e uma frase do que ele faz */
.grupo {
  padding: 12px 12px 4px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
}
.grupo + .grupo { margin-top: 10px; }
.grupo > h3 { margin-bottom: 4px; color: var(--fg); font-size: 13.5px; font-weight: 600; }
.grupo > .intro { margin-bottom: 10px; color: var(--fg-muted); font-size: 11.5px; line-height: 1.45; }
.grupo > h3:last-of-type + :not(.intro) { margin-top: 8px; }

/* Recolhido: o que pouca gente precisa mexer */
.mais { margin: 2px 0 8px; }
.mais > summary {
  display: flex; align-items: center; gap: 6px;
  min-height: 36px; list-style: none; cursor: pointer;
  color: #a5b4fc; font-size: 12px; font-weight: 600;
}
.mais > summary::-webkit-details-marker { display: none; }
.mais > summary svg { transition: transform var(--dur) var(--ease); }
.mais[open] > summary svg { transform: rotate(90deg); }
.mais > div { padding: 4px 0 0 10px; border-left: 2px solid var(--border); }
.treinar { margin: 2px 0 12px; }

.campo { margin-bottom: 12px; }
.campo > label { display: block; margin-bottom: 5px; font-size: 12px; color: var(--fg); }
.campo .dica { display: block; margin-top: 4px; font-size: 11px; color: var(--fg-muted); line-height: 1.4; }

/* Rótulo sempre visível — placeholder não é rótulo */
.controle {
  width: 100%; height: 38px; padding: 0 10px;
  background: rgba(148, 163, 184, .1);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  color: var(--fg); font-size: 12px;
}
.controle:focus { border-color: #818cf8; }
select.controle { cursor: pointer; }
select.controle option { background: var(--surface); color: var(--fg); }

.pasta { display: flex; gap: 6px; }
.pasta .controle { flex: 1; min-width: 0; }
.btn-aux {
  flex: none; width: 44px; height: 38px;
  display: grid; place-items: center;
  background: rgba(148, 163, 184, .12);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  color: var(--fg); cursor: pointer;
  transition: background var(--dur) var(--ease);
}
.btn-aux:hover { background: rgba(148, 163, 184, .22); }
.btn-aux:disabled { opacity: .5; cursor: default; }

/* Interruptor: alvo de toque de 44px de altura mesmo com visual compacto */
.switch {
  display: flex; align-items: center; gap: 10px;
  min-height: 44px; padding: 2px 0;
  cursor: pointer; user-select: none;
}
.switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.switch .trilho {
  flex: none; position: relative;
  width: 38px; height: 22px;
  background: rgba(148, 163, 184, .25);
  border-radius: var(--r-full);
  transition: background var(--dur) var(--ease);
}
.switch .trilho::after {
  content: ''; position: absolute; top: 3px; left: 3px;
  width: 16px; height: 16px;
  background: #cbd5e1; border-radius: var(--r-full);
  transition: transform var(--dur) var(--ease), background var(--dur) var(--ease);
}
.switch input:checked + .trilho { background: var(--accent); }
.switch input:checked + .trilho::after { transform: translateX(16px); background: #fff; }
.switch input:focus-visible + .trilho { outline: 2px solid #818cf8; outline-offset: 2px; }
.switch .texto { font-size: 12px; }
.switch .texto small { display: block; color: var(--fg-muted); font-size: 11px; }
.tela-linha { display: flex; align-items: center; gap: 8px; }
.tela-linha .switch { flex: 1; min-width: 0; }
.estrela { width: 44px; height: 44px; font-size: 18px; color: var(--fg-muted); }
.estrela[aria-pressed="true"] { color: #fbbf24; }

.linha-dupla { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

.tokens { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.token {
  min-height: 28px; padding: 2px 10px;
  background: rgba(148, 163, 184, .14);
  border: 1px solid var(--border);
  border-radius: var(--r-full);
  color: var(--fg);
  font-size: 11.5px;
  cursor: pointer;
  transition: background var(--dur) var(--ease), color var(--dur) var(--ease);
}
.token:hover { background: rgba(129, 140, 248, .22); color: var(--fg); }
.token:disabled { opacity: .5; cursor: default; }
.proxy-linha { display: flex; align-items: center; gap: 6px; margin: 6px 0; }
.proxy-linha .controle { flex: 1; min-width: 0; }
.proxy-texto { flex: 1; min-width: 0; font-size: 11.5px; color: var(--fg); overflow-wrap: anywhere; }
.proxy-texto small { display: block; font-size: 11px; color: var(--fg-muted); }
.proxy-texto small.ruim { color: #f87171; }

.preview {
  margin-top: 8px; padding: 8px 10px;
  background: rgba(148, 163, 184, .08);
  border: 1px dashed var(--border-strong);
  border-radius: var(--r-sm);
  color: var(--fg-muted); font-size: 11px;
  word-break: break-all;
}
.preview b { color: var(--fg); font-weight: 600; }

.aviso {
  display: none; align-items: flex-start; gap: 6px;
  margin-top: 6px; color: #fca5a5; font-size: 11px; line-height: 1.4;
}
.aviso[data-show="1"] { display: flex; }

:host([data-view="settings"]) #list, :host([data-view="settings"]) #foot { display: none; }

/* ---------- Imagens ---------- */

:host([data-view="images"]) #panel { width: 620px; }
:host([data-view="images"]) #list, :host([data-view="images"]) #foot { display: none; }
#images { display: none; }
:host([data-view="images"]) #images { display: block; }

#img-barra {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 10px 12px; border-bottom: 1px solid var(--border);
}
#img-barra select {
  height: 34px; padding: 0 8px; border-radius: var(--r-sm);
  background: var(--surface); border: 1px solid var(--border-strong); color: var(--fg); cursor: pointer;
}
#img-barra option { background: var(--bg); color: var(--fg); }
#img-baixar {
  flex: 1; min-width: 170px; height: 34px;
  display: flex; align-items: center; justify-content: center; gap: 7px;
  border: none; border-radius: var(--r-sm);
  background: var(--accent); color: #fff; font-weight: 600; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
#img-baixar:hover:not(:disabled) { background: var(--accent-hover); }
#img-baixar:disabled { background: var(--surface-hover); color: var(--fg-muted); cursor: default; }
#img-baixar[data-parar="1"] { background: var(--danger); }

#img-grade {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(108px, 1fr)); gap: 8px;
  max-height: min(60vh, 520px); padding: 12px; overflow-y: auto; overscroll-behavior: contain;
}
#img-grade::-webkit-scrollbar { width: 8px; }
#img-grade::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: var(--r-full); border: 2px solid var(--bg); }
.img {
  position: relative; display: block; padding: 0; overflow: hidden;
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-sm); cursor: pointer;
}
.img:hover { border-color: var(--border-strong); }
.img[aria-checked="true"] { border-color: #818cf8; box-shadow: 0 0 0 1px #818cf8; }
.img img { display: block; width: 100%; height: 84px; object-fit: contain; background: #1e293b; pointer-events: none; }
.img span { display: block; padding: 3px 6px; color: var(--fg-muted); font-size: 11px; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }
.img .marca {
  position: absolute; top: 5px; left: 5px; width: 20px; height: 20px; padding: 0;
  display: none; place-items: center; border-radius: 6px; background: #4f46e5; color: #fff;
}
.img[aria-checked="true"] .marca { display: grid; }
#img-vazio { grid-column: 1 / -1; padding: 34px 12px; color: var(--fg-muted); text-align: center; }

/* ---------- Sessões (mestre-detalhe) ---------- */

/* A lista sozinha não deixa distinguir uma sessão de outra. Com a prévia ao
   lado o painel precisa de mais largura — só nesta tela. */
:host([data-view="sessions"]) #panel { width: 780px; }

#sessions { display: none; min-width: 0; overflow: hidden; }
:host([data-view="sessions"]) #sessions {
  display: grid;
  grid-template-columns: 250px minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  grid-template-areas: "barra barra" "lista detalhe";
  height: min(62vh, 540px);
}
/* Sem nada guardado, a coluna da prévia vazia só confundiria */
:host([data-view="sessions"][data-sess-vazio="1"]) #sessions { grid-template-columns: minmax(0, 1fr); grid-template-areas: "barra" "lista"; height: auto; }
:host([data-view="sessions"][data-sess-vazio="1"]) #sess-detalhe { display: none; }
:host([data-view="sessions"]) #list,
:host([data-view="sessions"]) #foot,
:host([data-view="sessions"]) #settings { display: none; }

/* --- barra de ações --- */

#sess-barra {
  grid-area: barra;
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
#sess-barra > button { white-space: nowrap; }
#salvar-sessao {
  flex: 1; height: 34px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  background: var(--primary); border: none; border-radius: var(--r-sm);
  color: #fff; font-size: 12px; font-weight: 600; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
#salvar-sessao:hover:not(:disabled) { background: var(--primary-2); }
#salvar-sessao:disabled { opacity: .6; cursor: default; }

.secundario {
  flex: none; height: 34px; padding: 0 11px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  background: rgba(148, 163, 184, .12);
  border: 1px solid var(--border); border-radius: var(--r-sm);
  color: var(--fg); font-size: 12px; font-weight: 600; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
.secundario:hover:not(:disabled) { background: rgba(129, 140, 248, .22); }
.secundario:disabled { opacity: .45; cursor: default; }

.opcao-import {
  display: inline-flex; align-items: center; gap: 6px;
  height: 34px; padding: 0 4px;
  color: var(--fg-muted); font-size: 11px; cursor: pointer; user-select: none;
  white-space: nowrap;
}
.opcao-import input { position: absolute; opacity: 0; width: 0; height: 0; }
.opcao-import .caixa {
  flex: none; width: 15px; height: 15px;
  display: grid; place-items: center;
  border: 1px solid var(--border-strong); border-radius: 4px;
  background: rgba(148, 163, 184, .1);
  transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease);
}
.opcao-import .caixa svg { opacity: 0; color: #fff; }
.opcao-import input:checked + .caixa { background: var(--accent); border-color: var(--accent); }
.opcao-import input:checked + .caixa svg { opacity: 1; }
.opcao-import input:focus-visible + .caixa { outline: 2px solid #818cf8; outline-offset: 2px; }

/* --- coluna da esquerda: lista --- */

#sess-lista {
  grid-area: lista;
  border-right: 1px solid var(--border);
  overflow-y: auto; overscroll-behavior: contain;
  padding: 6px;
}
#sess-lista::-webkit-scrollbar, #sess-detalhe::-webkit-scrollbar { width: 8px; }
#sess-lista::-webkit-scrollbar-thumb, #sess-detalhe::-webkit-scrollbar-thumb {
  background: var(--border-strong); border-radius: var(--r-full); border: 2px solid var(--bg);
}

.sessao {
  display: flex; align-items: center; gap: 8px;
  width: 100%; padding: 9px 10px;
  background: none; border: 1px solid transparent; border-radius: var(--r-sm);
  color: var(--fg); text-align: left; cursor: pointer;
  transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease);
}
.sessao + .sessao { margin-top: 2px; }
.sessao:hover { background: var(--surface); }
.sessao[aria-selected="true"] { background: var(--surface-hover); border-color: rgba(129, 140, 248, .45); }
.sessao .icone { flex: none; color: #a5b4fc; }
.sessao[data-auto="1"] .icone { color: var(--fg-muted); }
.sessao .corpo { flex: 1; min-width: 0; display: block; }
.sessao .nome {
  display: block;
  font-size: 12.5px; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sessao .sub {
  display: block;
  margin-top: 1px; color: var(--fg-muted); font-size: 11px;
  font-variant-numeric: tabular-nums;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sessao .seta { flex: none; color: var(--fg-muted); opacity: 0; transition: opacity var(--dur) var(--ease); }
.sessao[aria-selected="true"] .seta { opacity: 1; }

/* --- coluna da direita: prévia --- */

#sess-detalhe { grid-area: detalhe; overflow-y: auto; overscroll-behavior: contain; }

#sess-vazio { padding: 48px 24px; text-align: center; color: var(--fg-muted); }
#sess-vazio svg { margin: 0 auto 12px; color: var(--border-strong); }
#sess-vazio p { font-size: 13px; }
#sess-vazio small { display: block; margin-top: 6px; font-size: 11.5px; opacity: .75; }

.detalhe-topo {
  position: sticky; top: 0; z-index: 1;
  padding: 12px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
}
.detalhe-linha { display: flex; align-items: center; gap: 6px; }
#voltar-lista { display: none; }

.detalhe-nome {
  flex: 1; min-width: 0; height: 28px; padding: 0 7px; margin-left: -7px;
  background: transparent; border: 1px solid transparent; border-radius: 6px;
  color: var(--fg); font-size: 14px; font-weight: 600;
  text-overflow: ellipsis; cursor: text;
}
.detalhe-nome:hover { border-color: var(--border); }
.detalhe-nome:focus { background: rgba(148, 163, 184, .12); border-color: #818cf8; outline: none; }

.detalhe-meta {
  margin-top: 4px; color: var(--fg-muted); font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.origem {
  display: inline-flex; align-items: center;
  margin-left: 6px; padding: 1px 6px;
  background: rgba(129, 140, 248, .16); border-radius: var(--r-full);
  color: #a5b4fc; font-size: 10px; font-weight: 600;
}

.detalhe-acoes { display: flex; gap: 6px; margin-top: 10px; }
.detalhe-acoes .restaurar {
  flex: 1; height: 34px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  background: var(--accent); border: none; border-radius: var(--r-sm);
  color: #fff; font-size: 12px; font-weight: 600; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
.detalhe-acoes .restaurar:hover:not(:disabled) { background: var(--accent-hover); }
.detalhe-acoes .restaurar:disabled { background: rgba(148, 163, 184, .14); color: var(--fg-muted); cursor: default; }
.detalhe-acoes .excluir {
  flex: none; width: 44px; height: 34px;
  display: grid; place-items: center;
  background: var(--danger-soft); border: 1px solid rgba(220, 38, 38, .4);
  border-radius: var(--r-sm); color: #fca5a5; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
.detalhe-acoes .excluir:hover { background: rgba(220, 38, 38, .26); }
.detalhe-acoes .excluir[data-confirmar="1"] {
  width: auto; padding: 0 12px; gap: 6px;
  background: var(--danger); color: #fff;
  font-size: 11.5px; font-weight: 600;
  display: inline-flex; align-items: center;
}

/* Segunda fileira: as ações que não são o caminho comum */
.detalhe-extras { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.chip {
  height: 30px; padding: 0 10px;
  display: inline-flex; align-items: center; gap: 5px;
  background: rgba(148, 163, 184, .1);
  border: 1px solid var(--border); border-radius: var(--r-sm);
  color: var(--fg-muted); font-size: 11.5px; font-weight: 600; cursor: pointer;
  transition: background var(--dur) var(--ease), color var(--dur) var(--ease), border-color var(--dur) var(--ease);
}
.chip:hover:not(:disabled) { background: rgba(129, 140, 248, .18); color: var(--fg); }
.chip:disabled { opacity: .45; cursor: default; }
/* Substituir fecha abas: destaca como destrutivo quando armado */
.chip[data-confirmar="1"] {
  background: var(--danger); border-color: var(--danger); color: #fff;
}

.aba .tirar {
  flex: none; width: 26px; height: 26px; margin: -3px -4px -3px 0;
  display: grid; place-items: center;
  background: none; border: none; border-radius: 6px;
  color: var(--fg-muted); cursor: pointer;
  opacity: 0;
  transition: opacity var(--dur) var(--ease), background var(--dur) var(--ease), color var(--dur) var(--ease);
}
.aba:hover .tirar, .aba:focus-within .tirar { opacity: 1; }
.aba .tirar:hover { background: var(--danger-soft); color: #fca5a5; }

/* --- abas --- */

.janela-titulo {
  display: flex; align-items: center; gap: 6px;
  padding: 10px 12px 5px;
  color: var(--fg-muted); font-size: 10.5px; font-weight: 700;
  letter-spacing: .08em; text-transform: uppercase;
}

.aba {
  display: flex; align-items: center; gap: 9px;
  padding: 7px 12px;
  cursor: pointer;
  transition: background var(--dur) var(--ease);
}
.aba:hover { background: var(--surface); }
.aba .marca {
  flex: none; width: 20px; height: 20px;
  display: grid; place-items: center;
  border-radius: 5px;
  color: #fff; font-size: 10px; font-weight: 700;
  text-transform: uppercase;
}
.aba .texto { flex: 1; min-width: 0; display: block; }
.aba .titulo {
  display: block;
  font-size: 12.5px; color: var(--fg);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.aba .url {
  display: block;
  margin-top: 1px; color: var(--fg-muted); font-size: 11px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.aba .abrir { flex: none; color: var(--fg-muted); opacity: 0; transition: opacity var(--dur) var(--ease); }
.aba:hover .abrir, .aba:focus-within .abrir { opacity: 1; }

/* Caixa de seleção por aba: restaurar 40 abas quando você só quer 3 é ruim */
.aba .escolha { flex: none; display: grid; place-items: center; }
.aba .escolha input { position: absolute; opacity: 0; width: 0; height: 0; }
.aba .escolha .caixa {
  width: 15px; height: 15px;
  display: grid; place-items: center;
  border: 1px solid var(--border-strong); border-radius: 4px;
  background: rgba(148, 163, 184, .1);
  transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease);
}
.aba .escolha .caixa svg { opacity: 0; color: #fff; }
.aba .escolha input:checked + .caixa { background: var(--accent); border-color: var(--accent); }
.aba .escolha input:checked + .caixa svg { opacity: 1; }
.aba .escolha input:focus-visible + .caixa { outline: 2px solid #818cf8; outline-offset: 2px; }

.truncado {
  padding: 8px 12px 14px;
  color: var(--fg-muted); font-size: 11px; font-style: italic;
}

/* --- telas estreitas: vira drill-in --- */

@media (max-width: 860px) {
  :host([data-view="sessions"]) #panel { width: calc(100vw - 24px); }
  :host([data-view="sessions"]) #sessions {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: "barra" "lista";
  }
  :host([data-view="sessions"]) #sess-lista { border-right: none; }
  :host([data-view="sessions"][data-sess-sel="1"]) #sessions { grid-template-areas: "barra" "detalhe"; }
  :host([data-view="sessions"][data-sess-sel="1"]) #sess-lista { display: none; }
  :host([data-view="sessions"]:not([data-sess-sel="1"])) #sess-detalhe { display: none; }
  :host([data-view="sessions"][data-sess-sel="1"]) #voltar-lista { display: grid; }
  #sess-barra { flex-wrap: wrap; }
}

/* ---------- Rodapé ---------- */

#foot { display: flex; gap: 6px; padding: 10px; border-top: 1px solid var(--border); background: var(--surface); }
#url {
  flex: 1; height: 38px; padding: 0 10px;
  background: rgba(148, 163, 184, .1);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  color: var(--fg); font-size: 12px;
  min-width: 0;
}
#url::placeholder { color: var(--fg-muted); opacity: .8; }
#url:focus { border-color: #818cf8; }
#add {
  flex: none; width: 44px; height: 38px;
  display: grid; place-items: center;
  background: var(--primary); border: none; border-radius: var(--r-sm);
  color: #fff; cursor: pointer;
  transition: background var(--dur) var(--ease);
}
#add:hover { background: var(--primary-2); }

/* ---------- Toasts ---------- */

#original {
  position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 2;
  display: none; align-items: center; gap: 8px;
  max-width: min(560px, calc(100vw - 150px)); padding: 6px 6px 6px 14px;
  background: var(--bg); color: var(--fg);
  border: 1px solid var(--border-strong); border-radius: var(--r-full);
  box-shadow: 0 6px 24px rgba(0, 0, 0, .45);
  font-size: 12.5px;
}
#original[data-show="1"] { display: flex; }
#original button { min-height: 34px; border: none; border-radius: var(--r-full); cursor: pointer; font: inherit; }
#original .voltar {
  display: flex; align-items: center; gap: 6px; min-width: 0; padding: 0 14px;
  background: var(--primary); color: #fff; font-weight: 600;
}
#original .voltar span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#original .voltar:hover { background: var(--primary-2); }
#original .dispensar { width: 34px; display: grid; place-items: center; background: transparent; color: var(--fg-muted); }
#original .dispensar:hover { color: var(--fg); }

#toasts {
  position: fixed; bottom: 18px; right: 18px; z-index: 2;
  display: flex; flex-direction: column; gap: 8px;
  max-width: min(340px, calc(100vw - 36px));
  pointer-events: none;
}
.toast {
  display: flex; align-items: flex-start; gap: 9px;
  padding: 11px 14px;
  border-radius: var(--r-md);
  background: var(--surface);
  border: 1px solid var(--border-strong);
  box-shadow: 0 12px 32px rgba(0, 0, 0, .55);
  font-size: 12.5px; line-height: 1.45;
  animation: toast-in 220ms var(--ease), toast-out 220ms var(--ease) 4s forwards;
}
.toast svg { margin-top: 1px; }
.toast[data-type="success"] { border-left: 3px solid var(--accent-hover); }
.toast[data-type="success"] svg { color: #34d399; }
.toast[data-type="error"] { border-left: 3px solid var(--danger); }
.toast[data-type="error"] svg { color: #f87171; }
.toast[data-type="info"] { border-left: 3px solid var(--primary); }
.toast[data-type="info"] svg { color: #a5b4fc; }
@keyframes toast-in { from { opacity: 0; transform: translateX(24px); } }
@keyframes toast-out { to { opacity: 0; transform: translateY(10px); } }

/* ---------- Movimento reduzido ---------- */

/* Quem pediu menos movimento recebe menos movimento: as animações decorativas
   somem e as de estado ficam instantâneas. Nada de informação se perde. */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: .01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: .01ms !important;
  }
  #fab[data-has="1"]::after { animation: none; }
  .bar[data-indeterminate="1"] { animation: none; width: 100%; opacity: .5; }
}

@media (max-width: 480px) {
  #panel { width: calc(100vw - 24px); }
  select.quality { max-width: 40%; }
}
`;

// =============================================
// FUNÇÕES EXECUTADAS NA PÁGINA
// =============================================

/**
 * Cria o painel dentro de um Shadow DOM. Idempotente.
 * mundo.executar(buildUI, { style, queue, icons, kindIcons })
 */
function buildUI({ style, queue, icons, kindIcons }) {
  if (!document.documentElement) return false;

  // `__raiz` só existe neste mundo isolado. Um elemento com o mesmo id e sem ela
  // não é o nosso painel (o site criou, ou sobrou de outro contexto).
  const anterior = document.getElementById('vdl-host');
  if (anterior && anterior.__raiz) return true;
  if (anterior) anterior.remove();

  // O host vai no <html>, não no <body>: menos chance de um ancestral com
  // `transform` quebrar o position:fixed de dentro.
  const host = document.createElement('div');
  host.id = 'vdl-host';
  host.style.cssText = 'position:fixed!important;top:0;left:0;width:0;height:0;z-index:2147483647!important;'
    // Regras do site que escondem ou apagam o que ele não conhece
    + 'display:block!important;visibility:visible!important;opacity:1!important;filter:none!important;transform:none!important;clip-path:none!important;pointer-events:auto!important;';
  // Fechado: com 'open' qualquer site leria o painel por `host.shadowRoot`,
  // inclusive a lista de sessões salvas.
  const shadow = host.attachShadow({ mode: 'closed' });
  host.__raiz = shadow;
  // O gatilho de pânico não enxerga aqui dentro: precisa saber só se há alguém escrevendo
  shadow.addEventListener('focusin', e => host.toggleAttribute('data-escrevendo', /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'checkbox'));
  shadow.addEventListener('focusout', () => host.removeAttribute('data-escrevendo'));
  document.documentElement.appendChild(host);

  host.__icons = icons;
  host.__kindIcons = kindIcons;

  // Constrói o ícone por DOM. Nada de innerHTML: com Trusted Types ativo a
  // atribuição é bloqueada e o painel não chega a existir.
  const NS = 'http://www.w3.org/2000/svg';
  const svg = (name, size) => {
    const s = size || 16;
    const el = document.createElementNS(NS, 'svg');
    const fixos = {
      width: s, height: s, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', 'stroke-width': '2',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    };
    for (const k in fixos) el.setAttribute(k, fixos[k]);
    for (const [tag, attrs] of (icons[name] || [])) {
      const filho = document.createElementNS(NS, tag);
      for (const k in attrs) filho.setAttribute(k, attrs[k]);
      el.appendChild(filho);
    }
    return el;
  };
  host.__svg = svg;

  // Folha construída, e não <style>: a CSP de muitos sites (style-src sem
  // 'unsafe-inline') bloqueia a tag, e o painel aparecia sem estilo nenhum.
  try {
    const folha = new CSSStyleSheet();
    folha.replaceSync(style);
    shadow.adoptedStyleSheets = [folha];
  } catch (e) {
    const styleEl = document.createElement('style');
    styleEl.textContent = style;
    shadow.appendChild(styleEl);
  }

  if (!window[queue]) {
    Object.defineProperty(window, queue, { value: [], writable: true, enumerable: false, configurable: true });
  }
  const push = a => { try { window[queue].push(a); } catch (e) {} };

  // Construído por DOM, não por markup: ver a nota nos ícones.
  const criar = (tag, props, ...filhos) => {
    const el = document.createElement(tag);
    for (const k in (props || {})) {
      if (k === 'texto') el.textContent = props[k];
      else if (k === 'classe') el.className = props[k];
      else el.setAttribute(k, props[k]);
    }
    for (const f of filhos) if (f) el.appendChild(f);
    return el;
  };

  const fabWrap = criar('div', { id: 'fab-wrap' });
  const fabBtn = criar('button', {
    id: 'fab', type: 'button',
    'aria-label': 'Abrir downloader', 'aria-expanded': 'false', 'aria-controls': 'panel',
  }, svg('download', 22));
  fabWrap.appendChild(fabBtn);
  fabWrap.appendChild(criar('span', { id: 'badge', 'aria-hidden': 'true', texto: '0' }));

  const painel = criar('div', { id: 'panel', role: 'dialog', 'aria-label': 'Mídias capturadas' });

  const cabecalho = criar('div', { id: 'head' },
    criar('h2', { texto: 'Vídeos e áudios desta aba' }),
    criar('button', { id: 'close', classe: 'icon-btn', type: 'button', 'aria-label': 'Fechar painel (Esc)', title: 'Fechar (Esc)' }, svg('close', 18)),
  );
  painel.appendChild(cabecalho);

  // Abas com nome, e não ícones soltos: cada tela diz o que é
  const aba = (id, icone, texto, extra) => criar('button', { id, classe: 'nav-aba', type: 'button', role: 'tab', 'aria-selected': 'false' },
    svg(icone, 15), criar('span', { texto }), extra);
  painel.appendChild(criar('div', { id: 'nav', role: 'tablist', 'aria-label': 'Telas do painel' },
    aba('midias', 'film', 'Mídias', criar('span', { id: 'count' })),
    aba('imgs', 'imagem', 'Imagens'),
    aba('tabs', 'layers', 'Abas salvas'),
    aba('gear', 'settings', 'Ajustes'),
  ));

  painel.appendChild(criar('div', { id: 'list', tabindex: '-1' }));
  painel.appendChild(criar('div', { id: 'settings', tabindex: '-1' }));
  painel.appendChild(criar('div', { id: 'images' },
    criar('div', { id: 'img-barra' }),
    criar('div', { id: 'img-grade', role: 'group', 'aria-label': 'Imagens encontradas', tabindex: '-1' }),
  ));
  painel.appendChild(criar('div', { id: 'sessions' },
    criar('div', { id: 'sess-barra' }),
    criar('div', { id: 'sess-lista', role: 'listbox', 'aria-label': 'Sessões salvas', tabindex: '-1' }),
    criar('div', { id: 'sess-detalhe', tabindex: '-1' }),
  ));

  const rodape = criar('div', { id: 'foot' },
    criar('label', { classe: 'sr-only', for: 'url', texto: 'Link de um vídeo para baixar' }),
    criar('input', {
      id: 'url', type: 'text', spellcheck: 'false', autocomplete: 'off',
      placeholder: 'Tem o link do vídeo? Cole aqui',
      title: 'Link direto do vídeo, ou de uma lista .m3u8 ou .mpd. Ele entra na lista acima.',
    }),
    criar('button', { id: 'add', type: 'button', 'aria-label': 'Pôr o link na lista', title: 'Pôr na lista' }, svg('plus', 18)),
  );
  painel.appendChild(rodape);
  fabWrap.appendChild(painel);

  shadow.appendChild(fabWrap);
  shadow.appendChild(criar('div', { id: 'toasts', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'false' }));

  const fab = shadow.getElementById('fab');
  const panel = shadow.getElementById('panel');
  const wrapEl = shadow.getElementById('fab-wrap');
  const urlInput = shadow.getElementById('url');

  const setOpen = open => {
    panel.dataset.open = open ? '1' : '0';
    fab.setAttribute('aria-expanded', open ? 'true' : 'false');
    fab.setAttribute('aria-label', open ? 'Fechar downloader' : 'Abrir downloader');
    if (open) {
      // Reposiciona para o painel nunca sair da viewport
      const r = wrapEl.getBoundingClientRect();
      if (r.left + 420 > window.innerWidth) { panel.style.right = '0'; panel.style.left = 'auto'; }
      else { panel.style.left = '0'; panel.style.right = 'auto'; }
      if (r.bottom + 540 > window.innerHeight && r.top > 300) { panel.style.top = 'auto'; panel.style.bottom = '60px'; }
      else { panel.style.top = '60px'; panel.style.bottom = 'auto'; }
    }
  };

  // O que cada tela é, numa frase: o título diz para que ela serve
  const TELAS = {
    list: ['midias', 'Vídeos e áudios desta aba'],
    images: ['imgs', 'Imagens desta aba'],
    sessions: ['tabs', 'Conjuntos de abas guardados'],
    settings: ['gear', 'Ajustes do programa'],
  };

  const setView = view => {
    if (!TELAS[view]) view = 'list';
    host.dataset.view = view;
    shadow.querySelector('#head h2').textContent = TELAS[view][1];
    for (const [v, [id]] of Object.entries(TELAS)) shadow.getElementById(id).setAttribute('aria-selected', String(v === view));

    if (view === 'images') push({ action: 'open-images' });
    if (view === 'settings') push({ action: 'open-settings' });
    if (view === 'sessions') push({ action: 'open-sessions' });
  };

  for (const [v, [id]] of Object.entries(TELAS)) {
    shadow.getElementById(id).addEventListener('click', e => {
      e.stopPropagation();
      if (host.dataset.view !== v) setView(v);
    });
  }
  // Setas trocam de aba, como em qualquer lista de abas
  shadow.getElementById('nav').addEventListener('keydown', e => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const ordem = Object.keys(TELAS), i = ordem.indexOf(host.dataset.view || 'list');
    const prox = ordem[(i + (e.key === 'ArrowRight' ? 1 : ordem.length - 1)) % ordem.length];
    setView(prox);
    shadow.getElementById(TELAS[prox][0]).focus();
  });
  setView('list');
  host.__setView = setView;

  shadow.getElementById('close').addEventListener('click', e => { e.stopPropagation(); setOpen(false); fab.focus(); });

  // Esc fecha — rota de saída obrigatória em qualquer overlay
  shadow.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.dataset.open === '1') {
      e.stopPropagation();
      // Esc numa das outras telas volta para as mídias; só fecha nelas
      const view = host.dataset.view;
      if (view && view !== 'list') { setView('list'); shadow.getElementById('midias').focus(); return; }
      setOpen(false);
      fab.focus();
    }
  });

  const submitUrl = () => {
    const v = urlInput.value.trim();
    if (!v) return;
    push({ action: 'add-url', value: v });
    urlInput.value = '';
  };
  shadow.getElementById('add').addEventListener('click', submitUrl);
  urlInput.addEventListener('keydown', e => {
    e.stopPropagation();  // sites capturam teclas globais; o campo é nosso
    if (e.key === 'Enter') submitUrl();
  });

  // Enquanto o botão do mouse está apertado, a lista não pode ser recriada: o
  // 'click' só acontece se apertar e soltar no mesmo elemento. O tempo guardado é
  // para um 'pointerup' que nunca chegue não congelar a lista.
  shadow.getElementById('list').addEventListener('pointerdown', () => { host.__apertado = Date.now(); });
  const soltou = () => setTimeout(() => { host.__apertado = 0; }, 0);   // depois do 'click'
  window.addEventListener('pointerup', soltou, true);
  window.addEventListener('pointercancel', soltou, true);

  // Ações da lista, por delegação
  shadow.getElementById('list').addEventListener('click', e => {
    const dl = e.target.closest('.action');
    if (dl && !dl.disabled) {
      const item = dl.closest('.item');
      const sel = item && item.querySelector('select.quality');
      push({ action: 'download', key: dl.dataset.key, variant: sel ? sel.value : null });
      dl.disabled = true;
      dl.textContent = 'Preparando...';
      return;
    }
    const cancel = e.target.closest('.cancel');
    if (cancel) push({ action: 'cancel', key: cancel.dataset.key });
  });

  // Arrastar o botão. Pointer events cobrem mouse, toque e caneta.
  let dragging = false, moved = false, sx = 0, sy = 0, sl = 0, st = 0;
  fab.addEventListener('pointerdown', e => {
    dragging = true; moved = false;
    sx = e.clientX; sy = e.clientY;
    const r = wrapEl.getBoundingClientRect();
    sl = r.left; st = r.top;
    fab.setPointerCapture(e.pointerId);
    // Nada de preventDefault aqui: isso cancelaria o 'click' que abre o painel.
    // A seleção de texto é barrada por user-select/touch-action no CSS.
  });
  fab.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;  // limiar contra arrasto acidental
    if (!moved) e.preventDefault();  // só a partir daqui é arrasto de verdade
    moved = true;
    wrapEl.style.left = Math.max(6, Math.min(window.innerWidth - 54, sl + dx)) + 'px';
    wrapEl.style.top = Math.max(6, Math.min(window.innerHeight - 54, st + dy)) + 'px';
    wrapEl.style.right = 'auto';
  });
  fab.addEventListener('pointerup', e => {
    if (dragging) { try { fab.releasePointerCapture(e.pointerId); } catch (err) {} }
    dragging = false;
  });
  fab.addEventListener('pointercancel', () => { dragging = false; });

  // Abrir/fechar fica no 'click', não no 'pointerup': assim funciona com clique
  // real, com Enter/Espaço (o browser sintetiza click) e com clique programático.
  // O pointer só serve para saber se foi arrasto.
  fab.addEventListener('click', e => {
    e.stopPropagation();
    if (moved) { moved = false; return; }
    setOpen(panel.dataset.open !== '1');
  });

  // Se a janela encolher, o botão não pode ficar fora da tela
  window.addEventListener('resize', () => {
    const r = wrapEl.getBoundingClientRect();
    if (r.left > window.innerWidth - 54) wrapEl.style.left = Math.max(6, window.innerWidth - 54) + 'px';
    if (r.top > window.innerHeight - 54) wrapEl.style.top = Math.max(6, window.innerHeight - 54) + 'px';
  });

  // Clique fora fecha. composedPath porque o alvo dentro do shadow é retargetado.
  document.addEventListener('click', e => {
    if (panel.dataset.open !== '1') return;
    if (e.composedPath().indexOf(host) === -1) setOpen(false);
  });

  return true;
}

/**
 * Redesenha a lista. Preserva a qualidade escolhida entre renders.
 * Devolve 'ocupado' se a pessoa está no meio de um clique ou com o menu de
 * qualidade aberto: quem chama tenta de novo em seguida.
 * mundo.executar(renderList, { videos, busy })
 */
function renderList({ videos, busy }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const shadow = host.__raiz;
  const svg = host.__svg;
  const kindIcons = host.__kindIcons || {};

  const list = shadow.getElementById('list');
  const badge = shadow.getElementById('badge');
  const fab = shadow.getElementById('fab');
  const count = shadow.getElementById('count');
  if (!list) return false;

  if (host.__apertado && Date.now() - host.__apertado < 3000) return 'ocupado';
  try { if (list.querySelector('select:open')) return 'ocupado'; } catch (e) { /* Chrome sem suporte a :open */ }

  // Guarda a seleção antes de recriar os nós
  const chosen = {};
  list.querySelectorAll('select.quality').forEach(s => { chosen[s.dataset.key] = s.value; });
  const active = shadow.activeElement;
  const activeKey = active && active.dataset ? active.dataset.key : null;
  const activeClass = active ? active.className : null;

  list.textContent = '';
  fab.dataset.busy = busy ? '1' : '0';

  if (!videos.length) {
    const empty = document.createElement('div');
    empty.id = 'empty';
    empty.replaceChildren(svg('inbox', 36));
    const p = document.createElement('p');
    p.textContent = 'Nada para baixar nesta aba ainda';
    empty.appendChild(p);
    // O caminho em três passos: quem chega não sabe que precisa dar o play
    const passos = document.createElement('ol');
    passos.className = 'passos';
    for (const t of ['Dê o play no vídeo da página', 'Ele aparece aqui sozinho, em poucos segundos', 'Clique em Baixar e escolha a qualidade, se houver']) {
      const li = document.createElement('li');
      li.textContent = t;
      passos.appendChild(li);
    }
    empty.appendChild(passos);
    const s = document.createElement('small');
    s.textContent = 'Tem o link direto do vídeo? Cole no campo abaixo.';
    empty.appendChild(s);
    list.appendChild(empty);
    badge.dataset.show = '0';
    fab.dataset.has = '0';
    count.textContent = '';
    return true;
  }

  const outros = videos.filter(v => v.secundario).length;
  const principais = videos.length - outros;
  const prev = parseInt(badge.textContent || '0', 10);
  badge.textContent = String(principais);
  badge.dataset.show = '1';
  fab.dataset.has = '1';
  count.textContent = String(principais);
  count.title = principais === 1 ? '1 mídia' : principais + ' mídias';
  if (principais > prev) {
    badge.classList.remove('bump');
    void badge.offsetWidth;
    badge.classList.add('bump');
  }

  let grupo = null;
  if (outros) {
    grupo = document.createElement('div');
    grupo.className = 'grupo-outros';
    grupo.id = 'grupo-outros';
    grupo.hidden = !host.__verOutros;
  }

  for (const v of videos) {
    const item = document.createElement('div');
    item.className = 'item';
    item.dataset.key = v.key;
    item.dataset.state = v.state || 'idle';

    const head = document.createElement('div');
    head.className = 'item-head';
    const icon = document.createElement('span');
    icon.className = 'kind-icon';
    icon.replaceChildren(svg(kindIcons[v.kind] || 'film', 17));
    head.appendChild(icon);
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = v.title || v.source;
    title.title = v.url || v.title || '';
    head.appendChild(title);
    item.appendChild(head);

    // O tipo em palavras, com o que ele significa ao passar o mouse
    const TIPOS = {
      VIDEO: ['Vídeo', 'Arquivo de vídeo inteiro: baixa direto.'],
      HLS: ['Vídeo em partes', 'Vem em pedaços (HLS). O programa baixa todos e junta num MP4.'],
      DASH: ['Vídeo em partes', 'Vem em pedaços, com som separado (DASH). O programa junta tudo num MP4.'],
      MSE: ['Gravação do player', 'O player monta o vídeo sem link nenhum. O que já tocou é salvo; deixe tocar até o fim para ter tudo.'],
      REC: ['Ao vivo', 'Transmissão ao vivo: grava de agora até você parar.'],
      AUDIO: ['Áudio', 'Só o som.'],
      SUBTITLE: ['Legenda', 'Arquivo de legenda.'],
    };
    const meta = document.createElement('div');
    meta.className = 'meta';
    const tipo = TIPOS[v.kind] || [v.kind, ''];
    const chip = document.createElement('span');
    chip.className = 'tipo';
    chip.textContent = tipo[0];
    if (tipo[1]) chip.title = tipo[1];
    meta.appendChild(chip);
    for (const [t, dica] of [[v.quality, 'Qualidade'], [v.duration, 'Duração'], [v.size, 'Tamanho'], [v.source, 'Site de origem']]) {
      if (!t) continue;
      const span = document.createElement('span');
      span.textContent = t;
      span.title = dica;
      meta.appendChild(span);
    }
    item.appendChild(meta);

    const row = document.createElement('div');
    row.className = 'row';

    if (v.variants && v.variants.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'quality';
      sel.dataset.key = v.key;
      sel.setAttribute('aria-label', 'Qualidade do download');
      for (const opt of v.variants) {
        const o = document.createElement('option');
        o.value = String(opt.index);
        o.textContent = opt.label;
        sel.appendChild(o);
      }
      if (chosen[v.key] !== undefined) sel.value = chosen[v.key];
      if (v.state === 'downloading' || v.state === 'queued' || v.state === 'done') sel.disabled = true;
      row.appendChild(sel);
    }

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'action';
    action.dataset.key = v.key;

    const label = (iconName, text, spin) => {
      action.textContent = '';
      const g = svg(iconName, 15);
      if (spin) g.classList.add('spin');
      action.appendChild(g);
      action.appendChild(document.createTextNode(text));
    };

    if (v.state === 'downloading') {
      action.disabled = true;
      label('spinner', v.buttonText || 'Baixando...', true);
    } else if (v.state === 'queued') {
      action.disabled = true;
      label('clock', v.position ? `Na fila (${v.position}º)` : 'Na fila');
    } else if (v.state === 'done') {
      action.disabled = true;
      label('check', 'Salvo');
    } else if (v.state === 'error') {
      action.dataset.variant = 'retry';
      label('retry', 'Tentar de novo');
    } else if (v.kind === 'REC') {
      label('gravar', 'Gravar ao vivo');
    } else {
      label('download', 'Baixar');
    }
    row.appendChild(action);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cancel';
    cancel.dataset.key = v.key;
    cancel.setAttribute('aria-label', v.kind === 'REC' ? 'Encerrar e salvar a gravação' : 'Cancelar download');
    cancel.title = cancel.getAttribute('aria-label');
    cancel.replaceChildren(svg('close', 16));
    row.appendChild(cancel);

    item.appendChild(row);

    const progress = document.createElement('div');
    progress.className = 'progress';
    progress.setAttribute('role', 'progressbar');
    progress.setAttribute('aria-valuemin', '0');
    progress.setAttribute('aria-valuemax', '100');
    const bar = document.createElement('div');
    bar.className = 'bar';
    if (v.state === 'downloading') {
      if (v.percent > 0) {
        bar.style.width = v.percent + '%';
        progress.setAttribute('aria-valuenow', String(v.percent));
      } else {
        bar.dataset.indeterminate = '1';
      }
    }
    progress.appendChild(bar);
    item.appendChild(progress);

    const status = document.createElement('div');
    status.className = 'status';
    if (v.substatus) { status.textContent = v.substatus; status.dataset.show = '1'; }
    item.appendChild(status);

    if (v.state === 'error' && v.error) {
      const err = document.createElement('div');
      err.className = 'error';
      err.dataset.show = '1';
      err.replaceChildren(svg('alert', 14));
      const t = document.createElement('span');
      t.textContent = v.error;
      err.appendChild(t);
      item.appendChild(err);
    }

    (v.secundario ? grupo : list).appendChild(item);
  }

  if (grupo) {
    const abrir = document.createElement('button');
    abrir.type = 'button';
    abrir.className = 'outros';
    abrir.dataset.key = 'outros';
    abrir.setAttribute('aria-expanded', String(Boolean(host.__verOutros)));
    abrir.setAttribute('aria-controls', 'grupo-outros');
    abrir.appendChild(svg('chevron', 14));
    abrir.appendChild(document.createTextNode(`Outros da página: prévias, anúncios e repetidos (${outros})`));
    abrir.title = 'Escondidos para o vídeo principal não se perder no meio deles';
    abrir.addEventListener('click', () => {
      host.__verOutros = !host.__verOutros;
      grupo.hidden = !host.__verOutros;
      abrir.setAttribute('aria-expanded', String(host.__verOutros));
    });
    list.appendChild(abrir);
    list.appendChild(grupo);
  }

  // Devolve o foco para onde estava — redesenhar não pode roubar o teclado
  if (activeKey && activeClass) {
    const back = list.querySelector(`.${activeClass.split(' ')[0]}[data-key="${CSS.escape(activeKey)}"]`);
    if (back && !back.disabled) back.focus();
  }
  return true;
}

/** Atualização barata de progresso — roda a cada poucos décimos de segundo. */
function patchProgress({ key, percent, buttonText, substatus }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const shadow = host.__raiz;
  const item = shadow.querySelector(`.item[data-key="${CSS.escape(key)}"]`);
  if (!item) return false;

  const bar = item.querySelector('.bar');
  const progress = item.querySelector('.progress');
  const action = item.querySelector('.action');
  const status = item.querySelector('.status');

  if (bar && progress) {
    if (percent > 0) {
      delete bar.dataset.indeterminate;
      bar.style.width = percent + '%';
      progress.setAttribute('aria-valuenow', String(percent));
    } else {
      bar.dataset.indeterminate = '1';
      progress.removeAttribute('aria-valuenow');
    }
  }
  if (action && buttonText) {
    const icon = action.firstChild;
    action.textContent = '';
    if (icon) action.appendChild(icon);
    action.appendChild(document.createTextNode(buttonText));
  }
  if (status) {
    if (substatus) { status.textContent = substatus; status.dataset.show = '1'; }
    else { status.dataset.show = '0'; }
  }
  return true;
}

/**
 * Desenha a tela de imagens.
 * mundo.executar(renderImages, { queue, imagens, procurando, andamento })
 *
 * `imagens` null mantém as que já estão na tela (atualização só do andamento).
 */
function renderImages({ queue, imagens, procurando, andamento }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const shadow = host.__raiz;
  const svg = host.__svg;
  const barra = shadow.getElementById('img-barra');
  const grade = shadow.getElementById('img-grade');
  if (!barra || !grade) return false;
  const push = a => { try { window[queue].push(a); } catch (e) {} };

  const st = host.__imgs || (host.__imgs = { lista: [], marcadas: new Set(), minimo: 100, tipo: 'todas' });
  if (imagens) {
    st.lista = imagens;
    const existem = new Set(imagens.map(i => i.url));
    for (const u of [...st.marcadas]) if (!existem.has(u)) st.marcadas.delete(u);
  }
  st.andamento = andamento || null;

  const tipoDe = u => {
    const m = u.match(/^data:image\/([a-z]+)/i) || u.split(/[?#]/)[0].match(/\.(jpe?g|png|gif|webp|avif|svg|bmp|ico|heic|jxl)$/i);
    return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : (u.startsWith('canvas:') ? 'png' : '');
  };
  // Sem medida conhecida a imagem aparece: esconder faria a pessoa achar que faltou
  const visiveis = () => st.lista.filter(i =>
    (!i.w || Math.max(i.w, i.h) >= st.minimo) && (st.tipo === 'todas' || tipoDe(i.url) === st.tipo));

  const atualizarBotao = () => {
    const b = shadow.getElementById('img-baixar');
    if (!b) return;
    const vis = visiveis();
    const n = vis.filter(i => st.marcadas.has(i.url)).length;
    b.textContent = '';
    if (st.andamento) {
      b.dataset.parar = '1'; b.disabled = false;
      b.appendChild(svg('close', 15));
      b.appendChild(document.createTextNode(`Parar (${st.andamento.feitas} de ${st.andamento.total})`));
      return;
    }
    delete b.dataset.parar;
    b.disabled = !vis.length;
    b.appendChild(svg('download', 15));
    b.appendChild(document.createTextNode(n ? `Baixar ${n} marcada${n > 1 ? 's' : ''}` : `Baixar todas (${vis.length})`));
    const todas = shadow.getElementById('img-todas');
    if (todas) todas.lastChild.textContent = vis.length && n === vis.length ? 'Desmarcar' : 'Marcar todas';
  };

  const desenhar = () => {
    grade.textContent = '';
    const vis = visiveis();
    if (!vis.length) {
      const v = document.createElement('div');
      v.id = 'img-vazio';
      v.textContent = procurando ? 'Procurando imagens...'
        : (st.lista.length ? 'Nenhuma imagem com este filtro.' : 'Nenhuma imagem encontrada nesta página.');
      grade.appendChild(v);
    }
    for (const i of vis) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'img';
      b.dataset.url = i.url.slice(0, 300);
      b.setAttribute('role', 'checkbox');
      b.setAttribute('aria-checked', st.marcadas.has(i.url) ? 'true' : 'false');
      const info = [i.w ? `${i.w}×${i.h || '?'}` : '', tipoDe(i.url).toUpperCase()].filter(Boolean).join(' · ') || 'imagem';
      b.setAttribute('aria-label', `${i.alt || 'Imagem'}, ${info}`);
      b.title = i.alt || (/^https?:/.test(i.url) ? i.url : '');
      const im = document.createElement('img');
      im.loading = 'lazy'; im.decoding = 'async'; im.alt = '';
      im.addEventListener('error', () => im.replaceWith(Object.assign(svg('imagem', 26), { style: 'margin:29px auto;color:var(--fg-muted)' })));
      if (i.thumb || !i.url.startsWith('canvas:')) im.src = i.thumb || i.url;
      b.appendChild(im);
      const leg = document.createElement('span');
      leg.textContent = info;
      b.appendChild(leg);
      const marca = document.createElement('div');
      marca.className = 'marca';
      marca.appendChild(svg('check', 14));
      b.appendChild(marca);
      b.addEventListener('click', () => {
        if (st.marcadas.has(i.url)) st.marcadas.delete(i.url); else st.marcadas.add(i.url);
        b.setAttribute('aria-checked', st.marcadas.has(i.url) ? 'true' : 'false');
        atualizarBotao();
      });
      grade.appendChild(b);
    }
  };

  if (!barra.childElementCount) {
    const escolha = (id, rotulo, opcoes, valor, aoMudar) => {
      const s = document.createElement('select');
      s.id = id;
      s.setAttribute('aria-label', rotulo);
      for (const [v, t] of opcoes) { const o = document.createElement('option'); o.value = v; o.textContent = t; s.appendChild(o); }
      s.value = String(valor);
      s.addEventListener('change', () => { aoMudar(s.value); desenhar(); atualizarBotao(); });
      barra.appendChild(s);
    };
    escolha('img-minimo', 'Tamanho mínimo',
      [['0', 'Todos os tamanhos'], ['100', 'Maiores que 100 px'], ['400', 'Maiores que 400 px'], ['1000', 'Maiores que 1000 px']],
      st.minimo, v => { st.minimo = parseInt(v, 10); });
    escolha('img-tipo', 'Tipo de imagem',
      [['todas', 'Todos os tipos'], ['gif', 'Só GIF'], ['jpg', 'Só JPG'], ['png', 'Só PNG'], ['webp', 'Só WebP'], ['svg', 'Só SVG']],
      st.tipo, v => { st.tipo = v; });

    const botao = (id, icone, texto, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.id = id; b.className = 'secundario';
      b.appendChild(svg(icone, 14));
      b.appendChild(document.createTextNode(texto));
      b.addEventListener('click', fn);
      barra.appendChild(b);
    };
    botao('img-todas', 'selecionarTudo', 'Marcar todas', () => {
      const vis = visiveis();
      const tudo = vis.every(i => st.marcadas.has(i.url));
      for (const i of vis) if (tudo) st.marcadas.delete(i.url); else st.marcadas.add(i.url);
      desenhar(); atualizarBotao();
    });
    botao('img-procurar', 'retry', 'Procurar de novo', () => push({ action: 'open-images' }));

    const baixar = document.createElement('button');
    baixar.type = 'button';
    baixar.id = 'img-baixar';
    baixar.addEventListener('click', () => {
      if (st.andamento) { push({ action: 'cancel-images' }); return; }
      const vis = visiveis();
      const escolhidas = vis.filter(i => st.marcadas.has(i.url));
      push({ action: 'download-images', urls: (escolhidas.length ? escolhidas : vis).map(i => i.url) });
      baixar.disabled = true;
    });
    barra.appendChild(baixar);
  }

  if (imagens || procurando) desenhar();
  atualizarBotao();
  return true;
}

/** Toast. O contêiner tem aria-live="polite", então o leitor de tela anuncia sem roubar foco. */
/** Aviso de guia redirecionada. `nome` vazio o esconde. */
function renderOriginal({ queue, nome, url }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const shadow = host.__raiz, svg = host.__svg;
  let box = shadow.getElementById('original');
  if (!nome) { if (box) delete box.dataset.show; return true; }
  if (box && box.dataset.show && box.dataset.url === url) return true;
  if (!box) {
    box = document.createElement('div');
    box.id = 'original';
    box.setAttribute('role', 'status');
    shadow.appendChild(box);
  }
  box.textContent = '';
  box.dataset.url = url;
  const push = a => { try { window[queue].push(a); } catch (e) {} };

  const aviso = document.createElement('span');
  aviso.textContent = 'Guia redirecionada';
  box.appendChild(aviso);

  const voltar = document.createElement('button');
  voltar.type = 'button';
  voltar.className = 'voltar';
  voltar.title = url;
  voltar.replaceChildren(svg('back', 15));
  const rotulo = document.createElement('span');
  rotulo.textContent = 'Voltar para ' + nome;
  voltar.appendChild(rotulo);
  voltar.addEventListener('click', () => { voltar.disabled = true; push({ action: 'voltar-original' }); });
  box.appendChild(voltar);

  const fechar = document.createElement('button');
  fechar.type = 'button';
  fechar.className = 'dispensar';
  fechar.setAttribute('aria-label', 'Ficar nesta página');
  fechar.title = 'Ficar nesta página';
  fechar.replaceChildren(svg('close', 15));
  fechar.addEventListener('click', () => { delete box.dataset.show; push({ action: 'dispensar-original' }); });
  box.appendChild(fechar);
  box.dataset.show = '1';
  return true;
}

function showToastFn({ message, type }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const box = host.__raiz.getElementById('toasts');
  if (!box) return false;

  const icons = { success: 'check', error: 'alert', info: 'download' };
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.dataset.type = type;
  toast.appendChild(host.__svg(icons[type] || 'download', 15));
  const span = document.createElement('span');
  span.textContent = message;
  toast.appendChild(span);
  box.appendChild(toast);

  setTimeout(() => toast.remove(), 4400);
  while (box.children.length > 4) box.removeChild(box.firstChild);
  return true;
}

/**
 * Desenha a tela de configurações a partir do estado real do Node.
 * mundo.executar(renderSettings, { config, sample, canPick, queue })
 */
function renderSettings({ config, sample, canPick, queue }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const shadow = host.__raiz;
  const box = shadow.getElementById('settings');
  const svg = host.__svg;
  if (!box) return false;

  const push = a => { try { window[queue].push(a); } catch (e) {} };
  box.textContent = '';

  // Cada grupo diz numa frase para que serve
  const grupo = (titulo, intro) => {
    const g = document.createElement('div');
    g.className = 'grupo';
    const h = document.createElement('h3');
    h.textContent = titulo;
    g.appendChild(h);
    if (intro) {
      const p = document.createElement('p');
      p.className = 'intro';
      p.textContent = intro;
      g.appendChild(p);
    }
    box.appendChild(g);
    return g;
  };

  // O que pouca gente precisa mexer fica recolhido
  const mais = (pai, titulo) => {
    const d = document.createElement('details');
    d.className = 'mais';
    const s = document.createElement('summary');
    s.appendChild(svg('chevron', 14));
    s.appendChild(document.createTextNode(titulo));
    d.appendChild(s);
    const dentro = document.createElement('div');
    d.appendChild(dentro);
    pai.appendChild(d);
    return dentro;
  };

  const campo = (pai, rotulo, dica) => {
    const c = document.createElement('div');
    c.className = 'campo';
    const l = document.createElement('label');
    l.textContent = rotulo;
    c.appendChild(l);
    pai.appendChild(c);
    if (dica) {
      const d = document.createElement('span');
      d.className = 'dica';
      d.textContent = dica;
      c.__dica = d;
    }
    return c;
  };

  const fecharCampo = c => { if (c.__dica) c.appendChild(c.__dica); };

  const numero = (pai, key, rotulo, min, max, dica) => {
    const c = campo(pai, rotulo, dica);
    const i = document.createElement('input');
    i.type = 'number';
    i.className = 'controle';
    i.min = String(min); i.max = String(max); i.step = '1';
    i.value = String(config[key]);
    i.id = 'cfg-' + key;
    c.querySelector('label').setAttribute('for', i.id);
    // 'change' e não 'input': commitar a cada tecla mandaria valores pela metade
    i.addEventListener('change', () => {
      let v = parseInt(i.value, 10);
      if (isNaN(v)) v = config[key];
      v = Math.max(min, Math.min(max, v));
      i.value = String(v);
      push({ action: 'set-config', key, value: v });
    });
    c.appendChild(i);
    fecharCampo(c);
    return i;
  };

  const interruptor = (pai, key, rotulo, dica) => {
    const l = document.createElement('label');
    l.className = 'switch';
    const i = document.createElement('input');
    i.type = 'checkbox';
    i.checked = Boolean(config[key]);
    const t = document.createElement('span');
    t.className = 'trilho';
    const texto = document.createElement('span');
    texto.className = 'texto';
    texto.appendChild(document.createTextNode(rotulo));
    if (dica) {
      const s = document.createElement('small');
      s.textContent = dica;
      texto.appendChild(s);
    }
    i.addEventListener('change', () => push({ action: 'set-config', key, value: i.checked }));
    l.appendChild(i); l.appendChild(t); l.appendChild(texto);
    pai.appendChild(l);
    return i;
  };

  // ---------- Pasta ----------
  const gPasta = grupo('Onde salvar');
  const cPasta = campo(gPasta, 'Pasta dos downloads');
  const linha = document.createElement('div');
  linha.className = 'pasta';
  const inPasta = document.createElement('input');
  inPasta.type = 'text';
  inPasta.className = 'controle';
  inPasta.id = 'cfg-outputDir';
  inPasta.value = config.outputDir || '';
  inPasta.spellcheck = false;
  cPasta.querySelector('label').setAttribute('for', inPasta.id);

  const aviso = document.createElement('div');
  aviso.className = 'aviso';
  aviso.replaceChildren(svg('alert', 13));
  const avisoTexto = document.createElement('span');
  aviso.appendChild(avisoTexto);

  inPasta.addEventListener('change', () => {
    push({ action: 'set-config', key: 'outputDir', value: inPasta.value.trim() });
  });
  inPasta.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') inPasta.blur(); });

  const btnEscolher = document.createElement('button');
  btnEscolher.type = 'button';
  btnEscolher.className = 'btn-aux';
  btnEscolher.setAttribute('aria-label', 'Escolher pasta');
  btnEscolher.title = 'Escolher pasta';
  btnEscolher.replaceChildren(svg('folder', 17));
  btnEscolher.disabled = !canPick;
  btnEscolher.addEventListener('click', () => {
    btnEscolher.disabled = true;
    push({ action: 'pick-folder' });
  });

  const btnAbrir = document.createElement('button');
  btnAbrir.type = 'button';
  btnAbrir.className = 'btn-aux';
  btnAbrir.setAttribute('aria-label', 'Abrir pasta no explorador');
  btnAbrir.title = 'Abrir pasta';
  btnAbrir.replaceChildren(svg('external', 16));
  btnAbrir.addEventListener('click', () => push({ action: 'open-folder' }));

  linha.appendChild(inPasta);
  linha.appendChild(btnEscolher);
  linha.appendChild(btnAbrir);
  cPasta.appendChild(linha);
  cPasta.appendChild(aviso);
  if (config.folderError) { avisoTexto.textContent = config.folderError; aviso.dataset.show = '1'; }
  if (!canPick) {
    const d = document.createElement('span');
    d.className = 'dica';
    d.textContent = 'Seletor de pastas indisponível neste sistema — digite o caminho.';
    cPasta.appendChild(d);
  }

  // ---------- Downloads ----------
  const gDl = grupo('Downloads');

  const cQual = campo(gDl, 'Qualidade', 'Quando o vídeo tem várias e você não escolhe outra na lista.');
  const selQual = document.createElement('select');
  selQual.className = 'controle';
  selQual.id = 'cfg-quality';
  for (const [v, t] of [['highest', 'Maior disponível'], ['lowest', 'Menor disponível']]) {
    const o = document.createElement('option');
    o.value = v; o.textContent = t;
    selQual.appendChild(o);
  }
  selQual.value = config.quality;
  selQual.addEventListener('change', () => push({ action: 'set-config', key: 'quality', value: selQual.value }));
  cQual.querySelector('label').setAttribute('for', selQual.id);
  cQual.appendChild(selQual);
  fecharCampo(cQual);

  const velocidade = mais(gDl, 'Velocidade e tentativas');
  numero(velocidade, 'maxConcurrentDownloads', 'Downloads ao mesmo tempo', 1, 10, 'Os outros esperam na fila.');
  numero(velocidade, 'threads', 'Conexões por arquivo', 1, 16, 'Mais conexões baixam arquivos grandes mais rápido. Alguns sites recusam se forem muitas.');
  numero(velocidade, 'segmentThreads', 'Pedaços ao mesmo tempo', 1, 16, 'Para vídeos em partes: quantos pedaços baixa de uma vez.');
  numero(velocidade, 'retryAttempts', 'Tentativas quando a internet falha', 1, 15, 'Depois disso o item fica com "Tentar de novo".');

  // ---------- Captura ----------
  const gCap = grupo('O que aparece na lista', 'Vídeos sempre aparecem. Aqui você escolhe o resto.');
  interruptor(gCap, 'captureAudio', 'Áudios', 'Música e som avulsos: mp3, m4a, aac, opus, flac.');
  interruptor(gCap, 'captureSubtitles', 'Legendas', 'Arquivos vtt, srt e ass.');
  const capMais = mais(gCap, 'Detecção avançada');
  interruptor(capMais, 'mimeWatch', 'Achar vídeos sem extensão no link', 'Olha o tipo que o servidor informa. Pega vídeos de sites que escondem o formato.');
  interruptor(capMais, 'mseCapture', 'Gravar vídeos que não têm link', 'Para players que montam o vídeo aos pedaços: grava enquanto toca.');

  // ---------- Navegador ----------
  const gNav = grupo('Abas', 'Para o navegador abrir rápido mesmo com muitas abas.');
  interruptor(gNav, 'abasSobDemanda', 'Carregar só a aba que eu abrir', 'Ao abrir o navegador ou uma sessão guardada, as outras ficam em espera e quase não gastam memória. Carregam quando você clica nelas.');

  // ---------- Pânico ----------
  const gPan = grupo('Botão de pânico', 'Um gesto rápido troca o navegador por telas de trabalho, e os vídeos param. Para voltar: ícone do GrabAnything na bandeja, perto do relógio.');
  interruptor(gPan, 'atalhoPanico', 'Ligado', 'Bata 3 vezes rápido numa tecla, alterne duas teclas, gire a roda do mouse para cima e para baixo, ou bata a mão no teclado.');
  const treinar = document.createElement('button');
  treinar.type = 'button';
  treinar.className = 'secundario treinar';
  treinar.textContent = 'Treinar e ajustar os gestos';
  treinar.title = 'Abre uma página para praticar: ela mostra o tempo de cada tentativa e acha o ajuste do seu ritmo. Não esconde nada.';
  treinar.addEventListener('click', () => { treinar.disabled = true; push({ action: 'abrir-treino' }); setTimeout(() => { treinar.disabled = false; }, 3000); });
  gPan.appendChild(treinar);
  const cNiv = campo(gPan, 'Sensibilidade');
  const fNiv = document.createElement('div');
  fNiv.className = 'tokens';
  for (const [nivel, nome, dica] of [['facil', 'Dispara fácil', 'Aceita gestos lentos; pode disparar sem querer'], ['normal', 'Normal', 'O padrão'], ['exigente', 'Exigente', 'Só gestos rápidos e mais longos']]) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'token'; b.textContent = nome; b.title = dica;
    b.addEventListener('click', () => push({ action: 'panico-nivel', nivel }));
    fNiv.appendChild(b);
  }
  cNiv.appendChild(fNiv);
  const gestos = mais(gPan, 'Ajustar cada gesto');
  const gesto = (key, rotulo, dica, quantos, limQ, tempo, rotT, limT) => {
    interruptor(gestos, key, rotulo, dica);
    const d = document.createElement('div');
    d.className = 'linha-dupla';
    gestos.appendChild(d);
    numero(d, quantos, key === 'panicoRoda' ? 'Giradas' : key === 'panicoMao' ? 'Teclas juntas' : 'Toques', ...limQ);
    numero(d, tempo, rotT, ...limT);
  };
  const PAUSA = 'Pausa máxima (ms)';
  gesto('panicoUma', 'Uma tecla repetida', 'F F F', 'panicoUmaToques', [2, 8], 'panicoUmaPausa', PAUSA, [100, 1200]);
  gesto('panicoDuas', 'Duas teclas alternadas', 'J K J K', 'panicoDuasToques', [4, 10], 'panicoDuasPausa', PAUSA, [100, 1200]);
  gesto('panicoRoda', 'Roda do mouse', 'Cima e baixo, depressa', 'panicoRodaGiros', [3, 12], 'panicoRodaPausa', PAUSA, [100, 1200]);
  gesto('panicoMao', 'Mão no teclado', 'Várias teclas de uma vez', 'panicoMaoTeclas', [3, 8], 'panicoMaoJanela', 'Tempo entre elas (ms)', [15, 150]);
  interruptor(gestos, 'panicoCampo', 'Também escrevendo num campo', 'Só mão no teclado e Esc ou Ctrl repetidos, para "kkk" não disparar.');
  const TELAS_PANICO = [
    ['editor', 'Editor de código', 'Qualquer tecla continua o código, com o cursor piscando.'],
    ['planilha', 'Planilha de custos', 'Qualquer tecla preenche a próxima célula, e os totais se atualizam.'],
    ['email', 'E-mail', 'Qualquer tecla continua a resposta; pronta, ela é enviada e abre a próxima.'],
    ['painel', 'Painel de resultados', 'Gráficos e números do dia.'],
  ];
  const cTelas = campo(gPan, 'Telas que aparecem', 'Cada uma numa aba, já carregada. A da estrela fica na frente.');
  const escolhidas = Array.isArray(config.panicoTelas) ? config.panicoTelas.slice() : [];
  const mandarTelas = lista => push({ action: 'set-config', key: 'panicoTelas', value: lista });
  for (const [nome, rotulo, dica] of TELAS_PANICO) {
    const linha = document.createElement('div');
    linha.className = 'tela-linha';
    const l = document.createElement('label');
    l.className = 'switch';
    const i = document.createElement('input');
    i.type = 'checkbox';
    i.checked = escolhidas.includes(nome);
    const t = document.createElement('span');
    t.className = 'trilho';
    const texto = document.createElement('span');
    texto.className = 'texto';
    texto.appendChild(document.createTextNode(rotulo));
    const s = document.createElement('small');
    s.textContent = dica;
    texto.appendChild(s);
    i.addEventListener('change', () => mandarTelas(i.checked ? [...escolhidas, nome] : escolhidas.filter(x => x !== nome)));
    l.appendChild(i); l.appendChild(t); l.appendChild(texto);
    const frente = document.createElement('button');
    frente.type = 'button';
    frente.className = 'btn-aux estrela';
    const naFrente = escolhidas[0] === nome;
    frente.textContent = naFrente ? '★' : '☆';
    frente.setAttribute('aria-pressed', String(naFrente));
    frente.setAttribute('aria-label', naFrente ? `${rotulo}: na frente` : `Pôr ${rotulo} na frente`);
    frente.title = naFrente ? 'Fica na frente' : 'Pôr na frente';
    frente.addEventListener('click', () => mandarTelas([nome, ...escolhidas.filter(x => x !== nome)]));
    linha.appendChild(l); linha.appendChild(frente);
    cTelas.appendChild(linha);
  }
  fecharCampo(cTelas);
  const cTela = campo(gPan, 'Página sua (opcional)', 'Abre numa aba depois das telas. Pode ser um projeto seu, como http://localhost:3000. Fora do ar ao abrir o programa, fica de fora.');
  const inTela = document.createElement('input');
  inTela.type = 'text'; inTela.className = 'controle'; inTela.id = 'cfg-panicoTela'; inTela.spellcheck = false;
  inTela.placeholder = 'http://localhost:3000';
  inTela.value = config.panicoTela || '';
  inTela.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') inTela.blur(); });
  inTela.addEventListener('change', () => push({ action: 'set-config', key: 'panicoTela', value: inTela.value.trim() }));
  cTela.querySelector('label').setAttribute('for', inTela.id);
  cTela.appendChild(inTela);
  fecharCampo(cTela);

  // ---------- Página ----------
  const gPag = grupo('Limpeza da página', 'O que atrapalha ver o vídeo.');
  interruptor(gPag, 'tirarBorrado', 'Tirar borrados', 'De vídeos e imagens que a página borra. Imagem que já vem borrada do site não tem como recuperar.');
  interruptor(gPag, 'tirarPopups', 'Tirar popups da frente', 'Só esconde: desligar traz de volta. Não mexe em login, conferência de robô nem verificação exigida.');

  // ---------- Proxy por site ----------
  const rota = config.rota || { proxies: [], sites: [], atual: '' };
  const gProxy = grupo('Sites com verificação', 'Para sites que pedem verificação de idade ou bloqueiam o seu país: eles abrem por outro país (proxy), e só eles.');
  const cProxy = campo(gProxy, 'Proxies', 'Só abrem as páginas dos sites da lista; os downloads saem sempre pelo seu IP normal. Se o primeiro cair, o seguinte assume. Copie o endereço que o serviço deu (ou vários, um por linha) e clique em adicionar: ele não passa pela página aberta.');
  const ficha = (pai, texto, dica, acao, id) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'token';
    if (id) b.id = id;
    b.textContent = texto;
    b.title = dica;
    b.setAttribute('aria-label', dica);
    b.addEventListener('click', () => { b.disabled = true; push(acao); });
    pai.appendChild(b);
    return b;
  };

  const lProxies = document.createElement('div');
  lProxies.id = 'cfg-proxy';
  rota.proxies.forEach((p, i) => {
    const linhaProxy = document.createElement('div');
    linhaProxy.className = 'proxy-linha';
    const t = document.createElement('div');
    t.className = 'proxy-texto';
    const nome = document.createElement('span');
    nome.textContent = p.texto;
    const estado = document.createElement('small');
    estado.textContent = p.falha ? 'Não responde: ' + p.falha : (i === 0 ? 'Em uso. ' : 'Reserva. ') + (p.saida ? 'Sai por: ' + p.saida : 'Descobrindo o país...');
    if (p.falha) estado.className = 'ruim';
    t.appendChild(nome);
    t.appendChild(estado);
    linhaProxy.appendChild(t);
    if (i > 0) ficha(linhaProxy, 'usar primeiro', 'Usar ' + p.texto + ' primeiro', { action: 'proxy-primeiro', id: p.id });
    ficha(linhaProxy, '×', 'Remover ' + p.texto, { action: 'proxy-remover', id: p.id });
    lProxies.appendChild(linhaProxy);
  });
  if (!rota.proxies.length) {
    const vazio = document.createElement('span');
    vazio.className = 'dica';
    vazio.textContent = 'Nenhum proxy configurado.';
    lProxies.appendChild(vazio);
  }
  cProxy.appendChild(lProxies);
  ficha(cProxy, 'Adicionar o endereço copiado', 'Testa e guarda o proxy que está na área de transferência', { action: 'proxy-colar' }, 'proxy-colar');
  fecharCampo(cProxy);

  interruptor(gProxy, 'proxyAuto', 'Trocar sozinho', 'Ao aparecer uma verificação de idade ou de região, apaga os cookies só daquele site e recarrega pelo proxy. Se continuar bloqueado, tenta o próximo da lista.');

  if (rota.atual) {
    const b = ficha(gProxy, 'Abrir ' + rota.atual + ' pelo proxy', rota.proxies.length ? 'Apaga os cookies deste site e recarrega' : 'Configure um proxy primeiro', { action: 'proxy-site' }, 'proxy-site');
    b.disabled = !rota.proxies.length;
  }
  for (const { site, prefere } of rota.sites) {
    const linhaSite = document.createElement('div');
    linhaSite.className = 'proxy-linha';
    ficha(linhaSite, site + ' ×', 'Voltar a abrir ' + site + ' pelo IP normal', { action: 'proxy-tirar', site });
    if (rota.proxies.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'controle';
      sel.setAttribute('aria-label', 'Proxy de ' + site);
      for (const [v, texto] of [['', 'Automático'], ...rota.proxies.map(p => [p.id, (p.saida || p.texto).slice(0, 40)])]) {
        const o = document.createElement('option');
        o.value = v; o.textContent = texto;
        sel.appendChild(o);
      }
      sel.value = prefere;
      sel.addEventListener('change', () => push({ action: 'proxy-preferir', site, id: sel.value }));
      linhaSite.appendChild(sel);
    }
    gProxy.appendChild(linhaSite);
  }

  // ---------- Nome dos arquivos ----------
  const gNome = grupo('Nome dos arquivos');
  const cNome = campo(gNome, 'Modelo', 'Clique nas peças abaixo para montar o nome.');
  const inNome = document.createElement('input');
  inNome.type = 'text';
  inNome.className = 'controle';
  inNome.id = 'cfg-filenameTemplate';
  inNome.value = config.filenameTemplate || '';
  inNome.spellcheck = false;
  cNome.querySelector('label').setAttribute('for', inNome.id);
  cNome.appendChild(inNome);

  const tokens = document.createElement('div');
  tokens.className = 'tokens';
  const previa = document.createElement('div');
  previa.className = 'preview';

  // Prévia local para atualizar enquanto se digita. O nome de verdade é montado
  // no Node (lib/filename.js) — aqui só substituímos e limpamos separadores.
  const atualizarPrevia = () => {
    let out = inNome.value.replace(/\[(\w+)\]/g, (full, nome) => {
      const k = nome.toLowerCase();
      return Object.prototype.hasOwnProperty.call(sample, k) ? sample[k] : full;
    });
    out = out
      .replace(/\s*[-–—_]\s*(?=\s*[-–—_])/g, '')
      .replace(/^\s*[-–—_]+\s*|\s*[-–—_]+\s*$/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    previa.textContent = '';
    previa.appendChild(document.createTextNode('Exemplo: '));
    const b = document.createElement('b');
    b.textContent = (out || 'video') + '.mp4';
    previa.appendChild(b);
  };

  const PECAS = { title: ['título', 'título do vídeo'], site: ['site', 'nome do site'], quality: ['qualidade', 'como 1080P'], type: ['tipo', 'como HLS ou VIDEO'], date: ['data', 'dia do download'], time: ['hora', 'hora do download'] };
  for (const t of Object.keys(sample)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'token';
    const [nomePeca, oQue] = PECAS[t] || [t, t];
    chip.textContent = '+ ' + nomePeca;
    chip.title = `Insere [${t}]: ${oQue}`;
    chip.addEventListener('click', () => {
      const pos = inNome.selectionStart || inNome.value.length;
      inNome.value = inNome.value.slice(0, pos) + '[' + t + ']' + inNome.value.slice(inNome.selectionEnd || pos);
      inNome.focus();
      atualizarPrevia();
      push({ action: 'set-config', key: 'filenameTemplate', value: inNome.value });
    });
    tokens.appendChild(chip);
  }

  inNome.addEventListener('input', atualizarPrevia);
  inNome.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') inNome.blur(); });
  inNome.addEventListener('change', () => push({ action: 'set-config', key: 'filenameTemplate', value: inNome.value }));

  fecharCampo(cNome);
  cNome.appendChild(tokens);
  cNome.appendChild(previa);
  atualizarPrevia();

  // Do que mais se usa para o que menos se usa
  box.append(gPasta, gNome, gDl, gCap, gPag, gNav, gPan, gProxy);
  return true;
}

/**
 * Desenha as sessões em mestre-detalhe: lista à esquerda, abas à direita.
 *
 * As abas vêm no mesmo payload da lista (algumas centenas de linhas, ~100 KB),
 * de propósito: selecionar uma sessão vira troca de tela instantânea, sem
 * esperar o polling de 400 ms fazer a ida e volta até o Node.
 *
 * mundo.executar(renderSessions, { sessoes, queue })
 */
function renderSessions({ sessoes, queue }) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return false;
  const shadow = host.__raiz;
  const svg = host.__svg;
  const barra = shadow.getElementById('sess-barra');
  const lista = shadow.getElementById('sess-lista');
  const detalhe = shadow.getElementById('sess-detalhe');
  if (!barra || !lista || !detalhe) return false;

  const push = a => { try { window[queue].push(a); } catch (e) {} };

  // Cor estável por domínio: o mesmo site tem sempre a mesma marca.
  // Nada de buscar favicon: seriam dezenas de requisições externas partindo
  // da página do usuário.
  const corDoHost = texto => {
    let h = 0;
    for (let i = 0; i < texto.length; i++) h = (h * 31 + texto.charCodeAt(i)) | 0;
    return `hsl(${Math.abs(h) % 360} 45% 42%)`;
  };
  const hostDe = url => {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; }
  };

  // ---------- barra de ações ----------
  if (!barra.childElementCount) {
    const salvar = document.createElement('button');
    salvar.type = 'button';
    salvar.id = 'salvar-sessao';
    salvar.replaceChildren(svg('save', 14));
    salvar.appendChild(document.createTextNode('Guardar as abas abertas'));
    salvar.title = 'Guarda todas as abas abertas agora, para reabrir de uma vez depois';
    salvar.addEventListener('click', () => {
      salvar.disabled = true;
      push({ action: 'save-session' });
      setTimeout(() => { salvar.disabled = false; }, 1500);
    });
    barra.appendChild(salvar);

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.id = 'incluir-historico';

    const importar = document.createElement('button');
    importar.type = 'button';
    importar.className = 'secundario';
    importar.replaceChildren(svg('importar', 14));
    importar.appendChild(document.createTextNode('Importar backup'));
    importar.title = 'Traz conjuntos de abas de um arquivo .json, .html, .csv ou .txt, como o backup de uma extensão de abas';
    importar.addEventListener('click', () => {
      importar.disabled = true;
      push({ action: 'import-sessions', incluirHistorico: chk.checked });
      setTimeout(() => { importar.disabled = false; }, 8000);
    });
    barra.appendChild(importar);

    const consolidar = document.createElement('button');
    consolidar.type = 'button';
    consolidar.className = 'secundario';
    consolidar.id = 'consolidar';
    consolidar.replaceChildren(svg('merge', 14));
    consolidar.appendChild(document.createTextNode('Juntar repetidos'));
    consolidar.title = 'Apaga os conjuntos cujas abas já estão todas dentro de outro conjunto';
    consolidar.addEventListener('click', () => {
      consolidar.disabled = true;
      push({ action: 'consolidate-sessions' });
      setTimeout(() => { consolidar.disabled = false; }, 2000);
    });
    barra.appendChild(consolidar);

    const opcao = document.createElement('label');
    opcao.className = 'opcao-import';
    opcao.title = 'Ao importar, traz também as cópias automáticas que o backup guardou. Costumam ser centenas e quase iguais.';
    const caixa = document.createElement('span');
    caixa.className = 'caixa';
    caixa.replaceChildren(svg('check', 11));
    const rot = document.createElement('span');
    rot.textContent = 'incluir cópias automáticas';
    opcao.appendChild(chk);
    opcao.appendChild(caixa);
    opcao.appendChild(rot);
    barra.appendChild(opcao);
  }
  const btnConsolidar = shadow.getElementById('consolidar');
  if (btnConsolidar) btnConsolidar.disabled = sessoes.length < 2;

  // ---------- seleção ----------
  const anterior = host.__sessaoSel;
  let selecionada = sessoes.find(x => x.id === anterior) || sessoes[0] || null;
  host.__sessaoSel = selecionada ? selecionada.id : null;
  host.dataset.sessSel = selecionada ? '1' : '0';
  host.dataset.sessVazio = sessoes.length ? '0' : '1';

  // ---------- lista ----------
  lista.textContent = '';

  if (!sessoes.length) {
    const vazio = document.createElement('div');
    vazio.id = 'sess-vazio';
    vazio.replaceChildren(svg('layers', 40));
    const p = document.createElement('p');
    p.textContent = 'Nenhum conjunto de abas guardado';
    const small = document.createElement('small');
    small.textContent = 'Clique em "Guardar as abas abertas" para reabrir todas de uma vez depois, ou importe um backup. ' +
      'Ao fechar o navegador, o GrabAnything guarda uma cópia sozinho.';
    vazio.appendChild(p);
    vazio.appendChild(small);
    lista.appendChild(vazio);
    detalhe.textContent = '';
    return true;
  }

  for (const s of sessoes) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'sessao';
    item.dataset.id = s.id;
    item.dataset.auto = s.auto ? '1' : '0';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', selecionada && s.id === selecionada.id ? 'true' : 'false');

    const icone = document.createElement('span');
    icone.className = 'icone';
    icone.replaceChildren(svg('layers', 15));
    item.appendChild(icone);

    const corpo = document.createElement('span');
    corpo.className = 'corpo';
    const nome = document.createElement('span');
    nome.className = 'nome';
    nome.textContent = s.name;
    const sub = document.createElement('span');
    sub.className = 'sub';
    sub.textContent = `${s.tabCount} aba${s.tabCount === 1 ? '' : 's'} · ${s.quando}`;
    corpo.appendChild(nome);
    corpo.appendChild(sub);
    item.appendChild(corpo);
    item.title = `${s.name}\n${s.tabCount} abas · ${s.quando}`;

    const seta = document.createElement('span');
    seta.className = 'seta';
    seta.replaceChildren(svg('chevron', 14));
    item.appendChild(seta);

    item.addEventListener('click', () => {
      host.__sessaoSel = s.id;
      renderSessions({ sessoes, queue });
      detalhe.scrollTop = 0;
    });

    lista.appendChild(item);
  }

  // ---------- detalhe ----------
  detalhe.textContent = '';
  if (!selecionada) return true;

  const topo = document.createElement('div');
  topo.className = 'detalhe-topo';

  const linha = document.createElement('div');
  linha.className = 'detalhe-linha';

  const voltar = document.createElement('button');
  voltar.type = 'button';
  voltar.id = 'voltar-lista';
  voltar.className = 'icon-btn';
  voltar.setAttribute('aria-label', 'Voltar para a lista de sessões');
  voltar.replaceChildren(svg('back', 16));
  voltar.addEventListener('click', () => {
    host.__sessaoSel = null;
    host.dataset.sessSel = '0';
  });
  linha.appendChild(voltar);

  const nomeInput = document.createElement('input');
  nomeInput.className = 'detalhe-nome';
  nomeInput.type = 'text';
  nomeInput.value = selecionada.name;
  nomeInput.setAttribute('aria-label', 'Nome da sessão');
  nomeInput.title = 'Clique para renomear';
  nomeInput.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') nomeInput.blur();
    if (e.key === 'Escape') { nomeInput.value = selecionada.name; nomeInput.blur(); }
  });
  nomeInput.addEventListener('change', () => {
    const novo = nomeInput.value.trim();
    if (!novo || novo === selecionada.name) { nomeInput.value = selecionada.name; return; }
    push({ action: 'rename-session', id: selecionada.id, value: novo });
  });
  linha.appendChild(nomeInput);

  if (selecionada.importada) {
    const selo = document.createElement('span');
    selo.className = 'origem';
    selo.textContent = 'importada';
    if (selecionada.origem) selo.title = 'De ' + selecionada.origem;
    linha.appendChild(selo);
  }
  topo.appendChild(linha);

  const meta = document.createElement('div');
  meta.className = 'detalhe-meta';
  const partes = [`${selecionada.tabCount} aba${selecionada.tabCount === 1 ? '' : 's'}`];
  if ((selecionada.windows || []).length > 1) partes.push(`${selecionada.windows.length} janelas`);
  if (selecionada.mediaCount) partes.push(`${selecionada.mediaCount} mídia${selecionada.mediaCount === 1 ? '' : 's'}`);
  partes.push(selecionada.quando);
  meta.textContent = partes.join(' · ');
  topo.appendChild(meta);

  // Declarados aqui porque as ações da segunda fileira já os usam
  const escolhidas = new Set();
  const marcadores = [];

  const acoes = document.createElement('div');
  acoes.className = 'detalhe-acoes';

  const restaurar = document.createElement('button');
  restaurar.type = 'button';
  restaurar.className = 'restaurar';
  acoes.appendChild(restaurar);

  const excluir = document.createElement('button');
  excluir.type = 'button';
  excluir.className = 'excluir';
  excluir.setAttribute('aria-label', 'Excluir sessão');
  excluir.replaceChildren(svg('trash', 15));
  let armado = null;
  excluir.addEventListener('click', () => {
    if (excluir.dataset.confirmar === '1') {
      clearTimeout(armado);
      host.__sessaoSel = null;
      push({ action: 'delete-session', id: selecionada.id });
      return;
    }
    excluir.dataset.confirmar = '1';
    excluir.textContent = '';
    excluir.replaceChildren(svg('trash', 14));
    excluir.appendChild(document.createTextNode('Confirmar'));
    armado = setTimeout(() => {
      delete excluir.dataset.confirmar;
      excluir.textContent = '';
      excluir.replaceChildren(svg('trash', 15));
    }, 4000);
  });
  acoes.appendChild(excluir);
  topo.appendChild(acoes);

  // --- segunda fileira ---
  const extras = document.createElement('div');
  extras.className = 'detalhe-extras';

  const chip = (icone, texto, titulo) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.replaceChildren(svg(icone, 13));
    b.appendChild(document.createTextNode(texto));
    if (titulo) b.title = titulo;
    extras.appendChild(b);
    return b;
  };

  const urlsEscolhidasOuTodas = () =>
    (escolhidas.size && escolhidas.size < selecionada.tabCount) ? [...escolhidas] : null;

  const novaJanela = chip('novaJanela', 'Nova janela', 'Abre a sessão numa janela separada');
  novaJanela.addEventListener('click', () => {
    novaJanela.disabled = true;
    push({ action: 'restore-session', id: selecionada.id, urls: urlsEscolhidasOuTodas(), modo: 'nova-janela' });
    setTimeout(() => { novaJanela.disabled = false; }, 2000);
  });

  // Fecha as abas abertas: dois cliques, como o excluir
  const substituir = chip('substituir', 'Substituir abertas', 'Fecha as abas abertas e abre as desta sessão');
  let armadoSub = null;
  substituir.addEventListener('click', () => {
    if (substituir.dataset.confirmar === '1') {
      clearTimeout(armadoSub);
      push({ action: 'restore-session', id: selecionada.id, urls: urlsEscolhidasOuTodas(), modo: 'substituir' });
      return;
    }
    substituir.dataset.confirmar = '1';
    substituir.textContent = '';
    substituir.replaceChildren(svg('substituir', 13));
    substituir.appendChild(document.createTextNode('Fechar as abertas e abrir?'));
    armadoSub = setTimeout(() => {
      delete substituir.dataset.confirmar;
      substituir.textContent = '';
      substituir.replaceChildren(svg('substituir', 13));
      substituir.appendChild(document.createTextNode('Substituir abertas'));
    }, 5000);
  });

  const atualizar = chip('atualizar', 'Atualizar', 'Salva as abas abertas agora por cima desta sessão');
  let armadoAtu = null;
  atualizar.addEventListener('click', () => {
    if (atualizar.dataset.confirmar === '1') {
      clearTimeout(armadoAtu);
      push({ action: 'update-session', id: selecionada.id });
      return;
    }
    atualizar.dataset.confirmar = '1';
    atualizar.textContent = '';
    atualizar.replaceChildren(svg('atualizar', 13));
    atualizar.appendChild(document.createTextNode('Sobrescrever esta sessão?'));
    armadoAtu = setTimeout(() => {
      delete atualizar.dataset.confirmar;
      atualizar.textContent = '';
      atualizar.replaceChildren(svg('atualizar', 13));
      atualizar.appendChild(document.createTextNode('Atualizar'));
    }, 5000);
  });

  // Copiar roda inteiro na página: os links já estão aqui, não precisa do Node
  const copiar = chip('copiar', 'Copiar links', 'Copia os endereços para a área de transferência');
  copiar.addEventListener('click', async () => {
    const lista = (selecionada.windows || []).flatMap(j => j.tabs)
      .filter(t => !escolhidas.size || escolhidas.has(t.url))
      .map(t => t.url);
    const texto = lista.join('\n');
    let ok = false;
    try {
      await navigator.clipboard.writeText(texto);
      ok = true;
    } catch (e) {
      // Sem permissão de clipboard: cai no caminho antigo
      try {
        const ta = document.createElement('textarea');
        ta.value = texto;
        ta.style.cssText = 'position:fixed;opacity:0';
        shadow.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (e2) { ok = false; }
    }
    copiar.textContent = '';
    copiar.replaceChildren(svg(ok ? 'check' : 'alert', 13));
    copiar.appendChild(document.createTextNode(ok ? `${lista.length} copiados` : 'Não deu para copiar'));
    setTimeout(() => {
      copiar.textContent = '';
      copiar.replaceChildren(svg('copiar', 13));
      copiar.appendChild(document.createTextNode('Copiar links'));
    }, 2000);
  });

  const marcarTudo = chip('selecionarTudo', 'Marcar todas', 'Marca ou desmarca todas as abas');
  marcarTudo.addEventListener('click', () => {
    const marcarAgora = escolhidas.size < selecionada.tabCount;
    escolhidas.clear();
    for (const cx of marcadores) {
      cx.checked = marcarAgora;
      if (marcarAgora) escolhidas.add(cx.__url);
    }
    atualizarBotao();
  });

  topo.appendChild(extras);
  detalhe.appendChild(topo);

  const atualizarBotao = () => {
    const n = escolhidas.size;
    restaurar.textContent = '';
    restaurar.replaceChildren(svg('restore', 14));
    restaurar.appendChild(document.createTextNode(
      n === 0 ? 'Reabrir todas as abas'
        : n === selecionada.tabCount ? 'Reabrir todas as abas'
          : `Reabrir ${n} selecionada${n === 1 ? '' : 's'}`
    ));
  };

  restaurar.addEventListener('click', () => {
    restaurar.disabled = true;
    const urls = escolhidas.size && escolhidas.size < selecionada.tabCount ? [...escolhidas] : null;
    push({ action: 'restore-session', id: selecionada.id, urls });
    setTimeout(() => { restaurar.disabled = false; }, 2000);
  });

  const janelas = selecionada.windows || [];
  let total = 0;

  janelas.forEach((janela, indice) => {
    if (janelas.length > 1 || janela.anonima) {
      const titulo = document.createElement('div');
      titulo.className = 'janela-titulo';
      titulo.replaceChildren(svg('janela', 12));
      titulo.appendChild(document.createTextNode(`Janela ${indice + 1}${janela.anonima ? ' anônima' : ''} · ${janela.tabs.length}`));
      detalhe.appendChild(titulo);
    }

    for (const aba of janela.tabs) {
      total += 1;
      const linhaAba = document.createElement('div');
      linhaAba.className = 'aba';
      linhaAba.title = aba.url;

      const escolha = document.createElement('label');
      escolha.className = 'escolha';
      const cx = document.createElement('input');
      cx.type = 'checkbox';
      cx.setAttribute('aria-label', 'Incluir esta aba ao reabrir');
      const cxCaixa = document.createElement('span');
      cxCaixa.className = 'caixa';
      cxCaixa.replaceChildren(svg('check', 11));
      cx.addEventListener('change', () => {
        if (cx.checked) escolhidas.add(aba.url); else escolhidas.delete(aba.url);
        atualizarBotao();
      });
      cx.__url = aba.url;
      cx.addEventListener('click', e => e.stopPropagation());
      escolha.addEventListener('click', e => e.stopPropagation());
      escolha.appendChild(cx);
      escolha.appendChild(cxCaixa);
      marcadores.push(cx);
      linhaAba.appendChild(escolha);

      const h = hostDe(aba.url);
      const marca = document.createElement('span');
      marca.className = 'marca';
      marca.style.background = corDoHost(h);
      marca.textContent = (h[0] || '?');
      linhaAba.appendChild(marca);

      const texto = document.createElement('span');
      texto.className = 'texto';
      const t = document.createElement('span');
      t.className = 'titulo';
      t.textContent = aba.title || h;
      const u = document.createElement('span');
      u.className = 'url';
      u.textContent = aba.url.replace(/^https?:\/\//, '');
      texto.appendChild(t);
      texto.appendChild(u);
      linhaAba.appendChild(texto);

      const abrir = document.createElement('span');
      abrir.className = 'abrir';
      abrir.replaceChildren(svg('external', 13));
      linhaAba.appendChild(abrir);

      const tirar = document.createElement('button');
      tirar.type = 'button';
      tirar.className = 'tirar';
      tirar.setAttribute('aria-label', 'Tirar esta aba da sessão');
      tirar.title = 'Tirar da sessão';
      tirar.replaceChildren(svg('close', 13));
      tirar.addEventListener('click', e => {
        e.stopPropagation();          // senão o clique da linha abriria a aba
        push({ action: 'remove-tab', id: selecionada.id, url: aba.url });
      });
      linhaAba.appendChild(tirar);

      // Clique na linha abre só aquela aba — é o atalho mais usado
      linhaAba.addEventListener('click', () => push({ action: 'open-tab', url: aba.url }));

      detalhe.appendChild(linhaAba);
    }
  });

  if (selecionada.tabCount > total) {
    const aviso = document.createElement('div');
    aviso.className = 'truncado';
    aviso.textContent = `Mostrando ${total} de ${selecionada.tabCount} abas. Reabrir traz todas.`;
    detalhe.appendChild(aviso);
  }

  atualizarBotao();
  return true;
}

/** Instala a fila de ações — precisa existir mesmo antes do painel. */
function installQueue(queue) {
  if (!window[queue]) {
    Object.defineProperty(window, queue, { value: [], writable: true, enumerable: false, configurable: true });
  }
  return true;
}

/**
 * Drena a fila e devolve o que estava pendente.
 * Devolve null quando o painel não está na página: ela acabou de navegar, ou o
 * próprio site trocou o documento e o levou junto.
 */
function drainQueue(queue) {
  const host = document.getElementById('vdl-host');
  if (!host || !host.__raiz) return null;
  const q = window[queue];
  if (!q || !q.length) return [];
  const out = q.slice();
  window[queue] = [];
  return out;
}

module.exports = {
  QUEUE,
  HOST_ID,
  STYLE,
  ICONS,
  KIND_ICONS,
  buildUI,
  renderList,
  renderSettings,
  renderSessions,
  renderImages,
  patchProgress,
  showToastFn,
  renderOriginal,
  installQueue,
  drainQueue,
};
