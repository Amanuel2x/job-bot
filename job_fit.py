"""
Decides what to search for and which jobs are worth applying to, from your resume.

1. search_plan(): Claude reads the resume and picks job titles, search queries and seniority.
   Saved to search_profile.json, which you can edit; it's redone when the resume changes.
2. rate_jobs(): Claude compares each shortlisted posting's requirements with the resume and
   estimates how realistic an interview is.
"""

from __future__ import annotations
import hashlib
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

from profile import PROFILE
from resume_ai import ai_enabled, ask, load_resume_text

PLAN_FILE = Path(__file__).parent / "search_profile.json"
FIT_CACHE_FILE = Path(__file__).parent / "fit_cache.json"
LEVELS = ["internship", "entry", "mid", "senior"]
BATCH_SIZE = 8


def _csv(name: str) -> list[str]:
    return [v.strip() for v in os.getenv(name, "").split(",") if v.strip()]


def _key() -> str:
    """Changes when anything the plan and ratings are based on changes."""
    parts = [load_resume_text()] + [
        os.getenv(k, "") for k in ("JOB_TYPES", "JOB_LEVEL", "LOCATION", "AVAILABLE_FROM", "ANTHROPIC_MODEL")]
    return hashlib.sha1("\0".join(parts).encode()).hexdigest()


def _read(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def _object(properties: dict) -> dict:
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


# ---------------------------------------------------------------------------
# What to search for
# ---------------------------------------------------------------------------

_STRINGS = {"type": "array", "items": {"type": "string"}}
_PLAN_SCHEMA = _object({
    "titles": _STRINGS, "queries": _STRINGS, "skills": _STRINGS,
    "level": {"type": "string", "enum": LEVELS},
})

_PLAN_RULES = """
Plan a job search for this applicant. Any field or industry is fine: go by what the resume shows,
and pick jobs where they would be a competitive applicant today, not a stretch.
- titles: 10-15 common job titles as employers write them, including adjacent roles their
  experience qualifies them for. No seniority words.
- queries: 5-8 short job board searches covering those titles, best chances first.
- skills: up to 30 skills, tools, licenses and certifications from the resume, as postings word them.
- level: the seniority they can realistically get now. Use internship only for current students.
""".strip()


def _fallback_plan() -> dict:
    """Without AI: JOB_TYPES if set, otherwise the preferences in profile.py."""
    titles = _csv("JOB_TYPES") or PROFILE["preferences"]["roles"]
    return {
        "titles": titles, "queries": titles[:6], "level": "entry",
        "skills": [s for group in PROFILE["skills"].values() for s in group],
    }


_plan: tuple[str, dict] | None = None


def search_plan() -> dict:
    """{titles, queries, skills, level} for this resume."""
    global _plan
    if not ai_enabled():
        plan = _fallback_plan()
    else:
        try:
            key = _key()
        except (FileNotFoundError, ValueError) as e:
            raise SystemExit(f"[ERROR] {e}")
        if _plan and _plan[0] == key:
            return _plan[1]
        saved = _read(PLAN_FILE)
        if saved.get("key") == key:
            plan = saved["plan"]
        else:
            wanted = _csv("JOB_TYPES")
            user = f"Today is {date.today():%B %d, %Y}."
            if wanted:
                user += f" The applicant wants these kinds of jobs, so stay within them: {', '.join(wanted)}."
            print("Reading your resume to decide what to search for...")
            try:
                plan = json.loads(ask(_PLAN_RULES, user, schema=_PLAN_SCHEMA, demographics=False))
                if not plan["titles"] or not plan["queries"]:
                    raise ValueError("empty search plan")
            except Exception as e:
                print(f"[WARN] Could not plan from the resume ({type(e).__name__}: {e}). Using profile.py instead.")
                plan = _fallback_plan()
            else:
                PLAN_FILE.write_text(json.dumps({"key": key, "plan": plan}, indent=2))
                print(f"Searching for {plan['level']}-level: {', '.join(plan['titles'])}")
        _plan = (key, plan)
    level = os.getenv("JOB_LEVEL", "").strip().lower()
    if level:
        if level not in LEVELS:
            raise ValueError(f"JOB_LEVEL must be one of {', '.join(LEVELS)}")
        plan["level"] = level
    return plan


_TOO_SENIOR = r"senior|sr|principal|director|vp|vice president|head of|chief"
_WRONG_LEVEL = {
    "internship": re.compile(rf"\b({_TOO_SENIOR})\b", re.I),
    "entry": re.compile(rf"\b({_TOO_SENIOR})\b", re.I),
    "mid": re.compile(r"\b(intern|internship|director|vp|vice president|head of|chief)\b", re.I),
    "senior": re.compile(r"\b(intern|internship|new grad|entry level|junior)\b", re.I),
}


def right_level(title: str) -> bool:
    """Quick check that drops titles clearly at the wrong seniority. rate_jobs judges the rest."""
    return not _WRONG_LEVEL[search_plan()["level"]].search(title)


_FILLER = {"and", "of", "the", "for", "in", "a", "an", "to", "i", "ii", "iii", "intern", "internship", "associate"}


def _words(text: str) -> set[str]:
    return {w.rstrip("s") for w in re.findall(r"[a-z0-9+#]+", text.lower())} - _FILLER


def title_match(title: str) -> float:
    """0-1: how much of the closest target title appears in this title."""
    have = _words(title)
    return max((len(want & have) / len(want) for t in search_plan()["titles"] if (want := _words(t))), default=0)


# ---------------------------------------------------------------------------
# How likely each job is
# ---------------------------------------------------------------------------

_FIT_SCHEMA = _object({"ratings": {"type": "array", "items": _object({
    "job": {"type": "integer"}, "reason": {"type": "string"},
    "missing": {"type": "string"}, "score": {"type": "integer"},
})}})

_FIT_RULES = """
Rate how likely this applicant is to get an interview for each job, from 0 to 100. Compare the
posting's requirements with what the resume shows, as a recruiter screening applications would.
- 80-100: meets every requirement and most preferences, at the right level.
- 60-79: meets the core requirements with minor gaps.
- 30-59: a stretch; misses something important.
- 0-29: misses a hard requirement: a license, degree, clearance, language, enrollment status or
  graduation date, or clearly more years of experience than they have.
Being far overqualified also lowers the score. Highly competitive employers get a lower score than
an average employer with the same requirements. When there is no description, judge by what that
title and employer normally require. Be realistic: a high score sends an application.
For each job give reason (the strongest match, under 15 words), missing (the main gap, under 15
words, or an empty string) and score. Rate every job.
""".strip()


def _rate_batch(jobs: list[dict]) -> dict[str, dict]:
    postings = "\n".join(json.dumps({
        "job": i, "title": j.get("title", ""), "company": j.get("company", ""),
        "location": j.get("location", ""), "description": j.get("description", "")[:4000],
    }, ensure_ascii=False) for i, j in enumerate(jobs))
    try:
        reply = json.loads(ask(
            _FIT_RULES, f"Today is {date.today():%B %d, %Y}.\nJobs:\n{postings}",
            schema=_FIT_SCHEMA, demographics=False))
    except Exception as e:
        print(f"  [CLAUDE] Could not rate {len(jobs)} jobs: {type(e).__name__}: {e}")
        return {}
    return {
        jobs[r["job"]]["id"]: {
            "score": max(0, min(100, r["score"])), "reason": r["reason"], "missing": r["missing"]}
        for r in reply["ratings"] if 0 <= r["job"] < len(jobs)
    }


def rate_jobs(jobs: list[dict]) -> dict[str, dict]:
    """{job id: {score, reason, missing}}. Jobs that couldn't be rated are left out."""
    key = _key()
    cache = _read(FIT_CACHE_FILE)
    ratings = cache.get("ratings", {}) if cache.get("key") == key else {}
    todo = [j for j in jobs if j["id"] not in ratings]
    if todo:
        batches = [todo[i:i + BATCH_SIZE] for i in range(0, len(todo), BATCH_SIZE)]
        with ThreadPoolExecutor(max_workers=4) as pool:
            for result in pool.map(_rate_batch, batches):
                ratings.update(result)
        FIT_CACHE_FILE.write_text(json.dumps({"key": key, "ratings": ratings}))
    return {j["id"]: ratings[j["id"]] for j in jobs if j["id"] in ratings}
