import * as os from "os";
import * as path from "path";

/** Claude Code's configuration directory: `$CLAUDE_CONFIG_DIR`, or `~/.claude`. */
export function claudeConfigDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}
