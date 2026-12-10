const pt = {
  unknownManager: "Gerenciador de pacotes não reconhecido.",
  chooseTests: "Escolha quais testes executar.",
  alreadyRunning: "Os testes já estão em execução.",
  noTestCommand: "Nenhum comando de testes encontrado.",
  chooseTestFile: "Escolha um arquivo de testes do projeto.",
};
const en: Record<keyof typeof pt, string> = {
  unknownManager: "Unrecognized package manager.",
  chooseTests: "Choose which tests to run.",
  alreadyRunning: "Tests are already running.",
  noTestCommand: "No test command found.",
  chooseTestFile: "Choose a test file inside the project.",
};

export const hostMessages = { pt, en };
