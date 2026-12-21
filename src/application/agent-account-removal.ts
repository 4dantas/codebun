import { providerEngine, type AccountEngineId, type Conversation, type Task } from "../domain/types";
import type { Preferences } from "../ports/persistence";
import { forgetAgentAccount } from "./agent-accounts";
import {
  availabilityKeyPrefix,
  availabilityWithoutAccount,
  sessionAvailabilityWithoutAccount,
  spaceAgentsKeyPrefix,
  workspaceAvailability,
} from "./availability";
import { modelsKey } from "./models";

interface AccountRemovalStore extends Preferences {
  preferenceKeys(prefix: string): string[];
  allConversations(): Conversation[];
  saveConversation(conversation: Conversation): void;
  tasks(conversationId: string): Task[];
  saveTask(task: Task): void;
}

export function removeAgentAccount(store: AccountRemovalStore, account: AccountEngineId) {
  forgetAgentAccount(store, account);
  store.deletePreference(`engine-connected:${account}`);
  store.deletePreference(modelsKey(account));
  store.deletePreference(`engine-model-settings:${account}`);
  for (const key of ["engine", "delegation"])
    if (store.preference(key) === account) store.setPreference(key, providerEngine(account));
  forgetSpaceChoices(store, account);
  moveConversationsToOriginalAccount(store, account);
  forgetProjectChoices(store, account);
  cancelTasksAwaitingSignIn(store, account);
}

function forgetSpaceChoices(store: AccountRemovalStore, account: AccountEngineId) {
  for (const key of store.preferenceKeys(spaceAgentsKeyPrefix)) {
    const { [account]: _, ...others } = JSON.parse(store.preference(key) || "{}");
    store.setPreference(key, JSON.stringify(others));
  }
}

function forgetProjectChoices(store: AccountRemovalStore, account: AccountEngineId) {
  for (const key of store.preferenceKeys(availabilityKeyPrefix)) {
    const saved = store.preference(key);
    if (saved) store.setPreference(key, JSON.stringify(availabilityWithoutAccount(JSON.parse(saved), account)));
  }
}

function moveConversationsToOriginalAccount(store: AccountRemovalStore, account: AccountEngineId) {
  for (const conversation of store.allConversations()) {
    const usesAccount = conversation.engine === account;
    const { availability } = conversation;
    const namesAccount = availability?.agents?.includes(account) || availability?.models?.[account];
    if (!usesAccount && !namesAccount) continue;
    store.saveConversation({
      ...conversation,
      ...(usesAccount && { engine: providerEngine(account), generation: conversation.generation + 1 }),
      ...(availability && {
        availability: sessionAvailabilityWithoutAccount(
          availability,
          workspaceAvailability(store, conversation.workspace.id),
          account,
        ),
      }),
    });
  }
}

function cancelTasksAwaitingSignIn(store: AccountRemovalStore, account: AccountEngineId) {
  for (const { id } of store.allConversations())
    for (const task of store.tasks(id))
      if (task.engine === account && task.awaitingAuthentication && !task.dispatched)
        store.saveTask({ ...task, awaitingAuthentication: false, state: "cancelled", error: undefined });
}
