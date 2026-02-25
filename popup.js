// ==========================================================
// Setup detection
// ==========================================================

async function checkSetupComplete() {
  const stored = await browser.storage.local.get(["setupComplete"]);
  return stored.setupComplete === true;
}

async function showCorrectScreen() {
  const setupDone = await checkSetupComplete();

  if (setupDone) {
    document.getElementById("setup-screen").style.display = "none";
    document.getElementById("settings-screen").style.display = "block";
  } else {
    document.getElementById("setup-screen").style.display = "block";
    document.getElementById("settings-screen").style.display = "none";
  }
}

// "I've completed the setup" button — trust the user
document.getElementById("setup-done-btn").addEventListener("click", async () => {
  await browser.storage.local.set({ setupComplete: true });
  showCorrectScreen();
});

// ==========================================================
// Settings
// ==========================================================

async function loadSettings() {
  const stored = await browser.storage.local.get([
    "autoNextEpisode",
    "autoFullscreen",
    "autoSubtitles",
    "subtitleLanguage",
    "creditDetection",
  ]);

  document.getElementById("autoNext").checked = stored.autoNextEpisode !== false;
  document.getElementById("autoFullscreen").checked = stored.autoFullscreen !== false;
  document.getElementById("autoSubtitles").checked = stored.autoSubtitles !== false;
  document.getElementById("creditDetection").checked = stored.creditDetection !== false;
  document.getElementById("subtitleLang").value = stored.subtitleLanguage || "";
}

function saveSettings() {
  browser.storage.local.set({
    autoNextEpisode: document.getElementById("autoNext").checked,
    autoFullscreen: document.getElementById("autoFullscreen").checked,
    autoSubtitles: document.getElementById("autoSubtitles").checked,
    creditDetection: document.getElementById("creditDetection").checked,
    subtitleLanguage: document.getElementById("subtitleLang").value,
  });
}

document.getElementById("subtitleLang").addEventListener("change", saveSettings);

function updateIcons() {
  document.querySelectorAll(".status-icon").forEach((icon) => {
    const checkboxId = icon.getAttribute("data-for");
    if (!checkboxId) return;
    const checkbox = document.getElementById(checkboxId);
    if (checkbox.checked) {
      icon.textContent = "\u2713";
      icon.className = "status-icon on";
    } else {
      icon.textContent = "\u2717";
      icon.className = "status-icon off";
    }
  });
}

document.querySelectorAll(".status-icon").forEach((icon) => {
  icon.addEventListener("click", () => {
    const checkboxId = icon.getAttribute("data-for");
    if (!checkboxId) return;
    const checkbox = document.getElementById(checkboxId);
    checkbox.checked = !checkbox.checked;
    updateIcons();
    saveSettings();
  });
});

document.querySelectorAll(".setting label[for]").forEach((label) => {
  label.addEventListener("click", (e) => {
    e.preventDefault();
    const checkbox = document.getElementById(label.getAttribute("for"));
    if (!checkbox || checkbox.type !== "checkbox") return;
    checkbox.checked = !checkbox.checked;
    updateIcons();
    saveSettings();
  });
});

// Retrain button
document.getElementById("retrain-btn").addEventListener("click", () => {
  const btn = document.getElementById("retrain-btn");
  const status = document.getElementById("status-text");
  btn.disabled = true;
  btn.textContent = "Retraining...";
  status.textContent = "Training in progress, please wait...";

  browser.runtime.sendMessage({ action: "retrain" })
    .then((resp) => {
      btn.disabled = false;
      btn.textContent = "Retrain Model";
      if (resp.success) {
        status.textContent = resp.accuracy || "Retrain complete!";
        status.style.color = "#4ade80";
      } else {
        status.textContent = "Failed: " + (resp.error || "unknown").slice(0, 80);
        status.style.color = "#f87171";
      }
      setTimeout(() => { status.style.color = "#999"; status.textContent = "Active on Disney+ tabs"; }, 8000);
    })
    .catch((err) => {
      btn.disabled = false;
      btn.textContent = "Retrain Model";
      status.textContent = "Error: " + err.message;
      status.style.color = "#f87171";
    });
});

loadSettings().then(updateIcons);
showCorrectScreen();
