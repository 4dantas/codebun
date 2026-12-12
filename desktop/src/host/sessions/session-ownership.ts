import { realpathSync } from "node:fs";
import type { Locale } from "../../../../src/i18n";
import { setCoreLocale } from "../../../../src/i18n/core";
import { Maintenance } from "../services/maintenance";
import { resolveSessionWorkState, working } from "./session-activity";
import type { DesktopSession } from "../ports/session-port";
import { sweepInactiveSessions } from "./session-maintenance";

const SESSION_SWEEP_INTERVAL_MS = 60_000;

type Reservation = { core?: DesktopSession };
type Observer = {
  ownershipChanged(): void;
  localeChanged(locale: Locale): void;
  busy(): boolean;
  poll(): void;
};

export class SessionOwnership {
  private sessions = new Map<string, Reservation>();
  private observers = new Set<Observer>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private maintenance?: Maintenance;
  private nextSessionSweepAt = 0;
  private lastPolledActivity = "";

  sweepSessions(store: DesktopSession["store"], now = new Date()) {
    if (now.getTime() < this.nextSessionSweepAt) return;
    this.nextSessionSweepAt = now.getTime() + SESSION_SWEEP_INTERVAL_MS;
    if (sweepInactiveSessions(store, (sessionId) => this.has(sessionId), now))
      this.changed();
  }

  subscribe(observer: Observer) {
    this.observers.add(observer);
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this.publishActivityChanges();
        for (const observer of this.observers) observer.poll();
      }, 1_000);
      this.pollTimer.unref?.();
    }
    return () => {
      this.observers.delete(observer);
      if (!this.observers.size) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
    };
  }

  storageMaintenance(path: string) {
    if (!this.maintenance) {
      this.maintenance = new Maintenance(path, () => {
        if (this.busy) return false;
        for (const core of this.liveSessions())
          if (working(core) || core.attendant?.busy) return false;
        return true;
      });
      this.maintenance.schedule();
    }
    return this.maintenance;
  }

  async stop() {
    await this.maintenance?.stop();
  }

  setLocale(locale: Locale) {
    setCoreLocale(locale);
    for (const observer of this.observers) observer.localeChanged(locale);
  }

  has(id: string) {
    return this.sessions.has(id);
  }

  get busy() {
    return [...this.observers].some((observer) => observer.busy());
  }

  heldElsewhere(id: string, localSession?: DesktopSession) {
    const reservation = this.sessions.get(id);
    return (
      !!reservation && (!localSession || reservation.core !== localSession)
    );
  }

  private publishActivityChanges() {
    const activity = [...this.liveSessions()]
      .filter((core) => !core.closing)
      .map((core) => {
        const { store, conversation } = core;
        return `${conversation.id}:${resolveSessionWorkState(store, conversation.id, core)}`;
      })
      .join("|");
    if (this.lastPolledActivity === activity) return;
    this.lastPolledActivity = activity;
    this.changed();
  }

  findLiveSession(conversationId: string) {
    return this.sessions.get(conversationId)?.core;
  }

  *liveSessions() {
    for (const { core } of this.sessions.values()) if (core) yield core;
  }

  reserve(id: string): Reservation | undefined {
    if (this.sessions.has(id)) return;
    const reservation: Reservation = {};
    this.sessions.set(id, reservation);
    this.changed();
    return reservation;
  }

  release(id: string, owner: Reservation | DesktopSession) {
    const reservation = this.sessions.get(id);
    if (!reservation || (owner !== reservation && owner !== reservation.core))
      return;
    this.sessions.delete(id);
    this.changed();
  }

  get empty() {
    return !this.sessions.size && !this.observers.size;
  }

  private changed() {
    for (const observer of this.observers) observer.ownershipChanged();
  }
}

const registries = new Map<string, SessionOwnership>();

export function findSessionOwnership(store: DesktopSession["store"]) {
  try {
    return registries.get(realpathSync(store.path));
  } catch {
    return undefined;
  }
}

export function observeSessions(path: string, observer: Observer) {
  const ownershipPath = realpathSync(path);
  let ownership = registries.get(ownershipPath);
  if (!ownership) registries.set(ownershipPath, (ownership = new SessionOwnership()));
  const unsubscribe = ownership.subscribe(observer);
  return {
    ownership,
    stop: async () => {
      unsubscribe();
      if (ownership.empty) {
        registries.delete(ownershipPath);
        await ownership.stop();
      }
    },
  };
}
