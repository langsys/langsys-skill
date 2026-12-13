# The project, the keys, and whether anything registers

True for every Langsys SDK in every language. Each core skill adds its own API for these; none
of them restates the rules below.

A Langsys project is identified by a **project UUID** and accessed with an **API key**. Both
go in every SDK's init. The project owns one catalog, shared by every SDK that connects to it —
which is why the rules here are not per-language.

---

## The three key types

| Key | Registers new content |
|---|---|
| `read` | Never. Fetches translations only |
| `write` | In any session the server lets write. Keep it out of anything you ship publicly |
| `ip_write` | Only from an address on the key's allow-list; read-only everywhere else |

`ip_write` is what you ship in a public production site: visitors' browsers read, while your
own allow-listed machines register, and so does Langsys's own renderer when a visitor's
session reports a page with untranslated content ([below](#automatic-discovery-a-visitors-miss-can-get-the-page-registered)).

**A write key in production registers whatever your users' browsers encounter**, including
anything rendered from user data. Combined with a built phrase string, that is unbounded
catalog growth driven by production traffic, in shared state, permanently.

---

## The key is not the whole answer

On current SDKs — base SDK **0.7+** (1.x included) and PHP SDK **2.0+** — **the server decides whether a
session may register, per session.** It answers when init authorizes and again with every
catalog it serves, so a session follows a change without re-initializing.

Four consequences, and each one surprises someone:

1. **An answer without a write decision is read-only** — including for a `write` key. There is
   no "assume yes".
2. **An `ip_write` key registers nothing off its allow-list.** Same key, same code, different
   machine, different outcome.
3. **Write grants are per user.** An app behind a login makes its own users' sessions
   write-enabled with a short-lived token the backend mints. Because the decision is then
   per-user, a server process that renders for many users cannot hold one.
4. **The SDK never infers it from the key type and never caches it.**

On older SDKs — base SDK 0.6.x, which `langsys-js-react` 0.6.x, `langsys-js-vue` 0.2.x and
`langsys-js-svelte` 3.x install, and PHP SDK 1.x — the key's type is the whole decision, read once from the validation response. See
[sdk-versions.md](./sdk-versions.md) for which applies here.

### Automatic discovery: a visitor's miss can get the page registered

A browser session that cannot write still tells Langsys **where** untranslated content is,
never what it says. On a miss it reports the page's URL and nothing else. What happens next
depends on the key:

- **`ip_write` key: Langsys registers the page itself.** It loads the reported page as an
  anonymous visitor from its own fixed addresses, which every project's `ip_write` key trusts in
  addition to its own allow-list. The page's own SDK, running in that render, is write-enabled and
  registers what it renders. So a public site on an `ip_write` key gets its content registered
  from ordinary visits, with no allow-listed machine of yours involved.
- **`read` key: nothing registers.** The render could not write, so Langsys records the URL and
  does not render it.

A reported page is rendered only when all of these hold. Anything else leaves it recorded, not
registered:

- the project has a website URL set, and the page is on that domain (any subdomain counts);
- the project machine-translates new phrases and has at least one target language;
- the project can pay for at least one word. Without enough credit the page is parked, and
  rendered once there is credit;
- the page loads where it was asked to. A page that answers 401, or redirects to another path
  or host, is treated as behind a login and not tried again for 24 hours. That includes a
  harmless redirect, such as `/pricing` to `/en/pricing`, and only the page it landed on is
  registered. Any other error status keeps it away for 6 hours;
- the project has not used its 60 renders this hour. A render over that is dropped, and the page
  waits for another visitor's report;
- the page has not just been rendered for nothing. After three renders in a row that find
  nothing new, it is left alone for 6 hours.

**A render is one anonymous page load.** It scrolls to the bottom, so content that loads as you
scroll is registered, but it clicks nothing: text that appears only behind a tab, a menu or a
dialog is not registered this way. It loads the reported URL, with the browser set to US English.
A site that picks its language from the browser therefore renders in English, and if the key
limits discovery to the base language and the base language is not English, that render
registers nothing.

So the write path for a **public** site can be discovery itself. For anything a visitor reaches
only after signing in, it is still an allow-listed machine or write grants.

Only a browser SDK on base SDK **0.7+** reports, which includes `langsys-js-react` 0.7 and
`langsys-js-vue` 0.3 and later, 1.x included. Base SDK 0.6.x never reports, and nothing is
reported from a server render, so a PHP-rendered page is never discovered this way. Reporting
is also gated on the key's own discovery policy (on by default for a new key). Tracking
parameters are stripped first, a URL carrying a credential-shaped parameter is never reported,
and each page is reported once per browser tab (kept in `sessionStorage`), 5 to 30 seconds
after its first miss, and only if the missing text is still missing then. A key that limits
discovery to the base language reports only from sessions showing the base language. A
session that **can** write registers and never reports.

What a discovery render registers is new content like any other: the project machine
translates it, and that is charged. A render happens only because the project is set to do
exactly that.

---

## "Nothing is registering" — what to check, in order

The most common fault on current SDKs, and the one that reading your own code will not
explain: the key is right, the code is right, and the server said no.

The SDK exposes the server's answer; each core skill names it (`writeEnabled` in JavaScript,
`canWrite()` in PHP). **Read it together with whether the client is configured** — the answer
alone does not separate the three ways it can be `false`.

```
Phrases are not appearing in the Translation Manager
│
├─ The write answer is UNSET (JS: writeEnabled is undefined)
│  ├─ in a browser ─────────────────▶ init() has not been called, or has not finished.
│  │                                  Nothing is lost: misses found in this window are
│  │                                  HELD and settle once the answer arrives
│  └─ on a server ──────────────────▶ expected, and permanent. The write answer is only
│                                     ever set in a browser, so never branch on it in
│                                     server code
│
├─ The write answer is FALSE — three different faults, and they look identical
│  ├─ isConfigured() is false ──────▶ no credentials reached init(). t() renders source
│  │                                  text and sends nothing, by design
│  ├─ isConfigured() is true AND
│  │  init() resolved status:false ─▶ authorization was REFUSED. Read init()'s errors;
│  │                                  that is the only place they appear
│  └─ init() SUCCEEDED ─────────────▶ the server made this session read-only. Now the
│     ├─ one warning logged ─────────  key matters: an ip_write key off its allow-list,
│     │                                or a grant that is not arriving. The warning is
│     │                                logged outside debug, so look for it in production
│     └─ no warning ─────────────────  a read key. Expected. Nothing will register, and
│                                      the recorded URLs need a write-enabled visit
│                                      (an ip_write key would let discovery do it)
│
├─ The write answer is TRUE
│  ├─ Does the framework need a build step?  Svelte's langsysPreprocess() is the live
│  │                                  case: without it, blocks render translations and
│  │                                  register nothing. Ask the framework's own skill
│  └─ otherwise ────────────────────▶ not a capability problem. Go to verify.md and
│                                     inspect the registered phrase set
│
└─ Is anything visiting write-enabled at all?  a read-only session only reports. On an
                                      ip_write key Langsys then renders a public page
                                      itself, if the project translates new phrases and
                                      can pay; otherwise the URL stays recorded
```

Order matters: every row below a failing row will look broken for the row above's reason.

> **`false` is not the same as "unanswered", and a refused `init()` gives you `false`.** In a
> browser, `init()` without credentials and `init()` whose authorization failed **both** set
> the answer to `false` — not to unset. Measured on published core 0.7.0 with the network
> stubbed to fail:
>
> ```
>                                      init.status   writeEnabled   isConfigured()
> no credentials                       false         false          false
> credentials, authorization refused   false         false          true
> no init() yet                        —             undefined      false
> on a server, always                  —             undefined      —
> ```
>
> So `false` on its own tells you nothing about *which* fault you have, and reading it as "the
> server refused my write key" sends you to check an allow-list when the real answer is that
> `init()` never got off the ground. `isConfigured()` is the discriminator, and unlike `init()`'s
> return value it is still readable later, after the moment of failure has passed.

---

## Environment variables

**The single most common misconfiguration.** The variable must carry the prefix the bundler
exposes to client code, or it is `undefined` at runtime with no build error.

| Stack | Prefix | Access |
|---|---|---|
| Vite (React/Vue/Svelte SPA) | `VITE_` | `import.meta.env.VITE_LANGSYS_PROJECT_ID` |
| SvelteKit (client) | `PUBLIC_` | `import { PUBLIC_LANGSYS_PROJECT_ID } from '$env/static/public'` |
| Next.js (client) | `NEXT_PUBLIC_` | `process.env.NEXT_PUBLIC_LANGSYS_PROJECT_ID` |
| Nuxt (client) | `NUXT_PUBLIC_` | `useRuntimeConfig().public.langsysProjectId` |
| Create React App | `REACT_APP_` | `process.env.REACT_APP_LANGSYS_PROJECT_ID` |
| **Rollup, webpack** | **none injected** | wire it yourself — `@rollup/plugin-replace`, `DefinePlugin` |
| Node / server-only | *(none)* | `process.env.LANGSYS_PROJECT_ID` |
| PHP | *(none)* | `getenv('LANGSYS_PROJECT_ID')` |

**Rollup and webpack have no convention.** `process.env` does not exist in a browser bundle,
so an unprefixed variable there is not "server-only" — it is `undefined`, with no build error.

**Server-side code has no prefix requirement.** In Next.js, Nuxt and SvelteKit, keep the key
unprefixed when only server code reads it; that keeps it out of the client bundle entirely,
which is strictly better.

---

## Client-side keys are public

Anything in a client bundle is readable by users. For a `read` key that is expected — it
exposes only your translation catalog, which ships in the page anyway. But:

- **Never ship a `write` key to the client.** Anyone could register phrases into your project.
- `ip_write` is the public-site answer, because the allow-list, not the secrecy of the key, is
  what gates writing.
- **Prefer server-side init** where the framework allows it, seeding the catalog to the client.

## Never commit keys

```gitignore
.env
.env.local
.env.*.local
!.env.example
```

Provide a checked-in `.env.example`:

```bash
# Write key in development; read-only or ip_write in production
VITE_LANGSYS_PROJECT_ID=your-project-uuid
VITE_LANGSYS_API_KEY=your-api-key
```

**A write grant is not an env var.** It is short-lived — minutes — so a build-time value is
one that has already expired. The app fetches one at runtime from your own backend.

## Checklist

- [ ] Prefix matches the bundler, or it is wired explicitly (Rollup, webpack)
- [ ] `read` or `ip_write` key in production config, never `write`
- [ ] Debug diagnostics off in production
- [ ] `.env` gitignored, `.env.example` committed
- [ ] No key literal anywhere in source
- [ ] No write grant in `.env` or any build-time config
- [ ] The project has a decided write path: discovery on an `ip_write` key for public pages, an
  allow-listed machine, or grants for signed-in users
