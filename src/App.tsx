import { BrowserRouter, Routes, Route, Link } from 'react-router-dom';
import { RoleGuard } from './components/RoleGuard';
import { resolveBasename } from './lib/basename';
import Navbar from './components/Navbar';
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

export default function App() {
  return (
    <BrowserRouter basename={resolveBasename()}>
      <div className="min-h-screen bg-[#060913] text-slate-100">
        <Navbar />
        <ApprovalBanner />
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
      </div>
    </BrowserRouter>
  );
}