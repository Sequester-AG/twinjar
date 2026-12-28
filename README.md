# Twinjar

[![twinjar on npm](https://img.shields.io/npm/v/twinjar)](https://www.npmjs.com/package/twinjar)

Test a website as several signed-in users at once, from your own browser, with any AI agent that speaks MCP: Claude Code, Codex, Cursor, VS Code, Gemini CLI and others.

Made by [BugBunny](https://bugbunny.ai), the AI security engineer that finds vulnerabilities before attackers do.

You sign in as you normally would: one user in a normal window, another in an incognito window. Twinjar records what the site really sends and keeps both sign-ins fresh. Your agent can then take any request and ask: **what happens if the other user sends this?**

```
> compare r12 between my accounts

GET https://app.example.com/api/invoices/4711
r40  Account A: 200, 1.2 kB (the account that recorded it)
r41  Account B: 200, 1.2 kB, the same body as Account A
r42  signed out: 401, 24 B, different content (0% matches Account A's)
```

That is an access bug, found without writing a login script or copying a cookie.

<img src="docs/popup.png" width="340" alt="The Twinjar popup: an account name, a recording in progress, the shared site and what agents may send">

## What makes it different

- **Real sign-ins.** Single sign-on, passkeys and two-factor just work, because you sign in yourself.
- **Several accounts side by side.** Each browser profile gives you two: its normal and its incognito windows.
- **Guests too.** An agent can also test as a visitor who isn't signed in, with a session and cookies of its own. No window needed.
- **The agent never sees your cookies or tokens.** It sees `[hidden]`, and Twinjar puts the right ones on each request, CSRF tokens included.
- **You decide what is shared.** Only sites you pick are recorded or reachable, and agents can only read until you say otherwise.
- **Everything stays on your computer.** There is no server and no telemetry, and recorded traffic is never written to disk.

Twinjar does not click around in your browser. If you want an agent to drive one, use [Playwright MCP](https://github.com/microsoft/playwright-mcp) or [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp); they work well next to it.

> [!IMPORTANT]
> Your agent reads the pages you record, so their contents go to whichever AI model it uses. Sign-ins are taken out, personal data is not. Use test accounts where you can, and only test sites you own or are allowed to test.

## Install

You need Node.js 22 or newer and Chrome, Edge, Brave or another Chromium browser, version 125 or newer. It is tested on macOS and Linux with Chrome; reports from Windows and other browsers are welcome.

**1. Add it to your agent**

Claude Code:

```sh
claude mcp add twinjar -- npx -y twinjar mcp
```

Codex:

```sh
codex mcp add twinjar -- npx -y twinjar mcp
```

Gemini CLI:

```sh
gemini mcp add -s user twinjar npx -- -y twinjar mcp
```

VS Code:

```sh
code --add-mcp '{"name":"twinjar","command":"npx","args":["-y","twinjar","mcp"]}'
```

Cursor (`~/.cursor/mcp.json`), Antigravity (`~/.gemini/config/mcp_config.json`) and most others:

```json
{
  "mcpServers": {
    "twinjar": { "command": "npx", "args": ["-y", "twinjar", "mcp"] }
  }
}
```

opencode (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "twinjar": {
      "type": "local",
      "command": ["npx", "-y", "twinjar", "mcp"]
    }
  }
}
```

If your agent isn't here, look for how it adds a local (stdio) MCP server. The command is `npx -y twinjar mcp`. The agent has to run on your computer: one that only takes a web address for an MCP server can't use Twinjar. If it says it can't find `npx`, give it the full path, which `which npx` shows.

You can use several agents at once. They share the same browser, accounts and recordings.

**2. Load the extension**

1. Run `npx twinjar extension`. It puts the extension in a folder called `twinjar-extension` in your home folder, and shows it to you.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick that folder. On a Mac, Shift+Command+H takes you to your home folder.

Keep the folder, because Chrome loads the extension from it. To update later, run the command again and click the reload arrow on `chrome://extensions`.

**3. Connect them**

Ask your agent to _connect Twinjar to my browser_. Click the Twinjar icon and enter the code it gives you.

## Use

1. Open your site and sign in.
2. Click the Twinjar icon, then **Share example.com**. Chrome asks you once per site.
3. Reload the page and use the site for a bit.
4. For a second account, open an incognito window, sign in as somebody else and share the site there too. Chrome needs **Allow in Incognito** for this; the popup takes you there.
5. Click an account's name to change it to something your agent understands, such as _Admin_ or _Customer_.
6. Ask your agent something like:
   - _Which requests return data that belongs to one user?_
   - _Where does the site send or return my customer number?_
   - _Compare the invoice requests between my accounts._
   - _Can Account B open Account A's project settings?_
   - _As a guest, can you open the order page of Account A?_

No site at hand? `npm run demo` in this repository starts a small notes app with a bug to find.

### What the agent can do

| Tool               | What it does                                                         |
| ------------------ | -------------------------------------------------------------------- |
| `status`           | Shows the connected accounts, their sites and what may be sent       |
| `connect_browser`  | Gets a code to connect a browser                                     |
| `list_requests`    | Finds recorded requests, by what they are or what is in them         |
| `get_request`      | Reads one request and its response                                   |
| `send_request`     | Sends a request as an account or a guest, changed if you like        |
| `compare_accounts` | Sends one request as every account and signed out, and compares them |

### Searching the traffic

Your agent can search while you use the site; a request is there about a second after it finishes. It can look for:

- **Text**, in the address and both bodies. `ana@example.com` is also found where the site writes `ana%40example.com` or `ana\u0040example.com`.
- **A pattern** (a JavaScript regular expression), such as `inv_[0-9]+` for every invoice number.
- **One place only**: the address, the request body, the response body or the headers.

Each result shows the text around what was found, so the agent often doesn't need to open the requests one by one. It can narrow the list by account, site, method, status (`401, 403` or `4xx`) and type (`fetch, xhr`). Searching for a cookie or token finds nothing, because the agent only searches what it is allowed to see.

### What you control

In the popup, **Agents may send** is one of:

- **Nothing**: agents can only look at recorded traffic.
- **Reads** (the default): GET, HEAD and OPTIONS.
- **Anything**: also requests that change or delete data.

An agent can't change this, and can't add sites. It counts for guests as well.

### Guests and an agent's own cookies

An agent can send as `guest`, `guest 2` and so on. Each starts without cookies and keeps the ones the site sets, like a new private window. `signed out` never keeps any.

It can also set cookies of its own, to see what the site does with them. A guest keeps those. On one of your accounts they count for that single request, and your browser's cookies never change.

### Commands and settings

`npx twinjar help` lists the commands. `npx twinjar stop` stops the background program and forgets everything it holds.

| Variable                   | Default      | Meaning                                         |
| -------------------------- | ------------ | ----------------------------------------------- |
| `TWINJAR_PORT`             | `47321`      | Port on 127.0.0.1. Set the same in the popup    |
| `TWINJAR_HOME`             | `~/.twinjar` | Where the pairing is kept                       |
| `TWINJAR_SENDS_PER_MINUTE` | `60`         | Most requests agents can send in a minute       |
| `TWINJAR_IDLE_HOURS`       | `12`         | Stops by itself after this long without any use |

## Good to know

- Some models won't send one user's request as another, even on your own site. When we tried it in December 2026, Claude ran the comparison, while Codex with its default model read the recordings but declined to.
- Requests are sent by Node.js, not by Chrome. A site that checks for a real browser may refuse them. If it refuses a guest, open an incognito window, share the site there without signing in, and let the agent use that account.
- Google and a few others tie a sign-in to the browser it was made in. Their cookies may not work outside it.
- Chrome shows a "started debugging this browser" bar while a tab is recorded. Closing the bar stops the recording.
- A password manager's box in the page makes Chrome hide response bodies for as long as it is there.
- WebSocket messages are not recorded.

[How it works](docs/how-it-works.md) explains the parts and the security model.

## From source

```sh
npm install
node bin/twinjar.js help
```

Use `node /path/to/twinjar/bin/twinjar.js mcp` as the command for your agent, and load the `extension` folder.

[CONTRIBUTING.md](CONTRIBUTING.md) has the rest. Bug reports and pull requests are welcome.

## Made by BugBunny

<a href="https://bugbunny.ai"><img src="docs/bugbunny.png" height="80" alt="BugBunny"></a>

With Twinjar, you and your agent look for access bugs yourselves. [BugBunny](https://bugbunny.ai) finds the vulnerabilities for you, before the attackers do: an AI security engineer on shift 24/7.

## License

[Apache 2.0](LICENSE). Copyright 2026 Sequester AG (BugBunny) and the Twinjar contributors.
