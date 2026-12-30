"""
Platform-independent application filler.

Works from what is on the page (labels, inputs, button text) instead of per-site selectors, so
the same code handles Handshake's apply dialog, Ashby, Workable, SmartRecruiters, iCIMS, Workday
and company career pages, including multi-step forms, iframes and open shadow DOM.

It never solves captchas or creates accounts. When it meets one of those it waits for you to
handle it in the browser window, then carries on.
"""

from __future__ import annotations
import os
import re
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

from selenium.common.exceptions import WebDriverException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import Select

from resume_ai import answer_fields, best_option, resume_path

HUMAN_WAIT_SECONDS = int(os.getenv("HUMAN_WAIT_SECONDS", "180"))
CONFIRM_WAIT_SECONDS = 15
MAX_STEPS = 15

SUBMIT_RE = re.compile(r"^(submit|send|finish|complete)( (my|your|the))?( (application|and apply|& apply))?$|^submit application\b", re.I)
NEXT_RE = re.compile(r"^(next|continue|save (and|&) (continue|next)|review|proceed|review (my |your )?application|(next|continue)( to)?:? (step|review|application).*)$", re.I)
APPLY_RE = re.compile(r"^(apply manually|quick apply|easy apply|1-click apply|apply|apply (now|here|externally|online|today)|apply (for|to) (this |the )?(job|position|role).*|apply on (company|employer).*|start (my |your )?application|i'?m interested)$", re.I)
CONFIRM_RE = re.compile(
    r"application (has been |was |is |have been )?(successfully )?(submitted|received|sent)"
    r"|thank(s| you) for (applying|submitting|your application)"
    r"|you('ve| have)? (already |successfully )?applied (to|for|on)\b"
    r"|successfully (applied|submitted)"
    r"|(we've|we have) received your application", re.I)
COOKIE_RE = re.compile(r"^(reject( all)?|decline( all)?|necessary only|accept( all)?( cookies)?|i agree|got it)$", re.I)
LOGIN_URL_RE = re.compile(r"^[^?#]*(/(login|log-in|signin|sign-in|sign_in|sso|saml|authwall|auth)(?=[/?#]|$)|//(login|accounts|sso|idp)\.)", re.I)

# Someone else's details, not the applicant's
_OTHER_PERSON_RE = re.compile(r"referen|emergency|referr|manager|supervisor|recruiter|parent|spouse", re.I)

# Hosts where the user didn't show up to log in / solve a captcha during this run
_unattended_hosts: set[str] = set()


# ---------------------------------------------------------------------------
# Page scanning
# ---------------------------------------------------------------------------

_JS_LIB = r"""
const deep = (root, out=[]) => {
  for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); }
  return out;
};
const visible = el => {
  const r = el.getBoundingClientRect(), s = getComputedStyle(el);
  return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.01;
};
const clean = t => (t || '').replace(/\s+/g, ' ').trim();
const btnText = el => clean(el.innerText || el.value || el.getAttribute('aria-label'));
const isBtn = el => el.matches("button, a, [role='button'], input[type='submit'], input[type='button']");
const all = deep(document);
const dialogs = all.filter(el => el.matches("[role='dialog'], [aria-modal='true'], dialog[open]") && visible(el)
  && deep(el).some(c => c.matches('input, select, textarea')
     || (isBtn(c) && /^(submit|next|continue|review|send application)/i.test(btnText(c)))));
const scope = dialogs.length ? deep(dialogs[dialogs.length - 1]) : all;
"""

_SCAN_JS = _JS_LIB + r"""
const byId = (el, id) => el.getRootNode().getElementById ? el.getRootNode().getElementById(id) : document.getElementById(id);
const ownLabel = el => {
  if (el.labels && el.labels.length) { const t = clean(el.labels[0].innerText); if (t) return t; }
  const by = el.getAttribute('aria-labelledby');
  if (by) { const t = clean(by.split(/\s+/).map(i => byId(el, i)?.innerText || '').join(' ')); if (t) return t; }
  return clean(el.getAttribute('aria-label'));
};
const nearbyLabel = el => {
  for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
    const others = [...p.querySelectorAll('input, select, textarea')].filter(x => x !== el && x.type !== 'hidden');
    if (others.length) break;
    const l = p.querySelector('label, legend, [class*="label" i], [class*="question" i]');
    if (l && clean(l.innerText)) return clean(l.innerText);
  }
  return clean(el.getAttribute('placeholder')) || clean((el.name || el.id || '').replace(/[_\-\[\]]+/g, ' '));
};
const groupLabel = els => {
  let p = els[0].closest("fieldset, [role='radiogroup'], [role='group']");
  if (p) {
    const l = p.querySelector('legend'); if (l && clean(l.innerText)) return clean(l.innerText);
    const t = ownLabel(p); if (t) return t;
  }
  p = els[0].parentElement;
  while (p && !els.every(e => p.contains(e))) p = p.parentElement;
  for (let i = 0; p && i < 3; p = p.parentElement, i++) {
    let t = clean(p.innerText);
    for (const e of els) t = t.replace(optLabel(e), '');
    if (clean(t)) return clean(t).slice(0, 400);
  }
  return els[0].name || '';
};
const optLabel = el => ownLabel(el) || clean(el.parentElement?.innerText) || el.value;
const required = (el, label) => el.required || el.getAttribute('aria-required') === 'true' || /\*\s*$|\(required\)/i.test(label);
const shown = el => visible(el) || (el.labels && [...el.labels].some(visible)) || (el.parentElement && visible(el.parentElement));

const fields = [], groups = {};
let password = false;
for (const el of scope) {
  if (el.disabled || el.closest("[role='search'], nav, header, footer")) continue;
  if (el.matches('input')) {
    const type = (el.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset', 'search'].includes(type)) continue;
    if (type === 'password') { if (visible(el)) password = true; continue; }
    if (type === 'file') {
      let label = [ownLabel(el), el.name, el.id].join(' ');
      for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
        if (p.querySelectorAll("input[type='file']").length > 1) break;
        label += ' ' + clean(p.innerText).slice(0, 200);
      }
      fields.push({type: 'file', label: clean(label), options: [], required: required(el, ownLabel(el)), empty: !el.files.length, el});
      continue;
    }
    if (type === 'radio' || type === 'checkbox') {
      if (!shown(el)) continue;
      const box = el.closest("fieldset, [role='group'], [role='radiogroup']");
      const key = type + '|' + (el.name || (box ? 'box' + scope.indexOf(box) : el.id));
      (groups[key] ||= []).push(el);
      continue;
    }
    if (!visible(el) || el.readOnly && el.getAttribute('role') !== 'combobox') continue;
    const label = ownLabel(el) || nearbyLabel(el);
    if (!label) continue;
    const combo = el.getAttribute('role') === 'combobox' || el.getAttribute('aria-autocomplete') === 'list';
    // react-select keeps the chosen value in a sibling, not in the input
    const chosen = combo && el.closest("[class*='control' i]")?.querySelector("[class*='single-value' i], [class*='multi-value' i]");
    fields.push({type: combo ? 'combobox' : type, label, options: [], required: required(el, label),
                 empty: !el.value.trim() && !chosen, hint: [el.name, el.id, el.autocomplete].join(' '), el});
  } else if (el.matches('textarea') && visible(el)) {
    const label = ownLabel(el) || nearbyLabel(el);
    if (/recaptcha|captcha/i.test(el.name + el.id) || !label) continue;
    fields.push({type: 'textarea', label, options: [], required: required(el, label), empty: !el.value.trim(), hint: el.name, el});
  } else if (el.matches('select') && visible(el)) {
    const label = ownLabel(el) || nearbyLabel(el);
    const isBlank = o => !o.value || /^(select|choose|please|--)/i.test(clean(o.text));
    const cur = el.options[el.selectedIndex];
    fields.push({type: 'select', label, options: [...el.options].filter(o => !isBlank(o)).map(o => clean(o.text)),
                 required: required(el, label), empty: !cur || isBlank(cur), el});
  } else if (el.matches("button[aria-haspopup='listbox'], [role='combobox']:not(input):not(select)") && visible(el)) {
    const text = clean(el.innerText);
    let label = ownLabel(el);
    const near = nearbyLabel(el);
    if (!label || label === text) label = near;
    if (label) fields.push({type: 'combobox', label, options: [], required: required(el, label + near),
                            empty: !text || /^(select|choose|please)/i.test(text), el});
  }
}
for (const [key, els] of Object.entries(groups)) {
  const type = key.split('|')[0], single = type === 'checkbox' && els.length === 1;
  const label = single ? optLabel(els[0]) : groupLabel(els);
  fields.push({type: single ? 'checkbox' : type === 'checkbox' ? 'checkbox_group' : 'radio', label,
    options: single ? ['Yes', 'No'] : els.map(optLabel), required: els.some(e => required(e, label)),
    empty: !els.some(e => e.checked), el: els[0], els});
}
return {fields, password, dialog: dialogs.length > 0};
"""

_BUTTONS_JS = _JS_LIB + r"""
return scope.filter(el => isBtn(el) && visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
  .map(el => ({text: btnText(el).slice(0, 80), el})).filter(b => b.text);
"""

_OPTIONS_JS = _JS_LIB + r"""
return all.filter(el => el.matches("[role='option']") && visible(el)).map(el => ({text: clean(el.innerText), el})).filter(o => o.text);
"""

_CAPTCHA_JS = r"""
// The widget stays on the page once solved, but its response field gets a token
if ([...document.querySelectorAll('[name$="captcha-response"], [name="cf-turnstile-response"]')].some(e => e.value)) return false;
return [...document.querySelectorAll('iframe')].some(f => {
  const r = f.getBoundingClientRect(), s = getComputedStyle(f), src = f.src || '';
  if (r.width < 100 || r.height < 50 || r.top < -500 || s.visibility === 'hidden' || /size=invisible/.test(src)) return false;
  return /recaptcha\/(api2|enterprise)\/(bframe|anchor)|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs/.test(src);
}) || /verify (that )?you are (a )?human|are you a robot/i.test(document.body?.innerText || '');
"""


def _scan(driver) -> dict:
    return driver.execute_script(_SCAN_JS)


def _is_application_form(page: dict) -> bool:
    """Tell an application form from a job page that merely has a search box or newsletter field."""
    if page["dialog"]:
        return True
    fields = page["fields"]
    if any(f["type"] == "file" for f in fields):
        return True
    return len([f for f in fields if f["type"] != "checkbox"]) >= 2 or (
        # later steps of a multi-step form can hold a single required question
        any(f["required"] for f in fields)
    )


def _find_button(driver, pattern: re.Pattern) -> dict | None:
    buttons = [b for b in driver.execute_script(_BUTTONS_JS) if pattern.match(b["text"].strip(" →>›»"))]
    if pattern is APPLY_RE:  # e.g. Workday offers "Apply Manually" beside sign-in based options
        buttons.sort(key=lambda b: b["text"].lower() != "apply manually")
    return buttons[0] if buttons else None


def _click(driver, el):
    driver.execute_script("arguments[0].scrollIntoView({block:'center'});", el)
    time.sleep(0.2)
    try:
        el.click()
    except WebDriverException:
        driver.execute_script("arguments[0].click();", el)


def _body_text(driver) -> str:
    try:
        return driver.execute_script("return document.body ? document.body.innerText : ''") or ""
    except WebDriverException:
        return ""


def confirmations(text: str) -> int:
    """How many 'your application was submitted' phrases the text contains."""
    return len(CONFIRM_RE.findall(text))


def _enter_form_frame(driver) -> dict:
    """Scan the page; if the form lives in an iframe, stay switched into that frame."""
    driver.switch_to.default_content()
    page = _scan(driver)
    if _is_application_form(page) or page["password"]:
        return page
    for frame in driver.find_elements(By.TAG_NAME, "iframe"):
        try:
            if not frame.is_displayed():
                continue
            driver.switch_to.frame(frame)
            inner = _scan(driver)
            if _is_application_form(inner) or inner["password"] or _find_button(driver, APPLY_RE):
                return inner
        except WebDriverException:
            pass
        driver.switch_to.default_content()
    return page


# ---------------------------------------------------------------------------
# Waiting for the user (login, captcha)
# ---------------------------------------------------------------------------

def needs_login(driver) -> bool:
    driver.switch_to.default_content()
    return bool(LOGIN_URL_RE.search(driver.current_url)) or _scan(driver)["password"]


def has_captcha(driver) -> bool:
    """An unsolved captcha is showing in the current frame."""
    return bool(driver.execute_script(_CAPTCHA_JS))


def wait_for_human(driver, what: str, blocked, timeout: int | None = None) -> bool:
    """Ask the user to deal with something in the browser window; True once it's gone."""
    timeout = HUMAN_WAIT_SECONDS if timeout is None else timeout
    host = urlparse(driver.current_url).netloc
    if host in _unattended_hosts:
        return False
    print(f"\n  *** {what} needed on {host}. Do it in the Chrome window. Waiting {timeout}s... ***")
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(1)
        try:
            if not blocked(driver):
                print("  Thanks, continuing.")
                time.sleep(1)
                return True
        except WebDriverException:
            continue  # page is mid-navigation
    _unattended_hosts.add(host)
    print(f"  No response, skipping {host} for the rest of this run.")
    return False


# ---------------------------------------------------------------------------
# Filling
# ---------------------------------------------------------------------------

def _standard_answer(field: dict, profile: dict) -> str | None:
    """Contact details, answered without asking the model."""
    if field["type"] not in ("text", "email", "tel", "url"):
        return None
    label = field["label"]
    text = f"{label} {field.get('hint') or ''}".lower().replace("_", " ").replace("-", " ")
    if len(label) > 60 or _OTHER_PERSON_RE.search(text):
        return None
    for pattern, key in (
        (r"\be ?mail\b", "email"),
        (r"\b(phone|mobile|tel)\b(?!.*\b(type|ext|extension|code)\b)", "phone"),
        (r"\b(first|given|preferred) ?name\b", "first_name"),
        (r"\b(last|family) ?name\b|\bsurname\b", "last_name"),
        (r"\bfull ?name\b|^(your |legal )?name\b", "full_name"),
        (r"\blinked ?in\b", "linkedin"),
        (r"\bgit ?hub\b|\bportfolio\b|\bwebsite\b", "github"),
    ):
        if re.search(pattern, text):
            return profile[key]
    return None


def _cover_letter_file(job: dict) -> str:
    from cover_letter import generate_cover_letter
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer
    from xml.sax.saxutils import escape

    path = Path(tempfile.mkdtemp(prefix="jobbot_")) / "Cover_Letter.pdf"
    style = getSampleStyleSheet()["BodyText"]
    story = []
    for para in generate_cover_letter(job, api_key=os.getenv("ANTHROPIC_API_KEY")).split("\n\n"):
        story += [Paragraph(escape(para.strip()), style), Spacer(1, 10)]
    SimpleDocTemplate(str(path)).build(story)
    return str(path)


def _fill_file(driver, field: dict, job: dict, uploaded: set[str]) -> bool:
    label = field["label"].lower()
    if re.search(r"cover.?letter", label) and not re.search(r"resume|\bcv\b", label):
        kind = "cover letter"
    elif "transcript" in label:
        kind = "transcript"
    elif re.search(r"r[eé]sum[eé]|\bcv\b", label) or "resume" not in uploaded:
        kind = "resume"
    else:
        return False
    if kind in uploaded:
        return True

    if kind == "resume":
        # Sites such as Handshake list files you uploaded before; reuse instead of duplicating
        name = resume_path().stem.lower()
        for b in driver.execute_script(_BUTTONS_JS):
            if b["text"].lower().startswith(name):
                _click(driver, b["el"])
                uploaded.add(kind)
                return True
        path = str(resume_path().resolve())
    elif kind == "transcript":
        path = os.getenv("TRANSCRIPT_PATH")
        if not path or not Path(path).expanduser().exists():
            return False
        path = str(Path(path).expanduser().resolve())
    else:
        path = _cover_letter_file(job)

    field["el"].send_keys(path)
    uploaded.add(kind)
    print(f"  Uploaded {kind}")
    time.sleep(2)  # many sites parse the file and prefill the form
    return True


def _combobox_options(driver, field: dict) -> list[dict]:
    _click(driver, field["el"])
    time.sleep(0.4)
    return driver.execute_script(_OPTIONS_JS)


def _fill_combobox(driver, field: dict, answer: str) -> bool:
    options = _combobox_options(driver, field)
    match = best_option(answer, [o["text"] for o in options])
    if match is None and field["el"].tag_name == "input":
        field["el"].send_keys(answer)  # search-as-you-type list
        time.sleep(1.2)
        options = driver.execute_script(_OPTIONS_JS)
        match = best_option(answer, [o["text"] for o in options])
    if match is None:
        if field["el"].tag_name == "input" and not options:
            return True  # free text input that only suggests values
        field["el"].send_keys(Keys.ESCAPE)
        return False
    _click(driver, options[match]["el"])
    time.sleep(0.3)
    return True


def _fill_field(driver, field: dict, answer: str) -> bool:
    kind, el = field["type"], field["el"]
    if kind == "combobox":
        return _fill_combobox(driver, field, answer)
    if kind == "select":
        match = best_option(answer, field["options"])
        if match is None:
            return False
        wanted = field["options"][match]
        select = Select(el)
        for i, option in enumerate(select.options):
            if " ".join(option.text.split()) == wanted:
                select.select_by_index(i)
                return True
        return False
    if kind == "checkbox":
        if answer.lower().startswith("y"):
            driver.execute_script("arguments[0].click();", el)
            return True
        return not field["required"]
    if kind in ("radio", "checkbox_group"):
        wanted = [answer] if kind == "radio" else answer.split("|")
        matches = {best_option(a, field["options"]) for a in wanted} - {None}
        for i in matches:
            driver.execute_script("arguments[0].click();", field["els"][i])
        return bool(matches)
    if kind in ("date", "month", "time", "datetime-local"):
        driver.execute_script(
            "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(arguments[0], arguments[1]);"
            "for (const e of ['input', 'change']) arguments[0].dispatchEvent(new Event(e, {bubbles: true}));",
            el, answer[:7] if kind == "month" else answer)
        return bool(el.get_attribute("value"))
    if kind == "number":
        number = re.search(r"\d+(\.\d+)?", answer.replace(",", ""))
        if not number:
            return False
        answer = number.group()
    _click(driver, el)
    el.clear()
    el.send_keys(answer)
    return True


def _fill_page(driver, job: dict, profile: dict, uploaded: set[str], tried: set[str]) -> list[dict]:
    """Fill what's on screen. Repeats because answers can reveal new fields. Returns the scan."""
    for _ in range(3):
        fields = _scan(driver)["fields"]

        files = [f for f in fields if f["type"] == "file" and f["empty"]]
        if files:
            before = len(uploaded)
            for f in files:
                try:
                    _fill_file(driver, f, job, uploaded)
                except WebDriverException as e:
                    print(f"  [FILL] Upload failed: {e.msg}")
            if len(uploaded) > before:
                fields = _scan(driver)["fields"]

        todo = [f for f in fields if f["empty"] and f["type"] != "file" and f["label"] not in tried]
        if not todo:
            return fields

        ask, answers = [], []
        for f in todo:
            tried.add(f["label"])
            known = _standard_answer(f, profile)
            if known:
                answers.append((f, known))
                continue
            if f["type"] == "combobox":
                try:
                    f["options"] = [o["text"] for o in _combobox_options(driver, f)][:80]
                    f["el"].send_keys(Keys.ESCAPE)
                except WebDriverException:
                    pass
            ask.append(f)
        if ask:
            print(f"  [CLAUDE] Asking about {len(ask)} fields...")
            replies = answer_fields(ask, job)
            answers += [(ask[i], a) for i, a in replies.items()]

        for f, answer in answers:
            try:
                ok = _fill_field(driver, f, answer)
            except WebDriverException as e:
                ok = False
                print(f"  [FILL] {type(e).__name__} on '{f['label'][:60]}'")
            print(f"  {'Filled' if ok else '[MISS]'} {f['label'][:50]} = {answer[:40]}")
        time.sleep(0.5)
    return _scan(driver)["fields"]


def _unanswered(fields: list[dict], uploaded: set[str]) -> list[str]:
    out = []
    for f in fields:
        if not (f["required"] and f["empty"]):
            continue
        if f["type"] == "file":
            kind = "transcript" if "transcript" in f["label"].lower() else \
                "cover letter" if re.search(r"cover.?letter", f["label"], re.I) else "resume"
            if kind in uploaded:
                continue  # sites often clear the input once the file is uploaded
        out.append(f["label"][:80])
    return out


# ---------------------------------------------------------------------------
# Apply
# ---------------------------------------------------------------------------

def _dismiss_cookie_banner(driver):
    if "cookie" in _body_text(driver).lower():
        button = _find_button(driver, COOKIE_RE)
        if button:
            _click(driver, button["el"])
            time.sleep(0.5)


def _follow_new_tab(driver, before: set[str]):
    new = set(driver.window_handles) - before
    if new:
        driver.switch_to.window(new.pop())
        time.sleep(1.5)


def _wait_for_confirmation(driver, seen_before: int) -> bool:
    deadline = time.time() + CONFIRM_WAIT_SECONDS
    while time.time() < deadline:
        time.sleep(1)
        try:
            text = _body_text(driver)  # current frame, then the whole page
            if confirmations(text) > seen_before:
                return True
            driver.switch_to.default_content()
            if confirmations(_body_text(driver)) > seen_before:
                return True
        except WebDriverException:
            driver.switch_to.default_content()
    return False


def apply_on_page(driver, job: dict, profile: dict, dry_run: bool = False) -> tuple[str, str]:
    """
    Apply to the job open in the browser. Returns (status, detail), status being one of
    applied, already_applied, dry_run, unconfirmed (submitted but the site showed no
    confirmation), needs_human (login, captcha or a question it can't answer), failed.
    """
    uploaded: set[str] = set()
    tried: set[str] = set()
    apply_clicks = 0
    submits = 0
    last_page = None
    job_url = driver.current_url

    _dismiss_cookie_banner(driver)
    if re.search(r"withdraw application|you('ve| have)? (already )?applied (to|for|on)\b", _body_text(driver), re.I):
        return "already_applied", ""

    for _ in range(MAX_STEPS):
        if needs_login(driver):
            if not wait_for_human(driver, "Login", needs_login):
                return "needs_human", "login required"
            if urlparse(driver.current_url).path != urlparse(job_url).path and apply_clicks == 0:
                driver.get(job_url)
                time.sleep(2)

        page = _enter_form_frame(driver)

        if not _is_application_form(page):
            if has_captcha(driver):
                if not wait_for_human(driver, "Captcha", has_captcha):
                    return "needs_human", "captcha"
                continue
            button = _find_button(driver, APPLY_RE)
            if not button or apply_clicks >= 4:
                return "failed", "no apply button or form found"
            print(f"  Clicking '{button['text']}'")
            handles = set(driver.window_handles)
            _click(driver, button["el"])
            apply_clicks += 1
            time.sleep(2.5)
            _follow_new_tab(driver, handles)
            _dismiss_cookie_banner(driver)
            continue

        fields = _fill_page(driver, job, profile, uploaded, tried)
        missing = _unanswered(fields, uploaded)

        submit = _find_button(driver, SUBMIT_RE)
        advance = None if submit else _find_button(driver, NEXT_RE)
        if not submit and not advance:
            submit = _find_button(driver, APPLY_RE)  # forms whose submit button just says "Apply"
        if not submit and not advance:
            return "failed", "no submit or next button found"

        if missing:
            return "needs_human", "unanswered: " + "; ".join(missing)

        if submit:
            if dry_run:
                print(f"  [DRY RUN] Would click '{submit['text']}'")
                return "dry_run", ""
            if has_captcha(driver) and not wait_for_human(driver, "Captcha", has_captcha):
                return "needs_human", "captcha"
            seen = confirmations(_body_text(driver))
            print(f"  Clicking '{submit['text']}'")
            _click(driver, submit["el"])
            submits += 1
            if _wait_for_confirmation(driver, seen):
                return "applied", ""
            if has_captcha(driver):
                if not wait_for_human(driver, "Captcha", has_captcha):
                    return "needs_human", "captcha"
                if _wait_for_confirmation(driver, seen):
                    return "applied", ""
            if not _is_application_form(_enter_form_frame(driver)):
                return "unconfirmed", "form closed without a confirmation message"
            if submits >= 2:
                return "failed", "form was still open after submitting"
            tried.clear()  # validation may have rejected or revealed something
            continue

        state = (driver.current_url, tuple(f["label"] for f in fields), tuple(sorted(uploaded)))
        if state == last_page:
            return "needs_human", "stuck on a step the site won't accept"
        last_page = state
        print(f"  Clicking '{advance['text']}'")
        _click(driver, advance["el"])
        time.sleep(2)

    return "failed", f"gave up after {MAX_STEPS} steps"
