

/** 将消息区域 DOM 序列化为可独立打开的 HTML 片段，去除交互状态并补全来源链接 */
export function buildExportBody(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".cursor, .thinking").forEach((element) => element.remove());
  clone.querySelectorAll<HTMLButtonElement>(".source-link").forEach((button) => {
    const url = button.getAttribute("title") ?? "";
    if (!/^https?:\/\//i.test(url)) {
      return;
    }
    const link = document.createElement("a");
    link.className = button.className;
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = button.textContent;
    button.replaceWith(link);
  });
  // 图片预览按钮在静态导出中无交互，替换为同样式的 span，保留图片与编号
  clone.querySelectorAll(".image-hover-hint").forEach((element) => element.remove());
  clone.querySelectorAll<HTMLButtonElement>(".message-image-item, .tool-image-item").forEach((button) => {
    const wrapper = document.createElement("span");
    wrapper.className = button.className;
    wrapper.innerHTML = button.innerHTML;
    button.replaceWith(wrapper);
  });
  return `<div class="export-page"><div class="messages">${clone.innerHTML}</div></div>`;
}
