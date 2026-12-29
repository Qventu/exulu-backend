# IMP artifact UX skill

Use this for HTML artifacts, including prototypes and standalone tools. Default
to the bundled daisyUI controls. Preserve an existing design system and honor
explicit instructions about brand, style, library or plain HTML. In those cases
use the relevant interaction and accessibility guidance and skip the builder if
it conflicts. Leave imported files and unrelated documents alone.

## Design for this job

1. Name the audience, decision, real inputs and next action. Use the user's
   vocabulary, language, units and dates. Keep the primary task on the first
   screen. Use an honest empty state when data is missing. Label demonstrations.
2. Choose a structure before colors. Sketch two arrangements mentally. Prefer
   the one with fewer steps, visible context and a clear next action.
   - **Review many records** with a searchable queue beside one detail view.
     Keep the selection and filters. Stack or drill in with Back on a narrow
     screen. See `examples/invoices.html`.
   - **Understand a trend or route** with a directly labelled chart, scale,
     takeaway and accessible values. Use a zero baseline for bars. Provide
     units, sources and dates when known. See `examples/walk.html`.
   - **Configure or estimate** with related fields together, a live result and
     an explanation of what changes it. See `examples/print.html`.
   - **Read or research** with a clear title, answer first, short sections
     and evidence next to the relevant claim. Reveal secondary detail with
     native `details`. Give comparisons shared aligned columns.
3. Pick one visual idea from the material itself. A route profile, invoice
   line items or a physical print preview earns its space. Avoid automatic
   sidebars, equal card grids, gradients, generic metric strips, emoji icons,
   decoration above every heading and controls with no behavior.
4. Choose ink, surface, accent and status colors and one type family or a
   complementary pair. Use consistent spacing, restrained hierarchy, aligned
   edges, short paragraphs and tabular figures. Let the main workspace fill
   the frame. Limit text line length, not the entire application.

## Build one offline file

Paths below are relative to the installed skill. In the IMP sandbox use
`kit=skills/.imp-artifact-apps`. Locally set `kit` to this skill's absolute
directory. Read one relevant example as source. Adapt the structure and copy
to the task. Avoid reading the bundled CSS or built HTML into context.

```sh
kit=skills/.imp-artifact-apps
node "$kit/scripts/build-ui.cjs" > report.html <<'HTML'
<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Report</title>
<!-- imp-ui -->
<style>:root { --color-primary: #006356; } main { padding: var(--gutter); }</style>
</head><body><main class="stack"><h1>Report</h1>
<!-- Replace this with the task, content and working controls. -->
</main></body></html>
HTML
```

The builder replaces the marker with licensed daisyUI 5 CSS, IMP defaults and
`ImpUI` before your styles. For an existing source file run
`node "$kit/scripts/build-ui.cjs" source.html > output.html` with **different**
paths. Keep a working source under `.cache/` in the sandbox if iterating.
To recover source from a built file, replace the whole block from
`<!-- imp-ui:start -->` through `<!-- imp-ui:end -->` with `<!-- imp-ui -->`.
Deliver the built HTML only. Do not fetch dependencies. For live IMP data
follow SKILL.md and start from templates/app.html. For static apps skip the
identity handshake. Use textContent for untrusted text.

**Included components** are `btn` with `btn-primary`, `btn-outline`, `btn-ghost`
or `btn-error`, `input`, `textarea`, `select`, `checkbox`, `radio`, `range`,
`table`, `badge`, `alert`, `modal`, `loading` and `progress`. Use semantic HTML.
IMP adds `stack`, `row`, `field`, `muted` and `--gutter`. Write actual CSS for
layout, icons and charts. Tailwind utility classes are not bundled. Override
`--color-primary` together with `--color-primary-content`, plus
`--color-base-100`, `--color-base-content`, `--muted` and radii as needed.

## Behavior people can rely on

- **Consequential actions** need a specific title, affected object, amount or
  scope, consequence and explicit verb. Localize Cancel too. Only proceed on
  true. The native modal focuses Cancel, supports Escape and returns focus.
  If a row disappears, move focus to the next logical place. Use red only
  for destructive actions. Ordinary reversible actions should be immediate
  with Undo where useful. A visual dialog never substitutes for IMP approvals.
  ```js
  const ok = await ImpUI.confirm({ title: "Delete March draft?",
    detail: "All 12 entries will be removed permanently.",
    cancel: "Cancel", action: "Delete draft", destructive: true });
  if (!ok) return;
  ```
- **Search** needs a visible label, result count in a mounted `role="status"`
  region, a distinct no-match message and a clear action. Name active
  filters. Use sort buttons and aria-sort on sortable table headers.
- **Forms** need persistent labels, sensible defaults, examples and inline
  validation linked with aria-describedby and aria-invalid. Preserve inputs
  on failure. Focus the first error. Disable repeat submits during writes.
  Announce success only after confirmation. Use `ImpUI.status(region, text)`
  on a mounted status element. Keep errors visible with a recovery action.
- **Live data** needs distinct loading, no access, no records, retryable
  error and expired-session states where applicable. Keep context during
  refresh. Never invent results or claim a local change was saved remotely.
- **Access** comes first. Use native controls, meaningful names, logical tab
  order, visible focus, comfortable 44px touch targets, text contrast of
  at least 4.5:1 and non-color cues. Label icon buttons. Avoid hover-only
  actions. Respect reduced motion. Handle long names and large text.

## Inspect and iterate

Try wide and narrow frames (including 320px), keyboard-only use, a populated
view, no matches or validation, Cancel/Escape, and the completion state.
Check clipping, overflow, legibility, focus, awkward gaps and what dominates
the first screen. Fix the biggest issue and repeat the same check.

When offered, use `sidekick_artifact_screenshot` on the **built** file.
For example, replay the following on a built copy of the invoice example.

```json
{"filename":"invoices.html","width":390,"height":844,"steps":[{"action":"fill","selector":"#search","value":"Harbour"},{"action":"click","selector":"#list button"},{"action":"click","selector":"#approve"}]}
```

Each capture starts fresh in the open IMP tab. Replay the whole sequence.
The sandbox blocks external resources and receives no viewer credentials.
Use canvas previews to check layout and visible state. Native controls,
scrolling and some CSS can differ. The steps simulate clicks, form changes
and Enter, Space or Escape. Check focus, hover and keyboard navigation
separately. Never claim a visual check when no image arrived.

For connected apps pass `sampleResponses` with synthetic
GraphQL response bodies as JSON strings in request order. For example
`["{\"data\":{\"orders_itemsPagination\":{\"items\":[],\"pageInfo\":{\"itemCount\":0}}}}"]`
simulates an empty orders list. Use `[]` for signed out. Omit the field for
standalone apps or to inspect the connecting state. Keep sample records
out of the published file. Only a real viewer can verify live data. For local
builds use a browser if available. State accurately what you could verify.
