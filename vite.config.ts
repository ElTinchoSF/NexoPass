import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `process` no esta tipado: tsconfig.node.json usa "types": [] (sin @types/node).
declare const process: { env: Record<string, string | undefined> };

export default defineConfig(({ command, isPreview }) => ({
  plugins: [react()],
  // GitHub Pages publica el proyecto en /<repo>/, no en la raiz del dominio.
  //
  // NUNCA usar base relativa ('./') aca: con './' las URLs de assets salen
  // como ./assets/index-*.js y se resuelven contra la URL ACTUAL del documento.
  // index.html cambia esa URL con history.replaceState (restauracion del
  // fallback 404) ANTES de que el parser resuelva los tags siguientes, asi que
  // en una recarga de subruta los assets pedian /<repo>/evento/assets/* -> 404,
  // el modulo nunca ejecutaba y React no montaba (pantalla en blanca).
  // Con base absoluta los assets quedan /<repo>/assets/* y el replaceState no
  // puede romperlos. Debe coincidir con pathSegmentsToKeep de public/404.html.
  //
  // En dev se sirve en '/' para no tener que navegar a /<repo>/ a mano.
  // `vite preview` llega con command === 'serve' + isPreview === true y DEBE
  // conservar la base de produccion: sirve tal cual el dist/ ya emitido, que
  // apunta a /<repo>/assets/*. (Con base '/' el preview devolvia index.html
  // como si fuera el JS y la app nunca montaba.)
  // Subpath publicado. Default = proyecto en GitHub Pages; para publicar en la
  // raiz de un dominio propio exportar VITE_BASE_PATH='/' en el build, junto
  // con pathSegmentsToKeep = 0 en public/404.html.
  base:
    command === 'serve' && !isPreview
      ? '/'
      : process.env.VITE_BASE_PATH || '/NexoPass/',
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
}));
