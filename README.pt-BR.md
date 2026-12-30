# GrabAnything

[English](README.md) · **Baixar:** o `.zip` pronto para Windows está em [Releases](../../releases/latest): extraia e abra o `grabanything.exe`.

Abre um Chrome de verdade, escuta o que a página carrega e injeta um painel para
baixar qualquer mídia dela: vídeo (HLS, DASH, MP4, `MediaSource`), áudio,
legendas, imagens, GIFs e transmissões ao vivo.

## Feito para os sites que os outros baixadores ignoram

Tube sites, lives da madrugada, fóruns e galerias NSFW são justamente onde a maioria das
ferramentas desiste: player sem link, aviso de "você tem 18 anos?", prévia borrada, popup
em cima de popup e aba que redireciona para anúncio. O GrabAnything foi feito para eles, e
continua discreto.

- **Avisos de idade e popups somem sozinhos**, e miniaturas e prévias borradas voltam nítidas.
- **Galerias inteiras num clique**, no maior tamanho que o site tiver.
- **Perfil de navegador próprio**, longe do seu Chrome do dia a dia: nada no seu histórico
  principal, e as abas anônimas também são guardadas e reabertas.
- **Sites bloqueados no seu país** podem abrir por um proxy, só eles.
- **E para quando alguém chega:** bata três vezes numa tecla. O navegador some, os vídeos
  param e um editor de código toma o lugar, continuando a "digitar" enquanto você aperta as
  teclas.

<p align="center"><a href="docs/video/panico-pt.mp4"><img src="docs/img/panico-3d-pt.gif" alt="Animação: o rapaz assiste a um vídeo, a porta abre, ele bate a mão no teclado sem olhar e a tela vira um editor de código" width="720"></a><br><sub><a href="docs/video/panico-pt.mp4">Ver em HD (MP4)</a></sub></p>

```
grabanything.exe                    # modo normal, sem terminal: navegador + ícone na bandeja
grabanything.exe --terminal         # o mesmo, com um terminal mostrando as mensagens
grabanything.exe --treino           # página para treinar os atalhos de pânico
node download.js              # direto pelo Node (sem bandeja nem pânico se não houver grabanything.exe)
node download.js <url>        # baixa uma URL direto pelo terminal
node download.js --check      # diagnóstico do ambiente
npm test                      # suíte de testes (inclui o programa rodando num Chrome sem janela)
npm test -- --rapido          # só a lógica, sem ffmpeg nem navegador
npm test -- --parte=stream    # uma parte: logica, arquivo, stream, navegador, proxy, conexao ou guias
```

---

## Como usar

1. Duplo clique em `grabanything.exe`: abre sem terminal, só com o ícone na bandeja. Abrir de novo com ele já aberto mostra as janelas (ou abre o navegador, se estiver fechado). Para ver as mensagens, `grabanything.exe --terminal`
2. O Chrome abre. Navegue e reproduza o vídeo.
3. Clique no botão **📥** no canto da página.
4. Escolha a qualidade (quando houver) e clique em **Baixar**.

Os arquivos vão para `downloads/`. O ícone na bandeja abre a pasta, limpa
cookies, cancela downloads e mostra o log.

No cabeçalho do painel há três outras telas: **imagens** (ícone de foto),
**sessões de abas** (camadas) e **configurações** (engrenagem).

O botão 📥 pode ser arrastado. O campo no rodapé do painel aceita colar uma URL
de vídeo, `.m3u8` ou `.mpd` manualmente.

---

## O que ele consegue baixar

| Tipo | Como é detectado | Como é baixado |
|---|---|---|
| **HLS** (`.m3u8`) | rede, proxy de `Blob`, `fetch`/XHR, código da página, respostas JSON | vários segmentos em paralelo (com decriptação AES-128); ao vivo e casos fora do padrão vão pelo ffmpeg |
| **DASH** (`.mpd`) | rede, proxy de `Blob` | segmentos direto do MPD, vídeo e áudio mesclados; vários períodos são emendados |
| **MP4/WebM/MKV/…** | rede, `<video src>`, `<source>`, links da página, código e respostas JSON | multi-thread por Range, com retomada |
| **Áudio** (mp3, m4a, aac, opus, flac…) | extensão ou `Content-Type` | igual ao vídeo |
| **Legendas** (vtt, srt, ass) | `<track>`, rede | download direto |
| **MediaSource** | hook em `appendBuffer`, inclusive em iframes | grava o que o player recebe e remonta pela linha do tempo |
| **`blob:` e WebAudio** | hook em `createObjectURL` e `decodeAudioData` | lê o arquivo de dentro da página |
| **Ao vivo (WebRTC)** | hook em `srcObject` | grava enquanto toca; encerrar no **×** salva |
| **Imagens e GIFs** | varredura da página, na tela de imagens | direto do que o navegador já recebeu |

**Prévias, anúncios e repetidos** ficam num grupo recolhido no fim da lista, para o
vídeo da página não se perder no meio deles. Nada é descartado: se faltar alguma
coisa, abra o grupo.

**Servidor que recusa quem não é navegador:** o download leva os mesmos cabeçalhos que o
Chrome mandou ao tocar o vídeo, inclusive os `sec-*`. Alguns servidores devolvem 403 sem
eles. Um link do código da página que só leva ao site de hospedagem vai para o grupo
recolhido.

**Prévia gratuita:** se o site só libera o começo para quem não pagou, o servidor para de
enviar ali. O programa salva esse trecho e avisa até onde foi.

**Qualidade que pede login:** alguns sites só liberam a maior para quem tem conta. O
item avisa; entre na sua conta no próprio navegador do programa e recarregue.

**O que não dá:** vídeo com DRM (Netflix, Prime Video, Disney+ e afins). Ele chega
criptografado, e o painel avisa quando é o caso.

**`MediaSource` grava o que passou pelo player.** Para o vídeo inteiro, deixe-o
tocar (ou carregar) até o fim. Pular, voltar e trocar de qualidade no meio não
atrapalham: os trechos são postos em ordem, e a troca é emendada sem recodificar.

**Lista por página:** o painel mostra só as mídias da página aberta naquela guia. Trocar
de página limpa a lista, e atualizar pega tudo de novo. Continuam à vista o que está
baixando, até terminar, e os links que você colou. Site que troca de vídeo sem
recarregar a página junta tudo: atualize para limpar.

**Seleção de qualidade:** quando o manifest é um *master playlist*, o painel
mostra todas as resoluções e a maior vem pré-selecionada. Faixas de áudio
separadas (comuns em HLS e DASH) são detectadas e mescladas automaticamente —
sem isso o vídeo sairia mudo.

---

## Imagens

A tela de imagens procura em toda a página e nos iframes: `<img>`, a maior versão
do `srcset`, carregamento preguiçoso, fundos de CSS, miniaturas que apontam para a
foto grande, imagem de destaque, SVG, `canvas`, `blob:` e o que já passou pela
página e saiu dela (carrosséis).

- Clique nas miniaturas para marcar; sem marcar nada, baixa todas do filtro.
- O filtro começa em "acima de 100 px", para esconder ícones.
- Duas ou mais vão para uma pasta própria, `Imagens - <título da página>`.
- Baixar de novo não duplica: arquivo idêntico é aproveitado.
- Página que carrega ao rolar: role até o fim e use **Procurar de novo**.

---

## Robustez

- **Retomada**: download interrompido continua de onde parou, inclusive depois de
  fechar o programa: basta baixar o mesmo vídeo de novo. O `.part` e seu
  `.part.meta.json` guardam o que já chegou. Se o arquivo mudou no servidor,
  recomeça do zero.
- **Retry com backoff**: conexão caindo, 503 passageiro, servidor que ignora
  `Range` — cada caso tem tratamento próprio.
- **Troca de jeito**: se o servidor para de responder no meio, tenta com uma conexão só e
  o link renovado, e depois com um pedido contínuo, como faz o player. Se ele cortar
  sempre no mesmo ponto, o que chegou é fechado num vídeo que abre, com *(parcial)* no
  nome, e o painel diz até onde foi. O `.part` fica, para tentar de novo.
- **Fallback em escada** no ffmpeg: `copy → mp4`, `copy → mkv`, `áudio
  re-encodado`.
- **HLS em paralelo, com rede de segurança**: baixa `segmentThreads` pedaços por vez
  e confere a duração no fim. Se algo não bater, refaz pelo ffmpeg. Precisa de
  espaço temporário do tamanho do vídeo; sem espaço, também vai pelo ffmpeg.
- **Cancelar preserva o que já baixou**: o trecho é fechado como um vídeo que toca,
  em vez de um mp4 sem `moov atom`.
- **Fila com limite** de downloads simultâneos (padrão 3).
- **Erros explicados**: "403 — cookies expirados, recarregue a página" em vez de
  "ffmpeg code 1".
- **Encerramento limpo**: ao sair, o programa espera o ffmpeg fechar os arquivos,
  salva as abas e fecha o Chrome sem forçar. Um segundo Ctrl+C sai na hora.
- **Log** em `logs/app.log`, com rotação em 5 MB.

---

## Popups, borrados e sites com verificação

**Popups e borrados** saem sozinhos (engrenagem → *Limpeza da página*): aviso de
"tenho 18 anos", cookies, newsletter, folha invisível que abre anúncio, e o borrado que
a página aplica em vídeos e imagens. Nada é apagado: desligar a opção traz de volta. O
que você abre com um clique (menu, foto, login) fica. Imagem que já vem borrada do
servidor não tem como recuperar. Google, redes sociais, e-mail e pagamentos ficam de fora.

**Guia redirecionada**: se um anúncio troca a página aberta por outra, o mesmo aviso leva
de volta, mesmo quando o anúncio apagou a original do histórico e o Voltar do Chrome não
a alcança. Link comum que você clica não conta.

**Verificação exigida** (documento, selfie, bloqueio por país) é outro caso. Com um proxy
configurado, o programa reconhece a tela, apaga os cookies **só daquele site**, recarrega
a página pelo proxy e lembra do site para as próximas vezes. Se ele continuar bloqueado,
tenta os outros proxies da lista. Se você tinha login nele,
precisa entrar de novo.

- **Configurar**: copie o endereço que o serviço de proxy deu (ou vários, um por linha) e
  clique em *Adicionar o endereço copiado*, na engrenagem. Ele é lido da área de transferência, e não digitado, porque o
  site aberto enxerga as teclas. Aceita `usuario:senha@host:porta`,
  `host:porta:usuario:senha` e `socks5://...`. O endereço é testado antes de salvar (HTTP
  e SOCKS5), e o painel mostra de que país o proxy sai. Na primeira vez, feche e abra o programa.
- **Vários proxies**: o primeiro da lista é o usado; se ele cair, o seguinte assume na
  hora, e o que caiu volta a ser tentado depois de 5 minutos. Cada site pode ter o seu. Se
  nenhum responder, a página falha: ela nunca abre pelo seu IP sem você saber.
- **Fuso e WebRTC**: as abas que saem pelo proxy usam o fuso do lugar dele, e o WebRTC
  delas fica sem saída, porque revelaria o seu IP. Câmera ao vivo por WebRTC não toca
  nesses sites. Nos outros nada muda.
- **O endereço não se perde**: site bloqueado costuma jogar a guia numa página genérica, de
  bloqueio ou de idade. O programa guarda o endereço que você pediu e é ele que abre pelo
  proxy. Sem proxy, aparece no topo o aviso *Guia redirecionada*, com o botão de voltar,
  que continua lá enquanto você passa pela verificação e cai na capa.
- **Downloads nunca passam pelo proxy**: saem sempre pelo seu IP normal. Alguns sites
  prendem o link ao IP que abriu a página; aí o download é recusado, e o painel diz isso.
- **Aviso de 18 anos com botão de entrar** não aciona o proxy.
- **Conferência de robô** (Cloudflare e afins) o programa não toca: responda na tela.
- Na engrenagem dá para abrir um site pelo proxy à mão, ou tirá-lo da lista.

O endereço, com a senha, fica no `settings.json` deste computador. Não aparece no painel
nem no registro.

---

## Tela de pânico (Windows)

Com o navegador na frente, bata **3 vezes rápido numa tecla**, ou alterne **duas teclas 2
vezes** (`J K J K`), ou gire a **roda do mouse para cima e para baixo 3 vezes**, ou **bata a mão** em várias teclas de uma vez. O navegador e a janela do programa somem, os vídeos param e aparecem
as telas de trabalho escolhidas na engrenagem (`lib/telas/`: editor de código, planilha de custos, e-mail e painel de resultados; nas três primeiras qualquer tecla continua o que estava sendo escrito), já carregadas num
Chrome separado. Os downloads continuam.

**Ajustes**, na engrenagem e na página de treino: ligar ou desligar cada gesto, quantos toques
e a pausa máxima entre eles, três níveis prontos (*Dispara fácil*, *Normal*, *Exigente*) e se
vale escrevendo num campo. Na engrenagem também dá para escolher a **página que aparece**,
como um projeto seu em `http://localhost:3000`. As chaves do `settings.json` começam com
`panico` (padrões e limites em `lib/gestos.js`).

Para treinar: `grabanything.exe --treino` abre uma página que usa o mesmo reconhecimento, mostra o
tempo de cada tentativa e explica por que uma não valeu.

Para voltar: ícone da bandeja → *Esconder / Mostrar Tudo*. Escrevendo num campo ("kkk"),
só valem Esc ou Ctrl 3 vezes. Não vale na barra de endereço, nem para setas, Tab, volume e
apagar. Se o programa cair com
tudo escondido, as janelas reaparecem.

---

## Configuração

A maior parte dos ajustes fica no **painel**: clique em 📥, depois no ícone de
engrenagem. Dá para escolher a pasta de destino pelo seletor nativo do sistema,
mudar qualidade padrão, número de conexões, o que capturar e o modelo de nome
dos arquivos. Tudo é salvo em `settings.json` na hora.

### Modelo de nome dos arquivos

Campos disponíveis: `[title]` `[site]` `[quality]` `[type]` `[date]` `[time]`.
Padrão: `[title] - [site] - [quality]`. Campos vazios somem junto com os
separadores ao redor, então `[title] - [site]` num item sem site vira só o
título. A tela de configurações mostra uma prévia enquanto você digita.

### settings.json

Também dá para editar o arquivo à mão (veja `settings.example.json`). As chaves
que não aparecem no painel — caminho do navegador, caminho do ffmpeg, porta CDP,
perfil — só existem aqui. Tudo é opcional.

```json
{
  "outputDir": "downloads",
  "quality": "highest",
  "threads": 4,
  "maxConcurrentDownloads": 3,
  "chromePath": null,
  "ffmpegPath": null,
  "debugPort": 9222
}
```

| Chave | Padrão | O que faz |
|---|---|---|
| `outputDir` | `downloads` | onde os arquivos são salvos |
| `quality` | `highest` | `highest` ou `lowest` — usado quando você não escolhe na interface |
| `threads` | `4` | conexões paralelas por arquivo |
| `segmentThreads` | `6` | segmentos HLS/DASH baixados em paralelo |
| `maxConcurrentDownloads` | `3` | downloads simultâneos |
| `chunkSize` | `4 MB` | tamanho máximo de cada pedaço no download por Range; arquivos menores são divididos para ocupar todas as conexões |
| `retryAttempts` | `5` | tentativas por pedaço |
| `mseCapture` | `true` | grava chunks de `MediaSource` |
| `mseMaxBytes` | `1.5 GB` | teto do gravador MSE |
| `captureAudio` / `captureSubtitles` | `true` | capturar áudio avulso e legendas |
| `minVideoSize` / `minAudioSize` | `100 KB` / `15 KB` | abaixo disso a rede é ignorada (prévias, anúncios) |
| `mimeWatch` | `true` | detectar mídia por `Content-Type`, sem depender da extensão |
| `filenameTemplate` | `[title] - [site] - [quality]` | modelo de nome dos arquivos |
| `tirarPopups` / `tirarBorrado` | `true` | limpar a página |
| `proxies` | `[]` | proxies usados só para abrir os sites de `proxySites`, em ordem de preferência |
| `proxyPorSite` | `{}` | qual proxy cada site prefere (o programa preenche) |
| `proxyAuto` | `true` | trocar sozinho quando o site exigir verificação |
| `proxySites` | `[]` | sites que abrem pelo proxy (o programa preenche) |
| `chromePath` | auto | caminho do navegador |
| `ffmpegPath` / `ffprobePath` | auto | caminho dos binários |
| `debugPort` | `9222` | porta CDP |
| `userDataDir` | `chrome-profile` | pasta de dados do navegador |
| `profileDirectory` | `null` | perfil dentro dela (`Default`, `Profile 1`…) |
| `tray` | `true` | mostrar o ícone na bandeja do sistema |

Valor inválido é ignorado com um aviso ao iniciar. Se o arquivo inteiro estiver
ilegível, o programa usa os padrões e guarda uma cópia em `settings.json.corrompido`.

Qualquer chave também aceita variável de ambiente: `ASTALA_OUTPUT_DIR`,
`ASTALA_THREADS`, `ASTALA_DEBUG_PORT`, `ASTALA_QUALITY`, etc. Override de
ambiente vale só naquela execução — ele nunca é gravado no `settings.json`.

`ASTALA_DATA_DIR` muda de uma vez a pasta de tudo que é dado (ajustes, sessões,
perfil, downloads e logs). É o que os testes usam para não tocar nos seus.

---

## Sessões de abas

O painel tem uma tela de sessões (ícone de camadas no cabeçalho) que salva e
restaura conjuntos de abas — a mesma ideia do Session Buddy, mas embutida, sem
depender de extensão. A diferença é que aqui cada aba também guarda **quantas
mídias** foram capturadas nela.

A tela é mestre-detalhe, como a da extensão: a lista das sessões à esquerda, a
prévia das abas da selecionada à direita. Cada aba mostra título, endereço e uma
marca colorida derivada do domínio.

- **Salvar abas abertas** — fotografa todas as abas, agrupadas por janela. As guias
  anônimas entram também, marcadas como *Janela anônima*, e reabrem anônimas, sem os
  logins de antes. O endereço delas fica gravado na sessão: exclua a sessão, ou tire a
  aba, se não quiser esse registro.
- **Clicar numa aba da prévia** — abre só aquela.
- **Marcar abas** (ou *Marcar todas*) — o botão vira *Reabrir N selecionadas*.
  Restaurar 40 abas quando você só quer 3 é ruim. As demais ações respeitam a
  marcação.
- **Reabrir todas** — adiciona às abas atuais; as que já estão abertas são puladas.
- **Nova janela** — abre a sessão numa janela separada, sem misturar.
- **Substituir abertas** — fecha as abas atuais e abre as da sessão. Dois cliques:
  o primeiro arma, o segundo executa.
- **Atualizar** — sobrescreve a sessão salva com as abas abertas agora. Também
  em dois cliques.
- **Copiar links** — joga os endereços na área de transferência (roda na página,
  sem passar pelo Node).
- **Tirar aba** — o × ao passar o mouse remove aquela aba da sessão salva. Tirar
  a última apaga a sessão, e o painel avisa.
- **Abas em espera** — ao abrir o navegador ou reabrir uma sessão, só carrega a aba que
  você ativa. As outras guardam título e endereço e quase não gastam memória
  (engrenagem → *Carregar só as abas que eu ativar*).
- **Renomear** — clique no nome, no topo da prévia.
- **Excluir** — dois cliques (o primeiro pede confirmação).
- **Auto-save** — ao fechar o navegador ou o programa, uma cópia é guardada
  sozinha. Fechar sem querer não custa o conjunto de abas que você levou meia
  hora montando. Ficam as 10 últimas; repetidas não contam.
- **Queda sem aviso** — se o computador travar ou faltar luz, as guias que estavam
  abertas aparecem como uma sessão *Recuperada* na próxima abertura, anônimas incluídas.
  Para isso os endereços ficam em `sessions/abertas.json` enquanto o navegador está aberto.

As abas viajam junto com a lista num payload só (~124 KB para 45 sessões / 722
abas). É de propósito: trocar de sessão vira troca de tela instantânea (~6 ms),
em vez de esperar uma ida e volta até o Node a cada clique.

Abaixo de 860 px de largura a tela vira drill-in: lista, e a prévia ocupa o
painel inteiro com um botão de voltar.

Nenhum favicon é buscado — seriam dezenas de requisições externas partindo da
página onde o painel está injetado. A marca colorida por domínio faz o papel.

Tudo fica em `sessions/sessions.json`.

### Importar backups

**Importar backup** aceita seleção múltipla e é **aditivo**: dá para jogar
quantos arquivos quiser, em quantas vezes quiser. Sessões já conhecidas são
ignoradas, então reimportar o mesmo arquivo não duplica nada.

A identidade de uma sessão é o **conjunto de URLs** que ela contém — ordem das
abas e `#fragmento` não contam. Duas exportações do mesmo conjunto, feitas em
dias diferentes, são reconhecidas como a mesma sessão.

Formatos aceitos:

| Formato | Como é reconhecido |
|---|---|
| **Session Buddy 4** | `format: "nxs.json.v2"` — sessão em `collections[]`, janela em `folders[]`, aba em `links[]` |
| **Session Buddy 3** | `sessions[]` com `windows[].tabs[]` |
| **HTML** | qualquer `<a href>`; `<h1>`–`<h6>` viram grupos (cobre favoritos do Chrome/Firefox) |
| **Markdown** | `[Título](url)`, com `#` como grupo |
| **CSV / TSV** | coluna `url`/`link`/`href`; respeita campos entre aspas |
| **Texto puro** | uma URL por linha; linha em branco separa grupos, linha sem URL vira nome |
| **Deste app** | round-trip do `sessions.json` |
| **Outros JSON** | qualquer coisa com `windows`/`folders`/`groups` → `tabs`/`links`/`items` |

O reconhecimento é pelo **conteúdo**, não pela extensão do arquivo. Um formato
desconhecido que tenha abas com URL é importado do mesmo jeito. Arquivo ilegível
é reportado sem interromper os outros do lote.

### Instantâneos automáticos

Um backup do Session Buddy traz duas coisas: as coleções que você salvou e
centenas de *snapshots* automáticos. Num backup real de exemplo: **47 coleções
com 733 abas** contra **500 snapshots com 32.593 abas**.

Importar tudo afogaria o que você salvou de propósito, então os snapshots ficam
de fora por padrão — mas o painel diz quantos ignorou, e há uma caixa de seleção
para incluí-los quando quiser.

### Consolidar

Descarta sessões cujas abas já estão inteiramente contidas em outra — o caso
típico de vários backups do mesmo conjunto ao longo do tempo. A sessão que sobra
é a maior, e um nome escolhido à mão sempre vence um automático.

A decisão **persiste**: reimportar o mesmo backup não ressuscita o que já foi
consolidado (as digitais absorvidas ficam em `sessions/absorvidas.json`). Apagar
esse arquivo desfaz as absorções e permite reimportar tudo de novo.

A operação é idempotente: rodar de novo não muda nada.

---

## Extensões e perfil do navegador

**`--load-extension` não funciona mais.** O Chrome removeu o switch na versão
137 (era abusado por malware) e ele é ignorado em silêncio — testado no Chrome
151, inclusive com `--disable-features=DisableLoadExtensionCommandLineSwitch` e
com o modo de desenvolvedor ligado. Se existir uma pasta `extensions/`, o
`--check` avisa que ela será ignorada em vez de fingir que carregou.

O jeito que funciona é apontar o downloader para um perfil do Chrome que **já
tenha** as extensões instaladas:

```json
{
  "userDataDir": "C:/Users/SEU_USUARIO/AppData/Local/Google/Chrome/User Data",
  "profileDirectory": "Default"
}
```

Com isso o navegador do downloader abre com tudo o que aquele perfil tem:
extensões, logins e cookies. Duas consequências que valem pesar:

- **O Chrome precisa estar completamente fechado** antes de iniciar o
  downloader — dois processos não compartilham o mesmo perfil. Se sobrar
  alguma janela, o programa avisa em vez de falhar de forma obscura.
- O downloader passa a operar dentro do seu perfil principal, com as suas
  sessões. Para sites que exigem login isso é uma vantagem; se preferir
  separar, mantenha o `chrome-profile/` padrão.

Dados de extensão (as sessões salvas do Session Buddy, por exemplo) ficam em
`Local Extension Settings/<id>` e no IndexedDB do perfil — nunca na pasta da
extensão. Copiar só a pasta da extensão traria ela vazia.

---

## Instalação

**Pacote pronto (Windows):** baixe o `GrabAnything-<versão>-windows-x64.zip` em Releases,
extraia e abra o `grabanything.exe`. Já vem com o Node; ajustes, downloads e perfil do navegador
ficam na mesma pasta. Usa o Chrome instalado (ou Edge, que todo Windows tem). Sem FFmpeg,
o programa baixa sozinho na primeira vez (~120 MB, build do gyan.dev, conferido pelo
SHA-256 publicado; `"ffmpegAuto": false` desliga).

**Pelo código:**

- **Node.js 18+** e `npm install`
- **Rust** (`cargo`) para a casca: `npm run casca` cria o `grabanything.exe` na raiz
- **Google Chrome** (ou Edge, Brave, Chromium — detectado automaticamente)
- **FFmpeg**: baixado sozinho na primeira vez, ou `winget install Gyan.FFmpeg`, ou
  `ffmpeg.exe` em `bin/`, ou `ffmpegPath` no `settings.json`

`npm run empacotar` monta o pacote pronto em `dist/`. `node download.js --check`
confirma se está tudo no lugar.

---

## Estrutura

O painel injetado vive num **Shadow DOM fechado**, criado num **mundo JavaScript
isolado** (o mesmo mecanismo das extensões). O Shadow DOM impede que o CSS do site
destrua o layout; o mundo isolado impede que o site leia suas sessões salvas ou
mande ordens ao programa. Os ícones são
SVG (Lucide), o contraste é verificado contra WCAG AA por teste automatizado, e
`prefers-reduced-motion` desliga as animações.

```
download.js              orquestração: navegador, captura, fila, bandeja
casca/                   grabanything.exe (Rust): abre sem terminal, uma cópia só, desenha a
                         bandeja e troca as janelas no pânico
scripts/empacotar.js     monta o pacote pronto (exe + Node + programa)
lib/
  casca.js               conversa com o grabanything.exe
  config.js              configuração (settings.json + env)
  folder.js              seletor de pastas nativo e validação
  logger.js              console + arquivo com rotação
  http.js                requisições, redirects, headers, Range, retry
  manifest.js            parsers de M3U8 e MPD
  fmp4.js                remonta gravações de MediaSource pela linha do tempo
  imagens.js             encontra e baixa as imagens da página
  ffmpeg.js              descoberta do binário, argumentos, progresso, erros
  chrome.js              descoberta e inicialização do navegador
  detect.js              classificação de mídia por URL e Content-Type
  injector.js            scripts que rodam dentro da página
  mundo.js               mundo isolado onde o painel vive, fora do alcance do site
  url.js                 identidade de URLs: mesma mídia, mesmo site
  relevancia.js          separa o vídeo da página de prévias, anúncios e repetidos
  verificacao.js         reconhece verificação exigida, aviso de 18 anos e conferência de robô
  rastro.js              o endereço que a pessoa queria, quando o site a levou para outro
  rota.js                repassador local: proxy só para as páginas dos sites marcados
  proxy.js               lê e mascara o endereço do proxy
  limpeza.js             tira popups e borrados da página
  parcial.js             fecha um download interrompido num vídeo que abre
  abas.js                fecha e reabre abas travadas que impediriam a conexão
  ui.js                  painel injetado (Shadow DOM, ícones SVG, tela de ajustes)
  tray.js                menu da bandeja (quem desenha é o grabanything.exe)
  panico.js              reconhece os gestos e manda o grabanything.exe trocar as janelas
  queue.js               fila com limite de concorrência
  filename.js            nomes de arquivo seguros e sem colisão
  sessions.js            sessões de abas: salvar, importar, consolidar
  downloaders/
    file.js              multi-thread por Range, com retomada e troca de jeito quando a rede falha
    stream.js            HLS e DASH (ffmpeg e nativo)
test/run.js              suíte de testes
test/navegador.js        testes de ponta a ponta, com o programa e o Chrome de verdade
```

---

## Problemas comuns

**"Chrome abriu numa instância já em execução"**
Feche todas as janelas do navegador (confira o Gerenciador de Tarefas) e tente
de novo, ou defina um `userDataDir` só para o downloader.

**"403 Forbidden" no download**
O link expirou. Recarregue a página, reproduza o vídeo de novo e baixe.

**"O servidor recusou o download" com poucos KB**
O site respondeu com uma página de erro em vez do vídeo — normalmente
anti-hotlink. Mesma solução: reproduzir de novo antes de baixar.

**Nada aparece no painel**
Confira `logs/app.log`: a linha `canal de detecção ativo` indica se os
interceptadores subiram. Alguns sites com CSP muito restritiva bloqueiam a
injeção; nesse caso a captura pela rede ainda funciona.

**O painel não aparece em aba nenhuma**
Uma aba travada (um aviso aberto, um anúncio em laço) impede o programa de se conectar ao
Chrome. Depois de uns 20 segundos ele fecha só essa aba, conecta e a reabre no mesmo
endereço. O que estava digitado nela se perde.

**O site pede confirmação de idade ou "verifique que você é humano"**
O aviso de 18 anos sai sozinho. Verificação exigida abre pelo proxy, se houver um
configurado (veja *Popups, borrados e sites com verificação*). A conferência de robô é
com você: responda na página, no navegador do próprio programa.

**Stream com DRM (Widevine/PlayReady)**
Não é possível baixar. A mensagem de erro diz isso explicitamente.

---

`download.js.bak` é a versão anterior do programa, guardada para referência.
