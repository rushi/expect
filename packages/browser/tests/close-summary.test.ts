import { describe, expect, it } from "vite-plus/test";
import { formatCloseSummary } from "../src/mcp/server";

describe("formatCloseSummary", () => {
  it("reports a clean close", () => {
    const summary = formatCloseSummary({
      videoPath: undefined,
      tmpVideoPath: "/tmp/expect-artifacts/session-1.webm",
      screenshotPaths: ["/tmp/expect-artifacts/screenshot-0.png"],
      closeWarnings: [],
    });

    expect(summary).toBe(
      [
        "Browser closed.",
        "Playwright video: /tmp/expect-artifacts/session-1.webm",
        "Screenshot: /tmp/expect-artifacts/screenshot-0.png",
      ].join("\n"),
    );
  });

  it("does not claim a clean close when a close timed out", () => {
    const summary = formatCloseSummary({
      videoPath: undefined,
      tmpVideoPath: undefined,
      screenshotPaths: [],
      closeWarnings: [
        "Timed out closing browser connection after 10000ms; the browser may still be running.",
      ],
    });

    expect(summary).not.toContain("Browser closed.");
    expect(summary).toContain("Browser close incomplete.");
    expect(summary).toContain("Timed out closing browser connection after 10000ms");
  });
});
