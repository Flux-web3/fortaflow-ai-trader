/// <reference types="vite/client" />

// Declares the environment variables this app reads, so TypeScript knows their
// type. Without this, `import.meta.env.VITE_SUPABASE_URL` is a compile error:
// tsconfig sets `noPropertyAccessFromIndexSignature`, which forbids reaching
// through Vite's catch-all `[key: string]: any` index signature with dot access.
//
// Anything prefixed VITE_ is baked into the browser bundle at build time and is
// therefore PUBLIC. Never declare a secret here.

interface ImportMetaEnv {
  /** e.g. https://mviixxdgkwjbkqnsozkr.supabase.co */
  readonly VITE_SUPABASE_URL: string;
  /** The publishable (a.k.a. "anon public") key. Safe to expose. */
  readonly VITE_SUPABASE_ANON_KEY: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
