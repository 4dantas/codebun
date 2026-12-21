import { SQLiteError } from "bun:sqlite";
import { fileErrorCode } from "../../../../src/adapters/workspace/file-errors";
import { errorMessage } from "../../../../src/domain/types";
import { coreLocale } from "../../../../src/i18n/core";
import {
  documentServiceId,
  isDocumentCommand,
} from "../../contracts/document-commands";

type NativeHandlers = Record<string, (input: unknown) => unknown>;

export function nativeLink(
  handlers: NativeHandlers,
  write: (line: string) => void,
  report: (operation: string, error: unknown) => void,
) {
  const send = (message: object) => write(`${JSON.stringify(message)}\n`);
  return {
    emit(event: string, payload: unknown) {
      send({ event, payload });
    },
    async receive(line: string) {
      if (!line.trim()) return;
      let request: unknown;
      try {
        request = JSON.parse(line);
      } catch {
        return report("native link: unreadable line", "Invalid JSON");
      }
      const {
        id,
        command,
        input: sentInput,
      } = (request && typeof request === "object" ? request : {}) as {
        id?: unknown;
        command?: unknown;
        input?: unknown;
      };
      const input = sentInput ?? undefined;
      if (typeof id !== "number")
        return report("native link: call without id", "Missing numeric request id");
      const handler = findNativeHandler(handlers, command);
      if (!handler)
        return send({ id, error: `Unknown command: ${String(command)}` });
      try {
        send({ id, result: (await handler(input)) ?? null });
      } catch (error) {
        report(String(command), error);
        send({ id, error: nativeRequestError(command, error), errorCode: typeof command === "string" && isDocumentCommand(command) ? fileErrorCode(error) : undefined });
      }
    },
  };
}

const requestFailure = {
  pt: {
    submit: "Não foi possível enviar a mensagem.",
    sessionNew: "Não foi possível criar a sessão.",
    extensionInstall: "Não foi possível instalar a extensão.",
    fallback: "Não foi possível concluir a operação.",
    busy: "O armazenamento está ocupado. Tente novamente.",
    full: "O armazenamento está cheio. Libere espaço e tente novamente.",
    readonly: "O armazenamento está em modo somente leitura. Verifique as permissões e tente novamente.",
  },
  en: {
    submit: "Could not send the message.",
    sessionNew: "Could not create the session.",
    extensionInstall: "Could not install the extension.",
    fallback: "Could not complete the operation.",
    busy: "Storage is busy. Try again.",
    full: "Storage is full. Free some space and try again.",
    readonly: "Storage is read-only. Check permissions and try again.",
  },
  es: {
    submit: "No se pudo enviar el mensaje.",
    sessionNew: "No se pudo crear la sesión.",
    extensionInstall: "No se pudo instalar la extensión.",
    fallback: "No se pudo completar la operación.",
    busy: "El almacenamiento está ocupado. Inténtalo de nuevo.",
    full: "El almacenamiento está lleno. Libera algo de espacio e intenta de nuevo.",
    readonly: "El almacenamiento es de solo lectura. Compruebe los permisos e intente de nuevo.",
  },
  de: {
    submit: "Nachricht konnte nicht gesendet werden.",
    sessionNew: "Sitzung konnte nicht erstellt werden.",
    extensionInstall: "Erweiterung konnte nicht installiert werden.",
    fallback: "Vorgang konnte nicht abgeschlossen werden.",
    busy: "Der Speicher ist belegt. Versuche es erneut.",
    full: "Der Speicher ist voll. Gib Speicherplatz frei und versuche es erneut.",
    readonly: "Der Speicher ist schreibgeschützt. Prüfe die Berechtigungen und versuche es erneut.",
  },
  fr: {
    submit: "Impossible d'envoyer le message.",
    sessionNew: "Impossible de créer la session.",
    extensionInstall: "Impossible d'installer l'extension.",
    fallback: "Impossible de terminer l'opération.",
    busy: "Le stockage est occupé. Réessayez.",
    full: "Le stockage est plein. Libérez de l'espace et réessayez.",
    readonly: "Le stockage est en lecture seule. Vérifiez les autorisations et réessayez.",
  },
};

function nativeRequestError(command: unknown, error: unknown): string {
  if (!(error instanceof SQLiteError) || !error.code) return errorMessage(error);
  const messages = requestFailure[coreLocale()];
  const operation = command === "submit" || command === "sessionNew" || command === "extensionInstall"
    ? messages[command]
    : messages.fallback;
  if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(error.code)) return `${operation} ${messages.busy}`;
  if (error.code === "SQLITE_FULL") return `${operation} ${messages.full}`;
  if (/^SQLITE_READONLY(_|$)/.test(error.code)) return `${operation} ${messages.readonly}`;
  return errorMessage(error);
}

function findNativeHandler(handlers: NativeHandlers, command: unknown) {
  if (typeof command !== "string") return undefined;
  if (isDocumentCommand(command)) {
    if (!Object.hasOwn(handlers, "plugin")) return undefined;
    return (input: unknown) =>
      handlers.plugin!({ id: documentServiceId, name: command, input });
  }
  return Object.hasOwn(handlers, command) ? handlers[command] : undefined;
}

export async function readLines(
  stream: ReadableStream<Uint8Array>,
  receiveLine: (text: string) => unknown,
) {
  const decoder = new TextDecoder();
  let partialLine = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const lines = (partialLine + decoder.decode(chunk, { stream: true })).split(
      "\n",
    );
    partialLine = lines.pop()!;
    for (const line of lines) receiveLine(line);
  }
  partialLine += decoder.decode();
  if (partialLine) receiveLine(partialLine);
}
