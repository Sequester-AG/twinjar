// Puts this extension's own frame in the page, like a password manager does.
new MutationObserver(() => {
  const wanted = document.body.classList.contains("add-frame");
  const frame = document.querySelector("#foreign-frame");
  if (wanted && !frame) {
    const next = document.createElement("iframe");
    next.id = "foreign-frame";
    next.src = chrome.runtime.getURL("frame.html");
    document.body.append(next);
  } else if (!wanted) frame?.remove();
}).observe(document.body, { attributes: true });
