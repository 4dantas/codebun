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
export const memoryT = (key: keyof typeof portuguese) =>
  ({ pt: portuguese, en: english })[coreLocale()][key];
