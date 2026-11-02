/**
 * The in-process event bus behind `GET /api/events`.
 *
 * Why this exists: the console used to learn everything by polling — three HTTP requests every
 * two seconds, each opening its own SQLite connection, to discover that a 9.5-minute job was
 * still running. That is a lot of work to render one unchanged string, and it is structurally
 * incapable of showing *progress* because the only thing it can poll is a summary row.
 *
 * The bus is deliberately tiny and deliberately NOT durable. Durability lives in the `jobs`
 * table; this is only the notification channel that says "row 42 changed, go look". That split
 * is what makes a dropped SSE connection harmless: a reconnecting client replays the ring below
 * if it can, and otherwise falls back to a single `GET /api/jobs` which is authoritative anyway.
 *
 * Monotonic ids + a bounded replay ring are what let `Last-Event-ID` work. The ring is small on
 * purpose: it exists to cover a reconnect blip of a few seconds, not to be an event store.
 */

/** One published event. `id` is monotonic within the process lifetime. */
export interface BusEvent {
  id: number;
  /** SSE event name — "job", "log", "cost", "hello". */
  type: string;
  data: unknown;
  at: string;
}

export type BusListener = (event: BusEvent) => void;

/** How many past events a reconnecting client can replay. */
const REPLAY_CAPACITY = 500;

/**
 * A minimal publish/subscribe hub with replay.
 *
 * Node's EventEmitter would do most of this, but it has no notion of event ids and warns at ten
 * listeners — which is exactly the number of browser tabs an operator ends up with. This is
 * fifty lines and does the one job we need.
 */
export class EventBus {
  private nextId = 1;
  private readonly ring: BusEvent[] = [];
  private readonly listeners = new Set<BusListener>();

  constructor(private readonly capacity: number = REPLAY_CAPACITY) {}

  /** Publish an event to every subscriber and to the replay ring. Never throws. */
  publish(type: string, data: unknown): BusEvent {
    const event: BusEvent = { id: this.nextId++, type, data, at: new Date().toISOString() };
    this.ring.push(event);
    if (this.ring.length > this.capacity) this.ring.splice(0, this.ring.length - this.capacity);
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // A broken subscriber (a half-closed SSE socket) must never take down a paid job.
      }
    }
    return event;
  }

  /** Subscribe; the returned function unsubscribes and is safe to call more than once. */
  subscribe(fn: BusListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * Events published after `lastEventId`, oldest first.
   *
   * Returns an empty array when the id is in the future (a client from a previous process
   * lifetime) — the client's own reload of `/api/jobs` is the recovery path, not this.
   */
  since(lastEventId: number): BusEvent[] {
    if (!Number.isFinite(lastEventId) || lastEventId <= 0) return [];
    return this.ring.filter((e) => e.id > lastEventId);
  }

  /** The id of the most recently published event; 0 when nothing has been published. */
  lastId(): number {
    return this.nextId - 1;
  }

  subscriberCount(): number {
    return this.listeners.size;
  }
}
