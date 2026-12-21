import { coreLocale } from "./core";
const portuguese = {
  invalid: "A nota de memória é inválida. Revise o texto e tente de novo.",
  secret:
    "A memória não pode conter chaves ou tokens. Remova o segredo e tente de novo.",
  unsafe:
    "O caminho da memória não é seguro. Use uma pasta sem links simbólicos.",
  full: "A memória está cheia. Exclua uma nota antes de salvar.",
  missing: "Nota não encontrada. Atualize a lista.",
  changed: "A memória mudou. Atualize e tente de novo.",
  proposal:
    "A proposta de consolidação é inválida. As notas foram preservadas.",
  recent:
    "A proposta remove uma nota recente ou em uso. As notas foram preservadas.",
  readOnly: "A memória está em modo somente leitura.",
  unavailable:
    "A memória deste projeto está indisponível. Abra a pasta do projeto.",
  timeout: "A consolidação demorou demais. Será tentada no próximo dia.",
  cancelled: "Consolidação interrompida. As notas foram preservadas.",
};
const english: Record<keyof typeof portuguese, string> = {
  invalid: "The memory note is invalid. Review its text and try again.",
  secret:
    "Memory cannot contain keys or tokens. Remove the secret and try again.",
  unsafe: "The memory path is unsafe. Use a folder without symbolic links.",
  full: "Memory is full. Delete a note before saving.",
  missing: "Memory note not found. Refresh the list.",
  changed: "Memory changed. Refresh and try again.",
  proposal: "The consolidation proposal is invalid. Notes were preserved.",
  recent: "The proposal removes a recent or in-use note. Notes were preserved.",
  readOnly: "Memory is read-only.",
  unavailable: "This project's memory is unavailable. Open the project folder.",
  timeout: "Consolidation timed out. It will be retried the next day.",
  cancelled: "Consolidation stopped. Notes were preserved.",
};
const es: Record<keyof typeof portuguese, string> = {
  invalid: "La nota de memoria no es válida. Revise su texto e inténtelo de nuevo.",
  secret:
    "La memoria no puede contener claves o tokens. Retire el secreto y vuelva a intentarlo.",
  unsafe: "La ruta de la memoria no es segura. Utilice una carpeta sin enlaces simbólicos.",
  full: "La memoria está llena. Elimine una nota antes de guardarla.",
  missing: "Nota de memoria no encontrada. Actualizar la lista.",
  changed: "La memoria cambió. Refrescar e intentar de nuevo.",
  proposal: "La propuesta de consolidación no es válida. Se conservaron las notas.",
  recent: "La propuesta elimina una nota reciente o en uso. Se conservaron las notas.",
  readOnly: "La memoria es de solo lectura.",
  unavailable: "La memoria de este proyecto no está disponible. Abra la carpeta del proyecto.",
  timeout: "La consolidación se agotará. Se volverá a intentar al día siguiente.",
  cancelled: "Se detuvo la consolidación. Se conservaron las notas.",
};
const fr: Record<keyof typeof portuguese, string> = {
  invalid: "La note mémoire n'est pas valide. Revoyez son texte et réessayez.",
  secret:
    "La mémoire ne peut pas contenir de clés ou de tokens. Retirez le secret et réessayez.",
  unsafe: "Le chemin de mémoire est dangereux. Utilisez un dossier sans liens symboliques.",
  full: "La mémoire est pleine. Supprimer une note avant d'enregistrer.",
  missing: "Note de mémoire non trouvée. Actualiser la liste.",
  changed: "Mémoire changée. Rafraîchir et réessayer.",
  proposal: "La proposition de consolidation est invalide. Les notes ont été conservées.",
  recent: "La proposition supprime une note récente ou en cours d'utilisation. Les notes ont été conservées.",
  readOnly: "La mémoire est en lecture seule",
  unavailable: "La mémoire de ce projet est indisponible. Ouvrez le dossier du projet.",
  timeout: "Le temps de consolidation est écoulé. Il sera rejugé le lendemain.",
  cancelled: "La consolidation s'est arrêtée. Les notes ont été conservées.",
};
const de: Record<keyof typeof portuguese, string> = {
  invalid: "Die Notiz ist ungültig. Prüfe den Text und versuche es erneut.",
  secret: "Das Gedächtnis darf keine Schlüssel oder Tokens enthalten. Entferne die vertraulichen Daten und versuche es erneut.",
  unsafe: "Der Pfad für das Gedächtnis ist unsicher. Verwende einen Ordner ohne symbolische Links.",
  full: "Das Gedächtnis ist voll. Lösche vor dem Speichern eine Notiz.",
  missing: "Notiz nicht gefunden. Aktualisiere die Liste.",
  changed: "Das Gedächtnis hat sich geändert. Aktualisiere die Ansicht und versuche es erneut.",
  proposal: "Der Vorschlag zur Zusammenführung ist ungültig. Die Notizen wurden beibehalten.",
  recent: "Der Vorschlag entfernt eine neue oder noch verwendete Notiz. Die Notizen wurden beibehalten.",
  readOnly: "Das Gedächtnis ist schreibgeschützt.",
  unavailable: "Das Gedächtnis dieses Projekts ist nicht verfügbar. Öffne den Projektordner.",
  timeout: "Zeitüberschreitung bei der Zusammenführung. Sie wird am nächsten Tag erneut versucht.",
  cancelled: "Zusammenführung abgebrochen. Die Notizen wurden beibehalten.",
};
export const memoryT = (key: keyof typeof portuguese) =>
  ({ pt: portuguese, en: english, es, fr, de })[coreLocale()][key];
