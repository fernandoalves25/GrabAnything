'use strict';

/**
 * Monta o pacote para baixar e usar sem instalar nada:
 *
 *   dist/GrabAnything/
 *     grabanything.exe          abre o programa (casca em Rust)
 *     runtime/node.exe    o Node que roda o programa
 *     app/                download.js, lib/, node_modules/ ...
 *   dist/GrabAnything-<versão>-windows-x64.zip
 *
 * Ajustes, downloads e perfil do navegador ficam ao lado do grabanything.exe, criados no primeiro
 * uso. O ffmpeg é baixado sozinho na primeira vez. Uso: npm run empacotar
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const RAIZ = path.resolve(__dirname, '..');
const DIST = path.join(RAIZ, 'dist');
const PASTA = path.join(DIST, 'GrabAnything');
const { version } = require(path.join(RAIZ, 'package.json'));
const ZIP = `GrabAnything-${version}-windows-x64.zip`;
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

/** Só o que o programa usa. Nada da pessoa: ajustes, sessões, perfil, downloads e logs ficam de fora. */
const DO_APP = ['download.js', 'treino.js', 'package.json', 'lib', 'node_modules'];

function rodar(cmd, args, opcoes = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true, ...opcoes });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} saiu com ${r.status}`);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('o pacote é para Windows');
  console.log('1/4 casca (grabanything.exe)');
  rodar('cargo', ['build', '--release', '--manifest-path', path.join(RAIZ, 'casca', 'Cargo.toml')]);

  console.log('2/4 copiando o programa');
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(path.join(PASTA, 'runtime'), { recursive: true });
  fs.copyFileSync(path.join(RAIZ, 'casca', 'target', 'release', 'grabanything.exe'), path.join(PASTA, 'grabanything.exe'));
  for (const item of DO_APP) fs.cpSync(path.join(RAIZ, item), path.join(PASTA, 'app', item), { recursive: true });
  for (const doc of ['README.md', 'LICENSE', 'settings.example.json']) {
    if (fs.existsSync(path.join(RAIZ, doc))) fs.copyFileSync(path.join(RAIZ, doc), path.join(PASTA, doc));
  }

  console.log(`3/4 Node ${process.version}`);
  fs.copyFileSync(process.execPath, path.join(PASTA, 'runtime', 'node.exe'));
  const licencaNode = path.join(path.dirname(process.execPath), 'LICENSE');
  const destinoLicenca = path.join(PASTA, 'runtime', 'LICENSE-node.txt');
  if (fs.existsSync(licencaNode)) fs.copyFileSync(licencaNode, destinoLicenca);
  else {
    // Instalado sem a licença ao lado (nvm, por exemplo): a do código-fonte da mesma versão
    const r = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
    if (!r.ok) throw new Error(`licença do Node: HTTP ${r.status}`);
    fs.writeFileSync(destinoLicenca, await r.text());
  }

  // Conferência: nada pessoal pode ter entrado
  const proibidos = ['settings.json', 'sessions', 'chrome-profile', 'downloads', 'logs'];
  for (const p of proibidos) {
    for (const onde of [PASTA, path.join(PASTA, 'app')]) {
      if (fs.existsSync(path.join(onde, p))) throw new Error(`dado pessoal no pacote: ${path.join(onde, p)}`);
    }
  }

  console.log(`4/4 ${ZIP}`);
  rodar(TAR, ['-a', '-cf', ZIP, 'GrabAnything'], { cwd: DIST });
  const mb = fs.statSync(path.join(DIST, ZIP)).size / 1048576;
  console.log(`\nPronto: dist/${ZIP} (${mb.toFixed(1)} MB)`);
}

main().catch(e => { console.error(`\n${e.message}`); process.exit(1); });
