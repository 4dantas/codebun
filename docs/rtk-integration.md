# RTK no CodeBun

O RTK é uma ferramenta opcional que compacta a saída de comandos. O CodeBun procura o executável no PATH e apresenta seu estado em Extensões. A preferência **Usar RTK** controla a preparação de novas sessões; a ferramenta precisa estar instalada separadamente.

Quando não encontra uma configuração existente para o agente, o CodeBun prepara um hook para Claude ou fornece instruções para usar o prefixo `rtk` nas demais engines. Se já houver configuração, ela continua responsável pela integração. O uso por instrução depende das decisões do agente e não garante que todos os comandos passem pelo RTK.

A ação **Configurar** executa `rtk init` em um terminal e altera a configuração do agente. A interface também apresenta dados de economia fornecidos pelo RTK quando disponíveis.

Execute testes, lint, typecheck e builds sem filtrar a saída com pipes: o RTK já resume os resultados. Para obter a saída completa de um comando, execute-o sem o prefixo.
