/**
 * A tiny notes app to try Twinjar on, with one access bug left in on purpose:
 * anyone who is signed in can read anyone's note by its number.
 *
 *   npm run demo     then open http://localhost:4680 and sign in as ana or ben
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";

const page = (title, body) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
  button, input { font: inherit; padding: .4rem .7rem; }
  li { margin: .4rem 0; }
</style>
${body}
</html>`;

export function createDemo() {
  const users = {
    ana: { id: 1, name: "Ana", email: "ana@example.test" },
    ben: { id: 2, name: "Ben", email: "ben@example.test" },
  };
  const notes = [
    { id: 101, owner: 1, text: "Ana: the spare key is under the blue pot" },
    { id: 102, owner: 1, text: "Ana: dentist on Thursday" },
    { id: 201, owner: 2, text: "Ben: surprise party for Ana, don't tell" },
  ];
  const sessions = new Map();

  function json(response, status, value, headers = {}) {
    response.writeHead(status, {
      "content-type": "application/json",
      ...headers,
    });
    response.end(JSON.stringify(value));
  }

  return http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://demo");
    const cookies = Object.fromEntries(
      (request.headers.cookie || "")
        .split("; ")
        .map((pair) => pair.split("="))
        .filter((pair) => pair.length === 2),
    );
    const session = sessions.get(cookies.session);
    const user = session && users[session.user];
    let body = "";
    for await (const chunk of request) body += chunk;

    if (url.pathname === "/login" && request.method === "POST") {
      const name = new URLSearchParams(body).get("user");
      if (!Object.hasOwn(users, name)) return json(response, 400, {});
      const id = randomBytes(24).toString("base64url");
      const csrf = randomBytes(24).toString("base64url");
      const token = randomBytes(24).toString("base64url");
      sessions.set(id, { user: name, csrf, token });
      response.writeHead(303, {
        location: "/",
        "set-cookie": [
          `session=${id}; Path=/; HttpOnly; SameSite=Lax`,
          `csrf=${csrf}; Path=/; SameSite=Lax`,
        ],
      });
      return response.end();
    }

    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (!user) {
        return response.end(
          page(
            "Notes: sign in",
            `<h1>Notes</h1><form method="post" action="/login">
            <button name="user" value="ana">Sign in as Ana</button>
            <button name="user" value="ben">Sign in as Ben</button></form>`,
          ),
        );
      }
      return response.end(
        page(
          "Notes",
          `<h1>${user.name}'s notes</h1><ul id="notes"></ul>
          <form id="add"><input name="text" placeholder="New note" aria-label="New note"> <button>Add</button></form>
          <script>
            const csrf = document.cookie.match(/csrf=([^;]+)/)[1];
            const get = path => fetch(path, { headers: { authorization: "Bearer " + ${JSON.stringify(session.token)} } }).then(r => r.json());
            async function load() {
              await get("/api/me");
              const list = await get("/api/notes");
              const full = await Promise.all(list.map(n => get("/api/notes/" + n.id)));
              document.querySelector("#notes").replaceChildren(...full.map(n => Object.assign(document.createElement("li"), { textContent: n.text })));
              document.body.dataset.ready = "yes";
            }
            document.querySelector("#add").onsubmit = async event => {
              event.preventDefault();
              const text = new FormData(event.target).get("text");
              await fetch("/api/notes", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ text }) });
              event.target.reset();
              load();
            };
            load();
          </script>`,
        ),
      );
    }

    if (url.pathname.startsWith("/api/")) {
      if (!user) return json(response, 401, { error: "Sign in first" });
      if (url.pathname === "/api/me") {
        if (request.headers.authorization !== `Bearer ${session.token}`) {
          return json(response, 401, { error: "Bad token" });
        }
        return json(response, 200, user);
      }
      if (url.pathname === "/api/notes" && request.method === "GET") {
        return json(
          response,
          200,
          notes.filter((note) => note.owner === user.id),
        );
      }
      if (url.pathname === "/api/notes" && request.method === "POST") {
        if (request.headers["x-csrf-token"] !== session.csrf) {
          return json(response, 403, { error: "Bad CSRF token" });
        }
        const note = {
          id: 300 + notes.length,
          owner: user.id,
          text: String(JSON.parse(body).text),
        };
        notes.push(note);
        return json(response, 201, note);
      }
      const id = Number(/^\/api\/notes\/(\d+)$/.exec(url.pathname)?.[1]);
      const note = notes.find((item) => item.id === id);
      // The bug: this should also check that note.owner === user.id.
      if (note) return json(response, 200, note);
    }
    return json(response, 404, { error: "Not found" });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4680;
  createDemo().listen(port, "127.0.0.1", () => {
    console.log(`Notes demo: http://localhost:${port}`);
  });
}
