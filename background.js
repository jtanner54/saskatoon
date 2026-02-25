// Open setup page on first install
browser.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    const stored = await browser.storage.local.get(["setupComplete"]);
    if (!stored.setupComplete) {
      browser.tabs.create({ url: browser.runtime.getURL("setup.html") });
    }
  }
});

// Detect credits using native messaging ML model
function detectCreditsNative(dataUrl, saveAs) {
  return new Promise((resolve, reject) => {
    const port = browser.runtime.connectNative("saskatoon_detector");
    // Strip the data:image/png;base64, prefix to send raw base64
    const b64 = dataUrl.split(",")[1];
    port.onMessage.addListener((response) => {
      port.disconnect();
      resolve(response);
    });
    port.onDisconnect.addListener(() => {
      if (port.error) {
        reject(new Error(port.error.message || "Native host disconnected"));
      }
    });
    const msg = { imageData: b64 };
    if (saveAs) msg.saveAs = saveAs;
    port.postMessage(msg);
  });
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message.action === "enterFullscreen" && sender.tab) {
    return browser.windows.update(sender.tab.windowId, {
      state: "fullscreen"
    }).then((windowInfo) => {
      return { success: true, state: windowInfo.state };
    }).catch((err) => {
      return { success: false, error: err.message };
    });
  }

  if (message.action === "captureTab" && sender.tab) {
    console.log("[Saskatoon] captureTab requested", {
      tabId: sender.tab.id,
      windowId: sender.tab.windowId,
      permissions: browser.runtime.getManifest().permissions,
    });
    return browser.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" })
      .then((dataUrl) => {
        // Convert data URL to blob URL (Firefox downloads API rejects data URLs)
        const parts = dataUrl.split(",");
        const mime = parts[0].match(/:(.*?);/)[1];
        const raw = atob(parts[1]);
        const arr = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
        const blob = new Blob([arr], { type: mime });
        const blobUrl = URL.createObjectURL(blob);
        const timestamp = Date.now();
        return browser.downloads.download({
          url: blobUrl,
          filename: "saskatoon-screenshot-" + timestamp + ".png",
          saveAs: false,
        });
      })
      .then(() => {
        return { success: true };
      })
      .catch((err) => {
        console.error("[Saskatoon] captureTab error:", err, err.message);
        return { success: false, error: err.message };
      });
  }

  if (message.action === "analyzeFrame" && sender.tab) {
    return browser.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" })
      .then((dataUrl) => detectCreditsNative(dataUrl, message.saveAs || null))
      .catch((err) => {
        console.error("[Saskatoon] analyzeFrame error:", err);
        return { isCredits: false, error: err.message };
      });
  }

  if (message.action === "retrain") {
    return new Promise((resolve, reject) => {
      const port = browser.runtime.connectNative("saskatoon_detector");
      port.onMessage.addListener((response) => {
        port.disconnect();
        resolve(response);
      });
      port.onDisconnect.addListener(() => {
        if (port.error) {
          reject(new Error(port.error.message || "Native host disconnected"));
        }
      });
      port.postMessage({ action: "retrain" });
    }).catch((err) => {
      return { success: false, error: err.message };
    });
  }

  if (message.action === "exitFullscreen" && sender.tab) {
    return browser.windows.update(sender.tab.windowId, {
      state: "normal"
    }).then((windowInfo) => {
      return { success: true, state: windowInfo.state };
    }).catch((err) => {
      return { success: false, error: err.message };
    });
  }
});
