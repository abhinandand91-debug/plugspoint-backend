import WebSocket from 'ws';
import { recordMeterReading } from './services/sessionService';

/**
 * Real OCPP charge points connect at a URL like ws://host:port/{stationId}
 * (the standard OCPP-J convention). Since there's no physical hardware yet,
 * nothing actually connects to this in practice, but the parsing is here so
 * a real charger — or a hand-written test client — can be pointed at this
 * mock and have its MeterValues actually update a live Booking.
 */
function stationIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const segments = url.split('/').filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : null;
}

/**
 * Real OCPP 1.6 MeterValues nests readings as
 * meterValue[].sampledValue[].{value, measurand}. This also accepts a much
 * simpler `{ kwh: number }` shape for easy manual testing without hand
 * building the full spec payload.
 */
function extractCumulativeKwh(payload: any): number | null {
  if (typeof payload?.kwh === 'number') return payload.kwh;

  const sampledValues = payload?.meterValue?.[0]?.sampledValue;
  if (Array.isArray(sampledValues)) {
    const energy = sampledValues.find(
      (v: any) => !v.measurand || v.measurand === 'Energy.Active.Import.Register',
    );
    if (energy?.value !== undefined) {
      const wh = Number(energy.value);
      if (!Number.isNaN(wh)) return wh / 1000; // OCPP reports Wh by default
    }
  }
  return null;
}

export function startOCPPMockServer(port: number) {
  const wss = new WebSocket.Server({ port });

  wss.on('connection', (ws, req) => {
    const stationId = stationIdFromUrl(req.url);
    console.log(`[OCPP Mock] Charging Station connected: ${req.url} (stationId=${stationId ?? 'unknown'})`);

    ws.on('message', (message) => {
      console.log(`[OCPP Mock] Received: ${message}`);

      try {
        const parsed = JSON.parse(message.toString());
        // Simple OCPP 1.6 J parser
        // Format: [<MessageTypeId>, "<UniqueId>", "<Action>", {<Payload>}]
        // e.g. [2, "12345", "BootNotification", { ... }]

        if (Array.isArray(parsed) && parsed.length >= 4) {
          const [messageTypeId, uniqueId, action, payload] = parsed;

          if (messageTypeId === 2) { // Call
            console.log(`[OCPP Mock] Action: ${action}, Payload:`, payload);

            if (stationId && action === 'MeterValues') {
              const kwh = extractCumulativeKwh(payload);
              if (kwh !== null) {
                recordMeterReading(stationId, kwh).catch((err) =>
                  console.error('[OCPP Mock] Failed to record meter reading', err),
                );
              }
            }

            // Auto-respond with CallResult (3)
            let responsePayload = {};

            if (action === "BootNotification") {
              responsePayload = {
                currentTime: new Date().toISOString(),
                interval: 300,
                status: "Accepted"
              };
            } else if (action === "StatusNotification") {
              responsePayload = {};
            } else if (action === "Heartbeat") {
              responsePayload = {
                currentTime: new Date().toISOString()
              };
            } else if (action === "Authorize") {
              responsePayload = {
                idTagInfo: {
                  status: "Accepted"
                }
              };
            } else if (action === "StartTransaction") {
              responsePayload = {
                transactionId: Math.floor(Math.random() * 1000000),
                idTagInfo: {
                  status: "Accepted"
                }
              };
            } else if (action === "StopTransaction") {
              responsePayload = {
                idTagInfo: {
                  status: "Accepted"
                }
              };
            }
            
            const callResult = JSON.stringify([3, uniqueId, responsePayload]);
            ws.send(callResult);
            console.log(`[OCPP Mock] Sent CallResult: ${callResult}`);
          }
        }
      } catch (error) {
        console.error("[OCPP Mock] Failed to parse message", error);
      }
    });

    ws.on('close', () => {
      console.log('[OCPP Mock] Charging Station disconnected');
    });
  });

  console.log(`[OCPP Mock] WebSocket server started on port ${port}`);
}

// If run directly
if (require.main === module) {
  startOCPPMockServer(3001);
}
