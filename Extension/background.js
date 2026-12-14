const HOST = "local.plume";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "plume-translate-page",
    title: chrome.i18n.getMessage("menuTranslate"),
    contexts: ["page", "selection", "link", "image"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "plume-translate-page" || !tab?.id) return;
  const target = { tabId: tab.id, frameIds: [info.frameId ?? 0] };
  try {
    await chrome.scripting.insertCSS({ target, files: ["content.css"] });
    await chrome.scripting.executeScript({ target, files: ["content.js"] });
  } catch (e) {
    console.warn("Plume:", e);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type !== "plume-translate") return;
  chrome.runtime.sendNativeMessage(HOST, { type: "translate", segments: msg.segments }, (res) => {
    const err = chrome.runtime.lastError;
    if (err) {
      const missing = /not found|forbidden/i.test(err.message || "");
      reply({ error: missing ? chrome.i18n.getMessage("hostMissing") : err.message });
    } else {
      reply(res ?? { error: "Empty response" });
    }
  });
  return true;
});
