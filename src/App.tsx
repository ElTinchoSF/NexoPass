import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { RoleGuard } from './components/RoleGuard';
import Navbar from './components/Navbar';
import HomePage from './pages/HomePage';
import EventDetailPage from './pages/EventDetailPage';
import MyTicketsPage from './pages/MyTicketsPage';
import AdminDashboardPage from './pages/AdminDashboardPage';
import OrganizerDashboardPage from './pages/OrganizerDashboardPage';
import GateScannerPage from './pages/GateScannerPage';
import AuthPage from './pages/AuthPage';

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
 */
function resolveBasename(): string {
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

export default function App() {
  return (
    <BrowserRouter basename={resolveBasename()}>
      <div className="min-h-screen bg-[#060913] text-slate-100">
        <Navbar />
        <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/login" element={<AuthPage />} />
        <Route path="/evento/:slug" element={<EventDetailPage />} />
        <Route path="/mis-entradas" element={<MyTicketsPage />} />
        <Route
          path="/admin"
          element={
            <RoleGuard allowedRoles={['admin']}>
              <AdminDashboardPage />
            </RoleGuard>
          }
        />
        <Route
          path="/organizador"
          element={
            <RoleGuard allowedRoles={['admin', 'organizer']}>
              <OrganizerDashboardPage />
            </RoleGuard>
          }
        />
        <Route path="/puerta/:eventId" element={<GateScannerPage />} />
      </Routes>
      </div>
    </BrowserRouter>
  );
}