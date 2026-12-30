/**
 * Injected into job pages (every frame) by background/applier.js.
 * Reads and fills forms from what is on the page (labels, inputs, button text) instead of
 * per-site selectors, so the same code works on any job site. The JavaScript counterpart of
 * universal_applier.py.
 */
globalThis.__jobbot ??= (() => {
  const PATTERNS = {
    submit: /^(submit|send|finish|complete)( (my|your|the))?( (application|and apply|& apply))?$|^submit application\b/i,
    next: /^(next|continue|save (and|&) (continue|next)|review|proceed|review (my |your )?application|(next|continue)( to)?:? (step|review|application).*)$/i,
    apply: /^(apply manually|quick apply|easy apply|1-click apply|apply|apply (now|here|externally|online|today)|apply (for|to) (this |the )?(job|position|role).*|apply on (company|employer).*|start (my |your )?application|i'?m interested)$/i,
    cookie: /^(reject( all)?|decline( all)?|necessary only|accept( all)?( cookies)?|i agree|got it)$/i,
  };
  const CONFIRM = /application (has been |was |is |have been )?(successfully )?(submitted|received|sent)|thank(s| you) for (applying|submitting|your application)|you('ve| have)? (already |successfully )?applied (to|for|on)\b|successfully (applied|submitted)|(we've|we have) received your application/gi;
  const ALREADY = /withdraw application|you('ve| have)? (already )?applied (to|for|on)\b/i;
  const LOGIN_URL = /^[^?#]*(\/(login|log-in|signin|sign-in|sign_in|sso|saml|authwall|auth)(?=[/?#]|$)|\/\/(login|accounts|sso|idp)\.)/i;
  const CAPTCHA_SRC = /recaptcha\/(api2|enterprise)\/(bframe|anchor)|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs/;

  let fields = []; // from the latest scan; the service worker refers to them by index

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (t) => (t || "").replace(/\s+/g, " ").trim();

  function deep(root, out = []) {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) deep(el.shadowRoot, out);
    }
    return out;
  }

  function visible(el) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && +s.opacity > 0.01;
  }

  const btnText = (el) => clean(el.innerText || el.value || el.getAttribute("aria-label"));
  const isBtn = (el) => el.matches("button, a, [role='button'], input[type='submit'], input[type='button']");

  /** Everything in the open dialog if there is one with a form or steps, otherwise the whole page. */
  function scope() {
    const all = deep(document);
    const dialogs = all.filter((el) => el.matches("[role='dialog'], [aria-modal='true'], dialog[open]") && visible(el)
      && deep(el).some((c) => c.matches("input, select, textarea")
        || (isBtn(c) && /^(submit|next|continue|review|send application)/i.test(btnText(c)))));
    return { elements: dialogs.length ? deep(dialogs[dialogs.length - 1]) : all, all, dialog: dialogs.length > 0 };
  }

  function pageText() {
    let text = document.body?.innerText || "";
    for (const el of deep(document)) {
      if (el.shadowRoot) text += "\n" + [...el.shadowRoot.children].map((c) => c.innerText || "").join("\n");
    }
    return text;
  }

  /* ───────── Labels ───────── */

  function byId(el, id) {
    const root = el.getRootNode();
    return (root.getElementById ? root : document).getElementById(id);
  }

  function ownLabel(el) {
    if (el.labels?.length) { const t = clean(el.labels[0].innerText); if (t) return t; }
    const by = el.getAttribute("aria-labelledby");
    if (by) { const t = clean(by.split(/\s+/).map((i) => byId(el, i)?.innerText || "").join(" ")); if (t) return t; }
    return clean(el.getAttribute("aria-label"));
  }

  function nearbyLabel(el) {
    for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
      if ([...p.querySelectorAll("input, select, textarea")].some((x) => x !== el && x.type !== "hidden")) break;
      const l = p.querySelector('label, legend, [class*="label" i], [class*="question" i]');
      if (l && clean(l.innerText)) return clean(l.innerText);
    }
    return clean(el.getAttribute("placeholder")) || clean((el.name || el.id || "").replace(/[_\-[\]]+/g, " "));
  }

  const optLabel = (el) => ownLabel(el) || clean(el.parentElement?.innerText) || el.value;

  function groupLabel(els) {
    let p = els[0].closest("fieldset, [role='radiogroup'], [role='group']");
    if (p) {
      const l = p.querySelector("legend");
      if (l && clean(l.innerText)) return clean(l.innerText);
      const t = ownLabel(p);
      if (t) return t;
    }
    p = els[0].parentElement;
    while (p && !els.every((e) => p.contains(e))) p = p.parentElement;
    for (let i = 0; p && i < 3; p = p.parentElement, i++) {
      let t = clean(p.innerText);
      for (const e of els) t = t.replace(optLabel(e), "");
      if (clean(t)) return clean(t).slice(0, 400);
    }
    return els[0].name || "";
  }

  const isRequired = (el, label) =>
    el.required || el.getAttribute("aria-required") === "true" || /\*\s*$|\(required\)/i.test(label);
  const shown = (el) => visible(el) || [...(el.labels || [])].some(visible) || (el.parentElement && visible(el.parentElement));

  /** "Email me jobs like this" boxes sit on job pages but aren't the application. */
  function inSignupBox(el) {
    const form = el.closest("form");
    return !!form && form.querySelectorAll("input:not([type='hidden']), textarea, select").length <= 3
      && /subscribe|newsletter|job alert|talent community/i.test(form.innerText);
  }

  /* ───────── Scanning ───────── */

  function readFields(elements) {
    const out = [], groups = {};
    let password = false;
    for (const el of elements) {
      if (!el.matches("input, textarea, select, button, [role='combobox']")) continue;
      if (el.disabled || el.closest("[role='search'], nav, header, footer") || inSignupBox(el)) continue;
      if (el.matches("input")) {
        const type = (el.type || "text").toLowerCase();
        if (["hidden", "submit", "button", "image", "reset", "search"].includes(type)) continue;
        if (type === "password") { if (visible(el)) password = true; continue; }
        if (type === "file") {
          let label = [ownLabel(el), el.name, el.id].join(" ");
          for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
            if (p.querySelectorAll("input[type='file']").length > 1) break;
            label += " " + clean(p.innerText).slice(0, 200);
          }
          out.push({ type: "file", label: clean(label), required: isRequired(el, ownLabel(el)), empty: !el.files.length, el });
          continue;
        }
        if (type === "radio" || type === "checkbox") {
          if (!shown(el)) continue;
          const box = el.closest("fieldset, [role='group'], [role='radiogroup']");
          const key = type + "|" + (el.name || (box ? "box" + elements.indexOf(box) : el.id));
          (groups[key] ||= []).push(el);
          continue;
        }
        if (!visible(el) || (el.readOnly && el.getAttribute("role") !== "combobox")) continue;
        const label = ownLabel(el) || nearbyLabel(el);
        if (!label) continue;
        const combo = el.getAttribute("role") === "combobox" || el.getAttribute("aria-autocomplete") === "list";
        // react-select keeps the chosen value in a sibling, not in the input
        const chosen = combo && el.closest("[class*='control' i]")?.querySelector("[class*='single-value' i], [class*='multi-value' i]");
        out.push({ type: combo ? "combobox" : type, label, required: isRequired(el, label),
          empty: !el.value.trim() && !chosen, hint: [el.name, el.id, el.autocomplete].join(" "), el });
      } else if (el.matches("textarea")) {
        if (!visible(el)) continue;
        const label = ownLabel(el) || nearbyLabel(el);
        if (/captcha/i.test(el.name + el.id) || !label) continue;
        out.push({ type: "textarea", label, required: isRequired(el, label), empty: !el.value.trim(), hint: el.name, el });
      } else if (el.matches("select")) {
        if (!visible(el)) continue;
        const label = ownLabel(el) || nearbyLabel(el);
        const isBlank = (o) => !o.value || /^(select|choose|please|--)/i.test(clean(o.text));
        const cur = el.options[el.selectedIndex];
        out.push({ type: "select", label, options: [...el.options].filter((o) => !isBlank(o)).map((o) => clean(o.text)),
          required: isRequired(el, label), empty: !cur || isBlank(cur), el });
      } else if (el.matches("button[aria-haspopup='listbox'], [role='combobox']") && visible(el)) {
        const text = clean(el.innerText), near = nearbyLabel(el);
        let label = ownLabel(el);
        if (!label || label === text) label = near;
        if (label) out.push({ type: "combobox", label, required: isRequired(el, label + near),
          empty: !text || /^(select|choose|please)/i.test(text), el });
      }
    }
    for (const [key, els] of Object.entries(groups)) {
      const type = key.split("|")[0], single = type === "checkbox" && els.length === 1;
      const label = single ? optLabel(els[0]) : groupLabel(els);
      out.push({ type: single ? "checkbox" : type === "checkbox" ? "checkbox_group" : "radio", label,
        options: single ? ["Yes", "No"] : els.map(optLabel), required: els.some((e) => isRequired(e, label)),
        empty: !els.some((e) => e.checked), el: els[0], els });
    }
    return { fields: out, password };
  }

  /** Tell an application form from a job page that merely has a search box. */
  function isApplicationForm(list, dialog) {
    if (dialog || list.some((f) => f.type === "file" || f.required)) return true;
    return list.filter((f) => f.type !== "checkbox").length >= 2
      && list.some((f) => /name|e-?mail|phone/i.test(f.label + " " + (f.hint || "")));
  }

  function findButton(kind, elements) {
    const found = elements.filter((el) => isBtn(el) && PATTERNS[kind].test(btnText(el).replace(/^[\s→>›»]+|[\s→>›»]+$/g, ""))
      && visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true");
    // Workday offers "Apply Manually" beside options that need a sign-in
    return found.find((el) => /^apply manually$/i.test(btnText(el))) || found[0] || null;
  }

  function hasCaptcha(text) {
    // The widget stays on the page once solved, but its response field gets a token
    if ([...document.querySelectorAll('[name$="captcha-response"], [name="cf-turnstile-response"]')].some((e) => e.value)) return false;
    return [...document.querySelectorAll("iframe")].some((f) => {
      const r = f.getBoundingClientRect(), src = f.src || "";
      return r.width >= 100 && r.height >= 50 && r.top > -500 && getComputedStyle(f).visibility !== "hidden"
        && !/size=invisible/.test(src) && CAPTCHA_SRC.test(src);
    }) || /verify (that )?you are (a )?human|are you a robot/i.test(text);
  }

  function scan() {
    const { elements, dialog } = scope();
    const read = readFields(elements);
    fields = read.fields;
    const text = pageText();
    const buttons = {};
    for (const kind of Object.keys(PATTERNS)) {
      const el = findButton(kind, elements);
      buttons[kind] = el ? btnText(el).slice(0, 80) : null;
    }
    return {
      url: location.href,
      shown: innerWidth > 100 && innerHeight > 100 && !CAPTCHA_SRC.test(location.href),
      fields: fields.map(({ el, els, ...f }, i) => ({ ...f, i, options: f.options || [] })),
      isForm: isApplicationForm(fields, dialog),
      login: read.password || LOGIN_URL.test(location.href),
      captcha: hasCaptcha(text),
      confirmations: (text.match(CONFIRM) || []).length,
      alreadyApplied: ALREADY.test(text),
      cookieBanner: /cookie/i.test(text) && !!buttons.cookie,
      buttons,
    };
  }

  /* ───────── Acting ───────── */

  function press(el) {
    el.scrollIntoView({ block: "center" });
    // Custom dropdowns open on mousedown, everything else on click
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      const Event_ = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Event_(type, { bubbles: true, composed: true, cancelable: true, button: 0 }));
    }
    el.click();
  }

  /** Click the submit/next/apply/cookie button. Returns a URL instead when it is a new-tab link. */
  function clickButton(kind) {
    const el = findButton(kind, scope().elements);
    if (!el) return null;
    if (el.matches("a[target='_blank'][href]") && /^https?:/.test(el.href)) return { open: el.href };
    setTimeout(() => press(el), 0); // after this call has returned, as the click may leave the page
    return { clicked: true };
  }

  function setValue(el, value) {
    el.focus();
    const proto = el.matches("textarea") ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, value);
    for (const type of ["input", "change"]) el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
  }

  const openOptions = () => scope().all.filter((el) => el.matches("[role='option']") && visible(el) && clean(el.innerText));

  async function openCombobox(el) {
    press(el);
    el.focus();
    await sleep(400);
    let options = openOptions();
    if (!options.length && el.getAttribute("aria-expanded") !== "true") {
      // Focus events don't fire by themselves while the window is in the background
      el.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
      await sleep(300);
      options = openOptions();
    }
    return options;
  }

  // Not with Escape, which would close the application dialog too
  function closeCombobox(el) {
    if (el.getAttribute("aria-expanded") === "true" && !el.matches("input")) press(el);
    el.blur();
  }

  async function comboboxOptions(i) {
    const el = fields[i].el;
    const options = (await openCombobox(el)).map((o) => clean(o.innerText)).slice(0, 80);
    closeCombobox(el);
    return options;
  }

  /** Index of the option matching answer. Whole words only, so "Male" never picks "Female". */
  function bestOption(answer, options) {
    const want = clean(answer).toLowerCase(), have = options.map((o) => clean(o).toLowerCase());
    if (!want) return -1;
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const contains = (outer, inner) => !!inner && new RegExp(`(?<!\\w)${esc(inner)}(?!\\w)`).test(outer);
    for (const test of [
      (o) => o === want,
      (o) => new RegExp(`^${esc(want)}(?!\\w)`).test(o),
      (o) => contains(o, want),
      (o) => contains(want, o),
    ]) {
      const i = have.findIndex(test);
      if (i !== -1) return i;
    }
    return -1;
  }

  async function fillCombobox(el, answer) {
    let options = await openCombobox(el);
    let match = bestOption(answer, options.map((o) => o.innerText));
    if (match === -1 && el.matches("input")) {
      setValue(el, answer); // search-as-you-type list
      await sleep(1200);
      options = openOptions();
      match = bestOption(answer, options.map((o) => o.innerText));
      if (match === -1 && !options.length) return true; // free text that only suggests values
    }
    if (match === -1) { closeCombobox(el); return false; }
    press(options[match]);
    await sleep(300);
    return true;
  }

  /** Put an answer in field i. False if it doesn't fit the field. */
  async function fill(i, answer) {
    const { type, el, els, options, required } = fields[i];
    if (type === "combobox") return fillCombobox(el, answer);
    if (type === "select") {
      const match = bestOption(answer, options);
      if (match === -1) return false;
      el.selectedIndex = [...el.options].findIndex((o) => clean(o.text) === options[match]);
      for (const e of ["input", "change"]) el.dispatchEvent(new Event(e, { bubbles: true, composed: true }));
      return true;
    }
    if (type === "checkbox") {
      if (!/^y/i.test(answer)) return !required;
      if (!el.checked) el.click();
      return true;
    }
    if (type === "radio" || type === "checkbox_group") {
      const wanted = type === "radio" ? [answer] : answer.split("|");
      const matches = new Set(wanted.map((a) => bestOption(a, options)).filter((m) => m !== -1));
      for (const m of matches) if (!els[m].checked) els[m].click();
      return matches.size > 0;
    }
    let value = answer;
    if (type === "month") value = answer.slice(0, 7);
    if (type === "number") {
      value = answer.replace(/,/g, "").match(/\d+(\.\d+)?/)?.[0];
      if (!value) return false;
    }
    setValue(el, value);
    el.blur();
    return !!el.value;
  }

  /** The user's "Default Radio Button Answer" (1 = first option) for a question nothing else answered. */
  function pickRadio(i, position) {
    const { els } = fields[i];
    els[Math.min(position, els.length) - 1].click();
  }

  function upload(i, { name, type, data }) {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], name, { type }));
    const { el } = fields[i];
    el.files = transfer.files;
    for (const e of ["input", "change"]) el.dispatchEvent(new Event(e, { bubbles: true, composed: true }));
  }

  /** Reuse a resume the site already has (LinkedIn's "Preferred CV", Handshake's file list). */
  function useSavedResume(fileName, preferredCv) {
    const { elements } = scope();
    const cards = elements.filter((el) => el.matches("div[class*='ui-attachment--pdf']"));
    if (cards.length) {
      const card = cards[Math.min(preferredCv, cards.length) - 1];
      if (card.getAttribute("aria-label") === "Select this resume") card.click();
      return true;
    }
    const stem = fileName.replace(/\.\w+$/, "").toLowerCase();
    const button = stem && elements.find((el) => isBtn(el) && visible(el) && btnText(el).toLowerCase().startsWith(stem));
    if (button) press(button);
    return !!button;
  }

  function setFollowCompany(follow) {
    const box = scope().elements.find((el) => el.id === "follow-company-checkbox");
    if (box && box.checked !== follow) box.click();
  }

  /** Title, company and description of whatever job page this is. */
  function describeJob() {
    const main = document.querySelector("main") || document.body;
    const employer = [...main.querySelectorAll("a[href*='/employers/'], a[href*='/e/'], a[href*='/company/']")]
      .map((a) => clean(a.innerText)).find(Boolean);
    return {
      title: clean(main.querySelector("h1")?.innerText),
      pageTitle: document.title,
      company: employer || document.querySelector("meta[property='og:site_name']")?.content || "",
      text: (main.innerText || "").trim().slice(0, 6000),
    };
  }

  return { scan, clickButton, comboboxOptions, fill, pickRadio, upload, useSavedResume, setFollowCompany, describeJob };
})();
