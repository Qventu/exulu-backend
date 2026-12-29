# IMP HTML artifacts

Sidekick and other agents with an active session file sandbox get the
[built-in UX guide](../src/skills/bundled/imp-artifact-apps/references/ui-ux.md).
It applies to HTML artifact creation and design reviews. The prompt defers to
explicit requests and existing styles. Nothing rewrites uploaded HTML, published
shares, or files written by unrelated tools. A model can still deviate from
the guide.

## Why daisyUI

The [Untitled UI comparison](https://www.untitledui.com/blog/vibe-coding-libraries)
was the starting point. The deciding constraint is that an IMP session can
produce a single HTML file without downloading or installing anything.

| Candidate | Fit for the IMP |
| --- | --- |
| [Untitled UI React](https://www.untitledui.com/react/docs/installation) and [shadcn/ui](https://ui.shadcn.com/docs/installation/manual) | Good options for an existing local React build. Both involve a build toolchain for their usual setup. |
| [Flowbite](https://flowbite.com/docs/getting-started/quickstart/) | Works with HTML. Its standard interactive components add a JavaScript runtime. |
| [Basecoat](https://basecoatui.com/installation/) | Ships compiled CSS. Individual components can also be integrated in a Tailwind build. |
| [daisyUI](https://daisyui.com/docs/config/) | The npm package supplies component CSS files we can select and ship offline. The [modal](https://daisyui.com/components/modal/) supports native dialog behavior. |

The kit includes a light theme, native controls, CSS variables and an
asynchronous confirmation helper. Each app owns its layout. The guide draws on
[UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) for the
practice of selecting a design for the audience and task before writing UI.
It is an IMP-specific guide with no third-party skill installer, Python runtime
or remote catalog. Interaction references include the
[WAI dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/),
[GOV.UK warning buttons](https://design-system.service.gov.uk/components/button/#warning-buttons)
and [WCAG status messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html).

## Delivery

The backend embeds the kit with `imp-artifact-apps`. A cold file sandbox
gets a read-only copy at `skills/.imp-artifact-apps`, separate from registry
skills. This adds no actions, credentials or file tools. The normal Skills
registry seeder distributes the same assets to local clients on instances with
file storage. After upgrading the backend, refresh an existing Claude Code
installation with `imp update imp-artifact-apps` or install it with
`imp install imp-artifact-apps` using the configured IMP helper. A custom
registry skill with the same name is left alone. Local builds require Node.js.

## Sidekick visual review

Visual review requires a vision model and a browser engine somewhere in the
deployment. The IMP application server can run without browser binaries when
it connects to a dedicated Playwright service. There is no public fallback
service and no screen sharing from the person's device. If no engine is
available, the tool reports that it could not render the artifact. The UX
guide and HTML builder still work.

### Choose where the browser runs

| Setup | Backend settings |
| --- | --- |
| Local, automatic (default) | Leave both settings unset. Try sandboxed Chromium, then Playwright Firefox on launch failure. |
| Local, one engine | Set `EXULU_ARTIFACT_BROWSER=firefox` or `EXULU_ARTIFACT_BROWSER=chromium`. No fallback. |
| Dedicated browser service | Set `EXULU_ARTIFACT_BROWSER_WS_ENDPOINT` to its private Playwright WebSocket endpoint. Set `EXULU_ARTIFACT_BROWSER` to match the service. Remote defaults to Chromium. No local fallback. |

For local use, install the matching [Playwright browser build](https://playwright.dev/docs/browsers)
and system libraries in the runtime image or cache visible to the backend
service user. Install either one, or both for automatic fallback.

```sh
npx playwright-core install firefox
npx playwright-core install --only-shell chromium
```

Use Playwright's own Firefox build. A managed Chromium executable can be
selected with `EXULU_ARTIFACT_CHROMIUM`. Local Chromium always requests
sandboxing. Run as a non-root user with sandbox support.

For a separate service, use the [Playwright protocol](https://playwright.dev/docs/api/class-browsertype#browser-type-connect)
with matching major and minor versions of Playwright on both ends. The
service receives artifact HTML and synthetic inputs. Use only a trusted
service within the deployment's data boundary. Supply its endpoint via the
backend secret manager. The address grants browser control and is excluded
from the skill environment. Use authenticated `wss://` for remote connections.
Plain `ws://` is accepted only on loopback. A CDP endpoint is incompatible.
The service owns the browser launch settings, including sandboxing, a clean
environment and disabling WebRTC. Do not expose a regular user's browser.

For both configurations, isolate untrusted workloads and restrict egress
at the OS or container level. See [Playwright's container guidance](https://playwright.dev/docs/docker).

### What users and the model see

`sidekick_artifact_screenshot` reads one session-root HTML file up to 8 MiB.
It uses a fresh offline context and an opaque-origin frame for each capture.
It accepts 320–1600 by 320–1200 CSS pixels and up to 16 replay steps.
Sidekick shows “Taking screenshot…” and then a clickable preview with
filename, viewport dimensions and browser. Each capture stays separate.
Deploy the matching frontend to display the preview. Errors and interrupted
captures have their own status.

The model sees the full JPEG temporarily through the tool image channel.
The tool result saves a smaller JPEG (up to 512 px on its longest edge and
32 KiB including the data URL) with the conversation. Anyone with access to
that history may see it, including after reload. Enlarging the thumbnail uses
the saved preview. The model receives only the short report as tool text.
Use synthetic examples in steps and fixtures, and keep sensitive data out
of screenshots.

Omit `sampleResponses` for standalone artifacts. An empty array simulates
denied identity. A non-empty array provides a synthetic viewer and up to eight
mock GraphQL response bodies in request order for the kit's `fetch` calls.
No real IMP session is handed
to the frame. Use a separate live test to verify real identity, permissions,
persistence, and network integrations.

## Development

- Run `npm run preview:artifacts` to build the three examples in a new
  temporary directory, exercise the screenshot renderer and save the captures
  and thumbnails. Set `EXULU_ARTIFACT_BROWSER=firefox` to check Firefox alone.
- Edit the skill source under `src/skills/bundled/imp-artifact-apps`. Run
  `npm run generate:bundled-skills` after any change. The bundle sync test
  checks the committed output.
- To refresh the vendored CSS, review the pinned version and component list in
  `scripts/vendor-artifact-ui.sh`, run it with `sh`, regenerate the skill and
  rerun the previews. The compressed asset includes the upstream MIT notice.
