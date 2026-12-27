/**
 * What the agent gets to see. Everything that leaves the hub for an agent goes
 * through here, with sign-ins already taken out.
 */

export function describeAccount(account) {
  return {
    name: account.name,
    browser: account.browser,
    window: account.jar === "incognito" ? "incognito" : "normal",
    connected: account.connected,
    sites: account.sites,
    access: account.access,
    recording: account.recording,
    cookies: account.cookies.length,
    tokens: account.tokens.map(({ host, name }) => ({ host, name })),
    refreshedAt: account.refreshedAt,
  };
}

export function describeGuest({ name, cookies }) {
  return { name, cookies: cookies.length };
}

export function summarize(record, { accounts, vault }) {
  return {
    id: record.id,
    time: record.time,
    account: accounts.nameOf(record.account),
    source: record.source,
    type: record.type,
    method: record.method,
    url: vault.hide(record.url),
    status: record.status,
    mimeType: vault.hide(record.mimeType),
    size: record.responseBody?.size || 0,
    error: vault.hide(record.error),
    basedOn: record.basedOn,
  };
}

function describeBody(body, vault) {
  if (!body) return null;
  if (body.base64) return { binary: true, size: body.size };
  return { text: vault.hide(body.text), size: body.size, cut: !!body.cut };
}

export function describeRecord(record, context) {
  const { vault } = context;
  return {
    ...summarize(record, context),
    duration: record.duration,
    statusText: vault.hide(record.statusText),
    note: vault.hide(record.note),
    requestHeaders: vault.hideHeaders(record.requestHeaders),
    requestBody: describeBody(record.requestBody, vault),
    responseHeaders: vault.hideHeaders(record.responseHeaders),
    responseBody: describeBody(record.responseBody, vault),
  };
}
