import { BrowserRouter } from 'react-router-dom';
import { Routes, Route } from 'react-router-dom';
import { useAuth } from './hooks/useAuth';
import { RoleGuard } from './components/RoleGuard';

function Home() {
  return (
    <div>
      <h1>Listado de Eventos</h1>
      <p>Placeholder: landing de eventos.</p>
    </div>
  );
}

function EventDetail() {
  return (
    <div>
      <h1>Detalle de Evento</h1>
      <p>Placeholder: detalle y compra de entradas.</p>
    </div>
  );
}

function MisEntradas() {
  const { user } = useAuth();
  return (
    <div>
      <h1>Mis Entradas</h1>
      <p>Recuperación por Email + DNI; entradas de usuario logueado.</p>
      {!user && <p>Sin sesión activa.</p>}
    </div>
  );
}

function Admin() {
  return (
    <div>
      <h1>Panel Admin</h1>
      <p>Placeholder: consola super-admin.</p>
    </div>
  );
}

function Organizador() {
  return (
    <div>
      <h1>Panel Organizador</h1>
      <p>Placeholder: gestión de eventos y equipo.</p>
    </div>
  );
}

function PuertaScanner() {
  return (
    <div>
      <h1>Escáner de Puerta</h1>
      <p>Placeholder: escaneo QR de acceso por eventId.</p>
    </div>
  );
}

function AppRoutes() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/evento/:slug" element={<EventDetail />} />
        <Route path="/mis-entradas" element={<MisEntradas />} />
        <Route
          path="/admin"
          element={
            <RoleGuard allowedRoles={['admin']}>
              <Admin />
            </RoleGuard>
          }
        />
        <Route
          path="/organizador"
          element={
            <RoleGuard allowedRoles={['admin', 'organizer']}>
              <Organizador />
            </RoleGuard>
          }
        />
        <Route path="/puerta/:eventId" element={<PuertaScanner />} />
      </Routes>
    </BrowserRouter>
  );
}

export default function App() {
  return <AppRoutes />;
}