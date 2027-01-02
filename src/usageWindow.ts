/** Allows for a difference between the clocks, and for the time that the request took. */
const TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Whether usage that was just read is of a window that has yet to start. Codex
 * and Antigravity then say that it resets a full window from now, every time.
 */
export function hasNotStarted(used: number, resetsAt: Date, windowMinutes: number): boolean {
	return used === 0 && Math.abs(resetsAt.getTime() - Date.now() - windowMinutes * 60_000) <= TOLERANCE_MS;
}
