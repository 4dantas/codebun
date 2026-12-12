# Extensões para os agentes

Lightpanda e CodeGraph ficam na tela **Extensões**, junto das conexões dos agentes e das
funcionalidades da IDE. São ferramentas opcionais; não são provedores de modelos.

| Extensão | Uso |
| --- | --- |
| [Lightpanda](lightpanda.md) | Navegar e inspecionar páginas por MCP. |
| [CodeGraph](codegraph.md) | Consultar símbolos, referências e dependências de um projeto indexado localmente. |

Cada cartão mostra instalação, versão, erros e ativação. **Instalar** baixa uma distribuição
oficial e verifica seu SHA-256. Cancelar conserva a instalação anterior. Um executável
compatível já disponível no PATH pode ser usado sem reinstalação.

**Usar nas sessões** controla a integração nas próximas sessões abertas pelo CodeBun.
Não reinicia nem altera as ferramentas de uma sessão em andamento. Uma configuração MCP
própria do usuário tem precedência. Os arquivos de configuração dos agentes não são reescritos.

Para CodeGraph, selecione a pasta no workspace e use **Indexar pasta** no cartão. O índice
é local à pasta e não é criado apenas por abrir Extensões ou ativar a ferramenta. A interface
mostra a pasta escolhida e diferencia a instalação global do estado do índice. Pode-se
cancelar a operação ou atualizar um índice existente.

Um índice incompleto oferece **Recuperar índice**, com orientação para reabrir as
sessões que o estavam usando após a reconstrução. Atualizações normais usam `sync`
e preservam as consultas em andamento. Falhas mostram detalhes da ferramenta para
distinguir falta de acesso, outro processo indexando e dados incompatíveis.

O MCP gerenciado do CodeGraph só entra numa sessão quando há um índice concluído na pasta
exata daquela sessão. Um worktree separado precisa de seu próprio índice: o CodeBun não
substitui silenciosamente seus arquivos pelos resultados do checkout original.

Instalação e indexação não iniciam tarefas pagas nem alteram provedor, modelo ou permissões.
As distribuições gerenciadas funcionam em Linux e macOS x64/arm64; a instalação nativa por
ZIP no Windows não faz parte desta integração. No WSL usa-se o bundle Linux.

Lightpanda produz capturas textuais; use navegador gráfico para conferir o design visual.
CodeGraph mantém atualização pelo watcher/daemon oficial quando seus clientes MCP estão
em uso. Veja as respectivas páginas para limites de processos, indexação e compatibilidade.

## Registro de MCPs e skills

O registro do CodeBun grava `mcps.json` e `skills.json` com permissões `0600`. Valores
literais de variáveis e cabeçalhos MCP ficam no chaveiro do sistema ou em um arquivo privado
quando o chaveiro não está disponível. O JSON guarda os nomes das chaves e campos vazios.
Deixe o campo vazio ao editar uma chave já guardada para conservar seu valor. Ao abrir um
registro antigo, o CodeBun transfere os valores literais para o chaveiro. O segredo do
cliente OAuth também fica no chaveiro. Deixe o campo vazio ao editar para conservar o
segredo guardado. Na API do host, envie `null` para apagar esse segredo.

Comandos, argumentos, URLs, variáveis e cabeçalhos MCP aceitam `${NAME}`,
`${NAME:-padrão}`, `${env:NAME}` e `${workspaceFolder}`. Os valores são resolvidos
na abertura da sessão. Quando uma variável necessária está ausente, a sessão abre sem
aquele servidor e exibe um aviso de sistema. Desligar um MCP ou uma skill para um projeto
aplica-se às sessões daquele projeto, inclusive em seus worktrees.

O host pode testar um MCP gerenciado listando suas ferramentas com um limite de oito
segundos. Também pode descobrir MCPs nas configurações do Claude, Codex, Cursor e
Antigravity. A descoberta preserva referências simples a variáveis e pede que valores
literais de variáveis e cabeçalhos sejam preenchidos ao adicionar o servidor ao registro.

## Servidores MCP na tela Extensões

Em **Extensões → Servidores MCP**, os servidores ficam agrupados por estado de login. **Testar**
consulta as ferramentas disponíveis para a pasta selecionada. Clique na contagem para ver
os nomes e descrições. Atualizar a lista conserva os resultados dos servidores inalterados.
Em **Detalhes**, use **Entrar** para autenticar pelo navegador ou **Sair**
para encerrar o login. O controle **Ligado neste projeto** permite ajustar um servidor global
para a pasta indicada ao lado dele.

O grupo **Sugestões** reúne os servidores do catálogo e os que já estão configurados no
Claude Code, Codex, Cursor ou Antigravity e ainda não estão no CodeBun. Cada servidor aparece
uma vez, com a linha "Já configurado no …" indicando os agentes. A busca nos agentes ocorre ao
abrir Extensões e no botão de atualizar do grupo. **Adicionar** abre uma cópia para revisão.
Preencha as chaves destacadas antes de salvar. O proxy `codebun-proxy` não aparece na lista.
Em **Configurações**, valores guardados no chaveiro aparecem mascarados. Mantenha a máscara
para conservar o valor, digite um substituto ou apague o valor ou a linha para remover a chave.
Prefira referências como `${NOME}` para variáveis de ambiente. Servidores HTTP também aceitam
cabeçalhos e credenciais OAuth opcionais. Marque **Remover client secret** e salve para solicitar
a exclusão dessa credencial.

## Servidores MCP configurados por agentes

O agente principal e os delegados podem adicionar, editar e remover servidores gerenciados
com `update_mcp_server`. O escopo `project` usa a raiz do projeto da sessão do
agente quando `projectPath` é omitido. Adições e remoções aparecem no chat como mensagens
de sistema. A configuração fica disponível nas próximas sessões.

Quando o servidor precisa de uma credencial, `request_secret` abre um cartão privado
na janela nativa. Digite o valor no campo mascarado e escolha **Salvar com segurança**
ou **Cancelar**. O valor fica no chaveiro e não entra no histórico da conversa. O agente
recebe uma referência que só ele pode usar, uma vez, em `env` ou `headers` de
`update_mcp_server`, dentro de 30 minutos. Se o registro falhar, a referência pode ser
usada em uma nova tentativa até expirar. Ela é válida na instância atual do CodeBun.

## Chamadas de ferramentas MCP no chat

`src/domain/mcp-tool-presentation.ts` normaliza nomes como `mcp__servidor__ferramenta`, `functions.mcp__servidor__ferramenta`, `mcp_servidor_ferramenta` e `codebun-spawn_agent`. Na grafia com sublinhado simples, o ACP usa os nomes do catálogo e dos servidores da sessão para reconhecer nomes compostos. O Codex informa o servidor e a ferramenta em campos separados. Quando o ACP informa o tipo de atividade e a localização, o evento conserva o tipo, o caminho e a linha. O caminho vira o alvo usado na lista de arquivos editados.

As ferramentas do CodeBun têm verbos em pt/en (`mcp.<ferramenta>.now` e `.done` em `src/i18n/core.pt.ts` e `src/i18n/core.en.ts`) e um alvo extraído dos argumentos. `tool_call` apresenta a ferramenta interna com os argumentos encaminhados. `tool_search` exibe a consulta com o verbo de busca de ferramentas. O chat resolve o nome do agente quando o alvo é uma referência explícita, como o `task_id` de `wait_agent` ou o `target` de `send_message`.

O `ToolStep` guarda o título da conclusão em `title` e usa os campos opcionais `progress` para o texto em andamento e `server` para o servidor. Ferramentas de terceiros recebem o título `servidor · Ferramenta humanizada`. O Rust escolhe o ícone com `mcp_server_glyph` (`desktop/native/src/design/glyph.rs`), a mesma tabela da tela Extensões. Para dar apresentação própria a uma ferramenta do CodeBun, inclua-a em `codebunToolNames`, em `targetArguments` quando tiver alvo e nos dois dicionários.

## Servidores MCP com login OAuth

Um servidor MCP HTTP que pede login usa **Entrar** em Extensões → Servidores MCP
(comando do host `mcpOAuthStart`). O CodeBun descobre o servidor de autorização pela URL do
servidor (`.well-known/oauth-protected-resource` e `.well-known/oauth-authorization-server`),
registra um client dinâmico quando o servidor não tem `oauth.clientId`, abre o navegador com
PKCE S256 e `state`, e escuta o retorno em `http://127.0.0.1:<porta aleatória>/callback` só
durante o login (até 5 minutos). O listener fecha depois do retorno válido. **Sair**
(`mcpOAuthSignOut`) apaga os tokens.

Tokens, expiração, client registrado e client secret ficam no chaveiro do sistema, nas contas
`mcp/<servidor>/oauth/{accessToken,refreshToken,expiresAt,clientId,clientSecret}`
(`src/adapters/mcp/oauth/`). Credenciais só vão para endereços `https://` ou `http://` da
própria máquina.

Nas sessões, o servidor chega aos agentes como MCP stdio `codebun mcp-relay <servidor>`. O
relay conecta ao servidor remoto, põe `Authorization: Bearer` só nesse último salto e renova o
token cinco minutos antes de expirar ou depois de um 401; o token nunca entra na configuração
dos agentes. Sem login válido, o servidor fica fora da sessão e o chat recebe o aviso
"O servidor MCP X precisa de login" ao abrir a sessão.
