# Changelog

## 0.3.0 (2026-12-28)

Better search in recorded traffic:

- Each result shows the text around what was found, and where it is in a long response.
- Agents can search with a pattern (a regular expression), in the headers, or in one place only.
- Text is found however the site writes it: `%40`, `\u0040` and `&#64;` all count as `@`.
- Status, method and type take several values: `401, 403`, `4xx`, `fetch, xhr`.

## 0.2.0 (2026-12-28)

- Agents can test as a visitor who isn't signed in: `guest`, `guest 2` and so on, each with its own cookies that last between requests. No window needed.
- Agents can set cookies of their own on a request. Your browser's cookies never change.
- A header that repeats a sign-in cookie is left out when the account it is sent as doesn't have that cookie. Before, it kept the original account's value.
- An agent is told when an older Twinjar is still running in the background, instead of having new options ignored.
- Works with more agents and models: the tools are described in simpler terms, and small mistakes in how a model fills them in (`null` or an empty text for something it doesn't use, a number as text) no longer get a request refused. The README has the setup for Cursor, VS Code, Gemini CLI, Antigravity and opencode.
- A request sent with an empty body in place of the recorded one says so.

## 0.1.1 (2026-12-27)

- `twinjar extension` now puts the extension in `twinjar-extension` in your home folder and shows it. Before, it pointed to npm's hidden cache, which is hard to find and can be emptied by npm.
- The popup offers a restart when Chrome didn't start the extension properly. Before, it stayed empty for up to half a minute.

## 0.1.0 (2026-12-27)

First version: a Chrome extension, a local hub and an MCP server to record a site's traffic and compare what different signed-in accounts can do.
