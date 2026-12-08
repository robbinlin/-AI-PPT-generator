/**
 * One-at-a-time sections per project, within this server process. Starting paid work is a check
 * (is something already working on these pages?) followed by an insert; with awaits in between,
 * two near-simultaneous requests (a double click, two tabs) could both pass the check. Running the
 * check and the insert inside this lock makes them one step without a schema change.
 *
 * Only guards one API process (the app runs one; several instances would need a database lock).
 */
const tails = new Map<string, Promise<void>>();

export async function withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  tails.set(projectId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(projectId) === tail) tails.delete(projectId);
  }
}
