import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { RoleGuard } from './components/RoleGuard';
import HomePage from './pages/HomePage';
import EventDetailPage from './pages/EventDetailPage';
import MyTicketsPage from './pages/MyTicketsPage';
import AdminDashboardPage from './pages/AdminDashboardPage';
import OrganizerDashboardPage from './pages/OrganizerDashboardPage';

function PuertaScanner() {
  return (
    <div className="max-w-4xl mx-auto px-4 py-8">
      <h1 className="text-2xl font-bold text-gray-800">Escáner de Puerta</h1>
      <p className="text-gray-600 mt-2">Placeholder: escaneo QR de acceso (Feature 4.1).</p>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <Routes>
        <Route path="/" element={<HomePage />} />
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
        <Route path="/puerta/:eventId" element={<PuertaScanner />} />
      </Routes>
    </BrowserRouter>
  );
}