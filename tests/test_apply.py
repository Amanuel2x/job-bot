"""
End-to-end tests against local copies of typical application pages, with a stand-in for the
Claude API. No real site or API is contacted.
"""

import json
import os
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import auto_applier
import handshake
import resume_ai
import universal_applier as ua

RESUME = "Test Person. Built the Zephyr Scheduler in Rust at Acme Labs, 2024. Skills: Rust, Go, SQL."
PROFILE = {
    "first_name": "Test", "last_name": "Person", "full_name": "Test Person", "email": "t@example.com",
    "phone": "555-0100", "linkedin": "https://linkedin.com/in/t", "github": "https://github.com/t",
}
REPLIES = {  # label fragment -> answer from the fake model
    "gender": "Male", "authorized": "Yes", "why": "I built the Zephyr Scheduler.", "certify": "Yes",
    "newsletter": "No", "languages": "Rust | Go", "years": "2", "start": "2027-01-15", "school": "State University",
}

PAGES = {
    "/job-search": "<a href='/jobs/11?ref=x'>A</a><a href='/stu/jobs/12'>B</a><a href='/employers/9'>E</a>",
    "/jobs/11": """<main><a href='/employers/9'>Acme</a><h1>Software Engineer Intern</h1>
        <p>Onsite, based in Oakland, CA</p><button onclick="d.style.display='block'">Apply</button></main>
        <div id=d role=dialog style="display:none"><h2>Apply to Acme</h2>
          <label>Resume <input type=file name=resume required></label>
          <fieldset><legend>Are you authorized to work in the US? *</legend>
            <label><input type=radio name=auth value=n required>No</label>
            <label><input type=radio name=auth value=y>Yes</label></fieldset>
          <button onclick="send()">Submit Application</button></div>
        <script>function send(){ const f=document.querySelector('[type=file]').files[0], a=document.querySelector(':checked');
          if(!f||!a) return; fetch('/submit',{method:'POST',body:JSON.stringify({file:f.name,auth:a.value})});
          d.innerHTML='<p>Your application was submitted</p><button>Done</button>'; }</script>""",
    "/jobs/12": "<main><h1>Backend Intern</h1><p>Remote</p><button>Apply</button></main>",
    "/multi": "<h1>Engineer</h1><p>Thank you for applying early!</p><a href='/multi/form' target=_blank>Apply now</a>",
    "/multi/form": "<iframe src='/multi/frame' width=900 height=900></iframe>",
    "/multi/frame": """<div id=s1><label for=fn>First name*</label><input id=fn required>
          <label for=ln>Last name*</label><input id=ln required><label for=em>Email*</label><input id=em type=email required>
          <label for=rn>Reference name</label><input id=rn>
          <div>Resume/CV <input type=file id=cv></div>
          <label for=g>Gender</label><select id=g><option value="">Select...</option><option>Female</option><option>Male</option></select>
          <button onclick="s1.remove(); s2.style.display='block'">Next</button></div>
        <div id=s2 style="display:none">
          <label for=w>Why us?*</label><textarea id=w required></textarea>
          <label for=y>Years of Go*</label><input id=y type=number required>
          <label for=sd>Start date*</label><input id=sd type=date required>
          <fieldset><legend>Languages you know</legend><label><input type=checkbox name=l value=rust>Rust</label>
            <label><input type=checkbox name=l value=go>Go</label><label><input type=checkbox name=l value=java>Java</label></fieldset>
          <label id=sl>School*</label><button aria-labelledby=sl aria-required=true aria-haspopup=listbox id=sc onclick="lb.style.display='block'">Select One</button>
          <ul id=lb role=listbox style="display:none"><li role=option onclick="pick(this)">Other College</li><li role=option onclick="pick(this)">State University</li></ul>
          <label><input type=checkbox id=c required>I certify this is true *</label>
          <label><input type=checkbox id=n>Send me the newsletter</label>
          <button onclick="send()">Submit</button></div>
        <script>const s1V={}; document.addEventListener('change',e=>{ if(e.target.id) s1V[e.target.id]=e.target.type=='checkbox'?e.target.checked:e.target.type=='file'?e.target.files[0].name:e.target.value});
          function pick(o){ sc.innerText=o.innerText; s1V.sc=o.innerText; lb.style.display='none'; }
          function send(){ s1V.l=[...document.querySelectorAll('[name=l]:checked')].map(x=>x.value);
            fetch('/submit',{method:'POST',body:JSON.stringify(s1V)}); document.body.innerHTML='Thank you for applying'; }</script>""",
    "/unknown": """<label for=e>Email*</label><input id=e required><label for=q>Security clearance number*</label><input id=q required>
        <button onclick="fetch('/submit',{method:'POST',body:'{}'})">Submit</button>""",
    "/shadow": """<x-form></x-form><script>customElements.define('x-form', class extends HTMLElement { connectedCallback(){
          const r=this.attachShadow({mode:'open'}); r.innerHTML=`<label for=e>Email*</label><input id=e required>
          <label for=p>Phone*</label><input id=p type=tel required><button>Submit application</button>`;
          r.querySelector('button').onclick=()=>{ fetch('/submit',{method:'POST',body:JSON.stringify({e:r.querySelector('#e').value,p:r.querySelector('#p').value})});
          r.innerHTML='<p>x</p>'; document.body.append('Application received'); } } })</script>""",
    "/account/login": "<label>Email<input type=email></label><label>Password<input type=password></label><button>Sign in</button>",
    "/captcha": """<label for=e>Email*</label><input id=e required><label for=f>First name</label><input id=f>
        <textarea name=g-recaptcha-response style="display:none"></textarea>
        <iframe src="/recaptcha/api2/anchor" width=300 height=80></iframe><button onclick="fetch('/submit',{method:'POST',body:'{}'})">Submit</button>""",
    "/rejects": "<label for=e>Email*</label><input id=e required><label for=f>First name</label><input id=f><button>Submit</button>",
}


class Site(BaseHTTPRequestHandler):
    submitted: list = []
    ai_requests: list = []

    def log_message(self, *a):
        pass

    def _reply(self, body, kind="text/html"):
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body.encode())))
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        self._reply("<!doctype html><title>t</title>" + PAGES.get(self.path.split("?")[0], ""))

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/submit":
            Site.submitted.append(body)
            return self._reply("ok")
        Site.ai_requests.append(body)
        answers = []
        for line in body["messages"][0]["content"].splitlines():
            if line.startswith('{"field"'):
                f = json.loads(line)
                reply = next((v for k, v in REPLIES.items() if k in f["label"].lower()), "")
                answers.append({"field": f["field"], "answer": reply})
        text = json.dumps({"answers": answers}) if "output_config" in body else "Letter text"
        self._reply(json.dumps({
            "id": "msg_1", "type": "message", "role": "assistant", "model": body["model"],
            "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }), "application/json")


@pytest.fixture(scope="session")
def site():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.fixture(autouse=True)
def setup(site, tmp_path, monkeypatch):
    resume = tmp_path / "resume.md"
    resume.write_text(RESUME)
    monkeypatch.setenv("RESUME_PATH", str(resume))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", site)
    monkeypatch.delenv("ANTHROPIC_MODEL", raising=False)
    monkeypatch.setattr(ua, "HUMAN_WAIT_SECONDS", 1)
    monkeypatch.setattr(ua, "CONFIRM_WAIT_SECONDS", 3)
    monkeypatch.setattr(handshake, "BASE_URL", site)
    monkeypatch.setattr(handshake, "QUERIES", ["intern"])
    resume_ai._client.cache_clear()
    ua._unattended_hosts.clear()
    Site.submitted.clear()
    Site.ai_requests.clear()


@pytest.fixture(scope="session")
def driver():
    from selenium import webdriver
    from selenium.webdriver.chrome.service import Service
    options = webdriver.ChromeOptions()
    for arg in ("--headless=new", "--no-sandbox", "--window-size=1280,900"):
        options.add_argument(arg)
    path = os.getenv("CHROMEDRIVER") or shutil.which("chromedriver")
    d = webdriver.Chrome(service=Service(path) if path else Service(), options=options)
    yield d
    d.quit()


JOB = {"title": "Engineer", "company": "Acme", "description": "Rust"}


def run(driver, url, dry_run=False):
    driver.get(url)
    result = ua.apply_on_page(driver, JOB, PROFILE, dry_run)
    auto_applier._close_extra_tabs(driver)
    return result


# --- resume in the system prompt -------------------------------------------

def test_resume_is_in_system_prompt_of_every_kind_of_request():
    from cover_letter import generate_cover_letter
    from linkedin_applier import _ask_claude
    assert resume_ai.answer_fields([{"type": "text", "label": "Why us?"}], JOB)
    assert _ask_claude("Gender", ["Female", "Male"]) == "Male"
    assert generate_cover_letter(JOB, api_key="test-key") == "Letter text"
    assert auto_applier._claude_answer_greenhouse(
        [{"name": "q1", "label": "Why?", "type": "textarea", "required": True, "options": []}], JOB
    ) == {"q1": REPLIES["why"]}
    assert len(Site.ai_requests) == 4
    for request in Site.ai_requests:
        assert RESUME in request["system"][0]["text"]
        assert RESUME not in request["messages"][0]["content"]


def test_reads_pdf_and_docx(tmp_path, monkeypatch):
    from reportlab.pdfgen.canvas import Canvas
    import zipfile
    pdf, docx, scan = tmp_path / "r.pdf", tmp_path / "r.docx", tmp_path / "scan.pdf"
    c = Canvas(str(pdf)); c.drawString(50, 700, RESUME); c.save()
    c = Canvas(str(scan)); c.rect(5, 5, 50, 50); c.save()
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    with zipfile.ZipFile(docx, "w") as z:
        z.writestr("word/document.xml", f'<w:document xmlns:w="{w}"><w:body><w:p><w:r><w:t>{RESUME}</w:t></w:r></w:p></w:body></w:document>')
    for path in (pdf, docx):
        monkeypatch.setenv("RESUME_PATH", str(path))
        assert "Zephyr Scheduler" in resume_ai.load_resume_text()
    monkeypatch.setenv("RESUME_PATH", str(scan))
    with pytest.raises(ValueError, match="scan"):
        resume_ai.load_resume_text()


@pytest.mark.parametrize("answer,options,expected", [
    ("Male", ["Female", "Male"], 1),
    ("No", ["None of the above", "No, I don't have a disability"], 1),
    ("yes", ["No", "Yes"], 1),
    ("Black", ["White", "Black or African American"], 1),
    ("Bachelor of Science", ["High school", "Bachelor"], 1),
    ("Purple", ["Red", "Blue"], None),
])
def test_best_option(answer, options, expected):
    assert resume_ai.best_option(answer, options) == expected


# --- applying ----------------------------------------------------------------

def test_handshake_search_then_apply(driver, site):
    jobs = handshake.fetch_handshake_jobs(driver, {"handshake_12"})
    assert [(j["id"], j["title"], j["company"], j["location"]) for j in jobs] == [
        ("handshake_11", "Software Engineer Intern", "Acme", "Oakland, CA")]
    from matcher import filter_and_rank
    assert filter_and_rank(jobs)
    assert auto_applier.apply_to_job(driver, jobs[0]) == ("applied", "")
    assert Site.submitted == [{"file": "resume.md", "auth": "y"}]


def test_multi_step_form_in_new_tab_and_iframe(driver, site):
    assert run(driver, f"{site}/multi") == ("applied", "")
    assert Site.submitted == [{
        "fn": "Test", "ln": "Person", "em": "t@example.com", "cv": "resume.md", "g": "Male",
        "w": REPLIES["why"], "y": "2", "sd": "2027-01-15", "sc": "State University", "c": True, "l": ["rust", "go"],
    }]


def test_dry_run_never_submits(driver, site):
    assert run(driver, f"{site}/multi", dry_run=True) == ("dry_run", "")
    assert run(driver, f"{site}/jobs/11", dry_run=True) == ("dry_run", "")
    assert Site.submitted == []


def test_shadow_dom_form(driver, site):
    assert run(driver, f"{site}/shadow") == ("applied", "")
    assert Site.submitted == [{"e": "t@example.com", "p": "555-0100"}]


def test_unanswerable_question_is_left_to_the_user(driver, site):
    status, detail = run(driver, f"{site}/unknown")
    assert status == "needs_human" and "Security clearance" in detail
    assert Site.submitted == []


def test_login_and_captcha_are_left_to_the_user(driver, site):
    assert run(driver, f"{site}/account/login") == ("needs_human", "login required")
    ua._unattended_hosts.clear()
    assert run(driver, f"{site}/captcha") == ("needs_human", "captcha")
    assert Site.submitted == []


def test_rejected_form_is_not_reported_as_applied(driver, site):
    assert run(driver, f"{site}/rejects")[0] == "failed"


def test_run_skips_done_jobs_and_logs_results(driver, site, tmp_path, monkeypatch):
    job = {**JOB, "title": "SWE Intern", "url": f"{site}/shadow"}
    matches = [{**job, "id": "new"}, {**job, "id": "same-url", "url": f"{site}/rejects"},
               {**job, "id": "li", "url": "https://www.linkedin.com/jobs/1"}]
    monkeypatch.setattr(auto_applier, "MATCHES_FILE", tmp_path / "m.json")
    monkeypatch.setattr(auto_applier, "APPLIED_LOG", tmp_path / "a.json")
    auto_applier.MATCHES_FILE.write_text(json.dumps(matches))
    auto_applier.APPLIED_LOG.write_text(json.dumps({"old-id": {"url": f"{site}/rejects", "status": "applied"}}))
    monkeypatch.setattr(auto_applier, "_make_driver", lambda: driver)
    monkeypatch.setattr(driver, "quit", lambda: None)
    monkeypatch.setattr(auto_applier, "_pause", lambda *a: None)
    monkeypatch.setattr(auto_applier, "_telegram", lambda *a: None)
    auto_applier.run_auto_apply(dry_run=False)
    log = json.loads(auto_applier.APPLIED_LOG.read_text())
    assert set(log) == {"old-id", "new"} and log["new"]["status"] == "applied"
