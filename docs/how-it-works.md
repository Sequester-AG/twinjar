# How it works

```
 your browser                      this computer                       your agent
┌───────────────────┐  sign-ins,  ┌──────────────────────┐   text    ┌──────────────┐
│ Twinjar extension │ ──────────▶ │ hub on 127.0.0.1     │ ◀───────▶ │ twinjar mcp  │
│ normal  = A       │   traffic   │ keeps all in memory  │ no secrets│ Claude Code, │
│ incognito = B     │             │ sends as A, B, none  │           │ Codex, …     │
└───────────────────┘             └──────────┬───────────┘           └──────────────┘
                                             │ only the sites you shared
                                             ▼
                                         the website
```

## The parts

**The extension** (`extension/`) runs in your browser. It reads the cookies of the sites you shared, notes the token headers their pages send, and records the tab you ask it to.

**The hub** (`src/hub/`) is a small HTTP server on 127.0.0.1. It holds accounts and traffic in memory, sends requests, and takes sign-ins out of everything it tells an agent. It starts by itself when an agent needs it.

**The MCP server** (`src/mcp/`) is what your agent runs. It turns tool calls into calls to the hub, so several agents can share one hub.

There is no build step. The files in this repository are the ones that run.

## Words used in the code

- **Jar**: one of a browser profile's two cookie jars, `normal` or `incognito`.
- **Account**: a jar that shares at least one site. The hub names them "Account A", "Account B" and so on, unless you do.
- **Guest**: a visitor without a window, for requests that aren't anybody's. The hub keeps its cookies (`src/hub/guests.js`).
- **Site**: a hostname that includes its subdomains. The rules are in `extension/shared/sites.js`, and the extension and the hub both use that file.

## Recording

A tab is recorded with `chrome.debugger`, the only way to see the cookies really sent and the response bodies. Chrome refuses it while the page contains another extension's frame, which password managers add to sign-in forms. Recording then goes on through `chrome.webRequest`, without response bodies, and switches back as soon as Chrome allows it.

Requests to sites you did not share are dropped in the extension. Only their names are kept, for the "This site also signs in to" list, and only if the page sent them a cookie or token.

## Sending as another account

`src/hub/sender.js` takes a recorded request and:

1. removes every credential header of the original account;
2. adds the cookies the other account's browser would send to that address;
3. adds the token headers that account's own pages last sent to that host;
4. replaces values that repeat one of the original's cookies elsewhere, such as a CSRF token in a header, form or address, with the other account's value;
5. warns when a sign-in value of the original is still in the address or body.

Redirects are returned, not followed.

Cookies an agent sets itself go on top of the account's. They are not treated as secrets, so the agent can see where a page shows them.

## Security model

Twinjar holds live sign-ins, so it assumes that websites, other local users and the agent itself may all misbehave.

| Threat                                 | What stops it                                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A website calls the hub                | The hub refuses web origins and any host name but its own, and every call needs a token                                                         |
| Another program pretends to be the hub | The hub must prove who it is before the extension or an agent sends it anything                                                                 |
| Somebody guesses the pairing code      | A code works once, for 10 minutes, and dies after 5 wrong tries                                                                                 |
| A page tells the agent to do something | The agent can only reach sites you shared, within the access you chose. Text from websites is marked as data                                    |
| The agent tries to read a sign-in      | Values are replaced before they leave the hub, also in bodies, addresses and search results                                                     |
| Traffic or cookies are left on disk    | Both stay in memory. `~/.twinjar` holds a hash of the browser's token, a token for agents, account names and an error log, readable only by you |

What it does **not** protect against:

- **Programs running as you.** They can read the agent token, and your browser's own files.
- **A site that sends your sign-in back in disguise.** Hiding works on known values and their usual encodings. A page that returns a cookie reversed or encrypted gets it past.
- **Personal data.** Names, emails and messages in recorded pages are visible to the agent, and so to the model it uses.
- **GET requests that change data.** "Reads" goes by method, not by what the site does with it.

## The extension's permissions

| Permission           | Why                                                                |
| -------------------- | ------------------------------------------------------------------ |
| `debugger`           | Records the tab you choose                                         |
| `cookies`            | Reads the cookies of shared sites                                  |
| `webRequest`         | Notes token headers on shared sites, and records without debugging |
| `storage`            | Remembers your settings                                            |
| `alarms`             | Checks twice a minute whether the hub restarted                    |
| `activeTab`          | Sees which site you are on when you open the popup                 |
| `http://127.0.0.1/*` | Talks to the hub                                                   |

Access to a site is asked for when you share it, and given back when you stop.
