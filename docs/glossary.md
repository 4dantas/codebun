# Interface glossary

This localization reference pairs English terms with the matching Portuguese interface labels. The examples in both languages are intentional.

One term per concept across the desktop interface, features and shared core messages. Follow Apple-style interface writing:

- **Say it once, in the fewest plain words.** Do not repeat in prose what a heading, icon, spinner, badge or layout already shows.
- **Controls use verbs or nouns, never sentences.** Helper descriptions under self-explanatory controls are omitted.
- **No "please", no exclamation marks, no jargon the person did not choose.** (Keep `worktree`, `branch`, `commit`, `stash`, `diff`, `PATH`, `MCP` and `RTK` only where the feature itself is about those developer tools; never leak internal terms like `engine`, `actor`, `principal authority` or `normalisation` into user-facing copy.)
- **Errors state what happened and what to do next.**
- **Sentence case everywhere** (`Abrir pasta…`, `Open folder…`), except proper nouns (`CodeBun`, `Claude Code`, `Codex`, `Antigravity`, `Git`, `RTK`, `Markdown`, `Goal`, `Plan`, `Auto`, `Ultracode`).

## Core concepts

| Concept | Portuguese (`pt`) | English (`en`) | Avoid |
|---|---|---|---|
| Native CLI integration | **Agente** | **Agent** | motor, engine, adaptador, provedor |
| Lead agent of the session | **Principal** (or **Agente principal**) | **Principal** (or **Principal agent**) | ator principal, main agent, coordenador |
| CodeBun-spawned worker | **Tarefa delegada** / **Subagente** | **Delegated task** / **Subagent** | delegado CodeBun, actor, worker |
| Agent's own internal worker | **Subagente nativo** | **Native subagent** | agente interno, child agent |
| Conversation thread | **Sessão** / **Conversa** | **Session** / **Conversation** | thread, chat |
| Single prompt–response cycle | **Turno** | **Turn** | execução, rodada, ciclo |
| A set of folders with its sessions | **Projeto** | **Project** | workspace, espaço de trabalho |
| One folder of a project | **Pasta** | **Folder** | raiz, root |
| Active directory in a project | **Pasta ativa** | **Active folder** | diretório-alvo, pasta-alvo, root |
| Native CLI integrations group | **Agentes** | **Agents** | motores, integrações |
| Built-in features group | **Funcionalidades** | **Features** | extensões, add-ons |
| Enable / disable an agent | **Conectar** / **Desconectar** | **Connect** / **Disconnect** | ativar/desativar agente, vincular |
| Account authentication | **Entrar** / **Sem login** | **Sign in** / **Signed out** | autenticar, fazer login, logar |
| Model reasoning level | **Esforço** | **Effort** | effort (in pt), nível de pensamento |
| Visible chain-of-thought | **Raciocínio** | **Reasoning** | thinking (in pt), pensamento |
| Execution modes | **Auto**, **Plan**, **Goal** | **Auto**, **Plan**, **Goal** | modo plano, modo meta |
| Voice conversation | **Ligação** | **Call** | chamada de voz, telefonema |
| Voice-to-text in composer | **Ditado** (`Ditar`) | **Dictation** (`Dictate`) | gravação de voz, transcrição |
| On-device speech stack | **Voz local** | **Local voice** | motor de voz local |
| Extension for using the screen, mouse and keyboard | **Copiloto** | **Copiloto** | computer control, controle do computador, acesso remoto |
| Machine on this computer where an agent has its own screen | **Autopiloto** | **Autopiloto** | VM, sandbox, segunda tela, máquina local |
| What the person sees of that machine | **Tela** (`Ver tela`) | **Screen** (`View screen`) | desktop, live, stream |
| Saved file state in chat | **Ponto de retorno** | **Checkpoint** | snapshot, backup |
| Isolated Git checkout | **o worktree** (masculine in pt) | **worktree** | a worktree, árvore de trabalho |
| Group of sessions in the list | **Grupo** | **Group** | pasta de sessões, categoria ("pasta" is a folder of the project) |
| Report on one session | **Análise da sessão** | **Session analysis** | relatório, insights |
| Independent check of a diff | **Revisão** (`Revisar`) | **Review** (`Review`) | auditoria, code review (in pt) |
| One problem a review reports | **Achado** | **Finding** | issue, apontamento, comentário |

## Execution and remote machines

| Concept | Portuguese (`pt`) | English (`en`) | Avoid |
|---|---|---|---|
| Mode that shares work with remote machines | **Híbrido** | **Hybrid** | misto, padrão |
| Mode that runs everything on remote machines | **Dedicado** | **Dedicated** | remoto, exclusivo, isolado |
| The computer running the app | **Este computador** | **This computer** | local, host |
| Computer reached by SSH or certificates | **Máquina** (**máquina remota** in contrast) | **Machine** (**remote machine**) | servidor, VPS, host, worker |
| Switch that lets a machine take work | **Recebe tarefas** | **Receives tasks** | habilitado, ligado |
| Machine the principal sends subagents to | **Automático** | **Automatic** | livre, distribuir |
| Machine that works only when asked or mentioned | **Sob demanda** | **On request** | manual, gatilho, trigger, dirigida |
| One task in a folder of an SSH machine | **Tarefa direta** | **Direct task** | tarefa SSH, tarefa dirigida |
| Machine connected by certificates | **Máquina pareada** | **Paired machine** | worker, executor |
| Agents running in a container | **Isolamento** / **Agente isolado** | **Isolation** / **Isolated agent** | ambiente, sandbox |
| Settings levels | **Global** / **Espaço** / **Projeto** / **Sessão** | **Global** / **Space** / **Project** / **Session** | geral, este projeto, esta sessão |
| Remote permissions | **Internet**, **Rede local**, **Credenciais** | **Internet**, **Local network**, **Credentials** | LAN |
| Summary of where the next turn runs | **Próxima mensagem** | **Next message** | prévia da política |

## Extension terminology

| Concept | Portuguese (`pt`) | English (`en`) | Avoid |
|---|---|---|---|
| Compiled desktop functionality | **Funcionalidade** | **Feature** | add-on |
| Coding agent integration | **Agente** | **Agent engine** | provider in interface copy |
| Permission to use an agent engine | **Conexão do agente** | **Agent connection** | activation |
| Tool installed and prepared for sessions | **Ferramenta gerenciada** | **Managed tool** | — |
| Contract required by the core | **Porta** | **Port** | — |
| Implementation at the boundary | **Adaptador** | **Adapter** | — |
| Place that wires implementations | **Raiz de composição** | **Composition root** | — |

## Common actions & states

| Meaning | Portuguese (`pt`) | English (`en`) | Avoid |
|---|---|---|---|
| Retry a failed action | **Tentar de novo** | **Try again** | Tentar novamente, Repetir |
| Stop a running turn or task | **Interromper** / **Parar** | **Stop** | Cancelar execução, Abortar |
| Refresh data | **Atualizar** | **Refresh** | Recarregar dados, Verificar de novo |
| Remove from list or queue | **Remover** | **Remove** | Tirar, Apagar |
| Delete permanently | **Excluir** | **Delete** | Apagar, Deletar |
| Save changes | **Salvar** | **Save** | Gravar, Guardar |
| Discard unsaved changes | **Descartar** | **Discard** | Ignorar alterações, Jogar fora |
| Ready / idle state | **Pronto** | **Ready** | Ocioso, Inativo |
| Active work state | **Trabalhando** | **Working** | Em andamento, Executando, Rodando |
| Waiting for user input | **Aguardando resposta** / **Aguardando** | **Waiting for reply** / **Waiting** | Pendente de usuário |
| Completed state | **Concluído** | **Done** | Completo, Finalizado |
| Stopped / cancelled state | **Interrompido** / **Cancelado** | **Stopped** / **Cancelled** | Abortado |
