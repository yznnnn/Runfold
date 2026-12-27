import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness.mjs";

let harness;
before(async () => {
  harness = await startHarness();
});
after(async () => {
  await harness?.close();
});

test("DOCX 跟随 Webview 的暗色/亮色主题类切换 colorMode", async () => {
  for (const theme of ["light", "dark"]) {
    const { context, page, errors, failedResponses } = await harness.openFormat("docx", { theme });
    assert.deepEqual(failedResponses, [], `${theme}: 不应有失败请求`);
    assert.deepEqual(errors, [], `${theme}: 不应有控制台错误`);
    const info = await page.evaluate(() => {
      const editor = document.querySelector('[data-testid="docx-editor"]');
      return {
        bodyClass: document.body.className,
        editorClass: editor?.className ?? "",
      };
    });
    assert.ok(info.bodyClass.includes(`vscode-${theme}`), `${theme}: body 应有 vscode-${theme} 类`);
    if (theme === "dark") {
      assert.match(info.editorClass, /\bdark\b/, "dark: DOCX 根节点应带 dark 类");
    } else {
      assert.doesNotMatch(info.editorClass, /\bdark\b/, "light: DOCX 根节点不应带 dark 类");
    }
    await context.close();
  }
});
