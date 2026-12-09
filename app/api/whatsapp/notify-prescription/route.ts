import { NextRequest, NextResponse } from 'next/server';
import { sendWhatsAppMessage, formatWhatsAppRecipient } from '@/lib/whatsapp';
import { formatDisplayDate } from '@/lib/cortexAgent';
import { getConvexClient } from '@/lib/conversation';
import { api } from '@/convex/_generated/api';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      phoneNumber,
      patientName,
      prescriptionId,
      doctorName,
      date,
      diagnosis,
    } = body;

    if (!phoneNumber || !prescriptionId) {
      return NextResponse.json(
        { success: false, error: 'phoneNumber and prescriptionId are required' },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const liveSiteBase = (
      process.env.CORTEX_CONVEX_SITE_URL || 'https://jovial-sheep-76.convex.site'
    ).trim();
    const prescriptionUrl = `${liveSiteBase}/print-prescription?id=${encodeURIComponent(prescriptionId)}`;
    const formattedDate = date ? formatDisplayDate(date) : '';

    const message = `🏥 *CORTEX HOSPITAL, WARDHA*
Hello *${patientName || 'Patient'}* 👋

Your digital prescription from *${doctorName || 'Dr. Vipeen Raut'}* has been generated.

📅 *Date:* ${formattedDate || 'Today'}
🩺 *Diagnosis:* ${diagnosis || 'Consultation'}

🔗 *View / Print Your Prescription:*
${prescriptionUrl}

_Please follow the dosage instructions. For any queries, reply to this WhatsApp chat or call reception at 07152-255795._ ❤️`;

    const waPhone = formatWhatsAppRecipient(String(phoneNumber));
    const sendRes = await sendWhatsAppMessage(waPhone, message);

    if (sendRes.success) {
      try {
        const convex = getConvexClient();
        await convex.mutation(api.sessions.logChatMessage, {
          phoneNumber: waPhone,
          sender: 'staff',
          text: message,
          type: 'prescription',
          metadata: { prescriptionId, messageId: sendRes.messageId },
        });
      } catch (logErr) {
        console.warn('[notify-prescription] Could not log chat message:', logErr);
      }
    }

    return NextResponse.json(sendRes, { headers: CORS_HEADERS });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
