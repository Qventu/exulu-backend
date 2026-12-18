import { parseActionsYaml, ACTIONS_MAX_BYTES } from "./schema";

const VALID = `version: 1
actions:
  export:
    description: Writes the workbook.
    run: python3 "$EXULU_SKILL_DIR/scripts/export.py"
    inputs:
      pitch: { type: item, context: mv_pitches, fields: [felder] }
      note: { type: text, required: false }
`;

describe("parseActionsYaml", () => {
  test("valid file", () => {
    const r = parseActionsYaml(VALID);
    expect(r.ok && r.actions.export.timeoutSeconds).toBe(60);
    expect(r.ok && r.actions.export.kind).toBe("run");
    expect(r.ok && r.actions.export.inputs.note).toEqual({ type: "text", required: false });
    expect(r.ok && r.actions.export.inputs.pitch).toEqual({
      type: "item",
      context: "mv_pitches",
      fields: ["felder"],
    });
  });

  test("text input is required by default", () => {
    const r = parseActionsYaml(VALID.replace(", required: false", ""));
    expect(r.ok && (r.actions.export.inputs.note as any).required).toBe(true);
  });

  test("items input accepts a fixed where object", () => {
    const r = parseActionsYaml(
      VALID.replace("note:", "rows: { type: items, context: c, where: { status: open } }\n      note:"),
    );
    expect(r.ok && r.actions.export.inputs.rows).toEqual({
      type: "items",
      context: "c",
      where: { status: "open" },
    });
  });

  test("timeout_seconds maps to timeoutSeconds", () => {
    const r = parseActionsYaml(VALID.replace("    inputs:", "    timeout_seconds: 300\n    inputs:"));
    expect(r.ok && r.actions.export.timeoutSeconds).toBe(300);
  });

  test.each([
    ["wrong version", VALID.replace("version: 1", "version: 2")],
    ["unknown top-level key", VALID + "extra: 1\n"],
    ["unknown action key", VALID.replace("    run:", "    rnu: x\n    run:")],
    ["bad action name", VALID.replace("  export:", "  Export-1:")],
    ["unknown input type", VALID.replace("type: text", "type: file")],
    ["item without context", VALID.replace("context: mv_pitches, ", "")],
    ["timeout above 300", VALID.replace("    inputs:", "    timeout_seconds: 301\n    inputs:")],
    ["timeout zero", VALID.replace("    inputs:", "    timeout_seconds: 0\n    inputs:")],
    ["not yaml", "{{{"],
    ["oversized", VALID + "#".repeat(ACTIONS_MAX_BYTES)],
  ])("refuses: %s", (_n, text) => {
    const r = parseActionsYaml(text);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.length).toBeGreaterThan(0);
  });

  test("accepts exactly 20 actions and refuses 21", () => {
    const build = (n: number) =>
      "version: 1\nactions:\n" +
      Array.from({ length: n }, (_, i) => `  a${i}:\n    description: d\n    run: echo\n`).join("");
    expect(parseActionsYaml(build(20)).ok).toBe(true);
    const r = parseActionsYaml(build(21));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.length).toBeGreaterThan(0);
  });
});

const REQ = (extra = "", over: { method?: string; url?: string; inputs?: string } = {}) => `version: 1
actions:
  find:
    description: Find a contact.
    inputs:
${over.inputs ?? "      email: { type: text }"}
    request:
      method: ${over.method ?? "GET"}
      url: ${over.url ?? "https://api.example.com/v1/contacts/{{input:email}}"}
${extra}`;

const parseReq = (text: string) => {
  const r = parseActionsYaml(text);
  return r.ok ? (r.actions.find as any) : r;
};

describe("request actions", () => {
  test("a request action parses with the defaults", () => {
    const a = parseReq(REQ());
    expect(a).toEqual({
      kind: "request",
      description: "Find a contact.",
      request: {
        method: "GET",
        url: "https://api.example.com/v1/contacts/{{input:email}}",
        headers: {},
        query: {},
        changesData: false,
      },
      result: { maxChars: 8000 },
      timeoutSeconds: 30,
      inputs: { email: { type: "text", required: true } },
    });
  });

  test("POST defaults to changing data and may be declared read-only", () => {
    expect(parseReq(REQ("", { method: "POST" })).request.changesData).toBe(true);
    expect(parseReq(REQ("      changes_data: false\n", { method: "POST" })).request.changesData).toBe(false);
    expect(parseReq(REQ("      changes_data: true\n", { method: "POST" })).request.changesData).toBe(true);
  });

  test("changes_data: true on GET is refused; false on PUT, PATCH, DELETE is refused", () => {
    expect(parseReq(REQ("      changes_data: true\n")).ok).toBe(false);
    expect(parseReq(REQ("      changes_data: false\n")).request.changesData).toBe(false);
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect(parseReq(REQ("", { method })).request.changesData).toBe(true);
      expect(parseReq(REQ("      changes_data: false\n", { method })).ok).toBe(false);
    }
  });

  test("both run and request is refused", () => {
    const both = REQ().replace("    request:", "    run: echo\n    request:");
    expect(parseActionsYaml(both).ok).toBe(false);
  });

  test("neither run nor request is refused", () => {
    expect(parseActionsYaml("version: 1\nactions:\n  a:\n    description: d\n").ok).toBe(false);
  });

  test.each([
    ["http scheme", "http://api.example.com/x"],
    ["placeholder in the host", "https://{{input:email}}.example.com/x"],
    ["placeholder as the whole host", "https://{{input:email}}/x"],
    ["placeholder in the port", "https://api.example.com:{{input:email}}/x"],
    ["placeholder right after the host, before ?", "https://api.example.com{{input:email}}/x"],
    ["user:pass@", "https://user:pass@api.example.com/x"],
    ["user@ only", "https://user@api.example.com/x"],
    ["wildcard host", "https://*.example.com/x"],
    ["ipv4 literal", "https://127.0.0.1/x"],
    ["ipv4 literal obfuscated", "https://0x7f.1/x"],
    ["ipv6 literal", "https://[::1]/x"],
    ["no host", "https:///x"],
    ["no scheme", "api.example.com/x"],
    ["fragment", "https://api.example.com/x#y"],
    ["backslash makes another host", "https://evil.com\\.api.example.com/x"],
    ["percent-encoded dot in host", "https://api%2Eexample.com/x"],
    ["ideographic full stop", "https://api\u3002example.com/x"],
    ["tab inside the host", "https://api.exa\tmple.com/x"],
    ["trailing dot", "https://api.example.com./x"],
    ["IDN look-alike", "https://api.ex\u0430mple.com/x"],
    ["upper-case host", "https://API.example.com/x"],
    ["upper-case scheme", "HTTPS://api.example.com/x"],
    ["single-label host", "https://localhost/x"],
    ["literal dot-dot segment", "https://api.example.com/v1/../admin"],
    ["literal encoded dot-dot segment", "https://api.example.com/v1/%2e%2E/admin"],
    ["backslash turns into a slash (..\\)", "https://api.example.com/v1/..\\admin"],
    ["tab inside a dot segment", "https://api.example.com/v1/.\t./admin"],
    ["newline inside a dot segment", "https://api.example.com/v1/.\n./a"],
    ["space in the path", "https://api.example.com/v1/a b"],
    ["quote in the path (normalised by the parser)", "https://api.example.com/v1/a\"b"],
    ["literal dot segment", "https://api.example.com/v1/./x"],
    ["placeholder in a URL query name", "https://api.example.com/x?{{input:email}}=1"],
  ])("refuses the URL: %s", (_n, url) => {
    expect(parseReq(REQ("", { url: JSON.stringify(url) })).ok).toBe(false);
  });

  test("a path input must be required; an optional one is allowed in a query", () => {
    const opt = "      email: { type: text, required: false }";
    expect(parseReq(REQ("", { inputs: opt })).ok).toBe(false);
    expect(
      parseReq(REQ("      query:\n        e: \"{{input:email}}\"\n", { inputs: opt, url: "https://api.example.com/x" })).kind,
    ).toBe("request");
  });

  test("an explicit default port gets its own message", () => {
    const r = parseActionsYaml(REQ("", { url: "https://api.example.com:443/x" }));
    expect(!r.ok && r.error).toContain("leave out the default port :443");
  });

  test("an optional input in a header value is refused", () => {
    const opt = "      email: { type: text, required: false }";
    expect(parseReq(REQ('      headers:\n        If-Match: "{{input:email}}"\n', { inputs: opt, url: "https://api.example.com/x" })).ok).toBe(false);
    expect(parseReq(REQ('      headers:\n        If-Match: "{{input:email}}"\n', { url: "https://api.example.com/x" })).kind).toBe("request");
  });

  test("a GET with a body is refused", () => {
    expect(parseReq(REQ("      body: hello\n")).ok).toBe(false);
    expect(parseReq(REQ("      body: hello\n", { method: "POST" })).kind).toBe("request");
  });

  test("a port is allowed", () => {
    expect(parseReq(REQ("", { url: "https://api.example.com:8443/x" })).request.url).toBe(
      "https://api.example.com:8443/x",
    );
  });

  test("{{key:NAME}} is refused in the path, the body and a run command", () => {
    expect(parseReq(REQ("", { url: JSON.stringify("https://api.example.com/{{key:TOKEN}}/x") })).ok).toBe(false);
    expect(
      parseReq(REQ("      body:\n        t: \"{{key:TOKEN}}\"\n", { method: "POST" })).ok,
    ).toBe(false);
    expect(
      parseReq(REQ("      body: \"{{key:TOKEN}}\"\n", { method: "POST" })).ok,
    ).toBe(false);
    expect(
      parseActionsYaml('version: 1\nactions:\n  a:\n    description: d\n    run: "curl {{key:TOKEN}}"\n').ok,
    ).toBe(false);
  });

  test("{{key:NAME}} is accepted in a header value, a query value and the URL's own query", () => {
    const ok1 = parseReq(REQ('      headers:\n        Authorization: "Bearer {{key:TOKEN}}"\n'));
    expect(ok1.request.headers).toEqual({ Authorization: "Bearer {{key:TOKEN}}" });
    const ok2 = parseReq(REQ('      query:\n        api_key: "{{key:TOKEN}}"\n'));
    expect(ok2.request.query).toEqual({ api_key: "{{key:TOKEN}}" });
    const ok3 = parseReq(REQ("", { url: JSON.stringify("https://api.example.com/x?k={{key:TOKEN}}") }));
    expect(ok3.request.url).toBe("https://api.example.com/x?k={{key:TOKEN}}");
  });

  test("a key name must match ^[A-Za-z_][A-Za-z0-9_]*$", () => {
    expect(parseReq(REQ('      headers:\n        X: "{{key:1BAD}}"\n')).ok).toBe(false);
    expect(parseReq(REQ('      headers:\n        X: "{{key:bad-name}}"\n')).ok).toBe(false);
    expect(parseReq(REQ('      headers:\n        X: "{{key:_ok1}}"\n')).kind).toBe("request");
  });

  test("any other {{...}} is refused", () => {
    for (const t of ["{{ input:email }}", "{{foo}}", "{{input:}}", "{{input:Email}}", "{{secret:X}}", "{{input:email"]) {
      expect(parseReq(REQ(`      headers:\n        X: ${JSON.stringify(t)}\n`)).ok).toBe(false);
    }
  });

  test("{{input:x}} must name a declared text input", () => {
    expect(parseReq(REQ("", { url: JSON.stringify("https://api.example.com/{{input:nope}}") })).ok).toBe(false);
    expect(
      parseReq(REQ("", { inputs: "      email: { type: item, context: c }" })).ok,
    ).toBe(false);
    expect(
      parseReq(REQ("", { inputs: "      email: { type: text }\n      other: { type: items, context: c }" })).ok,
    ).toBe(false);
  });

  test("result rules", () => {
    const withResult = (r: string) => REQ() + `    result:\n${r}`;
    expect(parseReq(withResult("      max_chars: 40000\n")).result).toEqual({ maxChars: 40000 });
    expect(parseReq(withResult("      max_chars: 40001\n")).ok).toBe(false);
    expect(parseReq(withResult("      max_chars: 0\n")).ok).toBe(false);
    expect(parseReq(withResult("      fields: [a.b, c_d.e1]\n")).result).toEqual({
      maxChars: 8000,
      fields: ["a.b", "c_d.e1"],
    });
    for (const bad of ["a..b", ".a", "a.", "a b", "a[0]"]) {
      expect(parseReq(withResult(`      fields: [${JSON.stringify(bad)}]\n`)).ok).toBe(false);
    }
  });

  test("header names Host, Content-Length, Transfer-Encoding, Connection and Cookie are refused", () => {
    for (const h of ["Host", "content-length", "TRANSFER-ENCODING", "Connection", "Cookie"]) {
      expect(parseReq(REQ(`      headers:\n        ${h}: x\n`)).ok).toBe(false);
    }
    expect(parseReq(REQ(`      headers:\n        Accept: application/json\n`)).kind).toBe("request");
  });

  test("timeout: default 30, maximum 60 for a request action", () => {
    expect(parseReq(REQ("", {}).replace("    request:", "    timeout_seconds: 60\n    request:")).timeoutSeconds).toBe(60);
    expect(parseReq(REQ("", {}).replace("    request:", "    timeout_seconds: 61\n    request:")).ok).toBe(false);
  });

  test("result is refused on a run action", () => {
    expect(
      parseActionsYaml("version: 1\nactions:\n  a:\n    description: d\n    run: echo\n    result: {}\n").ok,
    ).toBe(false);
  });

  test("an existing file with only run actions parses to kind run with the same fields as before", () => {
    const r = parseActionsYaml(VALID);
    expect(r.ok && r.actions.export).toEqual({
      kind: "run",
      description: "Writes the workbook.",
      run: 'python3 "$EXULU_SKILL_DIR/scripts/export.py"',
      timeoutSeconds: 60,
      inputs: {
        pitch: { type: "item", context: "mv_pitches", fields: ["felder"] },
        note: { type: "text", required: false },
      },
    });
  });

  test("a placeholder in a body key is refused", () => {
    expect(
      parseReq(REQ('      body:\n        "{{input:email}}": 1\n', { method: "POST" })).ok,
    ).toBe(false);
  });
});
