# AI assistant

Optional. Without a key it does nothing, and every other part of XploBox works the same.

You say what you want or ask what is wrong. In **Ask** mode (the default) the assistant reads and explains. In **Make changes** mode it can also prepare a plan. You see the exact commands, and nothing runs until you press **Approve and apply**.

## Setting it up

**Settings → AI assistant**: choose a service, paste your own key, **Save and test**. XploBox contains no key.

| Service | Address XploBox uses | Default model | Cost and privacy |
|---|---|---|---|
| Google Gemini (recommended) | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-flash-lite-latest` | Free tier with daily limits. On the free tier Google may use what you send to improve its products |
| Groq | `https://api.groq.com/openai/v1` | `openai/gpt-oss-120b` | Free plan with limits per minute and per day |
| OpenRouter | `https://openrouter.ai/api/v1` | `openrouter/free` | `:free` models have low daily limits, and the company behind a model may keep what you send |
| Vercel AI Gateway | `https://ai-gateway.vercel.sh/v1` | `openai/gpt-oss-120b` | Uses the credit on your account; the free credit covers only some models |
| Ollama | `http://127.0.0.1:11434/v1` | `qwen3.5:4b` | Runs on your own computer: private and free |
| Other | the address you enter | — | Any service with the OpenAI "chat completions" format |

The model name is free text. **Load the list of models** shows what your account offers.

**Ollama with one click.** The AI screen looks for Ollama on the computer that runs XploBox. If it is there, XploBox suggests a model that fits the memory (`qwen3.5:4b` from about 8 GB, `qwen3.5:9b` from about 16 GB), downloads it with a progress bar and switches it on. Installing Ollama itself is up to you. XploBox uses Ollama's own address (`/api/chat`) and sets the size of the question there: with the OpenAI-compatible address Ollama would silently cut off the start of a long question. Small models make more mistakes than an online service. **UNVERIFIED:** tested against a stand-in for Ollama (`test/mock-ollama.js`), not with a real download, because Ollama's site can't be reached from the build environment.

**Why one format.** All five document an OpenAI-compatible endpoint, so XploBox has one small client (`lib/ai-providers.js`, no added packages) instead of five. Gemini also has its own format; it isn't needed for text.

**How this was checked (21 Dec 2026).** The addresses, the streaming format and the default models come from search extracts of the providers' own documentation ([Gemini](https://ai.google.dev/gemini-api/docs/openai), [Groq](https://console.groq.com/docs/openai), [OpenRouter](https://openrouter.ai/docs/faq), [Vercel](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions), [Ollama](https://docs.ollama.com/api/openai-compatibility)); the full pages could not be opened from the build environment. No live request was made: **UNVERIFIED until the owner tries each service with their own key.** Google's extracts disagreed about which Flash model is newest, so the default is Google's own "latest Flash-Lite" name. Listing Gemini's models this way is only described in Google's forum.

## What happens when you ask

1. XploBox picks the data that fits your question (for example DNS and firewall rules for "block TikTok") and reads it with fixed read-only commands. The AI can ask for more topics, up to two more times.
2. The texts of the built-in help that fit the question are added, so the AI knows the names of the screens and the usual steps. Passwords and keys are removed, and the text goes to your service. Under each answer you can open **What was sent**.
3. The AI answers. In Make changes mode it may end with a plan.
4. XploBox checks the plan against its own list of operations. One unknown operation refuses the whole plan.
5. XploBox works out the exact commands, without sending them, and shows the plan: what it does, what it affects, risk, commands, and how to undo it.
6. After you approve: an entry in the audit log, a copy of the router's settings on the XploBox computer, then one step at a time. After each step XploBox reads the setting back. At the first problem it stops and says what was applied, what failed and what did not run.

### Why the AI can't go around the approval

The AI only ever returns text. It has no connection to the router and no way to approve.

Each operation runs through the same API route as the normal screen, with a stand-in for the router connection (`lib/ai-guard.js`):

- **For the plan**, reads go to the router and changing commands are only written down. That list is what you see. Each command is then assumed to fail once, to find the clean-up commands, which are listed too.
- **After approval**, a changing command is sent only if it is on the approved list, in order, or is an approved clean-up after a failure. If the router's settings changed in the meantime and a different command would be needed, it is not sent and the plan stops.

Two details of a command can differ from the card: the position number of a firewall rule ("before rule *1A") and the date in a backup's name. Rules named by the old version (`netforge-…`) are removed together with the ones shown.

A plan works once, for the login that made it, and for 15 minutes. **Edit** makes a new plan that is checked again.

### What it can do

Block or unblock a service, block a website, safe search, pause/resume/rename a device, reserve an address, open a port, limit speed, guest network on a port, DNS servers, local names, and five ready-made automations. The list is in `lib/ai-operations.js`.

Before an approved plan runs, XploBox checks its commands like any other change. If something can go wrong, for example the **guest network** on the port you are using, you see the warning and decide once. No word has to be typed.

### What it can never do

These are **refused entirely**, not offered with a stronger confirmation: reboot, shutdown, reset, updates, users and passwords, access control and router services (SSH, WinBox…), routes including the default route, internet/WAN setup, VPN, restoring backups, free-form scripts, and the terminal. For anything outside its list it can only suggest commands, marked **NOT EXECUTED**. You open them in the Terminal and run them yourself, under the Terminal's own checks.

Changes need an SSH login. Over the RouterOS API the settings can't be exported first, so XploBox refuses.

## Explain a warning

When XploBox warns before a change, **Explain with AI** gives the same warning in more words. Only XploBox's own sentence is sent: no names, no addresses, nothing from the router. "Explain every warning with AI" in the settings does this without a click. The check itself never uses the AI.

## Without an AI

The AI screen answers from the built-in help until an AI is set up, and the help works without internet.

## Going back

XploBox never restores anything by itself.

- **Prepare undo** (for steps with an exact opposite) makes a new plan, with its own approval.
- **To undo** on each step says where to change it by hand.
- **What changed since?** compares the saved copy with the router now, line by line. **Download** gives you the copy (`.rsc`). It has no passwords in it, so it is a reference for repairs, not a full backup. For that, use Backup.

## What is sent, and what is not

Sent: your message, up to 10 earlier messages, and data such as device names, IP and MAC addresses, rules, comments and log lines.

Removed first (`lib/ai-context.js`): the router password, the login session, API keys, the alert bot token, every password and key stored on the router (Wi-Fi, VPN, PPPoE, hotspot, WireGuard, IPsec, RADIUS), also when someone wrote them in a comment or log line, and text that looks like a password or key ("password: …"). Password fields are never read into the data at all. A test captures the real request and checks each of these.

**Limit:** a secret that XploBox can't recognise, such as a door code in a device comment, would be sent. Don't put secrets in comments.

Names, comments and logs can be written by strangers (any device can choose its name). The AI is told to treat them as data. If a text fools it anyway, the result is still only a plan you can read and refuse.

## Where things are stored

All in the XploBox data folder, readable only by the user that runs XploBox:

| File | What |
|---|---|
| `ai-config.json` | service, model, address, and the key, encrypted |
| `ai-secret.key` | random key for that encryption (not used with Windows protection) |
| `snapshots/*.rsc` | the last 30 settings copies per router, without passwords |
| `audit.log` | request, plan, commands and results; passwords replaced by `***` |

The conversation is kept only in your browser, until **Clear history**.

**What the key encryption protects against:**

- **Windows:** Windows data protection (DPAPI). Only the same Windows user on the same computer can decrypt it. If PowerShell is blocked by policy, XploBox uses the method below, and the settings screen no longer says "encrypted by Windows".
- **Linux, macOS, Docker:** AES-256-GCM. The key comes from `ai-secret.key` and the computer's machine id. Someone who gets only `ai-config.json`, or copies the folder to another computer, can't read it. Containers usually have no machine id, so there the whole data folder is enough.
- **Neither** protects against a program running as the same user, an administrator, or someone who controls XploBox while it runs.

Everyone who can log in to a router through this XploBox can use the assistant with the saved key. Only router users with full rights can change it.
