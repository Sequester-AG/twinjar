# Contributing

Thanks for helping. Small fixes can go straight to a pull request. For something bigger, open an issue first so nobody works on it twice.

## Set up

```sh
npm install
npm run check          # lint, formatting and tests
npm run test:browser   # the extension in a real Chrome
npm run demo           # a small site with a bug to find
```

The browser tests need Chrome for Testing, because regular Chrome no longer loads extensions from the command line:

```sh
npx @puppeteer/browsers install chrome@stable --path ~/.cache/puppeteer
```

They run without a window. `HEADED=1` shows it, and `CHROME_FOR_TESTING` points to another binary.

There is no build step. After a change to `extension/`, click the reload arrow on `chrome://extensions`. After a change to `src/`, run `node bin/twinjar.js stop` and let your agent start it again.

## Where things are

```
bin/, src/cli.js     the command line
src/mcp/             the tools an agent sees, and how answers are written
src/hub/             the local server: accounts, traffic, hiding, sending
extension/           the Chrome extension
extension/shared/    rules used by both the extension and the hub
demo/                a small website with an access bug
test/                tests; test/browser/ runs a real Chrome
```

[docs/how-it-works.md](docs/how-it-works.md) explains how they fit together.

## Ground rules

- **Never let a sign-in out.** Anything new that reaches the agent goes through `src/hub/views.js`, and gets a test that looks for the secret in the result.
- **The person decides.** Agents can't add sites or raise their own access.
- **Nothing on disk, nothing sent home.** Traffic and sign-ins stay in memory. No telemetry.
- **Few dependencies.** Ask before adding one.
- A bug fix comes with a test that fails without it.
- Write messages for people: short, and saying what to do next.

## Good places to start

- More shared-hosting domains in `extension/shared/sites.js`
- Recording WebSocket messages
- Exporting recorded traffic as a HAR file
- Firefox support

By contributing you agree that your work is licensed under the [Apache License 2.0](LICENSE).
