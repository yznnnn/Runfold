import "./workerShim";
import { createRoot } from "react-dom/client";
import { configureFontCdn } from "@betteroffice/fonts";
import { configureDefaultFonts } from "@betteroffice/docx/layout";
import * as fonts from "@betteroffice/fonts";
import { OfficeView } from "./OfficeView";
import "../theme/tokens.css";
import "./office.css";
import "./office-engine-overrides.css";

// 离线优先：禁用 CDN 字体回退，使用随扩展发布的 @betteroffice/fonts 与 fonts-cjk
configureFontCdn({ baseUrl: false });
configureDefaultFonts({ fonts: fonts as any });

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<OfficeView />);
}
