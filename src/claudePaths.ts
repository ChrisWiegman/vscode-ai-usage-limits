import * as os from "os";
import * as path from "path";

/** Claude Code's configuration directory: `$CLAUDE_CONFIG_DIR`, or `~/.claude`. */
export function claudeConfigDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/** Claude Code's global configuration file. By default next to `~/.claude`, not in it. */
export function claudeConfigFile(): string {
	return path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
}
