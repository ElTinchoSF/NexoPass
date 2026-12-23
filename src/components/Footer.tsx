/**
 * Footer minimalista del layout principal.
 * Se oculta en el escáner de puerta (/puerta/:eventId) desde App.tsx, para no
 * restar espacio en pantalla en el celular.
 */
export default function Footer() {
  return (
    <footer className="border-t border-slate-800/70 bg-slate-950/60 py-4 text-xs text-slate-400">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-center gap-1.5 px-4 text-center sm:flex-row sm:justify-between sm:gap-4 sm:text-left">
        <p className="text-slate-400">© 2026 NexoPass · ElTinchoSF by mGalantiDev</p>

        <a
          href="https://wa.me/5493425427450"
          target="_blank"
          rel="noopener noreferrer"
          className="text-slate-300 underline-offset-2 transition-colors hover:text-cyan-400 hover:underline"
        >
          +54 342 542 7450
        </a>

        <p className="text-[11px] text-slate-600">Santa Fe, Argentina</p>
      </div>
    </footer>
  );
}
