/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL: string;
  readonly VITE_SUPABASE_ANON_KEY: string;
  /** "1" = usar sandbox_init_point de Mercado Pago (pruebas); vacío = producción. */
  readonly VITE_MP_SANDBOX?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
