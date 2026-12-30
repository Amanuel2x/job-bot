# Easy Apply Bot - Chrome Extension

Finds jobs of any kind that suit your resume on LinkedIn, Handshake, The Muse, company job boards and
Adzuna, has Claude rate your chance of an interview, and fills in the applications.

Installing, settings and how to run it: see **Chrome Extension Setup** in the [main README](../README.md).

## How It Is Built

```
popup/                     Settings, controls and results
background/
  service-worker.js        Runs the bot: LinkedIn search, order of work, results
  ai.js                    Requests to Claude: search plan, ratings, form answers, cover letters
  sources.js               Finds jobs on the other sites and shortlists them
  applier.js               Works through an application, step by step, on any site
content/
  page.js                  Runs in the page: reads its fields and buttons, fills them in
  jobScanner.js, jobApplier.js, urlGenerator.js    From an earlier version, not used
```

There are no per-site form selectors: `page.js` goes by labels and button text, in iframes and shadow
DOM too. LinkedIn's search results and Easy Apply button are the exception.

## Original Python Bot

The `extension/` directory contains the Chrome extension. The root directory still contains the original Python/Selenium bot files (`linkedin.py`, `config.py`, `utils.py`, etc.) for reference.

## Disclaimer

This tool automates actions on LinkedIn, Handshake and other job sites, which may violate their terms of service. Use at your own risk. The authors are not responsible for any account restrictions or bans. Recommended to use with a secondary account for testing.

## License

MIT
