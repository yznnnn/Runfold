// 引擎 i18n 包由构建脚本复制并通过 importmap 暴露；这里补充静态导入的类型声明
declare module "@betteroffice/docx-i18n/zh-CN" {
  const zhCN: Record<string, unknown>;
  export default zhCN;
}

declare module "@betteroffice/xlsx-i18n/zh-CN" {
  const zhCN: Record<string, unknown>;
  export default zhCN;
}

declare module "@betteroffice/pptx-i18n/zh-CN" {
  const zhCN: Record<string, unknown>;
  export default zhCN;
}
