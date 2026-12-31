import type { ComputerInput, IntendedInput } from "./types";

export type CriticalReason = "declared" | "wording" | "keys" | "command" | "secret";

const consequentialVerbs = [
  /\b(exclu(ir|a|i|indo)|apag(ar|ue|a|ando)|remov(er|a|e|endo)|elimin(ar|e|a|ando)|descart(ar|e|a)|esvazi(ar|e|a))\b/,
  /\b(desinstal(ar|e|a)|instal(ar|e|a|ando)|formatar (o |a )?(disco|unidade|pendrive|cartao|particao))\b/,
  /\b(delet(ar|a|ando)|destru(ir|a|indo)|desativ(ar|e|a)|desconect(ar|e|a)|mover para o lixo|doar|doacao|reserv(ar|e)|inscrev(er|a)[ -]se|concordo)\b/,
  /\b(envi(ar|e|a|ando)|publi(car|que|ca|cando)|compr(ar|e|a|ando)|pag(ar|ue|a|amento)|transfer(ir|e|indo|encia)|transfira|assin(ar|e|atura))\b/,
  /\b(autoriz(ar|e|a|o)|conced(er|a|e)|revog(ar|ue|a)|sobrescrev(er|a|e)|deslig(ar|ue|a)|reinici(ar|e|a))\b/,
  /\b(delet(e|es|ing)|remov(e|es|ing)|eras(e|es|ing)|discard(s|ing)?|overwrit(e|es|ing)|uninstall(s|ing)?|install(s|ing)?|wip(e|es|ing))\b/,
  /\b(deactivat(e|es|ing)|disabl(e|es|ing)|destroy(s|ing)?|terminat(e|es|ing)|(force )?push(es|ing)?|withdraw(s|ing)?|donat(e|es|ing)|(un)?subscrib(e|es|ing)|order now|book now|i agree)\b/,
  /\b(send(s|ing)?|publish(es|ing)?|buy(s|ing)?|purchas(e|es|ing)|pay(s|ing|ment)?|transfer(s|ring)?|checkout|place (the |an )?order)\b/,
  /\b(authoriz(e|es|ing)|grant(s|ing)?|revok(e|es|ing)|shut ?down|reboot|restart(s|ing)?|sign(s|ing)? ?out|sign(s|ing)? the|log ?(out|off))\b/,
  /\b((para|na) (a )?lixeira|(to|in) (the )?(trash|recycle bin)|a la (papelera|corbeille)|in den papierkorb)\b/,
  /\b((nao|sem) salvar|(without|don.?t) sav(e|ing)|(no|sin) guardar|(sans|ne pas) enregistrer|(nicht|ohne( zu)?) speichern)\b/,
  /\b(forcar (o |a )?(parada|encerramento|saida)|encerrar (o )?(processo|tarefa)|force (quit|stop|close)|end (task|process)|kill|factory reset|restaurar (o |os |as )?(padr|configurac)\w*)\b/,
  /\b(borr(ar|e|a|ando)|vaci(ar|e|a)|mand(ar|e|a|ando))\b/,
  /\b(supprim(er|e|ez)|effac(er|e|ez)|envoy(er|ez)|envoie|publi(er|ez)|achet(er|ez)|pay(er|ez)|installer|desinstaller|autoris(er|ez)|redemarrer)\b/,
  /\b(losch(en|e|t)|entfern(en|e|t)|send(en|e|et)|veroffentlich(en|e)|kauf(en|e|t)|bezahl(en|e|t)|installier(en|e|t)|uberweis(en|e|t)|neu starten)\b/,
];

const sensitiveSubject =
  /\b(permissao|permissoes|senhas?|permissions?|passwords?|contrasenas?|permisos?|mots? de passe|passwort|berechtigungen)\b/;

const harmlessClearing =
  /^(limpar|clear|empty|reset|redefinir) (a |o |os |as |the )?(busca|pesquisa|filtros?|selecao|campo|search|filters?|selection|field|zoom)\b/;

const consequentialLabel =
  /^(ok|sim|yes|si|oui|ja|confirm\w*|bestatig\w*|aceit\w*|accept\w*|acept\w*|akzeptier\w*|allow\w*|permit\w*|autoris\w*|erlaub\w*|post(ar|er|en)?|share|compart(ir|e|a|ilh\w*)|partag\w*|teil(en)?|submit|finaliz\w*|conclu(ir|a|indo)|encerrar (sessao|conta)|sair( da conta)?$|exit$|quit$|tweet(ar)?|log ?in|sign in|merge|deploy|reset\w*|redefin\w*|limpar|clear|empty|replace|substitu\w*)\b/;

const criticalKeyCombinations = new Set([
  "delete",
  "shift+delete",
  "ctrl+shift+delete",
  "alt+ctrl+delete",
  "alt+backspace+ctrl",
  "alt+f4",
  "ctrl+q",
  "ctrl+shift+q",
  "ctrl+w",
  "ctrl+shift+w",
  "q+super",
  "ctrl+enter",
  "l+super",
]);

const keyAliases: Record<string, string> = {
  del: "delete",
  return: "enter",
  control: "ctrl",
  meta: "super",
  win: "super",
  windows: "super",
  cmd: "super",
  option: "alt",
};

const destructiveCommands = [
  /\brm\s+(-\S+\s+)*-(-recursive|-force|\w*[rf])/i,
  /\b(truncate\s+-|gio\s+trash)/i,
  /\b(sudo|doas|pkexec)\s/i,
  /\b(mkfs|fdisk|parted|wipefs|shred)\b/i,
  /\bdd\s+.*\bof=/i,
  /(^|[^>\d&])>\s*(~|\$HOME|\/(?!dev\/null))/i,
  /\bgit\s.*\bpush\b.*(--force|-f\b|--delete|--mirror|\s\+\S)/i,
  /\bgit\s.*(\breset\s+--hard|\bclean\s+-\w*f|\bbranch\s+-D|\brestore\s|\bcheckout\s+(--\s|\.))/i,
  /\b(apt|apt-get|dnf|yum|zypper|pacman|brew|flatpak|snap|pip3?|npm)\s+(-\S+\s+)*(remove|uninstall|purge|erase|autoremove|-R\w*)\b/i,
  /\b(drop\s+(table|database|schema)|truncate\s+table|delete\s+from)\b/i,
  /\b(shutdown|reboot|poweroff|halt|systemctl\s+(stop|disable|mask))\b/i,
  /\b(chmod|chown)\s+.*-\w*r/i,
  /\b(curl|wget)\b.*\|\s*(sudo\s+)?((ba|z|da|fi)?sh|python3?|node|perl|ruby)\b/i,
  /\b(kubectl\s+delete|terraform\s+(destroy|apply)|docker\s+.*\b(prune|rm|rmi)|npm\s+publish)\b/i,
  /\b(rmdir\s+\/s|del\s+\/[sfq]|format\s+[a-z]:|remove-item\s+.*-recurse)/i,
  /\bfind\s+.*\s-delete\b/i,
];

const secretPatterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.)/,
];

const cardNumberCandidate = /(?:\d[ -]?){13,19}/g;
const combiningMarks = /\p{Diacritic}/gu;
const MAX_REMEMBERED_TYPING = 4000;
const LUHN_MODULUS = 10;
const LARGEST_DIGIT = 9;

function normalizeWording(text: string) {
  return text.normalize("NFD").replace(combiningMarks, "").toLowerCase().trim();
}

export function normalizeKeyCombination(keys: string) {
  return keys
    .toLowerCase()
    .split("+")
    .map((key) => keyAliases[key.trim()] ?? key.trim())
    .sort()
    .join("+");
}

const normalizedCriticalCombinations = new Set(
  [...criticalKeyCombinations].map(normalizeKeyCombination),
);

function passesLuhnCheck(digits: string) {
  const total = [...digits].reverse().reduce((sum, digit, position) => {
    const doubled = Number(digit) * (position % 2 ? 2 : 1);
    return sum + (doubled > LARGEST_DIGIT ? doubled - LARGEST_DIGIT : doubled);
  }, 0);
  return total % LUHN_MODULUS === 0;
}

export function containsSecret(text: string) {
  if (secretPatterns.some((pattern) => pattern.test(text))) return true;
  return (text.match(cardNumberCandidate) ?? []).some((candidate) =>
    passesLuhnCheck(candidate.replace(/\D/g, "")),
  );
}

function soundsConsequential(input: IntendedInput) {
  const target = normalizeWording(input.target ?? "");
  const purpose = normalizeWording(input.purpose);
  if (sensitiveSubject.test(input.type === "text" ? purpose : target)) return true;
  if (consequentialLabel.test(target) && !harmlessClearing.test(target)) return true;
  return consequentialVerbs.some((pattern) => pattern.test(`${target} ${purpose}`));
}

function applyKeyToTyping(textTypedSoFar: string, keys: string) {
  const key = normalizeKeyCombination(keys).replace(/\+?shift\+?/, "");
  if (key === "enter") return "";
  if (key === "backspace") return textTypedSoFar.slice(0, -1);
  if (key === "space") return `${textTypedSoFar} `;
  return [...key].length === 1 ? textTypedSoFar + key : textTypedSoFar;
}

function continueTyping(textTypedSoFar: string, input: IntendedInput) {
  if (input.type === "text") return (textTypedSoFar + input.text).slice(-MAX_REMEMBERED_TYPING);
  if (input.type === "key") return applyKeyToTyping(textTypedSoFar, input.keys);
  return textTypedSoFar;
}

export function wouldTypeSecret(input: IntendedInput, textTypedSoFar = "") {
  const typedText = continueTyping(textTypedSoFar, input);
  return typedText !== textTypedSoFar && containsSecret(typedText);
}

export function rememberTyping(textTypedSoFar: string, input: IntendedInput) {
  return continueTyping(textTypedSoFar, input).split("\n").at(-1)!;
}

export function findCriticalReason(
  input: IntendedInput,
  textTypedSoFar = "",
): CriticalReason | undefined {
  const typedText = continueTyping(textTypedSoFar, input);
  if (typedText !== textTypedSoFar) {
    if (containsSecret(typedText)) return "secret";
    if (destructiveCommands.some((pattern) => pattern.test(typedText))) return "command";
  }
  if (input.type === "key" && normalizedCriticalCombinations.has(normalizeKeyCombination(input.keys)))
    return "keys";
  if (input.type !== "scroll" && soundsConsequential(input)) return "wording";
  return input.critical ? "declared" : undefined;
}

export function requiresManualPermission(input: ComputerInput) {
  if (input.type !== "click" || input.button !== "left" || input.count !== 1) return true;
  const target = normalizeWording(input.target);
  const description = normalizeWording([input.target, input.purpose, input.context].join(" "));
  if (sensitiveSubject.test(description) || consequentialVerbs.some((pattern) => pattern.test(description))) return true;
  return !target || (consequentialLabel.test(target) && !/^(ok|confirm|confirmar|confirmer|bestatigen)$/.test(target));
}
