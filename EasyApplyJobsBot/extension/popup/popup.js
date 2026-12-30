/**
 * Popup script — Settings UI and bot controls.
 * Saves/loads all config from chrome.storage.sync.
 * Communicates with service worker for bot start/stop/status.
 */

/* ───────── DOM references ───────── */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const btnStart = $("#btnStart");
const btnPause = $("#btnPause");
const btnStop = $("#btnStop");
const btnSave = $("#btnSave");
const saveStatus = $("#saveStatus");
const statusBadge = $("#statusBadge");

// Stats
const statJobs = $("#statJobs");
const statApplied = $("#statApplied");
const statBlacklisted = $("#statBlacklisted");
const statAlready = $("#statAlready");
const statCannot = $("#statCannot");
const statSkipped = $("#statSkipped");
const statDuration = $("#statDuration");
const statNeedsYou = $("#statNeedsYou");
const btnApplyPage = $("#btnApplyPage");

// Export buttons
const btnExportCsv = $("#btnExportCsv");
const btnExportJson = $("#btnExportJson");
const btnClearResults = $("#btnClearResults");
const resultsLog = $("#resultsLog");

/* ───────── Helpers ───────── */

/**
 * Parse a comma-separated string into a trimmed array, filtering empties.
 */
function csvToArray(str) {
  if (!str) return [];
  return str.split(",").map((s) => s.trim()).filter(Boolean);
}

function arrayToCsv(arr) {
  if (!arr || arr.length === 0) return "";
  return arr.join(", ");
}

/** Places contain commas ("Oakland, CA"), so ; separates them when there is one. */
function placesToArray(str) {
  return str.includes(";") || /^[^,]+,\s*[A-Z]{2}$/.test(str.trim())
    ? str.split(";").map((s) => s.trim()).filter(Boolean)
    : csvToArray(str);
}

function placesToText(arr) {
  return (arr || []).join((arr || []).some((p) => p.includes(",")) ? "; " : ", ");
}

/**
 * Parse "Key: Value" lines into an object.
 */
function parseKeyValueLines(text) {
  const obj = {};
  if (!text) return obj;
  for (const line of text.split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.substring(0, idx).trim();
    const val = line.substring(idx + 1).trim();
    if (key) obj[key] = val;
  }
  return obj;
}

function keyValueToLines(obj) {
  if (!obj) return "";
  return Object.entries(obj)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

function getCheckedValues(name) {
  return $$(`input[name="${name}"]:checked`).map((cb) => cb.value);
}

function setCheckedValues(name, values) {
  const arr = values || [];
  $$(`input[name="${name}"]`).forEach((cb) => {
    cb.checked = arr.includes(cb.value);
  });
}

function formatDuration(ms) {
  const sec = Math.floor(ms / 1000);
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min === 0) return `${sec}s`;
  return `${min}m ${remSec}s`;
}

/* ───────── Settings save/load ───────── */

function gatherSettings() {
  return {
    keywords: csvToArray($("#keywords").value),
    location: placesToArray($("#location").value),
    sources: getCheckedValues("sources"),
    minFitScore: $("#minFitScore").value === "" ? 60 : Number($("#minFitScore").value),
    maxRated: parseInt($("#maxRated").value, 10) || 200,
    experienceLevels: getCheckedValues("experienceLevel"),
    datePosted: [$("#datePosted").value],
    jobType: getCheckedValues("jobType"),
    remote: getCheckedValues("remote"),
    salary: [$("#salary").value].filter(Boolean),
    sort: [$("#sort").value],

    // Filters
    blacklistCompanies: csvToArray($("#blacklistCompanies").value),
    blackListTitles: csvToArray($("#blackListTitles").value),
    onlyApplyCompanies: csvToArray($("#onlyApplyCompanies").value),
    onlyApplyTitles: csvToArray($("#onlyApplyTitles").value),
    blockHiringMember: csvToArray($("#blockHiringMember").value),
    onlyApplyHiringMember: csvToArray($("#onlyApplyHiringMember").value),
    onlyApplyMaxApplications: $("#onlyApplyMaxApplications").value || "0",
    onlyApplyMinApplications: $("#onlyApplyMinApplications").value || "0",
    onlyApplyJobDescription: csvToArray($("#onlyApplyJobDescription").value),
    blockJobDescription: csvToArray($("#blockJobDescription").value),

    // Form filling
    fullName: $("#fullName").value.trim(),
    email: $("#email").value.trim(),
    phoneNumber: $("#phoneNumber").value.trim(),
    homeCity: $("#homeCity").value.trim(),
    linkedinUrl: $("#linkedinUrl").value.trim(),
    websiteUrl: $("#websiteUrl").value.trim(),
    preferredCv: parseInt($("#preferredCv").value, 10) || 1,
    defaultRadioOption: parseInt($("#defaultRadioOption").value, 10) || 0,
    answerAllCheckboxes: (() => {
      const v = $("#answerAllCheckboxes").value;
      if (v === "true") return true;
      if (v === "false") return false;
      return "";
    })(),
    additionalQuestions: parseKeyValueLines($("#additionalQuestionsText").value),

    // AI
    useAi: $("#useAi").checked,
    openaiApiKey: $("#openaiApiKey").value.trim(),
    openaiModel: $("#openaiModel").value,
    aiResumeContext: $("#aiResumeContext").value.trim(),

    // Advanced
    handshakeUrl: $("#handshakeUrl").value.trim(),
    adzunaId: $("#adzunaId").value.trim(),
    adzunaKey: $("#adzunaKey").value.trim(),
    humanWaitSeconds: $("#humanWaitSeconds").value === "" ? 180 : Number($("#humanWaitSeconds").value),
    dryRun: $("#dryRun").checked,
    maxApplicationsPerRun: parseInt($("#maxApplicationsPerRun").value, 10) || 0,
    followCompanies: $("#followCompanies").checked,
    saveBeforeApply: $("#saveBeforeApply").checked,
    outputSkippedQuestions: $("#outputSkippedQuestions").checked,
    listNonEasyApplyJobsUrl: $("#listNonEasyApplyJobsUrl").checked,
  };
}

function populateSettings(s) {
  if (!s) return;

  $("#keywords").value = arrayToCsv(s.keywords);
  $("#location").value = placesToText(s.location);
  if (s.sources) setCheckedValues("sources", s.sources);
  $("#minFitScore").value = s.minFitScore ?? 60;
  $("#maxRated").value = s.maxRated || 200;
  setCheckedValues("experienceLevel", s.experienceLevels);
  if (s.datePosted?.[0]) $("#datePosted").value = s.datePosted[0];
  setCheckedValues("jobType", s.jobType);
  setCheckedValues("remote", s.remote);
  if (s.salary?.[0]) $("#salary").value = s.salary[0];
  if (s.sort?.[0]) $("#sort").value = s.sort[0];

  // Filters
  $("#blacklistCompanies").value = arrayToCsv(s.blacklistCompanies);
  $("#blackListTitles").value = arrayToCsv(s.blackListTitles);
  $("#onlyApplyCompanies").value = arrayToCsv(s.onlyApplyCompanies);
  $("#onlyApplyTitles").value = arrayToCsv(s.onlyApplyTitles);
  $("#blockHiringMember").value = arrayToCsv(s.blockHiringMember);
  $("#onlyApplyHiringMember").value = arrayToCsv(s.onlyApplyHiringMember);
  $("#onlyApplyMaxApplications").value = s.onlyApplyMaxApplications || "";
  $("#onlyApplyMinApplications").value = s.onlyApplyMinApplications || "";
  $("#onlyApplyJobDescription").value = arrayToCsv(s.onlyApplyJobDescription);
  $("#blockJobDescription").value = arrayToCsv(s.blockJobDescription);

  // Form fill

  $("#preferredCv").value = s.preferredCv || 1;
  $("#defaultRadioOption").value = String(s.defaultRadioOption || 0);
  if (s.answerAllCheckboxes === true) {
    $("#answerAllCheckboxes").value = "true";
  } else if (s.answerAllCheckboxes === false) {
    $("#answerAllCheckboxes").value = "false";
  } else {
    $("#answerAllCheckboxes").value = "";
  }
  $("#additionalQuestionsText").value = keyValueToLines(s.additionalQuestions);

  // AI
  $("#useAi").checked = s.useAi || false;
  $("#openaiApiKey").value = s.openaiApiKey || "";
  if (s.openaiModel) $("#openaiModel").value = s.openaiModel;
  if (s.aiResumeContext) $("#aiResumeContext").value = s.aiResumeContext;

  // Contact details, taken from the profile text until they are filled in
  const profile = parseKeyValueLines($("#aiResumeContext").value);
  $("#fullName").value = s.fullName ?? profile.Name ?? "";
  $("#email").value = s.email ?? profile.Email ?? "";
  $("#phoneNumber").value = s.phoneNumber || (s.fullName === undefined && profile.Phone) || "";
  $("#homeCity").value = s.homeCity ?? profile.Location ?? "";
  $("#linkedinUrl").value = s.linkedinUrl ?? profile.LinkedIn ?? "";
  $("#websiteUrl").value = s.websiteUrl ?? profile.GitHub ?? "";

  // Advanced
  $("#handshakeUrl").value = s.handshakeUrl || "";
  $("#adzunaId").value = s.adzunaId || "";
  $("#adzunaKey").value = s.adzunaKey || "";
  $("#humanWaitSeconds").value = s.humanWaitSeconds ?? 180;
  $("#dryRun").checked = s.dryRun || false;
  $("#maxApplicationsPerRun").value = s.maxApplicationsPerRun || 0;
  $("#followCompanies").checked = s.followCompanies || false;
  $("#saveBeforeApply").checked = s.saveBeforeApply || false;
  $("#outputSkippedQuestions").checked = s.outputSkippedQuestions !== false;
  $("#listNonEasyApplyJobsUrl").checked = s.listNonEasyApplyJobsUrl || false;
}

async function saveSettings() {
  const settings = gatherSettings();
  console.log("[Popup] Saving settings - keywords:", settings.keywords, "location:", settings.location);
  console.log("[Popup] Raw field values - keywords:", $("#keywords").value, "location:", $("#location").value);
  await chrome.storage.sync.set(settings);
  await chrome.storage.local.set({ resumeText: $("#resumeText").value.trim() });
  saveStatus.textContent = "Saved!";
  setTimeout(() => {
    saveStatus.textContent = "";
  }, 2000);
}

async function loadSettings() {
  const data = await chrome.storage.sync.get(null);
  populateSettings(data);
  const { resumeText = "", resumeFile, transcriptFile } =
    await chrome.storage.local.get(["resumeText", "resumeFile", "transcriptFile"]);
  showResume(resumeText, resumeText && !resumeFile ? "Choose your resume file again so it can be uploaded to applications" : "");
  if (transcriptFile) $("#transcriptStatus").textContent = `${transcriptFile.name} saved`;
}

/* ───────── Resume ───────── */

function showResume(text, note = "") {
  $("#resumeText").value = text;
  $("#resumeStatus").textContent =
    note || (text ? `Resume loaded (${text.length} characters)` : "No resume added yet");
}

/** {name, type, data} with the file as base64, which is how it is kept for uploading. */
async function storedFile(file) {
  if (file.size > 3 * 1024 * 1024) throw new Error("The file is over 3 MB. Export a smaller one");
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return { name: file.name, type: file.type || "text/plain", data: dataUrl.split(",")[1] };
}

/** Have Claude transcribe the PDF, so the extension needs no PDF library. */
async function pdfToText(file) {
  const apiKey = $("#openaiApiKey").value.trim();
  if (!apiKey) throw new Error("Add your Anthropic API key first, then choose the PDF again");
  const data64 = (await storedFile(file)).data;
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: $("#openaiModel").value,
      max_tokens: 8000,
      messages: [{
        role: "user",
        content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: data64 } },
          { type: "text", text: "Transcribe this resume as plain text, word for word and complete. Output only the transcription." },
        ],
      }],
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error?.message || `API error ${resp.status}`);
  if (data.stop_reason !== "end_turn") throw new Error(`Could not read the whole PDF (${data.stop_reason})`);
  return data.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

$("#resumeFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $("#resumeStatus").textContent = "Reading resume...";
  try {
    const text = /\.pdf$/i.test(file.name) ? await pdfToText(file) : (await file.text()).trim();
    await chrome.storage.local.set({ resumeText: text, resumeFile: await storedFile(file) });
    showResume(text, `${file.name} saved (${text.length} characters). Check it below.`);
  } catch (err) {
    $("#resumeStatus").textContent = `Resume not saved: ${err.message}`;
  }
});

$("#transcriptFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    await chrome.storage.local.set({ transcriptFile: await storedFile(file) });
    $("#transcriptStatus").textContent = `${file.name} saved`;
  } catch (err) {
    $("#transcriptStatus").textContent = `Transcript not saved: ${err.message}`;
  }
});

/** What is missing before Claude can read the resume, or null. */
function aiProblem() {
  if (!$("#useAi").checked) return "Enable AI in the Resume tab first";
  if (!$("#openaiApiKey").value.trim()) return "Add your Anthropic API key in the Resume tab";
  if (!$("#resumeText").value.trim()) return "Add your resume in the Resume tab";
  return null;
}

$("#btnSuggest").addEventListener("click", async () => {
  const status = $("#suggestStatus");
  const show = (text, ok = true) => { status.textContent = text; status.style.color = ok ? "" : "#dc2626"; };
  if (aiProblem()) return show(aiProblem(), false);
  await saveSettings();
  show("Reading your resume...");
  const reply = await chrome.runtime.sendMessage({ action: "SUGGEST_SEARCH" });
  if (reply.error) return show(reply.error, false);
  $("#keywords").value = arrayToCsv(reply.titles);
  setCheckedValues("experienceLevel", reply.levels);
  await saveSettings();
  show("Done. Edit them if you like.");
});

/* ───────── Bot controls ───────── */

function showProblem(text) {
  saveStatus.textContent = text;
  saveStatus.style.color = "#dc2626";
}

function updateUI(status) {
  if (status.running && !status.paused) {
    statusBadge.textContent = "Running";
    statusBadge.className = "badge badge-running";
    btnStart.disabled = true;
    btnPause.disabled = false;
    btnStop.disabled = false;
  } else if (status.running && status.paused) {
    statusBadge.textContent = "Paused";
    statusBadge.className = "badge badge-paused";
    btnStart.disabled = true;
    btnPause.disabled = false;
    btnPause.textContent = "Resume";
    btnStop.disabled = false;
  } else {
    statusBadge.textContent = "Stopped";
    statusBadge.className = "badge badge-stopped";
    btnStart.disabled = false;
    btnPause.disabled = true;
    btnPause.textContent = "Pause";
    btnStop.disabled = true;
  }

  btnApplyPage.disabled = status.running;
  if (status.running && !status.paused && status.activity) {
    statusBadge.textContent = status.activity;
    if (status.needsYou) statusBadge.className = "badge badge-paused";
  }

  if (status.dryRun && status.running) {
    statusBadge.textContent += " (Dry Run)";
  }

  // Stats
  statJobs.textContent = status.countJobs || 0;
  statApplied.textContent = status.countApplied || 0;
  statBlacklisted.textContent = status.countBlacklisted || 0;
  statAlready.textContent = status.countAlreadyApplied || 0;
  statCannot.textContent = status.countCannotApply || 0;
  statSkipped.textContent = status.countSkipped || 0;
  statNeedsYou.textContent = status.countNeedsYou || 0;
  statDuration.textContent = formatDuration(status.durationMs || 0);
}

btnStart.addEventListener("click", async () => {
  // Save settings first
  await saveSettings();

  // Validate required fields
  const settings = gatherSettings();
  if (settings.useAi && aiProblem()) return showProblem(aiProblem());
  if (!settings.sources.length) return showProblem("Choose where to look in the Search tab!");
  if (!settings.keywords.length && !settings.useAi) return showProblem("Enter at least one keyword, or enable AI!");
  if (!settings.location.length) return showProblem("Enter at least one location!");
  saveStatus.style.color = "";

  // Immediately update UI to show we're trying to start
  statusBadge.textContent = "Starting...";
  statusBadge.className = "badge badge-running";
  btnStart.disabled = true;

  chrome.runtime.sendMessage({ action: "START_BOT" }, (resp) => {
    console.log("START_BOT response:", resp);
    if (chrome.runtime.lastError) {
      console.error("START_BOT error:", chrome.runtime.lastError.message);
      statusBadge.textContent = "Error";
      statusBadge.className = "badge badge-stopped";
      btnStart.disabled = false;
    }
  });

  // Start polling for status updates
  startStatusPolling();
});

btnApplyPage.addEventListener("click", async () => {
  await saveSettings();
  if ($("#useAi").checked && aiProblem()) return showProblem(aiProblem());
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https?:/.test(tab?.url || "")) return showProblem("Open a job page first!");
  saveStatus.style.color = "";
  chrome.runtime.sendMessage({ action: "APPLY_PAGE", tabId: tab.id });
  startStatusPolling();
});

btnPause.addEventListener("click", () => {
  chrome.runtime.sendMessage({ action: "PAUSE_BOT" });
});

btnStop.addEventListener("click", () => {
  chrome.runtime.sendMessage({ action: "STOP_BOT" });
});

btnSave.addEventListener("click", saveSettings);

/* ───────── Tabs ───────── */

$$(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    $$(".tab").forEach((t) => t.classList.remove("active"));
    $$(".tab-content").forEach((c) => c.classList.remove("active"));
    tab.classList.add("active");
    $(`#tab-${tab.dataset.tab}`).classList.add("active");
  });
});

/* ───────── Results / Export ───────── */

function renderResults(results) {
  if (!results || results.length === 0) {
    resultsLog.innerHTML = '<p class="muted">No results yet.</p>';
    return;
  }

  const typeClass = {
    APPLIED: "log-applied",
    DRY_RUN: "log-dry",
    BLACKLISTED: "log-blacklisted",
    ALREADY_APPLIED: "log-info",
    SKIPPED: "log-skip",
    CANNOT_APPLY: "log-error",
    ERROR: "log-error",
    CAP: "log-skip",
    LOW_MATCH: "log-skip",
    NEEDS_YOU: "log-needs-you",
    UNCONFIRMED: "log-needs-you",
    SKIP: "log-skip",
  };

  // Text, not HTML: job titles come from other people's websites
  resultsLog.replaceChildren(...results.map((r) => {
    const line = document.createElement("div");
    line.className = typeClass[r.type] || "log-info";
    line.textContent = `[${new Date(r.timestamp).toLocaleTimeString()}] [${r.type}] ${r.message}`;
    return line;
  }));

  resultsLog.scrollTop = resultsLog.scrollHeight;
}

btnExportCsv.addEventListener("click", () => {
  chrome.runtime.sendMessage({ action: "EXPORT_RESULTS" }, (resp) => {
    if (!resp?.results?.length) return;

    const header = "Timestamp,Type,Message,URL\n";
    const rows = resp.results
      .map(
        (r) =>
          `"${r.timestamp}","${r.type}","${r.message.replace(/"/g, '""')}","${r.url}"`
      )
      .join("\n");

    downloadFile(header + rows, "job-bot-results.csv", "text/csv");
  });
});

btnExportJson.addEventListener("click", () => {
  chrome.runtime.sendMessage({ action: "EXPORT_RESULTS" }, (resp) => {
    if (!resp) return;
    downloadFile(
      JSON.stringify(resp, null, 2),
      "job-bot-results.json",
      "application/json"
    );
  });
});

btnClearResults.addEventListener("click", () => {
  chrome.storage.local.remove(["botResults", "botStats"]);
  resultsLog.innerHTML = '<p class="muted">Results cleared.</p>';
});

function downloadFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* ───────── Status updates from service worker ───────── */

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === "STATUS_UPDATE") {
    updateUI(msg);
    // Also refresh results log
    chrome.storage.local.get(["botResults"], (data) => {
      if (data.botResults) renderResults(data.botResults);
    });
  }
});

/* ───────── Status polling ───────── */
let pollInterval = null;

function startStatusPolling() {
  if (pollInterval) return;
  pollInterval = setInterval(() => {
    chrome.runtime.sendMessage({ action: "GET_STATUS" }, (status) => {
      if (chrome.runtime.lastError) return;
      if (status) {
        updateUI(status);
        // Stop polling if bot stopped
        if (!status.running) {
          clearInterval(pollInterval);
          pollInterval = null;
        }
      }
    });
    // Also refresh results
    chrome.storage.local.get(["botResults"], (data) => {
      if (data.botResults) renderResults(data.botResults);
    });
  }, 2000);
}

/* ───────── Init ───────── */

async function init() {
  await loadSettings();

  // Get current bot status
  chrome.runtime.sendMessage({ action: "GET_STATUS" }, (status) => {
    if (chrome.runtime.lastError) {
      console.log("Service worker not ready yet");
      return;
    }
    if (status) {
      updateUI(status);
      // If bot is running, start polling
      if (status.running) {
        startStatusPolling();
      }
    }
  });

  // Load saved results
  chrome.storage.local.get(["botResults"], (data) => {
    if (data.botResults) {
      renderResults(data.botResults);
    }
  });
}

init();
