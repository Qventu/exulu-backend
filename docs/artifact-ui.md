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

Deploy the matching frontend and backend together. A signed-in Sidekick tab
advertises canvas capture for streamed turns. The backend needs no browser
binary, remote browser, or new service. Legacy browser settings are ignored.
The tool is omitted on older clients and unattended runs. The UX guide and
builder work independently. Reviewing the image requires a vision model.

### How it works

1. Sidekick reads one session-root HTML file up to 8 MiB. A transient event in
   the existing chat stream carries the HTML, sample responses, viewport, steps
   and a one-time request ID. This event is excluded from saved messages.
2. The tab lazily loads the renderer. It creates fresh opaque-origin frames
   with a restrictive content security policy. The artifact receives no IMP
   token, session ID, callback URL or request ID. Only the artifact is captured.
3. The frame replays up to 16 steps, serializes the DOM into an SVG and draws it
   to canvas. The tab sends a JPEG and thumbnail over an authenticated POST.
   The server checks the request ID, user, session and image dimensions. The
   request expires after 15 seconds or when the stream disconnects.
4. The next model step receives the larger JPEG temporarily. Chat displays
   progress and keeps a clickable preview up to 512 px and 32 KiB including the
   data URL. Anyone with access to the conversation can see that preview.
   Use synthetic examples in steps and fixtures. Keep sensitive data out of
   screenshots.

Pending requests live in the process handling the chat. On multi-worker
deployments, route the chat and its callback to the same worker using the
Session header. Allow streaming without buffering and allow the authenticated
POST to `/sidekick/artifacts/capture/:id`. Failed captures leave the review
incomplete and do not block delivery.

### What the preview can verify

Use 320–1600 by 320–1200 CSS pixels. Check spacing, clipping, legibility, empty
states, validation and confirmation dialogs. Steps support click, fill,
select, scroll, waitFor and synthetic Enter, Space or Escape. Each call starts
fresh. Omit `sampleResponses` for standalone artifacts. An empty array simulates
denied identity. A non-empty array provides a synthetic viewer and up to eight
mock GraphQL response bodies in request order for the kit's `fetch` calls.

Canvas approximates the layout. External resources are blocked, and native
controls, focus, scrolling, animation and some CSS may look different.
Verify keyboard navigation, hover, real permissions, persistence and live
integrations separately in a real session.

## Development

- Run `npm run preview:artifacts` to build the sample HTML files and
  `scenarios.json` in a temporary directory. Each scenario is an input to
  `captureArtifact` in the frontend's `lib/sidekick/artifact-capture.ts`.
- Edit the skill source under `src/skills/bundled/imp-artifact-apps`. Run
  `npm run generate:bundled-skills` after any change. The bundle sync test
  checks the committed output.
- To refresh the vendored CSS, review the pinned version and component list in
  `scripts/vendor-artifact-ui.sh`, run it with `sh`, regenerate the skill and
  rerun the previews. The compressed asset includes the upstream MIT notice.
