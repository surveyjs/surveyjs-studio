# 27. Branding and the licence key

Date: 2026-10-29

## Status

Accepted.

## Context

The self-hosted image (mode 2b) is free, and builds on commercial SurveyJS components: Survey Creator, the Dashboard and
the PDF export. The spec (spec-self-hosted.md › Shell, branding and licence; D20, D21) asks for:

- a `self-hosted` shell with the instance's name, logo and colours, and "Powered by SurveyJS" on every page;
- a licence key that unlocks the components while the branding shows (S24), and a paid key that lets the admin remove
  it (S25);
- the surveyjs.io-only features (the Embed tab, the API docs, API tokens) hidden outside the surveyjs.io shell (S26).

The branding-bound key was an open question of the spec. The decision (2026-10-29): the key is passed in the environment
(`SURVEYJS_LICENSE_KEY`) or another way; with a key, end users see no licence banners; "Powered by SurveyJS" is shown by
default and switched off by a setting; ordinary users get a special key shipped in the image or obtained from
surveyjs.io, and developers use their own key and may switch the mark off.

## Decision

- **The app does not inspect the key.** `SURVEYJS_LICENSE_KEY` is handed to the SurveyJS libraries as before; what a
  key allows, including whether it requires the branding, is the libraries' check. `/config.branding` therefore reports
  the brand and whether the mark shows (`poweredBy`), not the spec's `required`/`removable`.
- **`BRANDING=on|off`**, default `on`. `off` hides "Powered by SurveyJS" and is refused at start-up without a
  `SURVEYJS_LICENSE_KEY`: switching the mark off is for an admin with their own key.
- **The `self-hosted` shell** (`APP_SHELL=self-hosted`): `BRAND_NAME`, `BRAND_LOGO_URL` (https or a path on this site,
  what the pages' CSP loads), `BRAND_ACCENT_COLOR` (a CSS custom property), `TERMS_URL` and `PRIVACY_URL`. It frames
  every signed-in page, the sign-in, set-password and public results pages, and puts its footer under a running survey.
  It loads nothing from other sites.
- **Features by shell** (`/config.features`): `embed`, `apiDocs` and `apiTokens` are on only in `surveyjs-site`.
  The server does not register `/api/docs` elsewhere (`404`), and refuses `API_DOCS=true` there.

## Consequences

- When the libraries' branding-bound check exists, nothing in the app changes: the shipped key works only with the mark
  shown, and the libraries say so. If the app ever has to know the kind of key, one function feeding
  `branding.poweredBy` reads it.
- A shipped key with `BRANDING=off` starts (the app cannot tell it from a paid key); the libraries decide what the
  components show then. **Done in self-hosted Step 7** (the image): the image's key is its own variable,
  `SURVEYJS_IMAGE_LICENSE_KEY`. The key the app uses is `SURVEYJS_LICENSE_KEY`, else `SURVEYJS_IMAGE_LICENSE_KEY`.
  `BRANDING=off` requires a `SURVEYJS_LICENSE_KEY` that is set and differs from `SURVEYJS_IMAGE_LICENSE_KEY`. That
  keeps the rule meaningful without reading keys. It is not a security boundary (anyone can override an environment
  variable); the libraries' check is.
- studio.surveyjs.io keeps the `surveyjs-site` shell and is unchanged.
- The API tokens page is the hosted track's; its flag is reported now so the web app can hide it when it exists.

## Changed 2026-12-02: the image's key is an embedded-integration value

The shipped key exists and the app still does not inspect it. The image's `SURVEYJS_IMAGE_LICENSE_KEY` is
`embedded-studio`, a value SurveyJS reserves for its own integrations (from SurveyJS 3.2.8, so the app moved to 3.2.8).
It grants no licence. It changes what the libraries show instead of the licence banner:

- **Survey Creator and SurveyJS Dashboard** show a small "Powered by SurveyJS" card in the bottom-left corner, with a
  "White-label options" link to `https://surveyjs.io/studio#white-label`, instead of the full-width "developer
  license is required" row. The user can close the card; it comes back on the next page load.
- **The app's own "Powered by SurveyJS"** (the shell's footer, `BRANDING=on`) is unchanged and shows as well.
- **A white-label key** in `SURVEYJS_LICENSE_KEY` (with `BRANDING=off`) is a real licence: the libraries show neither
  the card nor the banner. The `BRANDING=off` rule above is unchanged.
