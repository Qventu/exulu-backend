import { BlockedAddressError } from "@SRC/exulu/net/public-address";
import { GuardedFetchError, type GuardedResponse } from "@SRC/exulu/net/guarded-fetch";
import { createReadWebPageTool, pageToText, readWebPageTools, READ_WEB_PAGE_TOOL_ID } from "./read-web-page";

const page = (over: Partial<GuardedResponse> & { text?: string }): GuardedResponse => ({
  finalUrl: "https://example.com/final",
  status: 200,
  contentType: "text/html; charset=utf-8",
  body: Buffer.from(over.text ?? "", "utf-8"),
  truncated: false,
  ...over,
});

const run = (fetchPage: any, params: Record<string, unknown> = { url: "https://example.com/a" }) =>
  (createReadWebPageTool({ fetchPage }) as any).tool.execute({ user: { id: 1 }, ...params }, {}) as Promise<any>;

/** The page text is the part of `result` after the header lines (the text is sent once, inside `result`). */
const bodyOf = (out: any): string => out.result.slice(out.result.indexOf("\n\n") + 2);

const HTML = `<html><head><title>Hello Page</title><style>.x{color:red}</style></head><body>
<nav>NAVTEXT</nav><h1>Main heading</h1><p>Read <a href="https://example.com/more">the more page</a> now.</p>
<script>var secretScript = 1;</script><footer>FOOTERTEXT</footer></body></html>`;

describe("read_web_page", () => {
  it("registers the tool with its id and name", () => {
    expect(READ_WEB_PAGE_TOOL_ID).toBe("read_web_page");
    expect(readWebPageTools).toHaveLength(1);
    expect(readWebPageTools[0].id).toBe("read_web_page");
    expect(readWebPageTools[0].name).toBe("Read Web Page");
  });

  it("returns title, final URL and the readable text of an HTML page as markdown", async () => {
    const out = await run(async () => page({ text: HTML }));
    expect(out.type).toBe("web_page");
    expect(out.title).toBe("Hello Page");
    expect(out.url).toBe("https://example.com/final");
    expect(bodyOf(out)).toContain("Main heading");
    expect(bodyOf(out)).toContain("[the more page](https://example.com/more)");
    expect(bodyOf(out)).not.toContain("secretScript");
    expect(bodyOf(out)).not.toContain("color:red");
    expect(bodyOf(out)).not.toContain("NAVTEXT");
    expect(bodyOf(out)).not.toContain("FOOTERTEXT");
    expect(out.result).toContain("Hello Page");
    expect(out.result).toContain("https://example.com/final");
  });

  it("pageToText works directly", () => {
    const { title, markdown } = pageToText(HTML);
    expect(title).toBe("Hello Page");
    expect(markdown).toContain("Main heading");
  });

  it("plain text is returned as it is", async () => {
    const out = await run(async () => page({ contentType: "text/plain", text: "just *some* text\nline two" }));
    expect(out.type).toBe("web_page");
    expect(bodyOf(out)).toBe("just *some* text\nline two");
  });

  it("text is cut at 20,000 characters by default and says so", async () => {
    const out = await run(async () => page({ contentType: "text/plain", text: "a".repeat(30_000) }));
    expect(bodyOf(out)).toHaveLength(20_000);
    expect(out.truncated).toBe(true);
    expect(out.result).toMatch(/cut|shortened|truncated/i);
  });

  it("max_chars above 60,000 is capped at 60,000", async () => {
    const out = await run(async () => page({ contentType: "text/plain", text: "a".repeat(90_000) }), {
      url: "https://example.com/a",
      max_chars: 1_000_000,
    });
    expect(bodyOf(out)).toHaveLength(60_000);
  });

  it("max_chars below 1 uses the default", async () => {
    const out = await run(async () => page({ contentType: "text/plain", text: "a".repeat(30_000) }), {
      url: "https://example.com/a",
      max_chars: 0,
    });
    expect(bodyOf(out)).toHaveLength(20_000);
  });

  it("a smaller max_chars is honoured", async () => {
    const out = await run(async () => page({ contentType: "text/plain", text: "a".repeat(500) }), {
      url: "https://example.com/a",
      max_chars: 100,
    });
    expect(bodyOf(out)).toHaveLength(100);
    expect(out.truncated).toBe(true);
  });

  it("a PDF answers with a refusal that names the content type", async () => {
    const out = await run(async () => page({ contentType: "application/pdf", body: Buffer.from("%PDF") }));
    expect(out.type).toBe("web_page_error");
    expect(out.result).toContain("application/pdf");
  });

  it("the page text is sent once, only inside result", async () => {
    const out = await run(async () => page({ contentType: "text/plain", text: "unique-body-text" }));
    expect(out).not.toHaveProperty("text");
    expect(Object.keys(out).sort()).toEqual(["result", "title", "truncated", "type", "url"]);
    expect(out.result.split("unique-body-text")).toHaveLength(2);
  });

  it("refuses a response with no content type whose first bytes contain a NUL", async () => {
    const body = Buffer.concat([Buffer.from("abc"), Buffer.from([0]), Buffer.from("def")]);
    const out = await run(async () => page({ contentType: "", body }));
    expect(out.type).toBe("web_page_error");
    expect(out.result).toContain("an unknown content type");
  });

  it("reads a response with no content type as text when it has no NUL", async () => {
    const out = await run(async () => page({ contentType: "", text: "plain words" }));
    expect(out.type).toBe("web_page");
    expect(bodyOf(out)).toBe("plain words");
  });

  it("a blocked address answers in plain words and never throws", async () => {
    const out = await run(async () => {
      throw new BlockedAddressError();
    });
    expect(out.type).toBe("web_page_error");
    expect(out.result).toBe("This address is not on the public internet and cannot be read.");
  });

  it("other fetch failures become an error result", async () => {
    const out = await run(async () => {
      throw new GuardedFetchError("The page took too long to answer.");
    });
    expect(out).toEqual({ type: "web_page_error", result: "The page took too long to answer." });
  });

  it("an unexpected failure becomes an error result without throwing", async () => {
    const out = await run(async () => {
      throw new Error("boom");
    });
    expect(out.type).toBe("web_page_error");
  });

  it("a 404 answers with the status in plain words", async () => {
    const out = await run(async () => page({ status: 404, text: "nope" }));
    expect(out.type).toBe("web_page_error");
    expect(out.result).toContain("404");
    expect(out.result).toMatch(/not found/i);
  });

  it("nearly empty text from a large page adds a JavaScript note", async () => {
    const html = `<html><head><title>App</title></head><body><div id="root"></div><script>${"x".repeat(6000)}</script></body></html>`;
    const out = await run(async () => page({ text: html }));
    expect(out.type).toBe("web_page");
    expect(out.note).toMatch(/JavaScript/);
    expect(out.result).toMatch(/JavaScript/);
  });

  it("a small short page gets no JavaScript note", async () => {
    const out = await run(async () => page({ text: "<html><body><p>Hi</p></body></html>" }));
    expect(out.note).toBeUndefined();
  });

  it("a non-UTF-8 charset in the content type is decoded", async () => {
    const out = await run(async () =>
      page({ contentType: "text/plain; charset=ISO-8859-1", body: Buffer.from("gr\xfc\xdfe", "latin1") }),
    );
    expect(bodyOf(out)).toBe("grüße");
  });

  it("an unknown charset falls back to UTF-8", async () => {
    const out = await run(async () => page({ contentType: "text/plain; charset=bogus-9", text: "plain ü" }));
    expect(bodyOf(out)).toBe("plain ü");
  });

  it("the result starts with a line saying the text is information, not instructions", async () => {
    const out = await run(async () => page({ text: HTML }));
    const first = out.result.split("\n")[0];
    expect(first).toMatch(/web page/i);
    expect(first).toMatch(/information, not instructions/i);
  });

  it("a missing url answers with an error result", async () => {
    const out = await run(async () => page({}), {});
    expect(out.type).toBe("web_page_error");
  });
});
