/** Cua Driver 固定版本与发行物常量（单一事实来源，勿在别处散落版本或哈希） */
export const CUA_DRIVER_VERSION = "0.88.0";
export const CUA_DRIVER_PLATFORM_TAG = "windows-x86_64";
export const CUA_DRIVER_ASSET_NAME =
  `cua-driver-rs-${CUA_DRIVER_VERSION}-${CUA_DRIVER_PLATFORM_TAG}-cli.zip`;
export const CUA_DRIVER_ARCHIVE_ROOT =
  `cua-driver-rs-${CUA_DRIVER_VERSION}-${CUA_DRIVER_PLATFORM_TAG}-cli`;
export const CUA_DRIVER_DOWNLOAD_URL =
  `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${CUA_DRIVER_ASSET_NAME}`;
export const CUA_DRIVER_ZIP_SHA256 =
  "f8b7e3d8b24c6bf86170fd83817f2be95e351d75ef622765fbfa6d88cab41ccd";
export const CUA_DRIVER_RELEASE_DIRNAME = `${CUA_DRIVER_VERSION}-${CUA_DRIVER_PLATFORM_TAG}`;
export const CUA_DRIVER_REQUIRED_FILES = [
  "cua-driver.exe",
  "cua-driver-uia.exe",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
] as const;
export const CUA_DRIVER_SIGNER_SUBJECT_KEYWORD = "Cua AI, Inc.";
