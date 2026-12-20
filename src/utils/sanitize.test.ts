import { describe, it, expect } from "vitest";
import {
  escapeHtml,
  markdownToTelegramHtml,
  redactSecrets,
  sanitizeTelegramUrl,
  stripHtmlTags,
} from "./sanitize.js";

describe("sanitize utilities", () => {
  describe("escapeHtml", () => {
    it("escapes HTML special characters", () => {
      expect(escapeHtml(`<script>alert("a & b")</script>`)).toBe(
        "&lt;script&gt;alert(&quot;a &amp; b&quot;)&lt;/script&gt;"
      );
    });
  });

  describe("sanitizeTelegramUrl", () => {
    it("permits http, https, and mailto URLs and rejects unsafe schemes", () => {
      expect(sanitizeTelegramUrl("https://example.com/a?x=1&y=2")).toBe(
        "https://example.com/a?x=1&amp;y=2"
      );
      expect(sanitizeTelegramUrl("http://example.com")).toBe("http://example.com");
      expect(sanitizeTelegramUrl("mailto:boss@example.com")).toBe("mailto:boss@example.com");
      expect(sanitizeTelegramUrl("javascript:alert(1)")).toBeNull();
      expect(sanitizeTelegramUrl("data:text/html,<script>x</script>")).toBeNull();
    });
  });

  describe("markdownToTelegramHtml", () => {
    it("converts bold, bold-italic, italic, strikethrough, inline code, and headings", () => {
      const md = [
        "### Status Update",
        "**All good**, ***urgent***, _italic_, ~~old~~, `var_name`",
        "Keep snake_case_identifier untouched.",
      ].join("\n");

      const html = markdownToTelegramHtml(md);
      expect(html).toContain("<b>Status Update</b>");
      expect(html).toContain("<b>All good</b>");
      expect(html).toContain("<b><i>urgent</i></b>");
      expect(html).toContain("<i>italic</i>");
      expect(html).toContain("<s>old</s>");
      expect(html).toContain("<code>var_name</code>");
      expect(html).toContain("Keep snake_case_identifier untouched.");
    });

    it("preserves balanced parentheses in Wikipedia links and neutralizes unsafe schemes", () => {
      const md =
        "See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and [Bad](javascript:alert(1))";
      const html = markdownToTelegramHtml(md);
      expect(html).toContain(
        '<a href="https://en.wikipedia.org/wiki/Foo_(bar)">Wiki</a>'
      );
      expect(html).not.toContain('href="javascript:');
      expect(html).toContain("Bad (javascript:alert(1))");
    });

    it("escapes raw HTML outside code blocks and preserves fenced code blocks", () => {
      const md = "Use <b>raw</b> carefully:\n```ts\nconst ok = a < b && c > d;\n```";
      const html = markdownToTelegramHtml(md);
      expect(html).toContain("&lt;b&gt;raw&lt;/b&gt;");
      expect(html).toContain(
        '<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d;</code></pre>'
      );
    });

    it("converts blockquotes cleanly", () => {
      const html = markdownToTelegramHtml("> Line 1\n> Line 2\nAfter");
      expect(html).toBe("<blockquote>Line 1\nLine 2</blockquote>\nAfter");
    });
  });

  describe("stripHtmlTags", () => {
    it("removes tags and unescapes entities for plain-text fallback", () => {
      expect(stripHtmlTags("<b>Hi</b> &amp; &lt;boss&gt;")).toBe("Hi & <boss>");
    });
  });

  describe("redactSecrets", () => {
    it("scrubs common provider key and bot token patterns", () => {
      const sample = [
        "tg=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
        "gem=AIzaSyDummyKeyValue1234567890abcdefghijk",
        "tav=tvly-1234567890abcdefghijklmnop",
        "groq=gsk_1234567890abcdefghijklmno",
        "oai=sk-proj-1234567890abcdefghijklmnop",
        "auth=Bearer supersecrettokenvalue123456",
      ].join(" ");

      const redacted = redactSecrets(sample);
      expect(redacted).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
      expect(redacted).not.toContain("AIzaSyDummyKeyValue");
      expect(redacted).not.toContain("tvly-1234567890");
      expect(redacted).not.toContain("gsk_1234567890");
      expect(redacted).not.toContain("sk-proj-1234567890");
      expect(redacted).not.toContain("supersecrettokenvalue123456");
      expect(redacted).toContain("[REDACTED_TG_TOKEN]");
      expect(redacted).toContain("[REDACTED_KEY]");
      expect(redacted).toContain("Bearer [REDACTED]");
    });
  });
});
