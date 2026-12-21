/**
 * Basename del router compatible con `base: './'` de vite.config.ts.
 *
 * - Si `BASE_URL` es absoluto (dev o base '/repo/'), se usa tal cual.
 * - Si es relativo ('./'), Vite no conoce el subpath del sitio en GitHub Pages
 *   y `stripBasename(path, './')` devuelve null en @remix-run/router (probado),
 *   por lo que ninguna ruta matchearía bajo un subpath de proyecto. Se deriva de
 *   la URL real del bundle emitido (`./assets/index-xxx.js` → `/repo/assets/…`):
 *   en sitio de proyecto el primer segmento es el repo; en dominio en raíz el
 *   primer segmento es `assets` (build) o `src` (dev) y se usa '/'.
 *
 * Vive en su propio módulo para que useAuth pueda construir el `redirectTo`
 * de OAuth sin importar App.tsx (evita una dependencia circular).
 */
export function resolveBasename(): string {
  const base = import.meta.env.BASE_URL;
  if (base.startsWith('/')) return base;
  const moduleSrc = document.querySelector('script[type="module"]')?.getAttribute('src') ?? '';
  if (!moduleSrc) return '/';
  const bundlePath = new URL(moduleSrc, window.location.href).pathname;
  const firstSegment = bundlePath.split('/')[1] ?? '';
  if (firstSegment === '' || firstSegment === 'assets' || firstSegment === 'src') {
    return '/';
  }
  return `/${firstSegment}`;
}

/**
 * URL absoluta dentro del sitio respetando el base path: con `base: './'` en
 * un sitio de proyecto devuelve `https://<host>/NexoPass/<path>` (el origin solo
 * no incluye el subpath y rompía el redirectTo de Google: /organizador →
 * https://eltinchosf.github.io/organizador, sin /NexoPass).
 */
export function absoluteUrl(path: string): string {
  const base = resolveBasename().replace(/\/+$/, ''); // '' | '/NexoPass'
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${window.location.origin}${base}${normalized}`;
}