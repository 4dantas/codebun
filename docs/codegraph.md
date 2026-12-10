# CodeGraph gerenciado para sessões CodeBun

[CodeGraph](https://github.com/colbymchenry/codegraph) fornece inteligência de código
local por MCP. O backend em `src/adapters/codegraph` instala o bundle oficial,
guarda a preferência de ativação e prepara cada nova sessão. Não executa
`codegraph install`, `upgrade`, `uninstall`, scripts remotos ou modelos de IA;
não escreve a configuração dos agentes nem altera provedor, credenciais ou permissões.

## Ciclo de vida

Instalar, ativar e indexar são ações separadas: instalar e indexar não ativam a extensão, e ativar não instala nem indexa. A preparação de uma sessão só acrescenta o servidor MCP e suas instruções. A ativação começa desligada.

Desinstalar desativa o uso em novas sessões e remove os bundles gerenciados sem uso; um executável do PATH nunca é apagado. Os índices `.codegraph` dos projetos permanecem no disco, assim como os daemons do próprio CodeGraph, e sessões existentes não são reiniciadas nem reconfiguradas. Um bundle cujo caminho já foi entregue a uma sessão ou indexação é conservado enquanto o processo host correspondente existir, inclusive em outras janelas, porque o runtime pode carregar arquivos depois.

O estado do executável é independente do estado do índice de cada pasta: uma CLI ausente pode coexistir com um índice pronto. A prontidão do índice deriva do banco atual em cada consulta; um erro registra a última tentativa até um retry bem-sucedido. Se a CLI sair com erro depois de gravar o marcador completo, o resultado é pronto com erro, não sucesso silencioso. O backend nunca grava o marcador de índice completo. A interface localiza as mensagens pelo código de erro; o detalhe técnico é limitado e sem caracteres de controle.

O host compartilha uma instância entre conversas e resolve a pasta em um caminho de workspace autorizado antes de consultar ou indexar. O backend não decide permissões. No encerramento, instalações e indexações são canceladas e aguardadas.

## Instalação e detecção

O diretório padrão é `$XDG_STATE_HOME/codebun/codegraph`, ou
`~/.local/state/codebun/codegraph`. A instalação consulta a API oficial da última
release estável, exige versão válida e seleciona `codegraph-{linux,darwin}-{x64,arm64}.tar.gz`.
Windows nativo retorna `unsupported` para instalação gerenciada; WSL usa o bundle
Linux. Um executável utilizável já no PATH ainda pode ser detectado.

A URL deve corresponder exatamente ao repositório oficial, tag e nome do asset.
O SHA-256 precisa estar no campo `digest` publicado pelo GitHub; não há fallback
para baixar conteúdo sem hash. Metadados têm limite de 1 MiB, download de 256 MiB,
extração de 512 MiB e 20.000 entradas. O prazo da instalação é 5 minutos, e cada prova de versão tem
10 segundos e 4 KiB por saída. A prova executa somente `--version`, com telemetria
e verificação de atualização desligadas, e deve coincidir com a versão da release.

O arquivo compactado é recebido com backpressure e hash incremental. Tamanho
publicado, bytes recebidos e `Content-Length`, quando presente, devem coincidir.
A extração em staging exclusivo valida checksum de cabeçalhos tar, nomes,
diretório superior, limites e término gzip/tar. Aceita somente arquivos regulares
e diretórios ustar; recusa links, travessia de caminhos, entradas especiais e
extensões tar desconhecidas.

Cada bundle verificado recebe `install.json` com versão, tag, asset, URL, SHA-256
e data. É publicado em `versions/<versão>-<uuid>`; a troca atômica do link
`current` é o ponto de commit. Falha ou cancelamento remove staging e versões
não publicadas, sem substituir a instalação anterior. Versões publicadas antigas
são conservadas porque sessões existentes usam seu caminho absoluto e podem
carregar arquivos do runtime depois da atualização. Não há remoção automática
nem alteração de symlinks/PATH do usuário.

A detecção prefere o bundle gerenciado e depois `Bun.which("codegraph")`. Verifica
arquivo executável e `--version`; sucessos são cacheados por inode, dispositivo,
tamanho, timestamps e modo. Abrir o status nunca chama o instalador, o download ou
a inicialização. 

## Índice e MCP por raiz

A inicialização é sempre uma ação explícita. Usa argv, sem shell:
`codegraph init <raiz> --yes` quando não existe banco, quando o arquivo está vazio
ou quando uma consulta SQLite somente leitura confirma que falta a tabela `nodes`;
`codegraph index <raiz> --quiet` para um banco existente incompleto ou cujo schema
não pôde ser lido; `codegraph sync <raiz> --quiet` para atualizar um índice completo.
Erro ao ler schema não significa schema ausente: isso garante que SQLite danificado
use o rebuild, em vez de um `init` que apenas informa que o projeto já foi inicializado.
Assim, atualizar não pede um rebuild destrutivo e a recuperação
não abre prompts quando encontra zero símbolos. O prazo é
10 minutos; stdout/stderr são drenados com retenção limitada a 64 KiB por saída.
Cancelamento encerra o grupo de processos POSIX e aguarda sua saída.

O ambiente de `init/index` fixa `CODEGRAPH_NO_WATCH=0` e
`CODEGRAPH_FORCE_WATCH=1`. Isso impede o offer pós-init que instalaria
hooks Git automaticamente se o watcher estivesse desativado, inclusive em WSL.
Esses overrides não são aplicados ao servidor MCP. `init` cria
`.codegraph/codegraph.db` e `.codegraph/.gitignore`; não altera o `.gitignore` da
raiz, `AGENTS.md`, `CLAUDE.md` ou configurações de agentes. O `.gitignore` interno
pode aparecer como novo arquivo no Git. Em falhas não removemos recursivamente
`.codegraph`: pode conter configuração própria, banco anterior ou dados usados
por outro processo. Uma nova ação explícita recupera índices parciais.

**Recuperação:** o comando `index` recupera bancos com tabela `nodes`, inclusive índices parciais ou antigos sem marcador. Banco vazio ou SQLite sem `nodes` é recuperado automaticamente com `init`, preservando configuração e tabelas próprias preexistentes.

Conteúdo estrangeiro que não seja SQLite é recusado. O backend reconhece
`SQLITE_NOTADB` e arquivos não vazios menores que o header SQLite, conserva o
arquivo e mostra a orientação para preservá-lo em outro local, sem oferecer
recuperação automática ou executar a CLI contra ele.
Somente nesse caso é necessário parar os clientes MCP/daemon e preservar o banco
rejeitado e eventuais arquivos `-wal`/`-shm` em outro local, mantendo a configuração
em `.codegraph`. Com o caminho padrão sem banco, a ação de inicialização
usa `init --yes`. Essa intervenção é do usuário; o backend não move nem apaga o banco
automaticamente.

A prontidão exige o banco SQLite **nessa raiz exata**, tabela `nodes` e
`project_metadata.index_state = 'complete'`, consultados em modo somente leitura.
Diretório vazio, banco vazio/corrompido, índice parcial ou apenas um índice no pai
não habilitam o MCP. Índices antigos sem esse marcador precisam de atualização
explícita. Diretório `.codegraph` ou banco simbólico são recusados. HOME, raiz do
filesystem e caminhos relativos também são recusados.

Quando ativado e pronto, `prepare()` adiciona por sessão:

```json
{
  "codegraph": {
    "type": "stdio",
    "command": "/caminho/absoluto/da/versao/bin/codegraph",
    "args": ["serve", "--mcp", "--path", "/raiz/ativa/de/execucao"],
    "env": {
      "CODEGRAPH_TELEMETRY": "0",
      "CODEGRAPH_NO_UPDATE_CHECK": "1",
      "DO_NOT_TRACK": "1",
      "CODEGRAPH_DIR": ".codegraph",
      "CODEGRAPH_DAEMON_INTERNAL": "",
      "CODEGRAPH_NO_DAEMON": "0",
      "NO_COLOR": "1"
    }
  }
}
```

A raiz é `options.cwd`, nunca `originCwd`; worktrees necessitam de índice próprio.
`CODEGRAPH_DIR=.codegraph` evita que um override herdado selecione outro índice
(inclusive `.codegraph-wsl`). O daemon padrão é mantido para permitir múltiplas
sessões no mesmo projeto; o modo direto admite somente um writer por raiz. O
CodeGraph administra esses processos e seu timeout ocioso, não o instalador.
Índices com watcher desligado continuam dependendo de sync/index explícito; o
backend não instala hooks para contornar essa política.

`sync` mantém o daemon e atende sessões abertas. Recuperar um índice incompleto
com `index` é um rebuild: o upstream para o daemon verificado, recria o banco e
recusa consultas enquanto o rebuild acontece. Sessões já abertas podem continuar
em modo degradado depois disso e precisam reiniciar o MCP para voltar ao daemon
compartilhado. A integração deve informar esse efeito ao oferecer recuperação;
atualizações normais usam `sync` e não pedem esse rebuild.

Configurações próprias ganham precedência, sem escrita: MCP da sessão, Codex
TOML global e camadas de projeto até Git root, Claude global/projeto, Cursor e
Antigravity. São reconhecidos o nome `codegraph`, binário próprio, launcher JS e
pacote npm, inclusive com alias. Configuração ilegível/inválida impede a injeção
opcional. Outros servidores MCP e as roots, modelo e permissões existentes da
sessão são preservados.

**Limite de acesso upstream:** `--path` define o projeto padrão e vence `rootUri`;
não é um sandbox. A ferramenta `codegraph_explore` aceita `projectPath` e pode
consultar outro índice acessível ao processo. O backend não concede acesso novo,
mas também não implementa confinamento adicional do protocolo. O host/runtime
continua responsável pelos limites do workspace autorizado. O CodeBun não força ferramentas além das anunciadas por padrão pelo servidor.

## Fontes e testes

- [CodeGraph no GitHub](https://github.com/colbymchenry/codegraph);
- [API de release e digests](https://api.github.com/repos/colbymchenry/codegraph/releases/latest).

Testes: `bun test tests/codegraph.test.ts`. O teste opcional contra o bundle oficial Linux x64 não baixa nada e confere o SHA-256 antes de executar:

```sh
CODEBUN_TEST_CODEGRAPH_BUNDLE=/tmp/codegraph-linux-x64.tar.gz bun test tests/codegraph-official.test.ts
```
