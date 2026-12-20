/**
 * In-process mutex for job-limit checks. The queue limits (MAX_QUEUE,
 * OWNER_MAX_ACTIVE) are checked and the row is inserted while holding this
 * lock, so two simultaneous submits cannot both slip past the cap.
 * The app runs as one process (see README), so a simple promise chain is enough.
 */
let tail = Promise.resolve();

export function withJobLock(fn) {
  const run = tail.then(fn, fn);
  tail = run.then(
    () => {},
    () => {},
  );
  return run;
}
