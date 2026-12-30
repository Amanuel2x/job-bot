/**
 * Fills and submits whatever application form is open in the bot's tab, on any site.
 * The JavaScript counterpart of universal_applier.py. Page access goes through content/page.js.
 * Never solves captchas or creates accounts: it waits for the user to, then carries on.
 */

const MAX_STEPS = 15;
const CONFIRM_WAIT_SECONDS = 15;
const OTHER_PERSON = /referen|emergency|referr|manager|supervisor|recruiter|parent|spouse/i;

/* ───────── Page access ───────── */

/** Call a function of content/page.js in one frame. Null if the page went away. */
async function callPage(name, args = [], frameId = 0) {
  const target = { tabId: botState.tabId, frameIds: [frameId] };
  try {
    await chrome.scripting.executeScript({ target, files: ["content/page.js"] });
    const [result] = await chrome.scripting.executeScript({
      target, args: [name, args], func: (n, a) => globalThis.__jobbot[n](...a),
    });
    return result?.result ?? null;
  } catch (e) {
    console.warn("[Bot] callPage", name, e.message);
    return null;
  }
}

/** Scan all frames. `form` is the frame to work in: the page itself, or an embedded application form. */
async function scanPage() {
  const target = { tabId: botState.tabId, allFrames: true };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await chrome.scripting.executeScript({ target, files: ["content/page.js"] });
      const results = await chrome.scripting.executeScript({ target, func: () => globalThis.__jobbot?.scan() });
      const frames = results.filter((r) => r.result).map((r) => ({ ...r.result, frameId: r.frameId }));
      const main = frames.find((f) => f.frameId === 0);
      if (main) {
        const inner = frames.filter((f) => f !== main && f.shown);
        const form = main.isForm || main.login ? main
          : inner.find((f) => f.isForm || f.login) || (main.buttons.apply ? main : inner.find((f) => f.buttons.apply)) || main;
        return { main, form, captcha: main.captcha || form.captcha, confirmations: frames.reduce((n, f) => n + f.confirmations, 0) };
      }
    } catch (e) {
      console.warn("[Bot] scanPage", e.message); // usually mid-navigation
    }
    await sleep(1000);
  }
  return null;
}

async function waitForLoad(seconds = 15) {
  for (let i = 0; i < seconds * 2; i++) {
    const tab = await chrome.tabs.get(botState.tabId).catch(() => null);
    if (!tab || tab.status === "complete") return;
    await sleep(500);
  }
}

/** Click a submit/next/apply button. Anything that would open a new tab opens in the bot's tab instead. */
async function clickButton(kind, frameId) {
  const target = { tabId: botState.tabId, frameIds: [frameId] };
  await chrome.scripting.executeScript({
    target, world: "MAIN",
    func: () => {
      delete document.documentElement.dataset.jobbotOpen;
      window.open = (url) => {
        if (url) document.documentElement.dataset.jobbotOpen = new URL(url, location.href).href;
        return window;
      };
    },
  }).catch(() => {});
  const result = await callPage("clickButton", [kind], frameId);
  if (!result) return false;
  if (result.open) { await navigateTab(result.open); return true; }
  await sleep(2500);
  const [opened] = await chrome.scripting.executeScript({ target, func: () => document.documentElement.dataset.jobbotOpen })
    .catch(() => [null]);
  if (/^https?:/.test(opened?.result || "")) await navigateTab(opened.result);
  await waitForLoad();
  return true;
}

/* ───────── Waiting for the user ───────── */

/** Bring the tab forward and wait until blocked(page) is false. */
async function waitForHuman(what, blocked, seconds) {
  const tab = await chrome.tabs.get(botState.tabId).catch(() => null);
  if (!tab) return false;
  const host = new URL(tab.url).host;
  if (botState.unattendedHosts.has(host)) return false;
  seconds ??= botState.humanWaitSeconds;
  logResult("NEEDS_YOU", `${what} needed on ${host}. Do it in the open tab. Waiting ${seconds}s.`, tab.url);
  setActivity(`${what} needed`, true);
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  const deadline = Date.now() + seconds * 1000;
  let done = false;
  while (!done && Date.now() < deadline && botState.running) {
    await sleep(1000);
    const page = await scanPage();
    done = !!page && !blocked(page);
  }
  setActivity("");
  if (!done) botState.unattendedHosts.add(host);
  return done;
}

/* ───────── Answers ───────── */

/** Contact details, answered without asking Claude. */
function contactAnswer(field, s) {
  if (!["text", "email", "tel", "url"].includes(field.type) || field.label.length > 60) return null;
  const text = `${field.label} ${field.hint || ""}`.toLowerCase().replace(/[_-]/g, " ");
  if (OTHER_PERSON.test(text)) return null;
  const names = (s.fullName || "").split(/\s+/);
  for (const [pattern, value] of [
    [/\be ?mail\b/, s.email],
    [/\b(phone|mobile|tel)\b(?!.*\b(type|ext|extension|code)\b)/, s.phoneNumber],
    [/\b(first|given|preferred) ?name\b/, names[0]],
    [/\b(last|family) ?name\b|\bsurname\b/, names.slice(1).join(" ")],
    [/\bfull ?name\b|^(your |legal )?name\b/, s.fullName],
    [/\blinked ?in\b/, s.linkedinUrl],
    [/\bgit ?hub\b|\bportfolio\b|\bwebsite\b/, s.websiteUrl],
  ]) {
    if (pattern.test(text)) return value || null;
  }
  return null;
}

/** The user's own "Additional Questions" answers. The most specific key wins. */
function savedAnswer(field, s) {
  const label = field.label.toLowerCase();
  const key = Object.keys(s.additionalQuestions || {}).sort((a, b) => b.length - a.length)
    .find((k) => (field.type === "textarea" ? label.replace(/[*:?\s]+$/, "") === k.toLowerCase() : label.includes(k.toLowerCase())));
  return key ? String(s.additionalQuestions[key]) : null;
}

/* ───────── Filling ───────── */

function fileKind(label, uploaded) {
  if (/cover.?letter/i.test(label) && !/resume|\bcv\b/i.test(label)) return "cover letter";
  if (/transcript/i.test(label)) return "transcript";
  return /r[eé]sum[eé]|\bcv\b/i.test(label) || !uploaded.has("resume") ? "resume" : null;
}

async function uploadFile(field, ctx) {
  const { job, settings, uploaded, frameId } = ctx;
  const kind = fileKind(field.label, uploaded);
  if (!kind || uploaded.has(kind)) return;
  let file = null;
  if (kind === "resume") {
    if (await callPage("useSavedResume", [settings.resumeFile?.name || "", settings.preferredCv || 1], frameId)) {
      uploaded.add(kind);
      return;
    }
    file = settings.resumeFile;
  } else if (kind === "transcript") {
    file = settings.transcriptFile;
  } else if (aiEnabled(settings)) {
    file = await coverLetterFile(job, settings).catch((e) => { logResult("ERROR", "Cover letter failed: " + e.message); return null; });
  }
  if (!file) return;
  await callPage("upload", [field.i, file], frameId);
  uploaded.add(kind);
  await sleep(2000); // many sites read the file and prefill the form
}

const scanFields = async (frameId) => (await callPage("scan", [], frameId))?.fields || [];

/** Fill what is on screen. Repeats because answers can reveal new fields. */
async function fillPage(ctx) {
  const { job, settings, tried, frameId } = ctx;
  for (let round = 0; round < 3; round++) {
    for (const file of (await scanFields(frameId)).filter((f) => f.type === "file" && f.empty)) await uploadFile(file, ctx);
    const todo = (await scanFields(frameId)).filter((f) => f.empty && f.type !== "file" && !tried.has(f.label));
    if (!todo.length) break;

    const answers = [], ask = [];
    for (const field of todo) {
      tried.add(field.label);
      const known = savedAnswer(field, settings) || contactAnswer(field, settings);
      if (known) { answers.push([field, known]); continue; }
      if (field.type === "combobox") field.options = (await callPage("comboboxOptions", [field.i], frameId)) || [];
      ask.push(field);
    }
    const replies = await answerFields(ask, job, settings);
    ask.forEach((field, i) => answers.push([field, replies[i] || ""]));

    for (const [field, answer] of answers) {
      if (answer && (await callPage("fill", [field.i, answer], frameId))) continue;
      if (field.type === "radio" && settings.defaultRadioOption) await callPage("pickRadio", [field.i, settings.defaultRadioOption], frameId);
      if (field.type === "checkbox" && !answer && settings.answerAllCheckboxes === true) await callPage("fill", [field.i, "Yes"], frameId);
    }
    await sleep(500);
  }
  return scanFields(frameId);
}

function unanswered(fields, uploaded) {
  return fields.filter((f) => f.required && f.empty)
    // sites often clear the input once the file is uploaded
    .filter((f) => f.type !== "file" || !uploaded.has(fileKind(f.label, new Set()) || "resume"))
    .map((f) => f.label.slice(0, 80));
}

/* ───────── Applying ───────── */

async function waitForConfirmation(seenBefore) {
  for (let i = 0; i < CONFIRM_WAIT_SECONDS; i++) {
    await sleep(1000);
    const page = await scanPage();
    if (page && page.confirmations > seenBefore) return true;
  }
  return false;
}

/**
 * Apply to the job open in the bot's tab. Returns {status, detail}, status being applied,
 * already_applied, dry_run, unconfirmed (submitted but the site showed no confirmation),
 * needs_human (login, captcha or a question it can't answer), failed or stopped.
 */
async function applyOnPage(job, settings, dryRun, { formExpected = false } = {}) {
  const uploaded = new Set(), tried = new Set();
  const result = (status, detail = "") => ({ status, detail });
  const captcha = (page) => page.captcha;
  let applyClicks = 0, submits = 0, lastPage = "", startUrl = "";

  for (let step = 0; step < MAX_STEPS; step++) {
    if (!(await keepGoing())) return result("stopped");
    let page = await scanPage();
    // Pages and dialogs render late. After an apply click only a form (or something in its way) will do
    const ready = (p) => p.form.isForm || p.main.login || p.captcha || (!formExpected && !applyClicks && p.form.buttons.apply);
    for (let i = 0; i < 8 && page && !ready(page); i++) { await sleep(700); page = await scanPage(); }
    if (!page) return result("failed", "the page could not be read");

    if (step === 0) {
      startUrl = page.main.url;
      if (page.main.alreadyApplied) return result("already_applied");
    }
    if (page.main.cookieBanner) { await callPage("clickButton", ["cookie"]); await sleep(700); }

    if (page.main.login) {
      if (!(await waitForHuman("Login", (p) => p.main.login))) return result("needs_human", "login required");
      const now = await scanPage();
      if (now && !applyClicks && new URL(now.main.url).pathname !== new URL(startUrl).pathname) await navigateTab(job.url);
      continue;
    }

    const { form } = page;
    if (!form.isForm) {
      if (page.captcha) {
        if (!(await waitForHuman("Captcha", captcha))) return result("needs_human", "captcha");
        continue;
      }
      if (!form.buttons.apply || applyClicks >= 4) return result("failed", "no apply button or form found");
      await clickButton("apply", form.frameId);
      applyClicks++;
      continue;
    }

    const fields = await fillPage({ job, settings, uploaded, tried, frameId: form.frameId });
    const after = await callPage("scan", [], form.frameId);
    if (!after) continue;
    // Some forms' submit button just says "Apply"
    const kind = ["submit", "next", "apply"].find((k) => after.buttons[k]);
    if (!kind) return result("failed", "no submit or next button found");
    const missing = unanswered(fields, uploaded);
    if (missing.length) return result("needs_human", "unanswered: " + missing.join("; "));

    if (kind === "next") {
      const state = JSON.stringify([after.url, fields.map((f) => f.label), [...uploaded]]);
      if (state === lastPage) return result("needs_human", "stuck on a step the site won't accept");
      lastPage = state;
      await clickButton("next", form.frameId);
      continue;
    }

    if (dryRun) return result("dry_run", `would click "${after.buttons[kind]}"`);
    await callPage("setFollowCompany", [!!settings.followCompanies], form.frameId);
    page = await scanPage();
    if (page?.captcha && !(await waitForHuman("Captcha", captcha))) return result("needs_human", "captcha");
    if (!(await keepGoing())) return result("stopped");
    const seen = page?.confirmations || 0;
    await clickButton(kind, form.frameId);
    submits++;
    if (await waitForConfirmation(seen)) return result("applied");
    page = await scanPage();
    if (page?.captcha) {
      if (!(await waitForHuman("Captcha", captcha))) return result("needs_human", "captcha");
      if (await waitForConfirmation(seen)) return result("applied");
      page = await scanPage();
    }
    if (!page?.form.isForm) return result("unconfirmed", "submitted, but the site showed no confirmation");
    if (submits >= 2) return result("failed", "the form was still open after submitting");
    tried.clear(); // it may have rejected or revealed something
  }
  return result("failed", `gave up after ${MAX_STEPS} steps`);
}
