const pt = {
  projectUnavailable: "O projeto do teste não está disponível.",
  unknownManager: "Gerenciador de pacotes não reconhecido.",
  chooseTests: "Escolha quais testes executar.",
  alreadyRunning: "Os testes já estão em execução.",
  noTestCommand: "Nenhum comando de testes encontrado.",
  chooseTestFile: "Escolha um arquivo de testes do projeto.",
};
const en: Record<keyof typeof pt, string> = {
  projectUnavailable: "The test project is unavailable.",
  unknownManager: "Unrecognized package manager.",
  chooseTests: "Choose which tests to run.",
  alreadyRunning: "Tests are already running.",
  noTestCommand: "No test command found.",
  chooseTestFile: "Choose a test file inside the project.",
};
const es: Record<keyof typeof pt, string> = {
  projectUnavailable: "El proyecto de prueba no está disponible.",
  unknownManager: "Administrador de paquetes no reconocido.",
  chooseTests: "Elige qué pruebas ejecutar.",
  alreadyRunning: "Las pruebas ya están en marcha.",
  noTestCommand: "No se encontró ningún comando de prueba.",
  chooseTestFile: "Elija un archivo de prueba dentro del proyecto.",
};
const fr: Record<keyof typeof pt, string> = {
  projectUnavailable: "Le projet de test est indisponible.",
  unknownManager: "Gestionnaire de paquets non reconnu.",
  chooseTests: "Choisissez les tests à exécuter.",
  alreadyRunning: "Les tests sont déjà en cours.",
  noTestCommand: "Aucune commande de test trouvée.",
  chooseTestFile: "Choisissez un fichier de test dans le projet.",
};
const de: Record<keyof typeof pt, string> = {
  projectUnavailable: "Das Testprojekt ist nicht verfügbar.",
  unknownManager: "Unbekannter Paketmanager.",
  chooseTests: "Wähle die auszuführenden Tests aus.",
  alreadyRunning: "Die Tests laufen bereits.",
  noTestCommand: "Kein Testbefehl gefunden.",
  chooseTestFile: "Wähle eine Testdatei im Projekt aus.",
};

export const hostMessages = { pt, en, es, fr, de };
