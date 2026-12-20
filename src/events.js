import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(0);

/** Wake every open SSE stream so it re-reads its owner's job list. */
export function notifyJobs() {
  bus.emit('jobs');
}
