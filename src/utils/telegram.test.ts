import { describe, it, expect, vi } from "vitest";
import { editHtmlSafe, sendHtmlWithFallback } from "./telegram.js";

describe("Telegram HTML helpers", () => {
  describe("editHtmlSafe", () => {
    it("edits message with HTML parse_mode on success", async () => {
      const ctx = { editMessageText: vi.fn().mockResolvedValue({}) };
      await editHtmlSafe(ctx as any, "<b>Updated</b>");

      expect(ctx.editMessageText).toHaveBeenCalledTimes(1);
      expect(ctx.editMessageText).toHaveBeenCalledWith("<b>Updated</b>", {
        parse_mode: "HTML",
      });
    });

    it("falls back to stripped plain text when HTML edit fails", async () => {
      const ctx = {
        editMessageText: vi
          .fn()
          .mockRejectedValueOnce(new Error("Bad Request: can't parse entities"))
          .mockResolvedValueOnce({}),
      };

      await editHtmlSafe(ctx as any, "<b>Hello</b> &amp; <i>world</i>");

      expect(ctx.editMessageText).toHaveBeenCalledTimes(2);
      expect(ctx.editMessageText.mock.calls[1][0]).toBe("Hello & world");
      expect(ctx.editMessageText.mock.calls[1][1]).toEqual({});
    });

    it("does not throw if both HTML and plain-text edits fail", async () => {
      const ctx = {
        editMessageText: vi.fn().mockRejectedValue(new Error("message is not modified")),
      };

      await expect(editHtmlSafe(ctx as any, "<b>Same</b>")).resolves.toBeUndefined();
      expect(ctx.editMessageText).toHaveBeenCalledTimes(2);
    });
  });

  describe("sendHtmlWithFallback", () => {
    it("sends HTML message and truncates oversized content", async () => {
      const api = { sendMessage: vi.fn().mockResolvedValue({}) };
      const longText = "<b>" + "a".repeat(5000) + "</b>";

      await sendHtmlWithFallback(api, 123, longText);

      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      const [chatId, text, extra] = api.sendMessage.mock.calls[0];
      expect(chatId).toBe(123);
      expect(text.length).toBeLessThanOrEqual(4096);
      expect(text).toContain("... [truncated]");
      expect(extra).toEqual({ parse_mode: "HTML" });
    });

    it("falls back to stripped plain text when HTML send fails", async () => {
      const api = {
        sendMessage: vi
          .fn()
          .mockRejectedValueOnce(new Error("Bad Request: can't parse entities"))
          .mockResolvedValueOnce({}),
      };

      await sendHtmlWithFallback(api, 456, "<b>Alert</b>: &lt;bad&gt;");

      expect(api.sendMessage).toHaveBeenCalledTimes(2);
      expect(api.sendMessage.mock.calls[1][1]).toBe("Alert: <bad>");
      expect(api.sendMessage.mock.calls[1][2]).toEqual({});
    });
  });
});
