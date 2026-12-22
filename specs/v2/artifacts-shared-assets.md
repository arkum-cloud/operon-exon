# Shared Artifact Assets

Status: **Implemented.**

## Purpose

An artifact page is one HTML file. When several artifacts embed the same large script — the diagram renderer is the motivating case — every page carries its own copy, and the artifact store grows by megabytes per page.

`GET /api/experimental/artifacts/_shared/*` serves such a script once from a flat directory under the artifacts root. Pages load it as a normal `<script src="/api/experimental/artifacts/_shared/<name>.<hash>.js">`. The name is hashed by content, so the file never changes under a given URL and the server can let clients cache it for a year.

## Code paths

| Concern                  | Path                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| Endpoint declaration     | `packages/protocol/src/groups/artifact.ts` (`artifacts.shared`)                               |
| HTTP handler and headers | `packages/server/src/handlers/artifact.ts` (`shared`, `extractSharedName`)                    |
| Raw route binding        | `packages/server/src/handlers/persistent-pty.ts` (`.handleRaw("artifacts.shared", …)`)        |
| Reading the file         | `packages/core/src/artifact.ts` (`readSharedFile`, `SharedDirName`, `SharedFileMissingError`) |
| Request-site exemption   | `packages/server/src/request-site.ts` (`ARTIFACT_VIEW`)                                       |
| Effect client omission   | `packages/protocol/src/client.ts` (`effectOmitEndpoints`)                                     |
| Regression test          | `packages/server/test/artifact.test.ts`                                                       |

The endpoint lives in the `server.experimental` group and is omitted from the Effect client for the same reason as `artifacts.view`: it returns bytes, not a decoded value.

## Invariants

**Files live in one flat directory.** They are read from `<global.data>/artifacts/_shared/<name>`. `/` and `\` in a name are rejected with `InvalidError`, so there are no subpaths and nothing in the request can reach outside `_shared`. `path.join` alone is not treated as safe: the flat check runs before the path is built, and `normalizePath` still rejects `.`, `..`, and empty segments.

**The response carries no location query and no Location scoping.** Artifact HTML runs in a sandboxed frame with an opaque origin, so its subresource requests cannot attach the `location` query that the other artifact endpoints use. Requiring one would make the script impossible to load from the page that needs it. The handler reads the global `_shared` directory directly and never resolves a Location.

**The request is exempt from the cross-site rejection.** Requests from a sandboxed opaque-origin page arrive labelled cross-site, like requests from another site. `ARTIFACT_VIEW` therefore matches `_shared` alongside `<artifactID>/view`; without it the middleware answers 403 before the handler runs.

**The URL is immutable.** The reader does not verify the hash in the name — the writer does, by hashing the content it stores. That is what makes `cache-control: public, max-age=31536000, immutable` honest: the same URL must always yield the same bytes. A changed script needs a new file name, never an overwrite in place.

**HTML keeps its own caching rules.** Artifact entry HTML is still served `private, no-cache`; only `_shared` responses are public and immutable. The handler also sets `access-control-allow-origin: *` and `x-content-type-options: nosniff`, and the content type is derived from the file extension.

**A page that loads an external script needs `'self'` in its own CSP.** Artifacts that ship a `<meta http-equiv="Content-Security-Policy">` must list `script-src 'self' 'unsafe-inline'`; `'unsafe-inline'` alone blocks the external tag. Artifacts without a meta CSP need no change. This was checked in Chromium against a sandboxed opaque-origin frame — the `'self'` source matches the page's own URL there.

## Failure modes

| Condition                                                 | Result                                                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| File is missing from `_shared`                            | `404`, body message `Shared artifact file not found: <name>`                                               |
| Name contains `/` or `\`                                  | `400`, message `Shared artifact files are flat: "<name>"`, `kind: "artifact_invalid"`, `field: "path"`     |
| Name is empty, `.`, or `..`                               | `400`, message `Invalid artifact file path: "<name>"` or `Artifact file path must stay relative: "<name>"` |
| Page CSP lacks `'self'` in `script-src`                   | Browser console reports a CSP violation; the diagram script never runs, page renders unstyled or empty     |
| Script loads 404 because the server predates the endpoint | Same symptom as a missing file: the page renders without the library                                       |

The last row is the deployment failure seen in practice: migrating artifact HTML before the server implements `artifacts.shared` breaks rendering until the service is rebuilt and restarted. Deploy the server first, or in the same step.

## Known limits

- The server does not garbage-collect `_shared`. Removing a script while a page still references it produces a 404 with no fallback.
- No automatic writer exists: the directory and the content-hashed names are produced by whatever migrates the artifacts (in practice a one-off script). There is no CLI or API to upload a shared file.
- Hashed names are a convention, not an enforced format. A file stored under a non-hashed name is served with the same immutable header and can be cached stale if it is ever overwritten.
- Artifacts are not updated by the endpoint. An artifact that gains or loses a shared script only changes its own HTML.
- Not verified on hardware for anything beyond the local Node server and Chromium; other clients depend only on the HTTP contract, not on rendering.
