/**
 * Retrieves the Gemini usage of the `google.google-antigravity` extension by
 * asking its own `agy` CLI (see antigravityUsage.ts).
 *
 * On whenever that extension is installed, like the other providers. Users can
 * opt out with `ai-limits.antigravity.enabled`: Google's terms allow headless
 * use of the CLI, but its support has discouraged running it from other
 * applications on consumer plans.
 */

import * as vscode from "vscode";
import { NotSignedInError, findAgyCli, readAntigravityUsage } from "../antigravityUsage";
import { readCache, readLastKnown, tokenKey, writeCache } from "../sharedCache";
import { ProviderStatus } from "../types";

const EXTENSION_ID = "google.google-antigravity";

export const ANTIGRAVITY_SETTING = "ai-limits.antigravity.enabled";

/** The account is not known here, as the credentials are off limits, so there is one entry for all. */
const CACHE_KEY = tokenKey("antigravity");

export class AntigravityProvider {
	isEnabled(): boolean {
		return vscode.workspace.getConfiguration().get<boolean>(ANTIGRAVITY_SETTING, true);
	}

	async getStatus(): Promise<ProviderStatus> {
		if (!this.isEnabled() || !vscode.extensions.getExtension(EXTENSION_ID)) {
			return { available: false, authenticated: false, budget: null, error: null };
		}

		const cached = readCache(CACHE_KEY);

		if (cached !== null) {
			return { available: true, authenticated: true, budget: cached, error: null };
		}

		try {
			const cliPath = findAgyCli();

			// Antigravity downloads its CLI when it is first opened, so nobody has signed in yet.
			if (!cliPath) {
				return { available: true, authenticated: false, budget: null, error: null };
			}

			const budget = await readAntigravityUsage(cliPath);

			writeCache(CACHE_KEY, budget);

			return { available: true, authenticated: true, budget: { fetchedAt: new Date(), ...budget }, error: null };
		} catch (err) {
			if (err instanceof NotSignedInError) {
				return { available: true, authenticated: false, budget: null, error: null };
			}

			const message = err instanceof Error ? err.message : String(err);

			return { available: true, authenticated: true, budget: readLastKnown(CACHE_KEY), error: message };
		}
	}
}
