(function () {
  "use strict";
  console.log("[Saskatoon] Content script loaded on", window.location.href);

  // ==========================================================
  // Configuration & State
  // ==========================================================

  const CONFIG = {
    POLL_INTERVAL_MS: 1000,
    CLICK_COOLDOWN_MS: 5000,
    FULLSCREEN_DELAY_MS: 1000,
    SUBTITLE_DELAY_MS: 4000,
    CREDIT_DETECT_START_SEC: 300,   // Start scanning with 5 min remaining
    CREDIT_DETECT_INTERVAL_MS: 10000, // Check every 10 seconds
    CREDIT_CONFIRM_DELAY_MS: 3000,  // Re-check 3 seconds after first detection
    CREDIT_CONFIDENCE_THRESHOLD: 0.70,
    autoNextEpisode: true,
    autoFullscreen: true,
    autoSubtitles: true,
    creditDetection: true,
  };

  const state = {
    lastClickTime: 0,
    wasFullscreen: false,
    userEnteredFullscreen: false,
    needsFullscreenRestore: false,
    subtitleLanguage: null,
    creditDetectionTimer: null,
    creditDetectionActive: false,
    consecutiveCreditHits: 0,
    creditsSkipped: false,
  };

  // ==========================================================
  // Selector Strategy
  // ==========================================================
  // Priority: data-testid > aria-label > text content > class
  // Disney+ uses generated class names that break on redeploy,
  // so we avoid them as primary selectors.

  const SELECTORS = {
    upNextPlayButton: '[data-testid="up-next-play-button"]',
    skipButton: ".skip__button",
    upNextContainer: '[data-gv2containerkey="playerUpNext"]',
    videoElement: "video",
    fullscreenButton: [
      "#toggle-fullscreen",
      ".toggle-fullscreen-button",
      'button[aria-label*="ull screen"]',
      'button[aria-label*="ullscreen"]',
      '[data-testid*="fullscreen"]',
      'button[aria-label="Enter full screen"]',
    ],
    subtitlesMenuButton: [
      'button[aria-label*="udio and subtitle"]',
      'button[aria-label*="ubtitle"]',
      'button[aria-label*="losed caption"]',
      '.audio-subtitles-control > button',
      '[data-testid*="subtitle"]',
      '[data-testid*="audio"]',
    ],
    playerContainer: '[data-testid="web-player"]',
  };

  function findElementByText(selectors, ...texts) {
    const elements = document.querySelectorAll(selectors);
    for (const el of elements) {
      const elText = el.textContent.trim().toLowerCase();
      for (const text of texts) {
        if (elText.includes(text.toLowerCase())) {
          return el;
        }
      }
    }
    return null;
  }

  // ==========================================================
  // Feature 1: Auto-Click Next Episode
  // ==========================================================

  function tryClickNextEpisode() {
    if (!CONFIG.autoNextEpisode) return false;
    if (Date.now() - state.lastClickTime < CONFIG.CLICK_COOLDOWN_MS) return false;

    let btn = document.querySelector(SELECTORS.upNextPlayButton);
    if (!btn) btn = document.querySelector(SELECTORS.skipButton);
    if (!btn) btn = document.querySelector(".skip__button.body-copy");
    if (!btn) btn = document.querySelector('[class*="skip__button"]');
    if (!btn) btn = findElementByText("button, div, a, span", "next episode", "play next", "continue watching", "skip");

    if (btn) {
      state.wasFullscreen = !!document.fullscreenElement || state.userEnteredFullscreen;
      state.needsFullscreenRestore = state.wasFullscreen;
      btn.click();
      state.lastClickTime = Date.now();
      state.userEnteredFullscreen = false;
      schedulePostTransitionActions();
      return true;
    }
    return false;
  }

  // ==========================================================
  // Feature 2: Re-enter Fullscreen (automatic)
  // ==========================================================
  // Requires about:config full-screen-api.allow-trusted-requests-only = false
  // With that setting, requestFullscreen() works without a user gesture,
  // so we can restore fullscreen fully automatically after transitions.

  function restoreFullscreen(retryCount = 0) {
    if (!CONFIG.autoFullscreen) return;
    if (document.fullscreenElement) return;

    // Click Disney+'s own fullscreen button (inside shadow DOM) so the
    // player sets up its internal state and controls work correctly.
    const toggleFs = document.querySelector("toggle-fullscreen");
    if (toggleFs && toggleFs.shadowRoot) {
      const btn = toggleFs.shadowRoot.querySelector("button.fullscreen-icon")
               || toggleFs.shadowRoot.querySelector("button");
      if (btn) {
        btn.click();
        state.needsFullscreenRestore = false;
        return;
      }
    }

    // Fallback: direct requestFullscreen if button not found
    const player = document.querySelector("disney-web-player")
                || document.querySelector(SELECTORS.playerContainer)
                || document.documentElement;

    player.requestFullscreen()
      .then(() => {
        state.needsFullscreenRestore = false;
      })
      .catch(() => {
        if (retryCount < 10) {
          setTimeout(() => restoreFullscreen(retryCount + 1), 500);
        }
      });
  }

  // ==========================================================
  // Feature 3: Re-enable Subtitles
  // ==========================================================

  function tryReenableSubtitles() {
    if (!CONFIG.autoSubtitles) return;

    // Layer 1: HTML5 TextTrack API
    const video = document.querySelector(SELECTORS.videoElement);
    if (video && video.textTracks && video.textTracks.length > 0) {
      for (let i = 0; i < video.textTracks.length; i++) {
        const track = video.textTracks[i];
        if (track.kind === "subtitles" || track.kind === "captions") {
          if (state.subtitleLanguage && track.language !== state.subtitleLanguage) {
            continue;
          }
          if (track.mode !== "showing") {
            track.mode = "showing";
            return;
          }
          return; // already showing
        }
      }
    }

    // Layer 2: Click through Disney+ subtitle UI
    tryClickSubtitleUI();
  }

  function tryClickSubtitleUI() {
    const picker = document.getElementById("subtitleTrackPicker");
    if (!picker) return;

    // Find the English subtitle radio input inside the picker
    const inputs = picker.querySelectorAll('input[type="radio"]');
    for (const input of inputs) {
      if (input.value === "off") continue;
      const label = document.querySelector(`label[for="${input.id}"]`);
      const text = label ? label.textContent.trim().toLowerCase() : "";
      if (text.includes("english")) {
        input.click();
        return;
      }
    }

    // Fallback: click the first non-off option
    for (const input of inputs) {
      if (input.value !== "off") {
        input.click();
        return;
      }
    }
  }

  // ==========================================================
  // Subtitle State Tracking
  // ==========================================================

  function rememberSubtitleState() {
    const video = document.querySelector(SELECTORS.videoElement);
    if (video && video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i++) {
        const track = video.textTracks[i];
        if (
          track.mode === "showing" &&
          (track.kind === "subtitles" || track.kind === "captions")
        ) {
          state.subtitleLanguage = track.language || track.label;
          return;
        }
      }
    }
  }

  // ==========================================================
  // Feature 4: ML Credit Detection
  // ==========================================================

  function startCreditDetection() {
    if (state.creditDetectionActive || state.creditsSkipped) return;
    if (!CONFIG.creditDetection) return;

    state.creditDetectionActive = true;
    state.consecutiveCreditHits = 0;
    console.log("[Saskatoon] Credit detection started");

    runCreditCheck();
    state.creditDetectionTimer = setInterval(runCreditCheck, CONFIG.CREDIT_DETECT_INTERVAL_MS);
  }

  function stopCreditDetection() {
    if (state.creditDetectionTimer) {
      clearInterval(state.creditDetectionTimer);
      state.creditDetectionTimer = null;
    }
    state.creditDetectionActive = false;
    state.consecutiveCreditHits = 0;
  }

  function runCreditCheck() {
    browser.runtime.sendMessage({ action: "analyzeFrame" })
      .then((result) => {
        if (result.error) {
          console.warn("[Saskatoon] Credit detection error:", result.error);
          return;
        }

        const isCredits = result.isCredits && result.confidence >= CONFIG.CREDIT_CONFIDENCE_THRESHOLD;
        console.log("[Saskatoon] Credit check:", result.class, result.confidence, isCredits ? "HIT" : "miss");

        if (isCredits) {
          state.consecutiveCreditHits++;
          if (state.consecutiveCreditHits >= 2) {
            skipCredits();
          } else {
            // First detection — re-check sooner to confirm
            clearInterval(state.creditDetectionTimer);
            state.creditDetectionTimer = setTimeout(() => {
              runCreditCheck();
              // Resume normal interval after confirmation check
              state.creditDetectionTimer = setInterval(runCreditCheck, CONFIG.CREDIT_DETECT_INTERVAL_MS);
            }, CONFIG.CREDIT_CONFIRM_DELAY_MS);
          }
        } else {
          state.consecutiveCreditHits = 0;
        }
      })
      .catch((err) => {
        console.warn("[Saskatoon] Credit detection failed:", err);
      });
  }

  function skipCredits() {
    console.log("[Saskatoon] Credits confirmed — skipping");
    stopCreditDetection();
    state.creditsSkipped = true;

    // The "Next Episode" button is already visible in the player controls during credits
    tryClickNextEpisode();
  }

  // ==========================================================
  // Post-Transition Orchestration
  // ==========================================================

  function schedulePostTransitionActions() {
    if (state.wasFullscreen) {
      setTimeout(() => restoreFullscreen(), CONFIG.FULLSCREEN_DELAY_MS);
    }
    setTimeout(() => tryReenableSubtitles(), CONFIG.SUBTITLE_DELAY_MS);
  }

  // ==========================================================
  // Detection: MutationObserver
  // ==========================================================

  function setupMutationObserver() {
    const skipSelectors = [
      SELECTORS.upNextPlayButton,
      SELECTORS.skipButton,
      ".skip__button.body-copy",
      '[class*="skip__button"]',
    ];

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;

          for (const sel of skipSelectors) {
            if (
              (node.matches && node.matches(sel)) ||
              (node.querySelector && node.querySelector(sel))
            ) {
              tryClickNextEpisode();
              return;
            }
          }
        }
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ==========================================================
  // Detection: Polling Fallback
  // ==========================================================

  function setupPollingFallback() {
    setInterval(() => {
      tryClickNextEpisode();
      rememberSubtitleState();
    }, CONFIG.POLL_INTERVAL_MS);
  }

  // ==========================================================
  // Detection: Video Events
  // ==========================================================

  function setupVideoListener() {
    function attachToVideo() {
      const video = document.querySelector(SELECTORS.videoElement);
      if (!video) {
        console.log("[Saskatoon] No video element found yet");
        return;
      }
      if (video._saskatoonAttached) return;
      console.log("[Saskatoon] Video element found, attaching listeners. Duration:", video.duration, "readyState:", video.readyState);
      {
        video.addEventListener("ended", () => {
          setTimeout(() => tryClickNextEpisode(), 1000);
        });

        let lastLoggedSecond = -1;
        video.addEventListener("timeupdate", () => {
          if (video.duration && video.currentTime > 0) {
            const remaining = video.duration - video.currentTime;
            const sec = Math.floor(remaining);
            if (sec !== lastLoggedSecond) {
              lastLoggedSecond = sec;
              const mins = Math.floor(sec / 60);
              const secs = sec % 60;
              console.log(`[Saskatoon] Remaining: ${mins}:${secs.toString().padStart(2, "0")} (${sec}s) | Duration: ${Math.floor(video.duration)}s | Detection: ${state.creditDetectionActive ? "ACTIVE" : "off"}`);
            }
            if (remaining < 30) {
              rememberSubtitleState();
            }
            if (remaining < 10 && document.fullscreenElement) {
              state.userEnteredFullscreen = true;
            }
            // Start credit detection when near end of episode
            if (remaining < CONFIG.CREDIT_DETECT_START_SEC && remaining > 5) {
              startCreditDetection();
            }
          }
        });

        // Reset credit detection state when a new video starts playing
        video.addEventListener("loadeddata", () => {
          stopCreditDetection();
          state.creditsSkipped = false;
        });

        video._saskatoonAttached = true;
      }
    }

    attachToVideo();
    setInterval(attachToVideo, 3000);
  }

  // ==========================================================
  // Initialization
  // ==========================================================

  async function init() {
    try {
      const stored = await browser.storage.local.get([
        "autoNextEpisode",
        "autoFullscreen",
        "autoSubtitles",
        "subtitleLanguage",
        "creditDetection",
      ]);
      if (stored.autoNextEpisode !== undefined) CONFIG.autoNextEpisode = stored.autoNextEpisode;
      if (stored.autoFullscreen !== undefined) CONFIG.autoFullscreen = stored.autoFullscreen;
      if (stored.autoSubtitles !== undefined) CONFIG.autoSubtitles = stored.autoSubtitles;
      if (stored.subtitleLanguage) state.subtitleLanguage = stored.subtitleLanguage;
      if (stored.creditDetection !== undefined) CONFIG.creditDetection = stored.creditDetection;
    } catch (e) {
      // Settings load failed, using defaults
    }

    // Listen for settings changes from popup
    browser.storage.onChanged.addListener((changes) => {
      if (changes.autoNextEpisode) CONFIG.autoNextEpisode = changes.autoNextEpisode.newValue;
      if (changes.autoFullscreen) CONFIG.autoFullscreen = changes.autoFullscreen.newValue;
      if (changes.autoSubtitles) CONFIG.autoSubtitles = changes.autoSubtitles.newValue;
      if (changes.subtitleLanguage) state.subtitleLanguage = changes.subtitleLanguage.newValue;
      if (changes.creditDetection) CONFIG.creditDetection = changes.creditDetection.newValue;
    });

    // Track fullscreen state and auto-restore on transition
    document.addEventListener("fullscreenchange", () => {
      if (document.fullscreenElement) {
        state.userEnteredFullscreen = true;
      } else if (state.userEnteredFullscreen) {
        state.userEnteredFullscreen = false;

        // Player gone = episode transition → auto-restore
        // Player present = user pressed Escape → don't restore
        const player = document.querySelector("disney-web-player")
                    || document.querySelector(SELECTORS.playerContainer)
                    || document.querySelector("video");

        if (!player) {
          state.needsFullscreenRestore = true;
          setTimeout(() => restoreFullscreen(), CONFIG.FULLSCREEN_DELAY_MS);
          setTimeout(() => tryReenableSubtitles(), CONFIG.SUBTITLE_DELAY_MS);
        }
      }
    });

    // Flash overlay helper — appends to fullscreen element when in fullscreen
    function showFlash(text, bg) {
      const flash = document.createElement("div");
      flash.textContent = text;
      flash.style.cssText = `position:fixed;top:20px;right:20px;z-index:2147483647;background:${bg};color:#fff;padding:10px 18px;border-radius:8px;font:14px sans-serif;pointer-events:none;`;
      (document.fullscreenElement || document.body).appendChild(flash);
      return flash;
    }

    // F8: save as not_credits + analyze | F9: save as credits + analyze | F10: retrain model
    document.addEventListener("keydown", (e) => {
      if (e.key === "F10") {
        e.preventDefault();
        const flash = showFlash("Retraining model... (this may take a few minutes)", "#7c3aed");

        browser.runtime.sendMessage({ action: "retrain" })
        .then((resp) => {
          if (resp.success) {
            flash.textContent = `Retrained! ${resp.accuracy || "Done"}`;
            flash.style.background = "#2a8a2a";
          } else {
            flash.textContent = "Retrain failed: " + (resp.error || "unknown error").slice(0, 100);
            flash.style.background = "#8a2a2a";
          }
          setTimeout(() => flash.remove(), 6000);
        }).catch((err) => {
          flash.textContent = "Error: " + err.message;
          flash.style.background = "#8a2a2a";
          setTimeout(() => flash.remove(), 5000);
        });
        return;
      }
      if (e.key === "F8" || e.key === "F9") {
        e.preventDefault();
        const saveLabel = e.key === "F9" ? "credits" : "not_credits";
        const flash = showFlash(`Saving to ${saveLabel} + analyzing...`, "#0072d2");

        browser.runtime.sendMessage({ action: "analyzeFrame", saveAs: saveLabel })
        .then((resp) => {
          const label = resp.isCredits ? "CREDITS" : "NOT CREDITS";
          const agree = (resp.isCredits && saveLabel === "credits") || (!resp.isCredits && saveLabel === "not_credits");
          flash.textContent = `${agree ? "OK" : "DISAGREE"}: model says ${label} (${(resp.confidence * 100).toFixed(0)}%) | saved to ${saveLabel}`;
          flash.style.background = agree ? "#2a8a2a" : "#d97706";
          setTimeout(() => flash.remove(), 4000);
        }).catch((err) => {
          flash.textContent = "Error: " + err.message;
          flash.style.background = "#8a2a2a";
          setTimeout(() => flash.remove(), 3000);
        });
      }
    });

    setupMutationObserver();
    setupPollingFallback();
    setupVideoListener();
  }

  if (document.readyState === "complete") {
    init();
  } else {
    window.addEventListener("load", init);
  }
})();
