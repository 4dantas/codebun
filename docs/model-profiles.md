# Perfis de modelo

`src/domain/models/catalog.ts` guarda um perfil por **família de modelo**: `tier`, pontos fortes (`goodAt`), fatos (visão, janela de contexto, preço) e as fontes de cada afirmação. O roteamento usa esses perfis para escolher engine e modelo quando o principal delega sem nomear nenhum dos dois. Os tipos e a regra da chave de família estão em `src/domain/models/types.ts`.

## Método

Cada perfil se apoia em duas fontes.

1. **Documentação oficial do fornecedor.** É a fonte dos fatos (`vision`, `context`) e do posicionamento que o próprio fornecedor declara, como "para tarefas rápidas" ou "para trabalho longo". Fatos só entram com essa fonte. Na dúvida, o campo fica ausente, e ausente quer dizer "desconhecido", nunca "não".
2. **Benchmarks públicos reconhecidos**, para comparar as famílias entre si:
   - **Terminal-Bench** (tbench.ai e Vals AI): tarefas agênticas no terminal. É o que mais se parece com o trabalho de uma engine de código.
   - **SWE-bench Verified/Pro e DeepSWE**: correção de issues reais em repositórios. Medem `implement` e `debug`.
   - **WebDev Arena** (arena.ai): voto humano sobre interfaces geradas. Mede `frontend`.
   - **Artificial Analysis Intelligence Index**: índice agregado e independente, que desempata o `tier`.
   - **Aider polyglot**: só quando o fornecedor publica o número.

Como os campos são definidos:

- **`tier`** é a posição relativa no mercado. `strong` é a fronteira. `balanced` fica abaixo da fronteira, com custo ou velocidade melhores. `fast` é o modelo barato ou de baixa latência. Uma família antiga desce de tier quando a fronteira avança.
- **`goodAt`** só recebe um tipo de tarefa quando há benchmark ou afirmação explícita do fornecedor que o sustente. Nenhuma fonte sustentou `architecture`, então nenhum perfil tem esse tipo. Também nenhum perfil tem `image`: nenhum desses modelos gera imagens, e a geração de imagem é capacidade da engine (`src/adapters/engines/manifest.ts`).
- **`engines`** só aparece quando a família é exclusiva de uma rota por razão documentada.
- **`checkedVersion`** é a versão mais nova da família que existe nos catálogos e que foi verificada.
- **`facts.price`** é o preço de lista da API do fornecedor para a `checkedVersion`, em US$ por milhão de tokens (entrada e saída, sem cache). Vem só da página de preços do fornecedor; agregadores (OpenRouter, Artificial Analysis) servem apenas para conferir. Quando há faixas por tamanho do contexto, vale a faixa padrão, e a `note` diz isso. Sem preço publicado, o campo fica ausente: `gpt-reserve` é uma cota do Codex, sem preço, e o `gpt-oss` não aparece na página de preços da OpenAI (só tem preço de terceiros).

### Preço em assinatura

Numa assinatura não há cobrança por token. O preço de API serve então como **aproximação de quanto da cota cada chamada consome**: os planos não publicam a conversão exata, a cota pode pesar modelos de outro jeito e o esforço (`high`, `max`) muda o número de tokens de saída. O roteador usa o preço para comparar famílias entre si, não para prever a fatura.

## Os perfis

Os perfis, com tier, pontos fortes, versão verificada, preço, notas e fontes datadas, estão em `src/domain/models/catalog.ts`; não há cópia aqui. Modelos que não são alvo de delegação (revisores internos, roteadores como o `auto` do Cursor) ficam de fora. A chave de família remove os tokens de versão, data e tamanho do id (`src/domain/models/family.ts`).

## Roteamento e resultados

O perfil é o ponto de partida. A escolha final segue estas regras (`src/domain/models/select.ts`, `src/domain/models/outcomes.ts`): Agentes instalados do registro ACP (`acp:<id>`, ver `docs/extending.md`) não têm perfil, então o roteamento nunca os escolhe; eles só recebem uma tarefa quando o `spawn_agent` nomeia `engine: "acp:<id>"`.

1. **Tier.** Sem `tier`, vale o padrão da tarefa: `quick` → fast; `debug`, `architecture` e `image` → strong; o resto → balanced. `quick` e `docs` ficam em balanced ou abaixo sempre que houver modelo apto nessa faixa: um pedido acima disso é rebaixado (a rota registra `capped`), e um modelo strong só é usado quando nenhum outro sabe fazer a tarefa. Pedir strong em outra tarefa exige `reason` ou `retry_of`, porque um modelo strong custa de 5 a 10 vezes mais; sem nenhum dos dois o pedido não falha: o `tier` é ignorado e vale o roteamento padrão da tarefa. Modelo explícito (`model`) e escalonamento automático não são afetados.
2. **Ordenação.** Ganha quem estiver mais perto do tier pedido. Na mesma distância, o tier de cima vence o de baixo. Depois disso, ganha o mais barato, depois quem tem mais quota sobrando e, por fim, a engine preferida. O effort acompanha o tier do modelo escolhido.
3. **Review independente.** Uma tarefa `review` lista em `avoid` a engine do autor e em `avoidFamilies` a família do modelo do autor, para que o mesmo modelo não chegue por outra engine. Ela não fixa engine nenhuma, e o tier e o preço continuam valendo. A engine do autor só é usada quando nenhuma outra tem um modelo apto para review, com quota, depois desses filtros.
4. **Resultado verificado.** Cada tarefa que termina recebe um `outcome`:
   - **success:** um verificador (teste, typecheck, lint ou build) rodou depois da última edição e passou, ou a review veio limpa.
   - **failure:** a tarefa falhou ou estourou o tempo, a resposta veio quebrada, a review achou bug ou falha de segurança não invalidada, ou ela foi refeita por `retry_of` ou pela cascata.
   - **tainted:** o verificador passou, mas a tarefa enfraqueceu as verificações: apagou linhas de teste existentes, acrescentou `.skip`/`.only`, ou mexeu em tsconfig, lint, CI ou nos scripts do `package.json`.
   - **unverified:** não há evidência para nenhum dos lados.

   Toda tarefa encerrada recebe um outcome, inclusive as canceladas na fila. Só success e failure entram na contagem. Vale a review mais recente que terminou, e o verificador já julgado continua valendo depois que os eventos de ferramenta expiram, em 30 dias. O outcome é recalculado quando a review termina e quando a pessoa decide um finding.
5. **Cascata** (Orquestrador › "Subir de modelo quando falhar"). Uma tarefa roteada que falha numa checagem barata (falha da sessão, resposta quebrada ou verificador reprovado) é refeita uma vez no tier acima, até strong e com no máximo 2 escaladas em cadeia. Achados de review não disparam a cascata: eles vão para o autor. O `wait_agent` acompanha a tarefa substituta.
6. **Aprendizado** ("Aprender com resultados": Desligado, Só observar, Ligado; o padrão é Só observar). Para cada par task × engine × modelo, a taxa de sucesso verificada é calculada como `(s+1)/(s+f+2)`. Ela desempata modelos do mesmo tier, antes do preço, quando os dois têm 5 resultados ou mais e diferem em 10 pontos ou mais. Em "Só observar", a tarefa guarda em `shadowRoute` o que essa regra teria escolhido, sem mudar a escolha. Antes de ligar, compare `shadowRoute` com os outcomes no banco. O principal também recebe uma linha com essas taxas no prompt de orquestração.

## Limitações

- **O benchmark mede o modelo no ambiente do fornecedor.** Cada número vem com o harness, o esforço (`xhigh`, `max`) e as ferramentas que o fornecedor escolheu. A mesma família, rodando em outra engine com outro esforço, pode render menos.
- **O mesmo nome em outra engine não prova equivalência.** O `claude-opus-5-5` do Cursor pode ter outro contexto, outro esforço ou outro system prompt. Por isso os resultados ficam guardados por engine + id de modelo, e o perfil é só o ponto de partida.
- **Muitos números são do próprio fornecedor.** Parte das famílias não tem verificação independente, e os números de fontes diferentes divergem.
- **Benchmarks envelhecem.** O `tier` é relativo à data das fontes de cada perfil e precisa ser revisto quando a fronteira avança.
- **`goodAt` é conservador.** A falta de um tipo de tarefa quer dizer que nenhuma fonte o sustentou, não que o modelo vá mal nele.

## Como atualizar

1. **Versão nova de uma família que já existe** (ex.: `claude-opus-5-6`): ela herda o perfil e é marcada como não verificada (`inherited`), sem passo obrigatório. Para verificar, leia o anúncio e a página de modelos do fornecedor e atualize `checkedVersion`, `tier`, `goodAt`, `facts` (inclusive `price`), `sources` (com a data da leitura) e `note`.
2. **Família nova:** o principal propõe um perfil com `status: "proposed"` e as fontes. Depois que o usuário aprova, copie o perfil para `catalog.ts` com `status: "verified"`.
3. **Revisão periódica:** quando um modelo de fronteira sai, reavalie o `tier` das famílias antigas e remova as que sumiram de todos os catálogos.
4. **Regras:** toda afirmação precisa de URL e data. Família sem fonte confiável fica de fora. `image` só entra se a fonte disser que o modelo gera imagens. Depois de editar, rode `bun run typecheck`.
