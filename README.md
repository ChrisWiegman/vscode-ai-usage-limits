# AI Limits

A VS Code extension that shows your **Claude** and **Codex** usage in the status bar using the credentials already managed by their companion tools.

## Features

- **Claude budget** – powered by the [Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) extension login
- **Codex budget** – powered by the [ChatGPT](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) extension login
- **Quick jump to account settings** – click the status bar item to open the service's usage page (with both services shown, you choose which one)
- **Manual refresh** – run `AI Limits: Refresh Now` from the Command Palette to clear the cache and fetch immediately
- Shows **last 5 hours** and **last 7 days** in the status bar
- Shows **monthly spend against your spending limit** for Claude accounts that have one, such as Enterprise
- Displays **USD spend** for API-key based accounts and **percentage utilization** for OAuth/session-based accounts
- Shows clear states for **Please log in**, **loading**, **No usage yet**, and **error**
- Keeps showing the last known usage, marked with `⚠`, for up to an hour when a refresh fails
- Tooltip shows detailed breakdown, reset times when available, and refresh timing
- Auto-refreshes every 5 minutes and whenever authentication sessions change

## Requirements

Install at least one of the companion extensions and sign in:

| Extension | Marketplace ID | Purpose |
|-----------|---------------|---------|
| Claude Code | `anthropic.claude-code` | Provides Anthropic authentication |
| ChatGPT | `openai.chatgpt` | Provides OpenAI authentication |

**AI Limits** only shows a status bar item for companion extensions that are installed.
If an installed companion extension is not authenticated, the item stays visible and shows `Please log in`.
If neither companion extension is installed, the extension activates silently with no UI impact.

## Status bar Format

```
✳ 5h: 80% 7d: 14%   ◎ 5h: 3% 7d: 13%
```

Examples of the compact states:

| State | Example |
|------|---------|
| Not logged in | `✳ Please log in` |
| Loading | `✳ ...` |
| No usage in either window yet | `✳ No usage yet` |
| Error | `✳ error` |
| Refresh failed, last known usage shown | `✳ 5h: 80% 7d: 14% ⚠` |
| Account with a monthly spending limit | `✳ mo: 62%` |
| Usage available | `✳ 5h: 80% 7d: 14%   ◎ 5h: 3% 7d: 13%` |

Hover over an item for a detailed tooltip with exact figures, reset times when known, and refresh timing.

Clicking the status bar item opens the usage/settings page in your browser, or the extension's log when there is an error. VS Code may show a trusted-domain warning the first time you open links to `https://claude.ai` or `https://chatgpt.com`. To avoid future prompts, add those domains once through `Trusted Domains: Manage Trusted Domains`.

## How It Works

1. On startup the extension checks whether `anthropic.claude-code` and/or `openai.chatgpt` are installed.
2. For each installed extension it reads credentials from the same on-disk or keychain locations that extension uses:
   - **Claude Code**: reads the macOS Keychain entry for service `"Claude Code-credentials"` (account = `$USER`). Falls back to `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR/.credentials.json`) on non-macOS systems or if the keychain is unavailable.
   - **Codex / ChatGPT**: reads `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`). Credentials that Codex keeps in the system keyring instead are not supported.
3. The extension resolves usage data from the most reliable source available:
   - **Claude API key auth**: `GET https://api.anthropic.com/v1/usage` with `start_time` / `end_time`. This endpoint currently answers 404, so the local estimate described under [Claude Fallback Behavior](#claude-fallback-behavior) is used
   - **Claude OAuth auth**: `GET https://api.anthropic.com/api/oauth/usage` for 5-hour and 7-day utilization percentages and the monthly spend and limit. If the stored OAuth token has expired (its `expiresAt`), it is renewed first by Claude Code itself: the `claude` CLI is started in stream-json mode, asked to `initialize` (which loads and refreshes its stored credentials, without any model request) and stopped. The expired token is never sent; if it cannot be renewed the status shows that the sign-in expired.
   - **OpenAI API key auth**: `GET https://api.openai.com/v1/usage?date=YYYY-MM-DD` plus `GET /v1/dashboard/billing/subscription`
   - **Codex ChatGPT OAuth auth**: asks Codex itself: the `codex` CLI (the one bundled with the ChatGPT extension, or else an installed one) is started as an app server, asked for `account/rateLimits/read` (no model request) and stopped. If that fails, the extension searches `~/.codex/sessions/` recursively for the most recently modified `.jsonl` file that has a `rate_limits` snapshot and uses its `300` minute and `10080` minute windows. Windows of other lengths are not shown
4. The status bar renders one of five compact states per provider (checked in this order):
   - `Please log in` when the companion extension is installed but no usable credentials are found
   - `error` when credentials were found but the data fetch failed and there is no recent usage to show instead
   - `...` while data is being loaded
   - `No usage yet` when both usage windows are currently empty or unavailable and there is no monthly spend to show
   - Usage values when at least one window or a monthly spend is available
5. Results are cached by token, refreshed every 5 minutes, and refreshed again when VS Code reports extension or authentication changes. If a companion extension was not yet registered at startup (VS Code does not guarantee all extensions are visible when `onStartupFinished` fires), a one-time retry runs 10 seconds later so the status bar items appear without requiring a manual refresh.
6. Run **AI Limits: Refresh Now** from the Command Palette at any time to clear the cache and trigger an immediate fetch.

## Known Limitations

### Claude Token Renewal

Claude Code normally keeps the stored OAuth token fresh on its own. When it authenticates another way — for example with a long-lived `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, which is also what the Claude agent in VS Code's chat can use — nothing renews the stored token, and it expires after a few hours. The extension then renews it through the `claude` CLI (the one bundled with the Claude Code extension, or else one found on `PATH` or in `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, `/usr/local/bin`), started without `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` so that it uses the stored credentials. At most one attempt is made every 5 minutes. If the renewal fails, send a message in Claude Code to renew the token.

### Claude Fallback Behavior

When the Claude APIs do not provide usable usage data, the extension falls back to local Claude project JSONL files where possible. This fallback can estimate USD usage for API-key based workflows, but it does not help OAuth percentage mode when no percentage snapshot is available.

### 5-Hour Window (OpenAI API Key Mode)

OpenAI's usage endpoint returns data aggregated by UTC calendar day. The 5-hour figure is pro-rated from the usage of the day so far (and of the previous day, shortly after midnight UTC), so it is an approximation.

### OAuth and Session-Based Modes

When authenticated through Claude OAuth or ChatGPT/Codex OAuth, the extension shows **percentage utilization** for the 5-hour and 7-day windows instead of USD spend.

For Claude accounts billed by usage (such as Enterprise) or with extra usage turned on, the month's spend is shown as well: `mo: 62%` of the spending limit, or the amount when there is no limit. The tooltip has the amounts spent, allowed and left. An account that also has the 5-hour and 7-day windows only shows it in the status bar once something has been spent. Anthropic does not document the endpoint this comes from, and it gives no reset date.

For Codex, those percentages are the account's current ones. Only when Codex cannot be asked do they come from the latest local rollout snapshot, which does not include usage on other devices. A snapshot is ignored once its window has reset (or, when the reset time is unknown, once it is older than half the window), so the UI may show `No usage yet` rather than a misleading old value.

### Trusted-Domain Prompts

When you click a status bar item, the extension uses VS Code's standard external-link handling to open the service's usage page. VS Code may ask you to trust `https://claude.ai` and `https://chatgpt.com` before opening them. This trust list is controlled by VS Code rather than by the extension, so the prompt cannot be suppressed automatically.

If you want to stop seeing that warning, run `Trusted Domains: Manage Trusted Domains` from the Command Palette and add:

- `https://claude.ai`
- `https://chatgpt.com`

### Cost Estimation

When the API response does not include a pre-computed cost field, costs are estimated using hardcoded list pricing:

- **Anthropic**: the [list price](https://platform.claude.com/docs/en/about-claude/pricing) of the model that each response came from, including cache reads and writes and fast mode. Unknown models are priced as Claude Sonnet 4 ($3 / 1M input, $15 / 1M output). The prices are in `src/claudePricing.ts`.
- **OpenAI**: GPT-4o is assumed ($5 / 1M input, $15 / 1M output).

Actual costs may differ, for example with negotiated pricing.

## Testing

The quickest manual check is to press `F5` in this repo and use the Extension Development Host:

1. Install the companion extension you want to test.
2. Sign out to verify `Please log in`.
3. Sign in and wait for a refresh to verify live usage formatting.
4. Use an account or environment with no current usage window data to verify `No usage yet`.

Automated coverage for the status bar states lives in `test/suite/statusBarManager.test.ts`.

## Development

```bash
# Install dependencies
npm install

# Compile TypeScript
npm run compile

# Run tests (requires VS Code to be installed)
npm test

# Watch mode
npm run watch
```

### Project Structure

```
src/
  extension.ts          Entry point; wires providers, status bar, and refresh timer
  types.ts              Shared TypeScript interfaces
  statusBarManager.ts   Creates and updates the status bar item
  fetchWithRetry.ts     Fetch wrapper with retry/back-off logic
  claudePaths.ts        Locates Claude Code's configuration directory
  codexRateLimits.ts    Reads the current limits through the `codex` CLI
  claudePricing.ts      Anthropic list prices and cost estimation
  claudeTokenRefresher.ts  Renews an expired Claude Code token through the `claude` CLI
  sharedCache.ts        File cache shared by all windows, keyed by token hash
  providers/
    claudeProvider.ts   Reads Claude credentials, then uses API and local fallbacks
    openaiProvider.ts   Reads Codex credentials, then uses API or session snapshots
test/
  runTests.ts           Launches the VS Code Extension Development Host test runner
  suite/
    index.ts            Mocha suite loader
    extension.test.ts
    claudePricing.test.ts
    codexRateLimits.test.ts
    claudeProvider.test.ts
    claudeTokenRefresher.test.ts
    fetchWithRetry.test.ts
    openaiProvider.test.ts
    sharedCache.test.ts
    statusBarManager.test.ts
```

## License

MIT
