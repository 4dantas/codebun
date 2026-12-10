import type { CommandResult, Events } from "../../contracts/protocol";
import type { RemoteCommand, RemoteCommandInput } from "../../contracts/remote";
import { remoteBridge } from "./remote-bridge";

export type Call = <K extends RemoteCommand>(
  name: K,
  ...input: RemoteCommandInput<K>
) => Promise<CommandResult<K>>;

export type PageEvents = Pick<Events, "snapshot" | "transcript">;

export interface Bridge {
  call: Call;
  on<K extends keyof PageEvents>(
    name: K,
    listener: (payload: PageEvents[K]) => void,
  ): () => void;
}

export function events() {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const deliver = (
    name: string,
    listener: (payload: unknown) => unknown,
    payload: unknown,
  ) => {
    const report = (error: unknown) =>
      console.error(`Host event ${name} failed`, error);
    try {
      void Promise.resolve(listener(payload)).catch(report);
    } catch (error) {
      report(error);
    }
  };
  return {
    emit<K extends keyof PageEvents>(name: K, payload: PageEvents[K]) {
      for (const listener of [...(listeners.get(name) ?? [])])
        deliver(name, listener, payload);
    },
    on: ((name, listener) => {
      const subscribers = listeners.get(name) ?? new Set();
      listeners.set(name, subscribers);
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    }) as Bridge["on"],
  };
}

let connection: Promise<Bridge> | undefined;
export function connect(): Promise<Bridge> {
  connection ??= Promise.resolve()
    .then(remoteBridge)
    .catch((error) => {
      connection = undefined;
      throw error;
    });
  return connection;
}
