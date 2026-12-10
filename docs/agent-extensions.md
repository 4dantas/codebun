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
