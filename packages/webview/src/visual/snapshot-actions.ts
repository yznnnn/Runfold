function parseSnapshot(snapshotHtml: string): Document | null {
  if (!snapshotHtml) {
    return null;
  }
  return new DOMParser().parseFromString(snapshotHtml, "text/html");
}

/** 提取快照中的 SVG 标记并补全 xmlns，供复制与下载使用 */
export function extractSvgMarkup(snapshotHtml: string | null): string | null {
  if (!snapshotHtml) {
    return null;
  }
  const doc = parseSnapshot(snapshotHtml);
  const svg = doc?.querySelector("svg");
  if (!svg) {
    return null;
  }
  const clone = svg.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute("xmlns")) {
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  return clone.outerHTML;
}

export function hasSvgSnapshot(snapshotHtml: string | null): boolean {
  return Boolean(snapshotHtml && extractSvgMarkup(snapshotHtml));
}

function triggerDownload(href: string, filename: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function downloadSvgSnapshot(snapshotHtml: string | null, baseName: string): boolean {
  const svg = extractSvgMarkup(snapshotHtml);
  if (!svg) {
    return false;
  }
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  triggerDownload(dataUrl, `${baseName}.svg`);
  return true;
}

function parseLength(raw: string | null, fallback: number): number {
  if (!raw || raw.trim().endsWith("%")) {
    return fallback;
  }
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("图形快照转换失败"));
    image.src = source;
  });
}

async function rasterizeSnapshot(
  snapshotHtml: string,
  background: string,
): Promise<{ image: HTMLImageElement; width: number; height: number } | null> {
  const doc = parseSnapshot(snapshotHtml);
  if (!doc) {
    return null;
  }
  const imgElement = doc.querySelector("img");
  const imgSrc = imgElement?.getAttribute("src");
  if (imgSrc?.startsWith("data:image/")) {
    const image = await loadImage(imgSrc);
    return { image, width: image.naturalWidth || 800, height: image.naturalHeight || 600 };
  }
  const svg = doc.querySelector("svg");
  if (!svg) {
    return null;
  }
  const viewBox = svg
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const viewBoxWidth =
    viewBox && viewBox.length === 4 && Number.isFinite(viewBox[2]) ? viewBox[2]! : undefined;
  const viewBoxHeight =
    viewBox && viewBox.length === 4 && Number.isFinite(viewBox[3]) ? viewBox[3]! : undefined;
  const width = parseLength(svg.getAttribute("width"), viewBoxWidth ?? 800);
  const height = parseLength(svg.getAttribute("height"), viewBoxHeight ?? 600);
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone.style.removeProperty("width");
  clone.style.removeProperty("height");
  clone.style.removeProperty("max-width");
  const serialized = new XMLSerializer().serializeToString(clone);
  const image = await loadImage(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`,
  );
  return { image, width, height };
}

export async function downloadPngSnapshot(
  snapshotHtml: string | null,
  baseName: string,
  background: string,
): Promise<boolean> {
  if (!snapshotHtml) {
    return false;
  }
  const raster = await rasterizeSnapshot(snapshotHtml, background);
  if (!raster) {
    return false;
  }
  const maxDimension = 2400;
  const scale = Math.min(2, maxDimension / Math.max(raster.width, raster.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(raster.width * scale));
  canvas.height = Math.max(1, Math.round(raster.height * scale));
  const context = canvas.getContext("2d");
  if (!context) {
    return false;
  }
  context.fillStyle = background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(raster.image, 0, 0, canvas.width, canvas.height);
  triggerDownload(canvas.toDataURL("image/png"), `${baseName}.png`);
  return true;
}
