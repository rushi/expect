import * as path from "node:path";
import * as url from "node:url";
import { cleanup, render } from "ink-testing-library";
import supportsHyperlinks from "supports-hyperlinks";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { FileLink } from "./file-link";

const originalHyperlinkSupport = {
  stdout: supportsHyperlinks.stdout,
  stderr: supportsHyperlinks.stderr,
};

afterEach(() => {
  cleanup();
  supportsHyperlinks.stdout = originalHyperlinkSupport.stdout;
  supportsHyperlinks.stderr = originalHyperlinkSupport.stderr;
});

describe("FileLink", () => {
  it("renders an ANSI hyperlink without changing an existing file URL", () => {
    supportsHyperlinks.stdout = true;
    const fileUrl = url.pathToFileURL("/tmp/ai-temp-data/Expect Shot.png").href;
    const { lastFrame } = render(<FileLink path={fileUrl} label="Screenshot" />);

    expect(lastFrame()).toBe(`\u001B]8;;${fileUrl}\u0007Screenshot\u001B]8;;\u0007`);
  });

  it("renders the absolute path and file URL when hyperlinks are unsupported", () => {
    supportsHyperlinks.stdout = false;
    const filePath = path.resolve("Expect Shot.png");
    const fileUrl = url.pathToFileURL(filePath).href;
    const { lastFrame } = render(<FileLink path={filePath} />);

    expect(lastFrame()).toBe(`${filePath} ${fileUrl}`);
  });
});
