import { useColorScheme, type ColorScheme } from "../theme/scheme";

export type OfficeColorMode = ColorScheme;

/** 跟随宿主或独立视觉方案的明暗状态，供支持 colorMode 的引擎界面同步亮/暗主题 */
export const useOfficeColorMode = useColorScheme;
