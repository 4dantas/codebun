# Interface

Referência do que a interface nativa (`desktop/native`) oferece. As telas ficam em `desktop/native/src/screens`; a conversa, o compositor e a lista de sessões, nas demais pastas de `desktop/native/src/conversation`. O host (`desktop/src/host`) valida o acesso a arquivos e executa as operações.

## Telas e atalhos

A barra de título alterna entre **Sessões** (a conversa) e **Editor**. As outras telas abrem pelo menu, pela paleta de comandos ou por atalho.

| Atalho | Ação |
|---|---|
| `Ctrl+K`, `F10` | Paleta de comandos |
| `Ctrl+P` | Ir para um arquivo |
| `Ctrl+T` | Ir para um símbolo |
| `F2` | Workspace e pastas |
| `F3` | Sessões |
| `F5` | Orquestrador ao lado do chat |
| `F6` | Uso |
| `F7` | Agente |
| `F8` | Arquivos |
| `Ctrl+B` | Barra lateral |
| `` Ctrl+` `` | Painel inferior |
| `Ctrl+O` / `Ctrl+Shift+O` | Abrir arquivo / pasta |
| `Ctrl+Shift+N` | Nova janela |
| `Ctrl+Shift+X` | Extensões |
| `Ctrl+,` | Configurações |

Há ainda Controle de versão, o Painel (métricas) e o **Quadro**, que são funcionalidades que podem ser desligadas em Extensões.

## Conversa

- **Links locais:** um link para arquivo local abre uma prévia ao lado da conversa; referências de código podem incluir a linha. Links HTTP(S) abrem na aba **Navegador** do painel lateral. Arquivos fora do workspace precisam da autorização pelo seletor de arquivos. Imagens geradas pelo Codex também podem ser abertas a partir da pasta de imagens dele, em modo de leitura. Links relativos de um delegado são resolvidos na pasta de trabalho dele.
- **Imagens no chat.** O desktop mostra miniaturas das imagens geradas pelo Codex e das imagens locais inseridas em um parágrafo Markdown próprio. Um clique abre a imagem no painel lateral. Em um anexo PNG ou JPEG do rascunho, clique em **Anotar…** para desenhar sobre a imagem no quadro à direita. **Aplicar** exibe a cópia anotada no painel e substitui o anexo do rascunho. **Cancelar** descarta os traços.
- **Recursos da conversa.** A aba Recursos reúne os arquivos das respostas, as escritas e edições concluídas, os itens apresentados com `show_in_panel` e os anexos enviados na conversa. Clique em um item para reabri-lo. Na prévia de um arquivo, o clipe o acrescenta ao rascunho.
- **Criar com o chat.** Documento, planilha, apresentação, gráfico e design acrescentam um pedido editável ao rascunho do agente selecionado. Quadro branco abre a área de desenho. Ao alternar entre conversas na mesma janela, cada uma recupera o próprio desenho. **Anexar ao chat** acrescenta ao rascunho uma imagem PNG e uma cópia editável dos elementos visíveis em `.excalidraw`. O botão Salvar exporta o desenho editável em `.excalidraw`.
- **Painel lateral:** o botão ao lado da ligação abre o painel à direita da conversa, com largura ajustável e opção de maximizar. **Alterações** e **Navegador** aparecem quando abertas e podem ser fechadas individualmente. O menu **Mais ações** dá acesso às duas. A aba **Alterações** mostra os arquivos alterados desde o checkpoint mais antigo guardado da sessão (só em projetos Git), com o diff de cada um; diagramas, arquivos `.excalidraw`, Markdown, PDF, HTML e imagens abrem como prévia em abas ao lado. A comparação só roda com a aba visível. A aba **Navegador** usa o Google Chrome ou o Chromium instalado, sem janela própria (headless, perfil em `~/.cache/codebun/browser`; navegadores abertos ao mesmo tempo usam `browser-1`, `browser-2`…): a página chega como imagem e o painel repassa clique, rolagem e teclado. Tem endereço, voltar, avançar, recarregar e **Abrir no navegador do sistema**; aceita só `http` e `https`, e texto que não é endereço vira busca no DuckDuckGo. Links que abririam outra aba abrem na mesma. Alertas da página são aceitos; confirmações e prompts são recusados. Links HTTP(S) clicados na conversa abrem nela. O Chrome sobe na primeira navegação, só envia imagens com a aba visível e é encerrado ao fechar a aba ou o painel. O **Quadro**, aberto por Recursos, pelo compositor ou pela paleta, entra no painel como a aba **Quadro**, que só existe enquanto ele está aberto; maximizar leva o quadro à tela inteira. O agente abre coisas no painel com a ferramenta MCP `show_in_panel`: uma URL na aba **Navegador** ou um arquivo em prévia (diagramas vão como `.mmd`, `.svg`, `.html`, `.md` ou `.excalidraw`).
- **Contexto enviado:** o compositor lista arquivos e trechos separadamente, com prévia, remoção e edição do trecho. Citar uma mensagem ou seleção cria contexto explícito. Abrir um arquivo não o anexa.
- **Revisão:** o cabeçalho e as respostas do principal abrem a comparação com um ponto de retorno. Ela compara o ponto com os arquivos salvos agora, inclusive edições posteriores do usuário ou de outros agentes; buffers não salvos ficam de fora. Restaurar pede confirmação e pode ser desfeito.
- **Busca e fixadas:** `Ctrl+F` busca nas mensagens carregadas (até 400). Mensagens fixadas ficam guardadas neste computador, por conversa.
- **Ações de mensagem:** citar prepara contexto; editar e reenviar leva a mensagem ao compositor sem enviar (com rascunho existente, escolhe-se anexar ou substituir); criar uma conversa a partir de uma mensagem leva o histórico até ela para um rascunho não enviado, completo, sem resumo nem truncamento. Compartilha os arquivos do projeto e não clona a sessão nativa do agente.

### Desenhar no quadro pelo chat

Peça o desenho na própria conversa, escrevendo ou ditando: **“desenhe no quadro um fluxo de login”** ou **“desenha a arquitetura do host no quadro”**. Uma mensagem de uma linha que começa pedindo um desenho no quadro (ou no Excalidraw) abre o **Quadro** ao lado do chat e vai direto para ele, sem ocupar o agente da sessão; a mensagem fica registrada na conversa. Pedidos sobre código, como **“desenhe um gráfico no canvas”** ou **“implemente um botão que desenhe no quadro”**, seguem para o agente. O agente também desenha no quadro com a ferramenta MCP `draw_on_whiteboard`, quando o pedido chega de outro jeito ou quando ele quer ilustrar algo.

Quem desenha recebe o pedido, os elementos existentes e o resumo da sessão (workspace, objetivo, plano, tarefas e mensagens recentes). Quando o pedido é sobre o projeto, pode ler os arquivos do workspace em modo somente leitura antes de desenhar.

Um degradê suave acompanha a preparação e o desenho, e o rodapé do quadro mostra **Preparando desenho…** e **Desenhando…**. O cursor **IA** desliza de uma forma para a próxima enquanto elas aparecem em sequência e esmaece ao terminar. Com movimento reduzido, o desenho aparece de uma vez. Use Ctrl+Z no quadro para desfazer o último pedido aplicado.

Durante uma ligação, diga **“desenhe no quadro um fluxo de login”** ou **“desenha um círculo no quadro”**. O pedido abre o quadro e a ligação continua escutando. Os outros pedidos seguem para o agente da ligação, mesmo com o quadro aberto.

## Ditado

Durante a gravação, `Esc` descarta e `Ctrl+M` encerra a captura e transcreve para o rascunho. Confirmar não envia a mensagem.

## Arquivos e documentos

Documentos abrem na mesma área de abas e painéis usada para editar código.

| Formato | Experiência |
|---|---|
| `.md`, `.mdx`, `.markdown` | Leitura formatada, com diagramas em blocos `mermaid`. MDX é tratado como Markdown; componentes não são executados. |
| `.mmd`, `.mermaid` | Diagrama. |
| `.pdf` | Páginas, zoom, ajuste à largura ou à página e cópia do texto. Não há OCR; PDFs protegidos precisam de uma cópia sem proteção. |
| `.html`, `.htm`, `.xhtml` | Prévia estática: sem scripts, links, rede, assets locais nem o CSS da página; imagens `data:` aparecem. |
| `.csv`, `.tsv` | Tabela com filtro de linhas. |
| `.excalidraw` | Quadro. |

Em Markdown e HTML, **Código**, **Dividir** e **Prévia** alternam o modo; a prévia acompanha o texto ainda não salvo.

Ao anexar Markdown ou PDF (seletor, arrastar ou colar), o host extrai o texto e inclui nome e caminho. A extração aceita até 500 páginas e 500.000 caracteres; conteúdo incompleto não é enviado como se fosse o documento inteiro. Se não der para extrair, o arquivo original continua anexado e uma mensagem explica a razão. A leitura de documentos e de PDF aceita até 20 MiB por arquivo.

### Rascunhos

Edições mantêm um rascunho local com o texto e a versão-base (até 1.048.576 caracteres somados). Ao reabrir, escolhe-se recuperar ou descartar; se o disco mudou, recuperar preserva o aviso de conflito. Falha ao guardar o rascunho fica visível. Se o original sumiu ou foi movido, **Salvar como…** pede nome e pasta e nunca substitui um arquivo existente.

Mandar para a lixeira resolve antes todas as alterações não salvas dos arquivos afetados: salvar, descartar ou cancelar.

### Busca e substituição

Substituir exige revisar os arquivos listados e os textos antes e depois; arquivos fora da revisão não mudam. A revisão aceita até 100 arquivos, 1 MB por arquivo e 4 MB somados. O host confere o conteúdo de novo antes de aplicar ou desfazer. Desfazer vale durante a execução do aplicativo e não substitui o Git.

### Explorador

Seleção múltipla, copiar, recortar, colar e **Mover para…**, sem substituir destinos existentes. **Acompanhar arquivo ativo** e **Abrir arquivos em aba de prévia** são opções; editar ou dar duplo clique fixa a aba de prévia.

## Painel inferior: Terminal, Comandos e Containers

Os comandos são descobertos lendo os manifests de cada pasta do workspace, sem executar código:

- `package.json`: scripts com npm, pnpm, Yarn ou Bun, respeitando `packageManager` e os lockfiles.
- `pyproject.toml`: `project.scripts` e `tool.poetry.scripts`, com uv, Poetry ou o executável já instalado no `.venv/bin` ou no PATH.
- `tool.poe.tasks`: tarefas públicas, executadas com Poe no ambiente do projeto.

Ambiente, dependências e executáveis precisam estar disponíveis. Um manifest inválido não impede listar os outros projetos. Executar abre um PTY na pasta do projeto, depois de reler a definição; um clique repetido seleciona a execução existente. Fechar uma execução ativa sinaliza o grupo de processos.

Em **Containers**, Docker e Podman são detectados separadamente. A lista traz containers em execução ou parados, imagem, portas e o projeto (pelos labels do Compose). Os botões iniciam e param o container, validando de novo ID, runtime e projeto. Não cria serviços, não remove containers nem altera volumes.

### Ações de projeto

Cada pasta do workspace pode declarar ações em `.codebun/actions.json`:

```json
{
  "actions": {
    "setup": { "command": ["bun", "install"], "description": "Instala dependências" },
    "dev": { "command": "bun run dev" },
    "test": { "command": ["bun", "test"], "description": "Suíte" }
  },
  "runOnWorktreeCreate": ["setup"],
  "runOnFinish": ["test"]
}
```

`command` é um argv ou uma string (executada com `sh -c`). As ações aparecem em **Comandos**. Sem arquivo, nada acontece; um arquivo inválido é reportado no painel e nos logs.

Nos delegados que editam, o arquivo é lido do próprio worktree e as ações rodam na pasta correspondente, com `CODEBUN_ORIGIN_ROOT` e `CODEBUN_WORKTREE`, com limite de 10 minutos por passo:

- `runOnWorktreeCreate` roda depois de `.codebun/worktree-setup`; uma falha faz a tarefa falhar antes do envio. A saída fica em `setupLog`.
- `runOnFinish` roda quando o delegado conclui, depois do snapshot do resultado (o que as ações geram não entra no diff). Não roda em tarefa cancelada ou com falha. Uma falha não derruba a tarefa: `review_changes` devolve `worktreeFinishLog` e `didWorktreeFinishFail`.

## Controle de versão

A tela tem seletor próprio de projeto, independente da pasta ativa do agente. Status, diff, stage, commits, branches, worktrees, histórico, stash, remotos e a gestão por IA valem para a pasta selecionada; o host valida a pasta e a mantém durante operações assíncronas, então uma confirmação atrasada não migra para outro repositório.

## Conexão pelo celular

O botão do celular na barra de título (ou "Controlar pelo celular" na paleta) abre o QR Code com a conexão já ativa. Em **Configurações → Conexão remota** o mesmo painel permite escolher a interface de rede. O celular precisa estar na mesma rede, e o aplicativo do computador, aberto.

A página móvel oferece conversa, Orquestrador, Sessões e Uso: enviar pedidos, interromper, responder perguntas, acompanhar a fila, abrir ou criar sessões e escolher a pasta do workspace. A sessão selecionada é compartilhada com o computador; o rascunho é separado. Agente, modelo e permissões continuam sendo da sessão.

A conexão nasce desligada a cada execução. O servidor HTTP escuta só no endereço IPv4 privado escolhido, em uma porta livre. Um token aleatório de 256 bits vai no fragmento do link, é removido do histórico da página, fica em `sessionStorage` e é enviado no cabeçalho `Authorization`. Fechar a conexão ou o aplicativo encerra o servidor; reativar gera outro token. O servidor valida origem, endereço do cliente, token e uma lista explícita de operações, sem expor arquivos, terminal, plugins, configuração ou sistema; pedidos com sessão ou projeto desatualizados são recusados, e repetir a mesma requisição não repete a ação.

HTTP local não criptografa o transporte: use uma rede privada e compartilhe o link só com aparelhos de confiança. Não há túnel público, ajuste de firewall nem certificados; redes que isolam clientes Wi-Fi podem impedir o acesso.
