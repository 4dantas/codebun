import { resolve } from "node:path";
import type { Message } from "../../../../src/domain/types";
import type { Preferences } from "../../../../src/ports/persistence";
import { splitReferences } from "../../../../src/adapters/workspace/composer-content";
import { filePath, parseFileLink } from "../../contracts/document-links";
import type { ConversationResource, Events } from "../../contracts/protocol";
import type { DesktopSession } from "../ports/session-port";

type ResourceGroup = "outputs" | "attachments";
type MessageResource = ConversationResource & { group: ResourceGroup };

function readShownResources(store: Preferences, conversationId: string): ConversationResource[] {
  const saved = store.preference(`panel-resources:${conversationId}`);
  if (!saved) return [];
  try {
    const resources: unknown = JSON.parse(saved);
    return Array.isArray(resources) ? resources.filter(resource =>
      (resource?.kind === "file" || resource?.kind === "page") && typeof resource.target === "string",
    ) : [];
  } catch {
    return [];
  }
}

export function rememberShownResource(store: Preferences, shown: Events["panelShow"]) {
  const resource: ConversationResource | undefined = shown.path
    ? { kind: "file", target: shown.path, line: shown.line }
    : shown.url && /^https?:\/\//i.test(shown.url) ? { kind: "page", target: shown.url } : undefined;
  if (!resource) return;
  const previous = readShownResources(store, shown.conversationId);
  const resources = previous.filter(entry => entry.kind !== resource.kind || entry.target !== resource.target);
  resources.unshift(resource);
  store.setPreference(`panel-resources:${shown.conversationId}`, JSON.stringify(resources));
}

function uploadedFiles(text: string): string[] {
  const { files } = splitReferences(text);
  for (const header of text.matchAll(/(?:^|\n\n)(?:Documento|Document) "(?:[^"\\]|\\.)*"\n(?:Caminho|Path): ("(?:[^"\\]|\\.)*")\n\n/g)) {
    try {
      const path: string = JSON.parse(header[1]!);
      if (filePath(path)) files.push(path);
    } catch {}
  }
  return files;
}

function modifiedFiles(message: Message): string[] {
  try {
    const step = JSON.parse(message.text);
    if ((step?.kind === "write" || step?.kind === "edit") && typeof step.target === "string"
      && /^(complete|completed|success|succeeded|done)$/i.test(step.state)) {
      const targets = message.engine === "codex" && step.kind === "edit" ? step.target.split(", ") : [step.target];
      return targets.filter((path: string) => filePath(path) && !/[\\/]$/.test(path));
    }
  } catch {}
  return [];
}

function messageResources(message: Message): MessageResource[] {
  if (message.role === "user" && !message.sender) {
    return uploadedFiles(message.text).map(target => ({ group: "attachments", kind: "file", target }));
  }
  if (message.role === "activity") {
    return modifiedFiles(message).map(target => ({ group: "outputs", kind: "file", target }));
  }
  const files: MessageResource[] = [];
  if (message.role === "assistant" && message.text.includes("[")) {
    const collectLink = (href: string) => {
      const link = parseFileLink(href);
      if (link && !/[\\/]$/.test(link.path)) files.push({ group: "outputs", kind: "file", target: link.path, line: link.line });
      return "";
    };
    Bun.markdown.render(message.text, {
      link: (_, { href }) => collectLink(href),
      image: (_, { src }) => collectLink(src),
    });
  }
  return files;
}

function groupResources(
  root: string | undefined,
  shown: ConversationResource[],
  byMessage: Map<number, MessageResource[]>,
) {
  const outputs = new Map<string, ConversationResource>();
  const attachments = new Map<string, ConversationResource>();
  const add = (group: Map<string, ConversationResource>, resource: ConversationResource) => {
    const key = root && resource.kind === "file" ? resolve(root, resource.target) : resource.target;
    if (!group.has(key)) group.set(key, resource);
  };
  for (const resource of shown) add(outputs, resource);
  for (const [, resources] of [...byMessage].sort(([first], [second]) => second - first)) {
    for (const { group, ...resource } of resources) add(group === "outputs" ? outputs : attachments, resource);
  }
  return { outputs: [...outputs.values()], attachments: [...attachments.values()] };
}

export class ConversationResources {
  private store?: DesktopSession["store"];
  private conversationId?: string;
  private writes = 0;
  private readonly byMessage = new Map<number, MessageResource[]>();

  read(session: DesktopSession, conversationId: string) {
    const { conversation, store } = session;
    if (conversationId !== conversation.id) return { outputs: [], attachments: [] };
    this.indexMessages(store, conversationId);
    const root = conversation.workspace.folders.find(folder => folder.id === conversation.workspace.activeRootId)?.path;
    return groupResources(root, readShownResources(store, conversationId), this.byMessage);
  }

  private indexMessages(store: DesktopSession["store"], conversationId: string) {
    const touched = this.store === store && this.conversationId === conversationId
      ? store.touchedSince(this.writes) : undefined;
    if (!touched) this.byMessage.clear();
    const messages = touched ? store.transcriptRows(conversationId, touched) : store.transcript(conversationId, -1);
    for (const message of messages) {
      const resources = messageResources(message);
      if (resources.length) this.byMessage.set(message.id, resources);
      else this.byMessage.delete(message.id);
    }
    this.store = store;
    this.conversationId = conversationId;
    this.writes = store.writes;
  }
}
