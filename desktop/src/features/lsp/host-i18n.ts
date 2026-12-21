import type { Locale } from "../api/host";

export const hostMessages: Record<
  Locale,
  {
    notInstalled: (name: string) => string;
    exited: (code: number | null) => string;
    fileNotOpen: string;
    invalidEdit: string;
    noInstaller: (name: string) => string;
    installFailed: (name: string, reason: string) => string;
  }
> = {
  pt: {
    invalidEdit: "A alteração está desatualizada ou inclui operações de arquivo sem suporte.",
    notInstalled: (name) => `${name} não está instalado.`,
    exited: (code) => `saiu com código ${code}`,
    fileNotOpen: "O arquivo não está aberto no servidor.",
    noInstaller: (name) => `Não há instalador disponível para ${name}.`,
    installFailed: (name, reason) => `A instalação de ${name} falhou: ${reason}`,
  },
  en: {
    invalidEdit: "The edit is stale or includes unsupported file operations.",
    notInstalled: (name) => `${name} is not installed.`,
    exited: (code) => `exited with code ${code}`,
    fileNotOpen: "The file is not open on the server.",
    noInstaller: (name) => `No installer is available for ${name}.`,
    installFailed: (name, reason) => `Installing ${name} failed: ${reason}`,
  },
  es: {
    invalidEdit: "El cambio está desactualizado o incluye operaciones de archivo no compatibles.",
    notInstalled: (name) => `${name} no está instalado.`,
    exited: (code) => `salió con el código ${code}`,
    fileNotOpen: "El archivo no está abierto en el servidor.",
    noInstaller: (name) => `No hay instalador disponible para ${name}.`,
    installFailed: (name, reason) => `Error al instalar ${name}: ${reason}`,
  },
  de: {
    invalidEdit: "Die Änderung ist veraltet oder enthält nicht unterstützte Dateiaktionen.",
    notInstalled: (name) => `${name} ist nicht installiert.`,
    exited: (code) => `mit Code ${code} beendet`,
    fileNotOpen: "Die Datei ist auf dem Server nicht geöffnet.",
    noInstaller: (name) => `Für ${name} ist kein Installationsprogramm verfügbar.`,
    installFailed: (name, reason) => `Installation von ${name} fehlgeschlagen: ${reason}`,
  },
  fr: {
    invalidEdit: "La modification est périmée ou contient des opérations de fichier non prises en charge.",
    notInstalled: (name) => `${name} n’est pas installé.`,
    exited: (code) => `arrêt avec le code ${code}`,
    fileNotOpen: "Le fichier n’est pas ouvert sur le serveur.",
    noInstaller: (name) => `Aucun programme d’installation disponible pour ${name}.`,
    installFailed: (name, reason) => `Échec de l’installation de ${name} : ${reason}`,
  },
};
