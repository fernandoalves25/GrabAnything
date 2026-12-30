'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { debug } = require('./logger');

/**
 * Abre o seletor de pastas nativo do sistema.
 * Resolve com o caminho escolhido, ou null se o usuário cancelou / não há
 * diálogo disponível (nesse caso o painel cai no campo de texto).
 */
function pickFolder(startIn) {
  if (process.platform === 'win32') return pickWindows(startIn);
  if (process.platform === 'darwin') return pickMac(startIn);
  return pickLinux(startIn);
}

function run(cmd, args, { tudo = false, ...options } = {}) {
  return new Promise(resolve => {
    let saida = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, ...options });
    } catch (e) {
      return resolve(null);
    }
    child.stdout.on('data', c => { saida += c.toString(); });
    child.on('error', () => resolve(null));

    // Diálogo aberto e esquecido não pode travar o programa para sempre
    const limite = setTimeout(() => { try { child.kill(); } catch (e) {} resolve(null); }, 180000);
    child.on('close', () => {
      clearTimeout(limite);
      if (tudo) return resolve(saida.trim() || null);
      const escolhido = saida.trim().split(/\r?\n/).filter(Boolean).pop();
      resolve(escolhido || null);
    });
  });
}

function pickWindows(startIn) {
  // -STA é obrigatório: FolderBrowserDialog não abre em apartment MTA
  const inicial = (startIn || '').replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = 'Escolha a pasta onde salvar os downloads'",
    '$d.ShowNewFolderButton = $true',
    inicial ? `$d.SelectedPath = '${inicial}'` : '',
    '$f = New-Object System.Windows.Forms.Form',
    '$f.TopMost = $true',   // sem isso o diálogo abre atrás do navegador
    'if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    '$f.Dispose()',
  ].filter(Boolean).join('; ');

  return run('powershell', ['-NoProfile', '-STA', '-NonInteractive', '-Command', script]);
}

function pickMac(startIn) {
  const inicial = startIn ? ` default location POSIX file ${JSON.stringify(startIn)}` : '';
  const script = `POSIX path of (choose folder with prompt "Escolha a pasta de downloads"${inicial})`;
  return run('osascript', ['-e', script]);
}

/**
 * Texto que a pessoa copiou. Um endereço com senha digitado no painel poderia ser
 * lido pelo site aberto, que enxerga as teclas; assim ele nem passa pela página.
 */
function textoCopiado() {
  if (process.platform === 'win32') return run('powershell', ['-NoProfile', '-STA', '-NonInteractive', '-Command', 'Get-Clipboard'], { tudo: true });
  if (process.platform === 'darwin') return run('pbpaste', [], { tudo: true });
  return run('xclip', ['-selection', 'clipboard', '-o'], { tudo: true });
}

async function pickLinux(startIn) {
  const zenity = await run('zenity', [
    '--file-selection', '--directory',
    '--title=Escolha a pasta de downloads',
    ...(startIn ? [`--filename=${startIn.replace(/\/?$/, '/')}`] : []),
  ]);
  if (zenity) return zenity;
  return run('kdialog', ['--getexistingdirectory', startIn || process.env.HOME || '/']);
}

/**
 * Abre o seletor de arquivos nativo, com seleção múltipla.
 * Resolve com um array de caminhos (vazio se cancelou).
 */
function pickFiles(options = {}) {
  const { startIn, titulo = 'Escolha os arquivos', extensoes = ['json'] } = options;
  if (process.platform === 'win32') return pickFilesWindows(startIn, titulo, extensoes);
  if (process.platform === 'darwin') return pickFilesMac(titulo, extensoes);
  return pickFilesLinux(startIn, titulo, extensoes);
}

/** Executa e devolve todas as linhas da saída, não só a última. */
function runLines(cmd, args, options = {}) {
  return new Promise(resolve => {
    let saida = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, ...options });
    } catch (e) {
      return resolve([]);
    }
    child.stdout.on('data', c => { saida += c.toString(); });
    child.on('error', () => resolve([]));
    const limite = setTimeout(() => { try { child.kill(); } catch (e) {} resolve([]); }, 180000);
    child.on('close', () => {
      clearTimeout(limite);
      resolve(saida.split(/\r?\n/).map(l => l.trim()).filter(Boolean));
    });
  });
}

function pickFilesWindows(startIn, titulo, extensoes) {
  const filtro = `${extensoes.map(e => e.toUpperCase()).join(', ')}|${extensoes.map(e => '*.' + e).join(';')}|Todos os arquivos|*.*`;
  const inicial = (startIn || '').replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    `$d.Title = '${titulo.replace(/'/g, "''")}'`,
    `$d.Filter = '${filtro}'`,
    '$d.Multiselect = $true',
    '$d.CheckFileExists = $true',
    inicial ? `$d.InitialDirectory = '${inicial}'` : '',
    '$f = New-Object System.Windows.Forms.Form',
    '$f.TopMost = $true',   // senão o diálogo abre atrás do navegador
    'if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileNames | ForEach-Object { Write-Output $_ } }',
    '$f.Dispose()',
  ].filter(Boolean).join('; ');

  return runLines('powershell', ['-NoProfile', '-STA', '-NonInteractive', '-Command', script]);
}

async function pickFilesMac(titulo, extensoes) {
  const tipos = extensoes.map(e => `"${e}"`).join(', ');
  const script =
    `set escolhidos to choose file with prompt ${JSON.stringify(titulo)} of type {${tipos}} with multiple selections allowed\n` +
    'set saida to ""\n' +
    'repeat with f in escolhidos\n  set saida to saida & POSIX path of f & linefeed\nend repeat\nreturn saida';
  return runLines('osascript', ['-e', script]);
}

async function pickFilesLinux(startIn, titulo, extensoes) {
  const zenity = await runLines('zenity', [
    '--file-selection', '--multiple', '--separator=\n',
    `--title=${titulo}`,
    `--file-filter=${extensoes.map(e => '*.' + e).join(' ')}`,
    ...(startIn ? [`--filename=${startIn.replace(/\/?$/, '/')}`] : []),
  ]);
  if (zenity.length) return zenity;
  return runLines('kdialog', ['--multiple', '--separate-output', '--getopenfilename', startIn || process.env.HOME || '/']);
}

/**
 * Valida uma pasta de destino: existe (ou dá para criar) e aceita escrita.
 * Devolve { ok, path, erro }.
 */
function validateFolder(dir) {
  if (!dir || typeof dir !== 'string') return { ok: false, erro: 'Caminho vazio' };

  let alvo;
  try {
    alvo = path.resolve(dir.trim());
  } catch (e) {
    return { ok: false, erro: 'Caminho inválido' };
  }

  try {
    if (!fs.existsSync(alvo)) fs.mkdirSync(alvo, { recursive: true });
  } catch (e) {
    return { ok: false, erro: `Não foi possível criar a pasta: ${e.message}` };
  }

  try {
    if (!fs.statSync(alvo).isDirectory()) return { ok: false, erro: 'O caminho não é uma pasta' };
  } catch (e) {
    return { ok: false, erro: 'Pasta inacessível' };
  }

  // Testa escrita de verdade: permissão negada só aparece na hora de gravar
  const teste = path.join(alvo, '.astala-write-test');
  try {
    fs.writeFileSync(teste, 'x');
    fs.unlinkSync(teste);
  } catch (e) {
    return { ok: false, erro: 'Sem permissão de escrita nessa pasta' };
  }

  debug(`pasta de saída validada: ${alvo}`);
  return { ok: true, path: alvo };
}

module.exports = { pickFolder, pickFiles, validateFolder, textoCopiado };
