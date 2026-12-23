import { BrowserRouter, Routes, Route, Link, useLocation } from 'react-router-dom';
import { RoleGuard } from './components/RoleGuard';
import { resolveBasename } from './lib/basename';
import Navbar from './components/Navbar';
import Footer from './components/Footer';
import ApprovalBanner from './components/ApprovalBanner';
import OrganizerDeniedView from './components/OrganizerDeniedView';
import HomePage from './pages/HomePage';
import EventDetailPage from './pages/EventDetailPage';
import MyTicketsPage from './pages/MyTicketsPage';
import AdminDashboardPage from './pages/AdminDashboardPage';
import OrganizerDashboardPage from './pages/OrganizerDashboardPage';
import GateScannerPage from './pages/GateScannerPage';
import GateScannerListPage from './pages/GateScannerListPage';
import AuthPage from './pages/AuthPage';

function NotFound() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-20 text-center">
      <p className="text-6xl font-black text-indigo-400">404</p>
      <h1 className="mt-3 text-2xl font-bold text-white">Página no encontrada</h1>
      <p className="mt-2 text-slate-400">La ruta que buscás no existe o fue movida.</p>
      <Link
        to="/"
        className="mt-6 inline-block rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-6 py-3 font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
      >
        Volver al inicio
      </Link>
    </div>
  );
}

/**
 * Shell del layout: flex columna con `flex-1` en <main> para que el footer
 * quede siempre abajo, incluso en paginas cortas.
 */
function AppShell() {
  const location = useLocation();

  // El footer no se muestra en el escáner de puerta (/puerta/:eventId) para no
  // restar espacio de pantalla ni distraer en el celular. `location.pathname`
  // ya viene sin basename, pero se normaliza por si acaso.
  const base = resolveBasename().replace(/\/+$/, '');
  const rawPath = location.pathname;
  const relativePath =
    base && base !== '/' && rawPath.startsWith(base)
      ? rawPath.slice(base.length) || '/'
      : rawPath;
  const hideFooter = /^\/puerta\/[^/]+\/?$/.test(relativePath);

  return (
    <div className="min-h-screen flex flex-col bg-[#060913] text-slate-100">
      <Navbar />
      <ApprovalBanner />
      <main className="flex-1">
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
              <RoleGuard
                allowedRoles={['admin', 'organizer']}
                deniedElement={<OrganizerDeniedView />}
              >
                <OrganizerDashboardPage />
              </RoleGuard>
            }
          />
          <Route path="/puerta" element={<GateScannerListPage />} />
          <Route path="/puerta/:eventId" element={<GateScannerPage />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      {!hideFooter && <Footer />}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter basename={resolveBasename()}>
      <AppShell />
    </BrowserRouter>
  );
}