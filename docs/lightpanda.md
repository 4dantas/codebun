# Lightpanda: navegador MCP dos agentes

[Lightpanda](https://github.com/lightpanda-io/browser) oferece um servidor MCP por stdio
(`lightpanda mcp`). Quando instalado e ativado, ele é acrescentado às novas sessões de
agentes abertas pelo CodeBun. Cada sessão inicia um processo próprio. A integração não usa
`lightpanda agent` nem configura um provedor de modelos.

Na IDE, abra **Extensões → Extensões para agentes → Lightpanda**. O cartão permite instalar,
cancelar uma instalação, tentar novamente e ativar **Usar nas sessões**. A mudança vale
para novas sessões; instalar não ativa o navegador automaticamente. Desinstalar remove só o
binário gerenciado, nunca um executável do PATH.

Fontes oficiais:

- [MCP e transporte stdio](https://github.com/lightpanda-io/browser#native-mcp-and-skill);
- [assets, plataformas e requisitos Linux](https://github.com/lightpanda-io/browser#install);
- [desativação da telemetria](https://github.com/lightpanda-io/browser#telemetry);
- [ferramentas e limites da captura de tela](https://lightpanda.io/docs/reference/browser-tools#screenshot);
- [última release e digests dos assets](https://api.github.com/repos/lightpanda-io/browser/releases/latest).

Lightpanda serve para navegar, interagir e inspecionar conteúdo e DOM. Sua ferramenta
`screenshot` produz uma representação textual em PNG, sem imagens, fontes ou cores CSS da
página. Isso não valida a aparência visual de uma interface; essa etapa exige um navegador
com renderização gráfica. A instrução fornecida às sessões explicita essa limitação.

## Código

A detecção, a instalação, a preferência e a preparação da sessão ficam em `src/adapters/browser`; a tela, em `desktop/native/src/screens/extensions`; os testes, em `tests/lightpanda.test.ts`.

O servidor entra na configuração MCP da própria sessão: overrides `mcp_servers` no Codex, `mcpServers` no SDK do Claude Code e `session/new.mcpServers` no ACP. Os arquivos de configuração do usuário não são escritos.

A tela consulta o status durante a instalação, sem sobrepor consultas; cancelar pode ainda responder com a instalação em andamento enquanto os temporários são limpos. O host compartilha uma instância entre conversas e, antes de fechar, cancela a instalação e espera a limpeza.

## Detecção e status

O status é `absent`, `installing` (com progresso), `ready`, `error` ou `unsupported`,
sempre com a preferência `enabled`. Um navegador disponível inclui `source` (`managed` ou
`path`), `version` e `path`. Se uma reinstalação falhar e o navegador anterior ainda funcionar,
o status continua `ready`, com `error` para informar a falha e permitir retry.

A detecção prefere o binário gerenciado em
`$XDG_STATE_HOME/codebun/lightpanda/lightpanda` (por padrão,
`~/.local/state/codebun/lightpanda/lightpanda`) e depois procura no PATH. Cada candidato
precisa ser executável e responder a `lightpanda version`. O cache da versão considera a
identidade e os metadados do arquivo; remoção, substituição e mudança de permissão invalidam
um sucesso anterior.

Os assets oficiais são `lightpanda-{x86_64|aarch64}-{linux|macos}`. Não existe binário nativo
Windows; o uso no WSL segue a instalação Linux. Um binário incompatível é recusado na verificação de versão.

## Instalação gerenciada

1. Consulta a última release estável na API oficial do GitHub. Os metadados têm limite de
   1 MiB; JSON inválido ou asset sem tamanho válido é recusado.
2. Seleciona o asset da plataforma. Sua URL precisa pertencer a
   `https://github.com/lightpanda-io/browser/releases/download/`, com digest `sha256:…`.
   Digest ausente impede o download (`no-digest`).
3. Grava em um `.part` exclusivo no mesmo diretório. As escritas são aguardadas uma a uma;
   falhas de disco encerram a operação. O SHA-256 é calculado durante o fluxo. O tamanho
   recebido precisa corresponder ao publicado e, quando presente, ao `Content-Length`.
4. Verifica o hash, aplica `chmod 755` e executa `lightpanda version`, com telemetria desligada.
   Essa execução tem limite de 10 s e de 4 KiB por saída (stdout e stderr).
5. Prepara os metadados em arquivo temporário e revalida o cancelamento. O `rename` do
   executável é o ponto de publicação: antes dele, falha ou cancelamento mantém o binário
   anterior. Depois dele, o binário validado já está instalado; uma falha ao publicar
   `install.json` é informada sem ocultar o navegador disponível. Esse registro auxiliar não
   forma uma transação atômica junto com o executável.
6. Remove os arquivos temporários da tentativa em sucesso, erro ou cancelamento. Se o processo
   CodeBun for morto abruptamente, arquivos temporários podem sobrar; a detecção nunca os usa.

A instalação tem prazo total de 5 minutos e limite de 256 MiB por asset. O prazo também
interrompe uma transferência que deixou de enviar bytes. Cancelar durante `version` mata o
processo de verificação e impede a publicação. Pedidos de instalação
simultâneos compartilham a operação.

O digest vem da API do GitHub por TLS, a mesma origem dos metadados de release. A conferência
detecta corrupção ou troca do arquivo baixado; não é uma verificação de assinatura independente.

## Ativação e precedência

A preferência `lightpanda` começa desligada e afeta sessões abertas depois da mudança.
O servidor não é injetado se a preferência estiver desligada, o navegador não for
encontrado ou já houver configuração de Lightpanda. Ela é reconhecida pelo nome exato
`lightpanda` (sem diferenciar maiúsculas) ou pelo nome do executável, incluindo os nomes dos
assets oficiais. Nomes como `lightpanda-docs` não bloqueiam a integração automaticamente.

São consultados os MCPs da sessão e os seguintes arquivos, no diretório atual e no diretório
de origem quando distintos:

- Codex: `$CODEX_HOME/config.toml` (padrão `~/.codex/config.toml`) e `.codex/config.toml`
  entre a raiz Git mais próxima e cada diretório da sessão;
- Claude Code: `~/.claude.json`, incluindo `projects[<diretório>]`,
  `$CLAUDE_CONFIG_DIR/settings.json` (padrão `~/.claude/settings.json`), `.mcp.json`
  e `.claude/settings.json`;
- Cursor: `~/.cursor/mcp.json` e `.cursor/mcp.json`;
- Antigravity: `~/.gemini/settings.json`, `~/.gemini/antigravity/mcp_config.json`,
  `~/.gemini/config/mcp_config.json` e `.gemini/settings.json`.

A leitura desses arquivos evita a injeção adicional; não reimplementa toda a resolução de
configurações, políticas gerenciadas ou perfis dos motores. Em particular, configurações
Codex em perfis adicionais ou com marcadores personalizados de raiz não são enumeradas aqui.

O servidor injetado usa `{ type: "stdio", command: <binário>, args: ["mcp"],
env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" } }`. A configuração própria do usuário permanece
sob seu controle, inclusive sua política de telemetria.

## Isolamento e encerramento

Processos stdio distintos mantêm páginas e cookies separados. Isso não é um sandbox de rede,
filesystem ou ambiente: as ferramentas continuam com o acesso do processo. Por exemplo,
`getEnv` pode consultar suas variáveis de ambiente. A integração preserva a configuração de
permissões que o adapter do agente já usa.

O CodeBun não acrescenta um supervisor de processos. Fechar o stdin encerra um processo
ocioso, mas não há garantia de encerramento imediato durante uma ferramenta pendente: a
duração depende da operação e do seu timeout. O fechamento do transporte pelo SDK MCP escala
até SIGKILL quando necessário.

## Testes

```sh
bun test tests/lightpanda.test.ts
LIGHTPANDA_BIN=/caminho/lightpanda bun test tests/lightpanda.test.ts
```

Sem `LIGHTPANDA_BIN`, apenas o teste contra o binário oficial é pulado. Os demais usam
executáveis simulados e servidores locais.
