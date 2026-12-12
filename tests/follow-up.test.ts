import { expect, test } from "bun:test";
import { endsWithQuestion } from "../src/domain/follow-up";

test.each([
  ["Terminei o módulo A.\n\nQuer que eu aplique também no módulo X?"],
  ["Done with the parser.\n\nShould I also update the docs?"],
  ["Posso continuar? \n\n"],
  ["Tudo certo.\n\nQuer que eu rode os testes (todos)?"],
  ["Done.\n\n**Want me to continue?**"],
  ["Ok.\n\n> citação antiga\n\nDevo seguir?"],
  ["Veja:\n\n```ts\nconst a = 1;\n```\n\nIsso resolve?"],
])("treats %j as a question", (message) => {
  expect(endsWithQuestion(message)).toBe(true);
});

test.each([
  [""],
  ["Terminei. Tudo aplicado."],
  ["Você quer isso? Aplicado sem mudanças."],
  ["Do you want that?\n\nI applied it anyway."],
  ["Quer aplicar?\n\n```ts\nconst ok = a ? b : c?;\n```"],
  ["Should I continue?\n\n> Should I continue?"],
  ["Pergunta no meio?\n\nResultado final: 3 arquivos."],
  ["```\nwhat?\n```"],
])("does not treat %j as a question", (message) => {
  expect(endsWithQuestion(message)).toBe(false);
});
