/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BASE_PATH?: string;
  readonly VITE_DEFAULT_SYNC_URL?: string;
  readonly VITE_IOS_SHORTCUT_ICLOUD_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
