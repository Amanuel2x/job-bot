/**
 * End-to-end tests of the Chrome extension: the real extension in a real browser, with every host
 * name pointed at a local server that plays the job sites and the Claude API. Nothing leaves the machine.
 * Run: node --test tests/extension.test.js   (needs playwright and openssl)
 */
const { chromium } = require("playwright");
const { test, after } = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs"), https = require("node:https"), os = require("node:os"), path = require("node:path");

const EXTENSION = path.join(__dirname, "../EasyApplyJobsBot/extension");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "jobbot-test-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=test",
  "-keyout", `${TMP}/key.pem`, "-out", `${TMP}/cert.pem`], { stdio: "ignore" });

const RESUME = "Test Person. Barista at Blue Cup, 2023-2024. Skills: Espresso, latte art, POS systems.";
const PLAN = { titles: ["Barista", "Cafe Lead"], skills: ["Espresso", "POS systems"], level: "entry" };
const FIT = [["Nurse", 5], ["Lead", 70], ["Manager", 40], ["", 90]];
const REPLIES = [["authorized", "Yes"], ["gender", "Male"], ["why", "I pulled shots at Blue Cup."], ["shift", "Morning"], ["years", "1 year"], ["certify", "Yes"], ["cover", "Letter"]];
const pick = (table, text) => table.find(([k]) => text.toLowerCase().includes(k.toLowerCase()))?.[1];

const SEND = `async function send(o){ await fetch('/submit',{method:'POST',body:JSON.stringify(o)}); }`;
const PAGES = {
  // A button that opens the form in a new window; a multi-step form with a custom dropdown and files
  "jobs.test/barista": `<h1>Barista</h1><form><p>Get job alerts</p><input type=email required><button>Subscribe</button></form>
    <button onclick="window.open('/form')">Apply now</button>`,
  "jobs.test/form": `<div id=s1><label for=fn>First name*</label><input id=fn required><label for=ln>Last name*</label><input id=ln required>
      <label for=em>Email*</label><input id=em type=email required><label for=rn>Reference name</label><input id=rn>
      <div>Resume/CV <input type=file id=cv></div><div>Cover letter <input type=file id=cl></div><div>Transcript <input type=file id=tr></div>
      <button onclick="s1.style.display='none'; s2.style.display='block'">Next</button></div>
    <div id=s2 style="display:none"><label for=w>Why us?*</label><textarea id=w required></textarea>
      <label for=g>Gender</label><select id=g><option value="">Select...</option><option>Female</option><option>Male</option></select>
      <label for=y>Years of experience*</label><input id=y type=number required>
      <label id=sl>Preferred shift*</label><button aria-labelledby=sl aria-required=true aria-haspopup=listbox aria-expanded=false id=sc
        onmousedown="lb.style.display=lb.style.display=='none'?'block':'none'; this.ariaExpanded=lb.style.display=='block'">Select One</button>
      <ul id=lb role=listbox style="display:none"><li role=option onclick="p(this)">Evening</li><li role=option onclick="p(this)">Morning</li></ul>
      <label><input type=checkbox id=c required>I certify this is true *</label><label><input type=checkbox id=n>Send me the newsletter</label>
      <button onclick="go()">Submit</button></div>
    <script>${SEND} function p(o){ sc.innerText=o.innerText; lb.style.display='none'; sc.ariaExpanded=false }
      async function go(){ const f=e=>e.files[0]; await send({fn:fn.value,ln:ln.value,em:em.value,rn:rn.value,cv:f(cv)?.name,cvText:await f(cv)?.text(),
        cl:f(cl)?.name,clHead:(await f(cl)?.text())?.slice(0,5),tr:f(tr)?.name,w:w.value,g:g.value,y:y.value,sc:sc.innerText,c:c.checked,n:n.checked});
        document.body.innerHTML='Thank you for applying' }</script>`,
  // The form is in an iframe from another site
  "boards.test/lead": `<h1>Cafe Lead</h1><iframe src="https://embed.test/frame" width=800 height=600></iframe>`,
  "embed.test/frame": `<label for=e>Email*</label><input id=e required><label for=p>Phone*</label><input id=p type=tel required>
    <button onclick="send({e:e.value,p:p.value}).then(()=>document.body.innerHTML='Application received. Your application was submitted')">Submit application</button><script>${SEND}</script>`,
  "app.joinhandshake.com/job-search": `<a href='/jobs/11?ref=x'>A</a><a href='/employers/9'>E</a>`,
  "app.joinhandshake.com/jobs/11": `<main><a href='/employers/9'>Campus Cafe</a><h1>Student Barista</h1><p>Onsite, based in Oakland, CA</p>
      <button onclick="d.style.display='block'">Apply</button></main>
    <div id=d role=dialog style="display:none"><h2>Apply</h2><label>Resume <input type=file id=r required></label>
      <fieldset><legend>Are you authorized to work in the US? *</legend><label><input type=radio name=a value=n required>No</label><label><input type=radio name=a value=y>Yes</label></fieldset>
      <button onclick="send({file:r.files[0].name,auth:document.querySelector(':checked').value}).then(()=>d.innerHTML='<p>Your application was submitted</p><button>Done</button>')">Submit Application</button></div><script>${SEND}</script>`,
  "www.linkedin.com/jobs/search/": `<small>3 results</small><ul><li data-occludable-job-id="101">Barista</li><li data-occludable-job-id="102">Manager</li><li data-occludable-job-id="103">Blocked</li></ul>`,
  "www.linkedin.com/jobs/view/101": `<h1 class="job-title">Barista</h1><a href="/company/x">Bean Co</a><div id=job-details>Make great espresso drinks every day</div><a aria-label="Easy Apply to Barista" href="/jobs/view/101/apply/">Easy Apply</a>`,
  "www.linkedin.com/jobs/view/102": `<h1 class="job-title">Store Manager</h1><a href="/company/y">Shop Co</a><div id=job-details>Ten years of management needed</div><a aria-label="Easy Apply" href="/jobs/view/102/apply/">Easy Apply</a>`,
  "www.linkedin.com/jobs/view/103": `<h1 class="job-title">Barista</h1><a href="/company/z">EvilCorp</a><div id=job-details>Make great espresso drinks every day</div><a aria-label="Easy Apply" href="/jobs/view/103/apply/">Easy Apply</a>`,
  // LinkedIn's dialog: rendered late, in a shadow root, with saved resumes and follow ticked
  "www.linkedin.com/jobs/view/101/apply/": `<h1>Barista</h1><a href="#">Easy Apply</a><div id=host></div><script>${SEND}
    setTimeout(()=>{ const r=host.attachShadow({mode:'open'}); const $=s=>r.querySelector(s); let cv='old';
      const steps=[()=>\`<label for=ph>Mobile phone number*</label><input id=ph required><div class="ui-attachment--pdf" aria-label="Select this resume">first.pdf</div><input type=file id=up><button aria-label="Continue to next step">Next</button>\`,
        ()=>\`<label for=q>Years of latte art*</label><input id=q required><button aria-label="Review your application">Review</button>\`,
        ()=>\`<input type=checkbox id=follow-company-checkbox checked><label for=follow-company-checkbox>Follow Bean Co</label><button aria-label="Submit application">Submit application</button>\`];
      const v={}; let i=0; const draw=()=>{ r.innerHTML='<div role=dialog>'+steps[i]()+'</div>'; $('[aria-label="Select this resume"]')?.addEventListener('click',()=>v.cv='first');
        $('button').onclick=()=>{ if($('#ph'))v.ph=$('#ph').value; if($('#up'))v.up=$('#up').files.length; if($('#q'))v.q=$('#q').value; if($('#follow-company-checkbox'))v.follow=$('#follow-company-checkbox').checked;
          if(i<2){i++;draw()} else send(v).then(()=>r.innerHTML='<div role=dialog>Your application was sent to Bean Co<button>Done</button></div>') } }; draw() },1500)</script>`,
  "jobs.test/unknown": `<h1>Guard</h1><label for=e>Email*</label><input id=e required><label for=q>Clearance number*</label><input id=q required><button onclick="fetch('/submit',{method:'POST',body:'{}'})">Submit</button>`,
};
// Signing in removes the password box; solving a captcha gives its response field a token
PAGES["jobs.test/login"] = `<div id=l><label>Password <input type=password></label></div>`;
PAGES["jobs.test/captcha"] = `<h1>Guard</h1><label for=e>Email*</label><input id=e required><textarea name=g-recaptcha-response id=t style="display:none"></textarea>
  <iframe src="https://www.google.com/recaptcha/api2/anchor" width=300 height=80></iframe>
  <button onclick="fetch('/submit',{method:'POST',body:'{}'}).then(()=>document.body.innerHTML='Application submitted')">Submit</button>`;
const MUSE = [["1", "Barista", "https://jobs.test/barista"], ["2", "Registered Nurse Barista", "https://jobs.test/nurse"], ["3", "Senior Barista", "https://jobs.test/senior"]]
  .map(([id, name, url]) => ({ id, name, company: { name: "Muse Co" }, contents: "&lt;b&gt;Espresso&lt;/b&gt;", locations: [{ name: "Oakland, CA" }], refs: { landing_page: url } }));
const GREENHOUSE = [["7", "Cafe Lead", "Oakland, CA", "https://boards.test/lead"], ["8", "Barista", "Miami, FL", "https://boards.test/miami"]]
  .map(([id, title, name, absolute_url]) => ({ id, title, location: { name }, absolute_url, content: "Espresso" }));

async function start(settings = {}) {
  const log = { ai: [], submitted: [], visited: [], aiStatus: 200 };
  const server = https.createServer({ key: fs.readFileSync(`${TMP}/key.pem`), cert: fs.readFileSync(`${TMP}/cert.pem`) }, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const at = req.headers.host + req.url.split("?")[0];
    const json = (data, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (at === "api.anthropic.com/v1/messages") {
      const request = JSON.parse(body), user = request.messages[0].content;
      log.ai.push(request);
      if (log.aiStatus !== 200) return json({ error: { message: "bad key" } }, log.aiStatus);
      const props = request.output_config?.format.schema.properties || {};
      const lines = (prefix) => user.split("\n").filter((l) => l.startsWith(prefix)).map((l) => JSON.parse(l));
      const reply = props.titles ? PLAN
        : props.ratings ? { ratings: lines('{"job"').map((j) => ({ job: j.job, score: pick(FIT, j.title), reason: "good", missing: "" })) }
        : props.answers ? { answers: lines('{"field"').map((f) => ({ field: f.field, answer: pick(REPLIES, f.label) || "" })) } : "Dear team (hello),\n\nI made coffee.";
      return json({ stop_reason: "end_turn", content: [{ type: "text", text: typeof reply === "string" ? reply : JSON.stringify(reply) }] });
    }
    if (req.url === "/submit") { log.submitted.push([req.headers.host, JSON.parse(body)]); return res.end("ok"); }
    if (at === "www.themuse.com/api/public/jobs") return json({ results: req.url.includes("page=0") ? MUSE : [] });
    if (at === "boards-api.greenhouse.io/v1/boards/stripe/jobs") return json({ jobs: GREENHOUSE });
    if (PAGES[at]) { log.visited.push(at); res.setHeader("Content-Type", "text/html"); return res.end("<!doctype html><title>t</title>" + PAGES[at]); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const context = await chromium.launchPersistentContext(fs.mkdtempSync(`${TMP}/profile-`), {
    channel: "chromium", ignoreHTTPSErrors: true, viewport: { width: 1200, height: 900 },
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`, "--no-proxy-server", "--ignore-certificate-errors",
      `--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const file = (name, text) => ({ name, type: "application/pdf", data: Buffer.from(text).toString("base64") });
  const defaults = {
    useAi: true, openaiApiKey: "test-key", fullName: "Test Person", email: "t@example.com", phoneNumber: "555-0100", homeCity: "Oakland, CA",
    aiResumeContext: "Name: Test Person\nGender: Male\nRace: Private Value", location: ["Oakland, CA"], preferredCv: 1,
    sources: ["LinkedIn", "Handshake", "Muse", "Companies"], blacklistCompanies: ["EvilCorp"], additionalQuestions: { "latte art": "3" }, humanWaitSeconds: 2,
  };
  await worker.evaluate(async ([sync, local]) => {
    self.randomDelayMs = () => 200; // the human-like pauses between pages
    await chrome.storage.sync.set(sync);
    await chrome.storage.local.set(local);
  }, [{ ...defaults, ...settings }, { resumeText: RESUME, resumeFile: file("resume.pdf", "RESUME BYTES"), transcriptFile: file("grades.pdf", "G") }]);
  const run = async (call = "startBot()") => {
    await worker.evaluate(call);
    return worker.evaluate(() => botState.results.map((r) => ({ type: r.type, message: r.message })));
  };
  const close = async () => { await context.close(); server.closeAllConnections(); server.close(); };
  return { log, worker, context, run, close, of: (results, type) => results.filter((r) => r.type === type).map((r) => r.message) };
}

const opts = { concurrency: 4, timeout: 170000 };
test("extension", opts, async (t) => {
  const run = (name, settings, fn) => t.test(name, opts, async () => {
    const bot = await start(settings);
    try { await fn(bot); } finally { await bot.close(); }
  });

  await Promise.all([
    run("finds, rates and applies on every site, once", {}, async ({ log, run, of }) => {
      const results = await run();
      assert.deepEqual(of(results, "APPLIED").sort(), [
        "Barista @ Bean Co - 90% chance", "Barista @ Muse Co - 90% chance", "Cafe Lead @ stripe - 70% chance", "Student Barista @ Campus Cafe - 90% chance",
      ], JSON.stringify(results, null, 1));
      assert.deepEqual(of(results, "BLACKLISTED"), ["Barista @ EvilCorp - Blacklisted company"]);
      assert.equal(of(results, "LOW_MATCH").length, 2); // the nurse and the store manager
      const sent = Object.fromEntries(log.submitted);
      const { cvText, clHead, ...form } = sent["jobs.test"];
      assert.deepEqual(form, { fn: "Test", ln: "Person", em: "t@example.com", rn: "", cv: "resume.pdf", cl: "Cover_Letter.pdf", tr: "grades.pdf",
        w: "I pulled shots at Blue Cup.", g: "Male", y: "1", sc: "Morning", c: true, n: false });
      assert.equal(cvText, "RESUME BYTES");
      assert.equal(clHead, "%PDF-");
      assert.deepEqual(sent["embed.test"], { e: "t@example.com", p: "555-0100" });
      assert.deepEqual(sent["app.joinhandshake.com"], { file: "resume.pdf", auth: "y" });
      assert.deepEqual(sent["www.linkedin.com"], { ph: "555-0100", cv: "first", up: 0, q: "3", follow: false });

      for (const request of log.ai) {
        const system = request.system[0].text, props = request.output_config?.format.schema.properties || {};
        assert.ok(system.includes(RESUME));
        if (props.titles || props.ratings) assert.ok(!/Private Value|Gender/.test(system), "demographics must not influence job choice");
      }
      const rated = JSON.stringify(log.ai.filter((r) => r.output_config?.format.schema.properties.ratings).map((r) => r.messages));
      assert.ok(!/Senior Barista|Miami/.test(rated));

      const again = await run();
      assert.deepEqual(of(again, "APPLIED"), []);
      assert.equal(log.submitted.length, 4);
    }),

    run("dry run fills everything in but submits nothing", { dryRun: true }, async ({ log, run, of }) => {
      const results = await run();
      assert.equal(of(results, "DRY_RUN").length, 4, JSON.stringify(results, null, 1));
      assert.deepEqual(log.submitted, []);
    }),

    run("limits, single pages, questions it can't answer, bad key", { maxApplicationsPerRun: 1, sources: ["Muse", "Companies"] }, async ({ log, run, of, context, worker }) => {
      assert.equal(of(await run(), "APPLIED").length, 1);
      const page = await context.newPage();
      const applyHere = async (url) => {
        await page.goto(url);
        return run(`chrome.tabs.query({}).then((tabs) => applyToCurrentPage(tabs.find((t) => t.url === "${url}").id))`);
      };
      assert.equal(of(await applyHere("https://app.joinhandshake.com/jobs/11"), "APPLIED").length, 1);
      const [stuck] = of(await applyHere("https://jobs.test/unknown"), "NEEDS_YOU");
      assert.match(stuck, /unanswered: Clearance number/);
      assert.equal(log.submitted.length, 2);

      // Logins and captchas are left to the user; it carries on once they are dealt with
      assert.match(of(await applyHere("https://jobs.test/login"), "NEEDS_YOU").join(), /Login needed.*login required/);
      assert.match(of(await applyHere("https://jobs.test/captcha"), "NEEDS_YOU").join(), /Captcha needed/);
      assert.equal(log.submitted.length, 2);
      await worker.evaluate(() => chrome.storage.sync.set({ humanWaitSeconds: 20 }));
      const solved = applyHere("https://jobs.test/captcha");
      await page.waitForTimeout(6000);
      assert.equal(log.submitted.length, 2);
      await page.evaluate(() => { document.querySelector("#t").value = "token"; });
      assert.equal(of(await solved, "APPLIED").length, 1);

      log.aiStatus = 401;
      await worker.evaluate(() => chrome.storage.local.remove(["searchPlan", "fitCache"]));
      assert.match(of(await run(), "ERROR").join(), /rejected the API key/);
      assert.equal(log.submitted.length, 3);
    }),

    run("popup saves and restores every field", { sources: ["LinkedIn"] }, async ({ context, worker, log }) => {
      const id = new URL(worker.url()).host, popup = await context.newPage(), errors = [];
      popup.on("pageerror", (e) => errors.push(e.message));
      await popup.setViewportSize({ width: 420, height: 600 });
      await popup.goto(`chrome-extension://${id}/popup/popup.html`);
      const tab = (name) => popup.click(`[data-tab=${name}]`);
      await popup.setInputFiles("#resumeFile", { name: "cv.txt", mimeType: "text/plain", buffer: Buffer.from(RESUME) });
      await popup.waitForFunction(() => /cv.txt saved/.test(document.querySelector("#resumeStatus").textContent));
      await tab("search");
      await popup.click("#btnSuggest");
      await popup.waitForFunction(() => /Done/.test(document.querySelector("#suggestStatus").textContent));
      assert.equal(await popup.inputValue("#keywords"), "Barista, Cafe Lead");
      await popup.fill("#location", "Oakland, CA; Reno, NV");
      await popup.fill("#minFitScore", "0");
      await tab("advanced");
      await popup.fill("#adzunaKey", "k");
      await popup.click("#btnSave");
      await popup.waitForTimeout(300);
      const saved = await worker.evaluate(() => chrome.storage.sync.get(null));
      assert.deepEqual(saved.location, ["Oakland, CA", "Reno, NV"]);
      assert.deepEqual(saved.experienceLevels, ["Entry level", "Associate"]);
      assert.deepEqual([saved.minFitScore, saved.adzunaKey, saved.fullName], [0, "k", "Test Person"]);
      const { resumeFile } = await worker.evaluate(() => chrome.storage.local.get("resumeFile"));
      assert.equal(Buffer.from(resumeFile.data, "base64").toString(), RESUME);
      await worker.evaluate(() => chrome.storage.local.set({ botResults: [{ timestamp: Date.now(), type: "APPLIED", message: "<img src=x>", url: "" }] }));
      await popup.reload();
      assert.deepEqual([await popup.inputValue("#location"), await popup.inputValue("#minFitScore")], ["Oakland, CA; Reno, NV", "0"]);
      assert.equal(await popup.locator("#resultsLog img").count(), 0);
      if (process.env.SCREENSHOTS) {
        for (const name of ["resume", "search", "filters", "form", "advanced", "results"]) {
          await tab(name);
          await popup.screenshot({ path: `${process.env.SCREENSHOTS}/${name}.png` });
        }
      }
      assert.deepEqual(errors, []);
      assert.equal(log.submitted.length, 0);
    }),
  ]);
});
