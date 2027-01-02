import { ChildProcess } from "child_process";

/** How long a process gets to finish by itself before it is killed. */
export const KILL_DELAY_MS = 5_000;

/**
 * Asks a CLI to stop, and kills it if it is still running a few seconds later.
 * Killing it right away could interrupt it while it stores a renewed sign-in.
 */
export function stopProcess(child: ChildProcess): void {
	child.stdin?.end();

	// It never started, or has stopped already.
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;

	const timer = setTimeout(() => child.kill("SIGKILL"), KILL_DELAY_MS);

	child.once("exit", () => clearTimeout(timer));
	child.kill("SIGTERM");
}
