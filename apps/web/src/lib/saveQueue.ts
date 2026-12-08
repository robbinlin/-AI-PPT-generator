/**
 * One save in flight per key (per page's script). A save requested while another is running is
 * not sent alongside it: it waits, and only the latest text asked for meanwhile is sent next.
 * Without this, a retried older request (the client retries PUTs after a dropped connection)
 * could reach the server after a newer one and quietly bring the old text back.
 */
export interface SerialSaver {
  /** Resolves when this key has nothing left to send: true if the last text sent was saved. */
  save(key: string, text: string, options?: { quiet?: boolean }): Promise<boolean>;
  /** Resolves when no key has a save running. */
  idle(): Promise<void>;
  /** Whether a save for this key is running or waiting. */
  busy(key: string): boolean;
}

interface Queue {
  inFlight: string;
  next?: string;
  /** Someone asked without `quiet`: the caller's onDrained reports a failure. */
  loud: boolean;
  done: Promise<boolean>;
}

export function createSerialSaver(
  send: (key: string, text: string) => Promise<boolean>,
  /** Called once per drained queue, with the outcome of the last text sent. */
  onDrained?: (key: string, ok: boolean, info: { loud: boolean; text: string }) => void,
): SerialSaver {
  const queues = new Map<string, Queue>();

  const run = async (key: string, q: Queue): Promise<boolean> => {
    let text = q.inFlight;
    let ok = false;
    for (;;) {
      try {
        ok = await send(key, text);
      } catch {
        ok = false;
      }
      if (q.next === undefined) break;
      text = q.next;
      q.next = undefined;
      q.inFlight = text;
    }
    queues.delete(key);
    onDrained?.(key, ok, { loud: q.loud, text });
    return ok;
  };

  return {
    save(key, text, options = {}) {
      const q = queues.get(key);
      if (q) {
        q.loud ||= !options.quiet;
        // The same text is already on its way (autosave firing while a job flushes): don't send it twice.
        if (q.next === undefined && q.inFlight === text) return q.done;
        q.next = text;
        return q.done;
      }
      const fresh: Queue = { inFlight: text, loud: !options.quiet, done: Promise.resolve(false) };
      queues.set(key, fresh);
      fresh.done = run(key, fresh);
      return fresh.done;
    },
    async idle() {
      while (queues.size) await Promise.all([...queues.values()].map((q) => q.done));
    },
    busy(key) {
      return queues.has(key);
    },
  };
}
