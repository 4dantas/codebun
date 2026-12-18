# Perfis de modelo

O [catálogo](../src/domain/models/catalog.ts) define quais famílias de modelo podem receber cada tipo de tarefa. Quando o principal delega sem indicar um modelo, o roteador consulta o perfil da família e verifica a disponibilidade de cada integração.

A [chave de família](../src/domain/models/family.ts) remove os identificadores de versão, data e tamanho. Os [campos do perfil](../src/domain/models/types.ts) descrevem as regras de seleção.

- `tier` define a faixa de capacidade usada no roteamento.
- `goodAt` lista os tipos de tarefa para os quais o modelo pode ser selecionado.
- `engines` limita o perfil às integrações indicadas, quando preenchido.
- `checkedVersion` identifica a versão verificada.
- `facts` registra suporte a imagens, tamanho do contexto e preço, quando conhecidos. Um campo ausente indica que a informação é desconhecida.
- `sources` registra a origem dos dados. O campo opcional `note` explica condições de uso e de preço.

Os preços de entrada e saída são expressos em dólares por milhão de tokens sem cache. Em assinaturas, o preço de API serve como aproximação para ordenar as opções. O consumo da cota depende do plano e do esforço escolhido.

## Roteamento e resultados

O perfil é o ponto de partida. A escolha final segue estas regras (`src/domain/models/select.ts`, `src/domain/models/outcomes.ts`): Agentes instalados do registro ACP (`acp:<id>`, ver `docs/extending.md`) não têm perfil, então o roteamento nunca os escolhe; eles só recebem uma tarefa quando o `spawn_agent` nomeia `engine: "acp:<id>"`.

1. **Tier.** Sem `tier`, vale o padrão da tarefa: `quick` → fast; `debug`, `architecture` e `image` → strong; o resto → balanced. `quick` e `docs` ficam em balanced ou abaixo sempre que houver modelo apto nessa faixa: um pedido acima disso é rebaixado (a rota registra `capped`), e um modelo strong só é usado quando nenhum outro sabe fazer a tarefa. Pedir strong em outra tarefa exige `reason` ou `retry_of`. Sem nenhum dos dois, vale o roteamento padrão da tarefa. Modelo explícito (`model`) e escalonamento automático não são afetados.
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
