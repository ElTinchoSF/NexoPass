import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { RoleGuard } from './components/RoleGuard';
import HomePage from './pages/HomePage';
import EventDetailPage from './pages/EventDetailPage';
import MyTicketsPage from './pages/MyTicketsPage';
import AdminDashboardPage from './pages/AdminDashboardPage';
import OrganizerDashboardPage from './pages/OrganizerDashboardPage';
import GateScannerPage from './pages/GateScannerPage';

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
        <Route path="/puerta/:eventId" element={<GateScannerPage />} />
      </Routes>
    </BrowserRouter>
  );
}