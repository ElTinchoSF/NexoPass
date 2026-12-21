import { useRef } from 'react';
import { QRCodeCanvas } from 'qrcode.react';
import type { RecoveredTicketView } from '../types/api';

interface TicketCardProps {
  ticket: RecoveredTicketView;
}

export default function TicketCard({ ticket }: TicketCardProps) {
  const qrRef = useRef<HTMLDivElement>(null);
  const payload = JSON.stringify({ t: ticket.qr_token, s: ticket.qr_signature });

  /** Fecha/hora legible en zona horaria de Argentina: 27/12/2026 · 20:12 hs */
  const formatDate = (iso: string) => {
    try {
      const parts = new Intl.DateTimeFormat('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(new Date(iso));
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
      return `${get('day')}/${get('month')}/${get('year')} · ${get('hour')}:${get('minute')} hs`;
    } catch {
      return iso;
    }
  };

  const handleDownloadQR = () => {
    const container = qrRef.current;
    if (!container) return;
    const canvas = container.querySelector<HTMLCanvasElement>('canvas');
    if (!canvas) return;

    const width = 420;
    const height = 520;
    const downloadCanvas = document.createElement('canvas');
    downloadCanvas.width = width;
    downloadCanvas.height = height;
    const ctx = downloadCanvas.getContext('2d');
    if (!ctx) return;

    // Fondo blanco
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    // Dibuja el QR centrado arriba
    const qrSize = 220;
    ctx.drawImage(canvas, (width - qrSize) / 2, 40, qrSize, qrSize);

    // Texto: asistente, evento, fecha, lugar
    ctx.fillStyle = '#111827';
    ctx.textAlign = 'center';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText(ticket.holder_full_name, width / 2, 290);

    ctx.font = '16px system-ui, sans-serif';
    ctx.fillText(ticket.event_title, width / 2, 325);
    ctx.fillText(formatDate(ticket.event_starts_at), width / 2, 355);
    ctx.fillText(ticket.venue_name, width / 2, 385);

    ctx.font = '14px system-ui, sans-serif';
    ctx.fillStyle = '#6b7280';
    ctx.fillText(
      `Tanda: ${ticket.tier_name ?? ticket.category}`,
      width / 2,
      415
    );
    ctx.fillText(`Estado: ${ticket.status}`, width / 2, 440);

    downloadCanvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safe = (s: string) => s.replace(/\s+/g, '_').toLowerCase();
      a.download = `${safe(ticket.holder_full_name)}_${safe(ticket.event_title)}_qr.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  };

  return (
    <div
      ref={qrRef}
      className="bg-white rounded-xl border border-gray-200 shadow-sm p-5 mb-4"
    >
      <div className="flex items-start justify-between gap-3 mb-2">
        <h3 className="text-lg font-bold text-gray-800">{ticket.holder_full_name}</h3>
        <span className={`text-xs font-semibold px-2 py-1 rounded uppercase ${
          ticket.status === 'valid' ? 'bg-green-100 text-green-700' :
          ticket.status === 'used' ? 'bg-gray-100 text-gray-600' :
          'bg-red-100 text-red-700'
        }`}>
          {ticket.status}
        </span>
      </div>
      <p className="text-sm text-gray-600 mb-1">
        {ticket.event_title}
      </p>
      <p className="text-sm text-gray-500 mb-3">
        {ticket.event_starts_at} · {ticket.venue_name}
      </p>
      <p className="text-sm font-medium text-gray-700 mb-3">
        {ticket.tier_name ?? ticket.category}
      </p>

      <div
        className="flex items-center justify-center mb-4 rounded-lg p-2"
        style={{ backgroundColor: '#ffffff' }}
      >
        <QRCodeCanvas value={payload} size={160} />
      </div>

      <button
        onClick={handleDownloadQR}
        className="w-full py-2.5 bg-indigo-600 text-white rounded-lg font-medium hover:bg-indigo-700 transition-colors"
      >
        Descargar QR
      </button>
    </div>
  );
}
