# AI Usage Limits

A VS Code extension that shows your **Claude**, **Codex** and **Gemini** usage in the status bar using the logins already managed by their companion tools.

## Features

- **Claude budget** – powered by the [Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) extension login
- **Codex budget** – powered by the [ChatGPT](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) extension login
- **Gemini budget** – powered by the [Google Antigravity](https://marketplace.visualstudio.com/items?itemName=Google.google-antigravity) extension login. Can be turned off, see [Gemini](#gemini)
- **Quick jump to account settings** – click the status bar item to open the service's usage page (with several services shown, you choose which one)
- **Manual refresh** – run `AI Limits: Refresh Now` from the Command Palette to clear the cache and fetch immediately
- Shows **last 5 hours** and **last 7 days** in the status bar
- Shows **monthly spend against your spending limit** for Claude accounts that have one, such as Enterprise
- Displays **USD spend** for API-key based accounts and **percentage utilization** for OAuth/session-based accounts
- Shows clear states for **Please log in**, **loading**, **No usage yet**, and **error**
- Keeps showing the last known usage, marked with `⚠`, for up to an hour when a refresh fails
- Tooltip shows detailed breakdown, reset times when available, and refresh timing
- Auto-refreshes every 5 minutes, whenever authentication sessions change, and when you return to the window after signing in or after the computer slept

## Requirements

VS Code 1.150 or later. Install at least one of the companion extensions and sign in:

| Extension | Marketplace ID | Purpose |
|-----------|---------------|---------|
| Claude Code | `anthropic.claude-code` | Provides Anthropic authentication |
| ChatGPT | `openai.chatgpt` | Provides OpenAI authentication |
| Google Antigravity | `google.google-antigravity` | Provides Gemini usage, unless [turned off](#gemini) |

**AI Usage Limits** only shows a status bar item for companion extensions that are installed.
If an installed companion extension is not authenticated, the item stays visible and shows `Please log in`.
If no companion extension is installed, the extension activates silently with no UI impact.

## Gemini

Gemini usage comes from Google Antigravity, which replaced Gemini Code Assist for individual accounts in June 2026. It is shown automatically when the Antigravity extension is installed. Until you have opened Antigravity and signed in, it shows `Please log in`.

To turn it off, use this setting:

```json
"ai-limits.antigravity.enabled": false
```

You may want to turn it off because Google's position is not entirely clear:

- The [Antigravity terms](https://antigravity.google/terms) allow "using the Antigravity CLI in headless mode", which is what this extension does. They forbid using Antigravity's credentials in other software, which this extension does not do: it never reads them.
- A [reply on Google's developer forum](https://discuss.ai.google.dev/t/is-read-only-usage-quota-checking-allowed-for-third-party-apps-cli-usage-vs-oauth-token/203779) says that wrapping `agy -p` in third-party applications is not supported on consumer plans.

Google can suspend Antigravity access when its terms are violated, so leave this on at your own discretion.

Only the limits of the Gemini models are shown, not those that Antigravity has for Claude and GPT models.

## Status bar Format

```
✳ 5h: 80% 7d: 14%  ◎ 5h: 3% 7d: 13%  ✦ 5h: 10% 7d: 2%
```

`✳` is Claude, `◎` is Codex and `✦` is Gemini.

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

Hover over an item for a detailed tooltip with exact figures, reset times when known, and refresh timing. A window that has not started yet has no reset time.

Clicking the status bar item opens the usage/settings page in your browser (for Gemini, Antigravity's settings in VS Code), or the extension's log when there is an error. VS Code may show a trusted-domain warning the first time you open links to `https://claude.ai` or `https://chatgpt.com`. To avoid future prompts, add those domains once through `Trusted Domains: Manage Trusted Domains`.

## How It Works

1. On startup the extension checks which of `anthropic.claude-code`, `openai.chatgpt` and, unless turned off, `google.google-antigravity` are installed.
2. For each installed extension it reads credentials from the same on-disk or keychain locations that extension uses:
   - **Claude Code**: reads the macOS Keychain entry for service `"Claude Code-credentials"` (account = `$USER`), or the separate entry that Claude Code keeps per directory when `$CLAUDE_CONFIG_DIR` is set. Falls back to `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR/.credentials.json`) on non-macOS systems or if the keychain has no such entry. Without an OAuth token there, it looks for an API key: in the macOS Keychain entry for service `"Claude Code"` (also separate per `$CLAUDE_CONFIG_DIR`), then in the `primaryApiKey` field of `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`). A Keychain that is locked or does not answer within 15 seconds is reported as an error, unless `.credentials.json` has an OAuth token that has not expired. The account and organization IDs in `.claude.json` are used to tell accounts apart.
   - **Codex / ChatGPT**: reads `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`). The workspace and user IDs in it are used to tell accounts apart. Credentials that Codex keeps in the system keyring instead are not supported.
   - **Antigravity**: its credentials are never read.
3. The extension resolves usage data from the most reliable source available:
   - **Claude API key auth**: Anthropic has no usage API for API keys, so the cost is estimated from the usage that Claude Code records in `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) (see [Claude API Key Costs](#claude-api-key-costs)). The key itself is never sent anywhere
   - **Claude OAuth auth**: `GET https://api.anthropic.com/api/oauth/usage` for 5-hour and 7-day utilization percentages and the monthly spend and limit. If the stored OAuth token has expired (its `expiresAt`), it is renewed first by Claude Code itself: the `claude` CLI is started in stream-json mode, asked to `initialize` (which loads and refreshes its stored credentials, without any model request) and stopped once the new token is stored, or after at most 30 seconds. The expired token is never sent; if it cannot be renewed the status shows that the sign-in expired. A token that Claude rejects before it expires is renewed the same way, but only waited for up to 10 seconds
   - **OpenAI API key auth**: `GET https://api.openai.com/v1/usage?date=YYYY-MM-DD`. A key without access to it shows `No usage yet`; an invalid or revoked one shows an error
   - **Codex ChatGPT OAuth auth**: asks Codex itself: the `codex` CLI (the one bundled with the ChatGPT extension, or else an installed one) is started as an app server, asked for `account/rateLimits/read` (no model request) and stopped. If that fails, the last known usage is shown with the error. Only when there is no `codex` CLI, the extension searches `~/.codex/sessions/` recursively for the most recently modified `.jsonl` file that has a `rate_limits` snapshot of the general limit (or else of a model-specific one) and uses its `300` minute and `10080` minute windows. Windows of other lengths are not shown
   - **Antigravity**: runs its own `agy usage --json` command (no model request). The CLI is the one that the extension downloads to `~/.gemini/bin`, or else an installed one. This needs `agy` 1.5.22 or later
4. The status bar renders one of five compact states per provider (checked in this order):
   - `Please log in` when the companion extension is installed but no usable credentials are found (for Gemini, when Antigravity reports that nobody is signed in, or has not installed its CLI yet)
   - `error` when the data fetch failed, or the macOS Keychain could not be read, and there is no recent usage of the same account to show instead
   - `...` while data is being loaded
   - `No usage yet` when both usage windows are currently empty or unavailable and there is no monthly spend to show
   - Usage values when at least one window or a monthly spend is available
5. Results are cached by token in `~/.claude/.ai-limits-cache/`, which all windows share (for Gemini, in a single entry, so after switching accounts run **AI Limits: Refresh Now**). The file names are hashes; the tokens themselves are not stored. Results are refreshed every 5 minutes, and refreshed again when VS Code reports extension or authentication changes. If a companion extension was not yet registered at startup (VS Code does not guarantee all extensions are visible when `onStartupFinished` fires), a one-time retry runs 10 seconds later so the status bar items appear without requiring a manual refresh. After a rate limit, no requests are made until the time that the server gives (at most a day), or else until the next refresh.
6. Run **AI Limits: Refresh Now** from the Command Palette at any time to clear the cache and trigger an immediate fetch.

## Known Limitations

### Claude Token Renewal

Claude Code normally keeps the stored OAuth token fresh on its own. When it authenticates another way — for example with a long-lived `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, which is also what the Claude agent in VS Code's chat can use — nothing renews the stored token, and it expires after a few hours. The extension then renews it through the `claude` CLI (the one bundled with the Claude Code extension, or else one found on `PATH` or in `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, `/usr/local/bin`), started without `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` so that it uses the stored credentials. At most one attempt is made per 5-minute refresh, by one window, and it can take up to 30 seconds on a slow connection. If the renewal fails, send a message in Claude Code to renew the token.

### Claude API Key Costs

With an API key, the USD figures only cover what Claude Code did on this machine, as recorded in its local project JSONL files. They are estimates (see [Cost Estimation](#cost-estimation)).

### 5-Hour Window (OpenAI API Key Mode)

OpenAI's usage endpoint returns data aggregated by UTC calendar day. The 5-hour figure is pro-rated from the usage of the day so far (and of the previous day, shortly after midnight UTC), so it is an approximation.

### OAuth and Session-Based Modes

When authenticated through Claude OAuth or ChatGPT/Codex OAuth, the extension shows **percentage utilization** for the 5-hour and 7-day windows instead of USD spend.

For Claude accounts billed by usage (such as Enterprise) or with extra usage turned on, the month's spend is shown as well: `mo: 62%` of the spending limit, or the amount when there is no limit. The tooltip has the amounts spent, allowed and left. An account that also has the 5-hour and 7-day windows only shows it in the status bar once something has been spent. Anthropic does not document the endpoint this comes from, and it gives no reset date.

For Codex, those percentages are the account's current ones. Only when there is no `codex` CLI to ask do they come from the latest local rollout snapshot, which does not include usage on other devices and can be from an account used earlier. A snapshot is ignored once its window has reset (or, when the reset time is unknown, once it is older than half the window), so the UI may show `No usage yet` rather than a misleading old value.

### Trusted-Domain Prompts

When you click a status bar item, the extension uses VS Code's standard external-link handling to open the service's usage page. VS Code may ask you to trust `https://claude.ai` and `https://chatgpt.com` before opening them. This trust list is controlled by VS Code rather than by the extension, so the prompt cannot be suppressed automatically.

If you want to stop seeing that warning, run `Trusted Domains: Manage Trusted Domains` from the Command Palette and add:

- `https://claude.ai`
- `https://chatgpt.com`

### Cost Estimation

Costs of API-key based accounts are estimated using hardcoded prices:

- **Anthropic**: the [list price](https://platform.claude.com/docs/en/about-claude/pricing) of the model that each response came from, including cache reads and writes and fast mode. Unknown models are priced as Claude Sonnet 4 ($3 / 1M input, $15 / 1M output). The prices are in `src/claudePricing.ts`.
- **OpenAI**: all usage is priced at the original GPT-4o rate ($5 / 1M input, $15 / 1M output), whichever model was used. Current prices differ per model, so treat this as a rough indication.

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

# Check the code style
npm run lint

# Run tests (downloads a separate copy of VS Code the first time)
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
  lastKnown.ts          Decides what to keep showing when a refresh fails
  fetchWithRetry.ts     Fetch wrapper with retry/back-off logic
  claudePaths.ts        Locates Claude Code's configuration directory and file
  antigravityUsage.ts   Reads the current Gemini limits through the `agy` CLI
  codexRateLimits.ts    Reads the current limits through the `codex` CLI
  claudePricing.ts      Anthropic list prices and cost estimation
  claudeTokenRefresher.ts  Renews an expired Claude Code token through the `claude` CLI
  sharedCache.ts        File cache shared by all windows, one file per token hash
  stopProcess.ts        Stops a CLI, giving it time to finish first
  usageWindow.ts        Recognizes usage windows that have not started yet
  providers/
    antigravityProvider.ts  Shows the Gemini limits unless turned off
    claudeProvider.ts   Reads Claude credentials, then uses API and local fallbacks
    openaiProvider.ts   Reads Codex credentials, then uses API or session snapshots
test/
  runTests.ts           Launches the VS Code Extension Development Host test runner
  suite/
    index.ts            Mocha suite loader; runs the tests in a temporary home directory
    stubs.ts            Stubs shared functions for the extension's own code only
    antigravityProvider.test.ts
    antigravityUsage.test.ts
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
