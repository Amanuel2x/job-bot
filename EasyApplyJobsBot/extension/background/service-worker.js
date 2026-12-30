/**
 * Service worker — orchestrates the bot.
 * Uses chrome.scripting.executeScript to run code directly in the tab.
 * No content script messaging — eliminates injection/listener issues.
 *
 * ai.js: requests to Claude. sources.js: finding jobs. applier.js: filling in any application form.
 */

importScripts("ai.js", "sources.js", "applier.js");

/* ───────── URL Generator ───────── */

const LINKEDIN_JOB_SEARCH_URL = "https://www.linkedin.com/jobs/search/";

const GEO_IDS = {
  asia: "102393603",
  europe: "100506914",
  northamerica: "102221843",
  southamerica: "104514572",
  australia: "101452733",
  africa: "103537801",
};

const EXPERIENCE_LEVEL_CODES = {
  Internship: "1", "Entry level": "2", Associate: "3",
  "Mid-Senior level": "4", Director: "5", Executive: "6",
};

const JOB_TYPE_CODES = {
  "Full-time": "F", "Part-time": "P", Contract: "C",
  Temporary: "T", Volunteer: "V", Intership: "I", Other: "O",
};

const REMOTE_CODES = { "On-site": "1", Remote: "2", Hybrid: "3" };

const SALARY_CODES = {
  "$40,000+": "1", "$60,000+": "2", "$80,000+": "3", "$100,000+": "4",
  "$120,000+": "5", "$140,000+": "6", "$160,000+": "7", "$180,000+": "8", "$200,000+": "9",
};

const SORT_CODES = { Recent: "DD", Relevent: "R" };
const DATE_POSTED_SECONDS = { "Any Time": "", "Past Month": "r2592000", "Past Week": "r604800", "Past 24 hours": "r86400" };

function buildMultiValueParam(values, codeMap, paramName) {
  if (!values || values.length === 0) return "";
  const codes = values.map((v) => codeMap[v]).filter(Boolean);
  if (codes.length === 0) return "";
  return "&" + paramName + "=" + codes.join("%2C");
}

function generateSearchUrls(settings) {
  const locations = settings.location || [];
  const keywords = settings.keywords;
  const urls = [];
  for (const location of locations) {
    for (const keyword of keywords) {
      let url = LINKEDIN_JOB_SEARCH_URL + "?f_AL=true";
      url += "&keywords=" + encodeURIComponent(keyword);
      url += buildMultiValueParam(settings.jobType, JOB_TYPE_CODES, "f_JT");
      url += buildMultiValueParam(settings.remote, REMOTE_CODES, "f_WT");
      url += "&location=" + encodeURIComponent(location);
      const geoId = GEO_IDS[location.toLowerCase().replace(/\s+/g, "")];
      if (geoId) url += "&geoId=" + geoId;
      url += buildMultiValueParam(settings.experienceLevels, EXPERIENCE_LEVEL_CODES, "f_E");
      const dateVal = DATE_POSTED_SECONDS[(settings.datePosted || [])[0]] || "";
      if (dateVal) url += "&f_TPR=" + dateVal;
      const salaryCode = SALARY_CODES[(settings.salary || [])[0]] || "";
      if (salaryCode) url += "&f_SB2=" + salaryCode;
      const sortCode = SORT_CODES[(settings.sort || [])[0]] || "";
      if (sortCode) url += "&sortBy=" + sortCode;
      urls.push(url);
    }
  }
  return urls;
}

/* ───────── State ───────── */
let botState = {
  running: false, paused: false, dryRun: false,
  urls: [],
  countJobs: 0, countApplied: 0, countBlacklisted: 0,
  countAlreadyApplied: 0, countCannotApply: 0, countSkipped: 0,
  countNeedsYou: 0, countDryRun: 0,
  maxApplicationsPerRun: 0, startTime: 0, tabId: null, results: [],
  activity: "", needsYou: false, humanWaitSeconds: 180, unattendedHosts: new Set(),
  done: {}, // jobs already applied to, from every earlier run: {job id: {status, title, company, url, date}}
};

const JOBS_PER_PAGE = 25;

function randomDelayMs(min = 2000, max = 5000) {
  return Math.floor(Math.random() * (max - min) + min);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ───────── Settings ───────── */
async function loadSettings() {
  const settings = await chrome.storage.sync.get(null);
  // The resume is in storage.local because sync allows only 8 KB per item
  const { resumeText = "", resumeFile = null, transcriptFile = null } =
    await chrome.storage.local.get(["resumeText", "resumeFile", "transcriptFile"]);
  return { location: [], ...settings, sources: settings.sources || ["LinkedIn"], resumeText, resumeFile, transcriptFile };
}

async function saveResults() {
  await chrome.storage.local.set({
    botResults: botState.results,
    botStats: {
      countJobs: botState.countJobs, countApplied: botState.countApplied,
      countBlacklisted: botState.countBlacklisted,
      countAlreadyApplied: botState.countAlreadyApplied,
      countCannotApply: botState.countCannotApply,
      countSkipped: botState.countSkipped, countNeedsYou: botState.countNeedsYou,
      startTime: botState.startTime, endTime: Date.now(),
    },
  });
}

/* ───────── Tab navigation ───────── */
function navigateTab(url) {
  console.log("[Bot] Navigating:", url.substring(0, 120));
  return new Promise((resolve) => {
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        chrome.tabs.onUpdated.removeListener(listener);
        console.warn("[Bot] Navigation timeout");
        resolve();
      }
    }, 30000);

    function listener(tabId, changeInfo) {
      if (tabId === botState.tabId && changeInfo.status === "complete" && !resolved) {
        resolved = true;
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        const delay = randomDelayMs();
        console.log("[Bot] Page loaded, waiting", delay, "ms");
        setTimeout(resolve, delay);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(botState.tabId, { url });
  });
}

/**
 * Execute a function in the LinkedIn tab and return its result.
 * This runs directly via chrome.scripting — no content script messaging needed.
 */
async function runInTab(func, args = []) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: botState.tabId },
      func: func,
      args: args,
    });
    return results[0]?.result;
  } catch (e) {
    console.error("[Bot] runInTab error:", e.message);
    return null;
  }
}

/* ───────── Functions that run INSIDE the LinkedIn tab ───────── */
// These are serialized and sent to the tab. They cannot reference outer scope.

function TAB_getTotalJobs() {
  const el = document.querySelector("small");
  if (!el) return 0;
  const match = el.textContent.replace(/,/g, "").match(/(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

function TAB_getJobIds() {
  const cards = document.querySelectorAll("li[data-occludable-job-id]");
  const ids = [];
  for (const card of cards) {
    const rawId = card.getAttribute("data-occludable-job-id");
    if (!rawId) continue;
    const jobId = rawId.split(":").pop();
    // Skip already applied
    if (card.textContent.includes("Applied")) continue;
    ids.push(jobId);
  }
  return ids;
}

function TAB_diagnosePage() {
  // CRITICAL: Find every element containing "Easy Apply" text and trace its DOM path
  const easyApplyElements = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (walker.currentNode.textContent.includes("Easy Apply")) {
      let el = walker.currentNode.parentElement;
      const chain = [];
      for (let i = 0; i < 5 && el; i++) {
        chain.push({
          tag: el.tagName.toLowerCase(),
          classes: el.className?.toString().substring(0, 100) || "",
          id: el.id || "",
          role: el.getAttribute("role") || "",
          ariaLabel: el.getAttribute("aria-label") || "",
          visible: el.offsetParent !== null,
        });
        el = el.parentElement;
      }
      easyApplyElements.push(chain);
    }
  }

  // Also find ALL clickable elements near "Easy Apply" text
  const allClickable = [...document.querySelectorAll("button, a, [role='button'], [tabindex='0']")]
    .filter(el => el.textContent.includes("Apply") && el.offsetParent !== null)
    .map(el => ({
      tag: el.tagName.toLowerCase(),
      text: el.textContent.trim().substring(0, 60),
      classes: el.className?.toString().substring(0, 100) || "",
      ariaLabel: el.getAttribute("aria-label") || "",
      href: el.getAttribute("href")?.substring(0, 60) || "",
    }));

  return {
    url: window.location.href,
    bodyLength: document.body.innerHTML.length,
    hasEasyApply: document.body.textContent.includes("Easy Apply"),
    easyApplyDomPaths: easyApplyElements.slice(0, 5),
    clickableApplyElements: allClickable.slice(0, 10),
    totalButtons: document.querySelectorAll("button").length,
  };
}

// ── Read the LinkedIn job page and find the Easy Apply button ──
// Returns: { status: "found"|"already_applied"|"cannot_apply", title, company, location, description, applyUrl }
function TAB_readLinkedInJob() {
  function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async function waitForContent(timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const btns = document.querySelectorAll("button, a, [role='button']");
      for (const b of btns) {
        if (b.textContent.toLowerCase().includes("easy apply") && b.offsetParent !== null) return true;
      }
      if (document.body.textContent.includes("Easy Apply")) return true;
      const jd = document.querySelector("[class*='job-details'], [class*='jobs-unified-top-card']");
      if (jd && jd.textContent.trim().length > 50) return true;
      await sleepMs(800);
    }
    return false;
  }

  function getProps() {
    let title = "", company = "", location = "";

    // Title: use specific job-title selectors FIRST, h1 as last resort
    const titleSels = [
      "[class*='job-title']",
      "[class*='top-card'] h1",
      "[class*='topcard'] h1",
      "h1[class*='title']",
      ".jobs-unified-top-card h1",
    ];
    for (const sel of titleSels) {
      try { const el = document.querySelector(sel); if (el?.textContent.trim().length > 3) { title = el.textContent.trim(); break; } } catch {}
    }
    // Fallback: use <title> tag which usually has "Job Title | Company | LinkedIn"
    if (!title) {
      try {
        const pageTitle = document.title || "";
        if (pageTitle.includes("|")) {
          title = pageTitle.split("|")[0].trim();
          // Remove "hiring" prefix if present
          title = title.replace(/^.*hiring\s*/i, "").trim();
        }
      } catch {}
    }
    // Last fallback: first h1 that's NOT in the nav
    if (!title) {
      try {
        const h1s = document.querySelectorAll("h1");
        for (const h of h1s) {
          const txt = h.textContent.trim();
          // Skip nav-related h1s
          if (txt.includes("notification") || txt.length < 4 || txt.length > 200) continue;
          const inNav = h.closest("nav, header, [class*='global-nav']");
          if (!inNav) { title = txt; break; }
        }
      } catch {}
    }

    for (const sel of ["a[href*='/company/']", "[class*='company-name'] a"]) {
      try { const el = document.querySelector(sel); if (el?.textContent.trim().length > 0) { company = el.textContent.trim(); break; } } catch {}
    }
    for (const sel of ["[class*='bullet']", "[class*='location']"]) {
      try { const el = document.querySelector(sel); if (el?.textContent.trim().length > 2) { location = el.textContent.trim(); break; } } catch {}
    }
    let description = "";
    for (const sel of [".jobs-description__content", "#job-details", "[class*='description']"]) {
      try { const el = document.querySelector(sel); if (el?.textContent.trim().length > 20) { description = el.textContent.trim(); break; } } catch {}
    }
    return { title, company, location, description };
  }

  function findEasyApply() {
    // <a> with aria-label (current LinkedIn)
    let el = document.querySelector("a[aria-label*='Easy Apply']");
    if (el?.offsetParent !== null) return el;
    el = document.querySelector("button[aria-label*='Easy Apply']");
    if (el?.offsetParent !== null) return el;
    el = document.querySelector("[aria-label*='Easy Apply']");
    if (el?.offsetParent !== null) return el;
    // Scan all clickable
    for (const c of document.querySelectorAll("button, a, [role='button']")) {
      if (c.textContent.trim().toLowerCase().includes("easy apply") && c.offsetParent !== null) return c;
    }
    return null;
  }

  return (async () => {
    await waitForContent(20000);
    await sleepMs(2000);
    const props = getProps();
    const easyBtn = findEasyApply();
    if (!easyBtn) {
      return { ...props, status: document.body.textContent.includes("Applied") ? "already_applied" : "cannot_apply" };
    }
    return { ...props, status: "found", applyUrl: easyBtn.href || "" };
  })();
}

/* ───────── Core bot loop ───────── */

/** Waits while paused. False once the bot has been stopped. */
async function keepGoing() {
  while (botState.paused && botState.running) await sleep(1000);
  return botState.running;
}

/** Runs task with fresh counters, keeping the service worker awake until it is finished. */
async function runBot(task) {
  if (botState.running) return;
  botState.running = true;
  while (botState.busy) await sleep(300); // a run that was just stopped is still finishing its step
  botState.busy = true;
  const { appliedJobs = {} } = await chrome.storage.local.get("appliedJobs");
  const settings = await loadSettings();
  Object.assign(botState, {
    running: true, paused: false, dryRun: settings.dryRun || false,
    maxApplicationsPerRun: settings.maxApplicationsPerRun || 0,
    startTime: Date.now(), countJobs: 0, countApplied: 0, countBlacklisted: 0, countAlreadyApplied: 0,
    countCannotApply: 0, countSkipped: 0, countNeedsYou: 0, countDryRun: 0,
    humanWaitSeconds: settings.humanWaitSeconds ?? 180, results: [], urls: [], unattendedHosts: new Set(), done: appliedJobs,
  });
  // Chrome shuts down a service worker after 30 idle seconds, which waiting for a page or for the user can take
  const keepAwake = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  broadcastStatus();
  try {
    await task(settings);
  } catch (e) {
    console.error("[Bot] Stopped by:", e);
    logResult("ERROR", e.status === 401 ? "Anthropic rejected the API key. Check it in the Resume tab." : "Stopped: " + e.message);
  }
  clearInterval(keepAwake);
  botState.running = botState.busy = false;
  setActivity("");
  await saveResults();
  broadcastStatus();
}

async function startBot() {
  await runBot(async (settings) => {
    const search = await buildSearch(settings);
    if (!search.titles.length) throw new Error("add keywords, or turn on AI and add your resume");
    if (!settings.location.length) throw new Error("add at least one location");
    settings = { ...settings, keywords: search.titles, experienceLevels: search.levels };

    const tab = await chrome.tabs.create({ url: "about:blank" });
    botState.tabId = tab.id;
    const linkedIn = settings.sources.includes("LinkedIn");
    const ratings = aiEnabled(settings) ? settings.maxRated || 200 : Infinity;
    // Leave LinkedIn, which is rated as it goes, its share
    const others = linkedIn && ratings !== Infinity ? Math.ceil(ratings / 2) : ratings;
    if (settings.sources.some((s) => s !== "LinkedIn")) await applyToFoundJobs(search, settings, others);
    if (linkedIn && botState.running && !capReached()) {
      botState.urls = generateSearchUrls(settings);
      await processLinkedIn(settings, ratings === Infinity ? ratings : ratings - others);
    }
  });
}

/** Apply to the page the user is looking at, without rating it first. */
async function applyToCurrentPage(tabId) {
  await runBot(async (settings) => {
    botState.tabId = tabId;
    const info = await callPage("describeJob");
    if (!info) throw new Error("this page can't be read. Open a job page first");
    const { url } = await chrome.tabs.get(tabId);
    const job = { id: "page_" + url.split("#")[0], title: info.title || info.pageTitle, company: info.company, url, description: info.text };
    recordOutcome(job, await applyOnPage(job, settings, botState.dryRun));
  });
}

/** {titles, skills, levels}: the user's own settings, with gaps filled in from the resume. */
async function buildSearch(settings) {
  let plan = { titles: [], skills: [], level: null };
  if (aiEnabled(settings)) {
    if (!settings.resumeText) throw new Error("add your resume in the Resume tab, so Claude can match jobs to it");
    setActivity("Reading resume");
    plan = await getSearchPlan(settings);
  }
  const search = {
    titles: settings.keywords?.length ? settings.keywords : plan.titles,
    levels: settings.experienceLevels?.length ? settings.experienceLevels : LEVEL_CHECKBOXES[plan.level] || [],
    skills: plan.skills,
  };
  logResult("INFO", `Searching for: ${search.titles.join(", ")}${search.levels.length ? ` (${search.levels.join(", ")})` : ""}`);
  return search;
}

const labelOf = (job) => `${job.title || "(no title)"} @ ${job.company || "(no company)"}`;
const minScore = (settings) => settings.minFitScore ?? 60;
const fitNote = (r) => `${r.score}% chance: ${r.missing || r.reason}`;

function capReached() {
  // Unconfirmed ones were submitted, and a dry run should stop at the same point as a real one
  const count = botState.results.filter((r) => ["APPLIED", "UNCONFIRMED", "DRY_RUN"].includes(r.type)).length;
  return botState.maxApplicationsPerRun > 0 && count >= botState.maxApplicationsPerRun;
}

/** Log and count how a job went, and remember it if it shouldn't be tried again. */
function recordOutcome(job, { status, detail }, rating = null) {
  const [type, counter] = {
    applied: ["APPLIED", "countApplied"], dry_run: ["DRY_RUN", "countDryRun"],
    already_applied: ["ALREADY_APPLIED", "countAlreadyApplied"], unconfirmed: ["UNCONFIRMED", "countNeedsYou"],
    needs_human: ["NEEDS_YOU", "countNeedsYou"], failed: ["CANNOT_APPLY", "countCannotApply"],
  }[status] || ["SKIPPED", "countSkipped"];
  if (status === "stopped") return;
  botState.countJobs++;
  botState[counter]++;
  logResult(type, [labelOf(job), rating && `${rating.score}% chance`, detail].filter(Boolean).join(" - "), job.url);
  if (["applied", "already_applied", "unconfirmed"].includes(status)) {
    botState.done[job.id] = { status, title: job.title, company: job.company, url: job.url, date: new Date().toISOString() };
    chrome.storage.local.set({ appliedJobs: botState.done });
  }
  broadcastStatus();
  saveResults();
}

function skipJob(job, type, reason) {
  botState.countJobs++;
  botState[type === "BLACKLISTED" ? "countBlacklisted" : "countSkipped"]++;
  logResult(type, `${labelOf(job)} - ${reason}`, job.url);
  broadcastStatus();
}

/** Everywhere but LinkedIn: collect the listings, rate them, then apply best chance first. */
async function applyToFoundJobs(search, settings, limit) {
  let jobs = await findJobs(search, settings, limit);
  let ratings = {};
  if (aiEnabled(settings) && jobs.length) {
    setActivity(`Rating ${jobs.length} jobs`);
    ratings = await rateJobs(jobs, settings);
    const likely = (j) => ratings[j.id]?.score >= minScore(settings);
    jobs.filter((j) => !likely(j)).forEach((j) => skipJob(j, "LOW_MATCH", ratings[j.id] ? fitNote(ratings[j.id]) : "not rated"));
    jobs = jobs.filter(likely).sort((a, b) => ratings[b.id].score - ratings[a.id].score || b.score - a.score);
  }
  logResult("INFO", `${jobs.length} jobs worth applying to`);
  setActivity("");
  for (const job of jobs) {
    if (!(await keepGoing())) return;
    if (capReached()) { logResult("CAP", "Reached limit: " + botState.maxApplicationsPerRun); return; }
    await navigateTab(job.url);
    recordOutcome(job, await applyOnPage(job, settings, botState.dryRun), ratings[job.id]);
  }
}

async function processLinkedIn(settings, ratingsLeft) {
  for (const searchUrl of botState.urls) {
    if (!(await keepGoing())) return;
    await navigateTab(searchUrl);
    let page = await scanPage();
    if (page?.main.login) {
      if (!(await waitForHuman("LinkedIn login", (p) => p.main.login, 300))) return;
      await navigateTab(searchUrl);
    }

    const totalJobs = await runInTab(TAB_getTotalJobs);
    if (!totalJobs) {
      logResult("SKIP", "No jobs found for: " + searchUrl.substring(0, 80));
      continue;
    }

    const totalPages = Math.min(Math.ceil(totalJobs / JOBS_PER_PAGE), 40);
    for (let pageNumber = 0; pageNumber < totalPages; pageNumber++) {
      if (!(await keepGoing())) return;
      if (pageNumber > 0) await navigateTab(searchUrl + "&start=" + pageNumber * JOBS_PER_PAGE);
      const jobIds = (await runInTab(TAB_getJobIds)) || [];

      for (const jobId of jobIds) {
        if (!(await keepGoing())) return;
        if (capReached()) { logResult("CAP", "Reached limit: " + botState.maxApplicationsPerRun); return; }
        if (seenOnLinkedIn(jobId)) continue;

        const url = "https://www.linkedin.com/jobs/view/" + jobId;
        await navigateTab(url);
        const read = await runInTab(TAB_readLinkedInJob);
        const job = { ...read, id: "linkedin_" + jobId, url };
        if (!read) { recordOutcome(job, { status: "failed", detail: "No response from tab" }); continue; }
        const blocked = filterReason(job, settings);
        if (blocked) { skipJob(job, "BLACKLISTED", blocked); continue; }
        if (read.status === "already_applied") { recordOutcome(job, { status: "already_applied" }); continue; }
        if (read.status !== "found") { recordOutcome(job, { status: "failed", detail: "No Easy Apply button found" }); continue; }
        if (!rightLevel(job.title, settings.experienceLevels)) { skipJob(job, "LOW_MATCH", "wrong seniority"); continue; }

        let rating = null;
        if (aiEnabled(settings)) {
          if (ratingsLeft-- <= 0) { logResult("CAP", "Rated the most jobs allowed per run. Raise it in the Search tab."); return; }
          rating = (await rateJobs([job], settings))[job.id];
          if (!rating || rating.score < minScore(settings)) {
            skipJob(job, "LOW_MATCH", rating ? fitNote(rating) : "not rated");
            continue;
          }
        }

        // LinkedIn's own script intercepts clicks on the Easy Apply link, so open its address directly
        const opened = /^https?:/.test(read.applyUrl);
        if (opened) await navigateTab(read.applyUrl);
        recordOutcome(job, await applyOnPage({ ...job, url: opened ? read.applyUrl : url }, settings, botState.dryRun, { formExpected: opened }), rating);
      }
    }
  }
}

/** The same job turns up in several searches. True if it was handled in this run or an earlier one. */
function seenOnLinkedIn(jobId) {
  return !!botState.done["linkedin_" + jobId] || botState.results.some((r) => r.url.endsWith("/jobs/view/" + jobId));
}

function stopBot() { botState.running = false; broadcastStatus(); }
function pauseBot() { botState.paused = !botState.paused; broadcastStatus(); }

chrome.tabs.onRemoved.addListener((tabId) => {
  if (botState.running && tabId === botState.tabId) {
    logResult("ERROR", "The bot's tab was closed, so it stopped.");
    stopBot();
  }
});

/** What the bot is doing right now, for the popup's badge and the toolbar icon. */
function setActivity(activity, needsYou = false) {
  Object.assign(botState, { activity, needsYou });
  chrome.action.setBadgeText({ text: needsYou ? "!" : botState.running ? "ON" : "" });
  chrome.action.setBadgeBackgroundColor({ color: needsYou ? "#d97706" : "#16a34a" });
  broadcastStatus();
}

/* ───────── Logging ───────── */
function logResult(type, message, url = "") {
  botState.results.push({ timestamp: new Date().toISOString(), type, message, url });
}

/* ───────── Message handling ───────── */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.action) {
    case "START_BOT":
      startBot().catch((e) => console.error("[Bot] startBot error:", e));
      sendResponse({ ok: true });
      break;
    case "APPLY_PAGE":
      applyToCurrentPage(msg.tabId).catch((e) => console.error("[Bot] applyToCurrentPage error:", e));
      sendResponse({ ok: true });
      break;
    case "SUGGEST_SEARCH":
      loadSettings().then(async (settings) => {
        const plan = await getSearchPlan(settings);
        sendResponse({ titles: plan.titles, levels: LEVEL_CHECKBOXES[plan.level] });
      }).catch((e) => sendResponse({ error: e.message }));
      break;
    case "STOP_BOT": stopBot(); sendResponse({ ok: true }); break;
    case "PAUSE_BOT": pauseBot(); sendResponse({ ok: true, paused: botState.paused }); break;
    case "GET_STATUS": sendResponse(getStatus()); break;
    case "EXPORT_RESULTS":
      sendResponse({
        results: botState.results,
        stats: {
          countJobs: botState.countJobs, countApplied: botState.countApplied,
          countBlacklisted: botState.countBlacklisted, countAlreadyApplied: botState.countAlreadyApplied,
          countCannotApply: botState.countCannotApply, countSkipped: botState.countSkipped,
          countNeedsYou: botState.countNeedsYou,
          durationMs: botState.startTime ? Date.now() - botState.startTime : 0,
        },
      });
      break;
    default: sendResponse({ error: "Unknown action" });
  }
  return true;
});

function getStatus() {
  return {
    running: botState.running, paused: botState.paused, dryRun: botState.dryRun,
    countJobs: botState.countJobs, countApplied: botState.countApplied,
    countBlacklisted: botState.countBlacklisted, countAlreadyApplied: botState.countAlreadyApplied,
    countCannotApply: botState.countCannotApply, countSkipped: botState.countSkipped,
    countNeedsYou: botState.countNeedsYou, activity: botState.activity, needsYou: botState.needsYou,
    durationMs: botState.startTime ? Date.now() - botState.startTime : 0,
  };
}

function broadcastStatus() {
  chrome.runtime.sendMessage({ action: "STATUS_UPDATE", ...getStatus() }).catch(() => {});
}
