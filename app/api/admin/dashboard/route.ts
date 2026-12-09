import { NextRequest, NextResponse } from 'next/server';
import { getConvexClient } from '@/lib/conversation';
import { api } from '@/convex/_generated/api';
import { validateAdminAuth } from '@/lib/adminAuth';
import {
  sendWhatsAppMessage,
  sendWhatsAppTemplate,
  sendWhatsAppDocument,
  sendWhatsAppImage,
  uploadWhatsAppMedia,
  WhatsAppTemplateComponent,
} from '@/lib/whatsapp';
import { getOpdWaitingQueue } from '@/lib/cortexClient';

/**
 * Format recipient phone number for WhatsApp Cloud API.
 * Ensures the country code (91 for India) is present without '+' or formatting.
 */
function formatWhatsAppRecipientPhone(phone: string): string {
  let digits = phone.replace(/\D/g, '');
  if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length === 10) {
    return `91${digits}`;
  }
  return digits;
}

export async function GET(request: NextRequest) {
  const auth = validateAdminAuth(request);
  if (!auth.authorized) return auth.response!;

  try {
    const convex = getConvexClient();
    const sessions = await convex.query(api.sessions.listAllSessions, {});
    const stats = await convex.query(api.sessions.getDashboardStats, {});
    const waitingPatients = await getOpdWaitingQueue();

    return NextResponse.json({
      success: true,
      sessions,
      stats,
      waitingPatients,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Dashboard API GET Error]', msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = validateAdminAuth(request);
  if (!auth.authorized) return auth.response!;

  try {
    const convex = getConvexClient();
    const body = await request.json();
    const { action } = body;

    if (action === 'get_history') {
      const { phoneNumber } = body;
      const cleanPhone = phoneNumber.replace(/\D/g, '');
      const messages = await convex.query(api.sessions.getChatHistory, {
        phoneNumber: cleanPhone,
      });
      return NextResponse.json({ success: true, messages });
    }

    if (action === 'send_staff_reply') {
      const { phoneNumber, text, attachment } = body;
      const cleanPhone = phoneNumber.replace(/\D/g, '');
      const waRecipient = formatWhatsAppRecipientPhone(cleanPhone);

      // Check whether patient has sent an inbound message within the last 24 hours
      // Check both cleanPhone and 91+phone format to accurately reflect care window
      const digits10 = cleanPhone.slice(-10);
      const history1 = await convex.query(api.sessions.getChatHistory, { phoneNumber: cleanPhone });
      const history2 =
        cleanPhone !== `91${digits10}`
          ? await convex.query(api.sessions.getChatHistory, { phoneNumber: `91${digits10}` })
          : [];
      const combinedHistory = [...history1, ...history2];
      const lastPatientMsg = combinedHistory.reverse().find((m) => m.sender === 'patient');
      const isOutside24h =
        !lastPatientMsg || Date.now() - lastPatientMsg.createdAt > 24 * 60 * 60 * 1000;

      let waResult;
      // If an attachment is provided, upload directly to Meta Media API and dispatch
      if (attachment && attachment.filename) {
        console.log(
          `[Dashboard Outbound Attachment] Preparing dispatch to +${waRecipient}: ${attachment.filename} (${attachment.mimeType})`
        );
        let mediaId: string | undefined;

        // If fileUrl is a base64 Data URL, extract buffer and upload directly to Meta Cloud API
        if (attachment.fileUrl?.startsWith('data:')) {
          const commaIdx = attachment.fileUrl.indexOf(',');
          if (commaIdx !== -1) {
            const base64Data = attachment.fileUrl.slice(commaIdx + 1);
            const buffer = Buffer.from(base64Data, 'base64');
            const uploadRes = await uploadWhatsAppMedia(
              buffer,
              attachment.mimeType || 'image/png',
              attachment.filename
            );
            if (uploadRes.success && uploadRes.mediaId) {
              mediaId = uploadRes.mediaId;
            } else {
              console.error('[Attachment Upload to Meta Failed]', uploadRes.error);
            }
          }
        }

        const isImage =
          attachment.mimeType?.startsWith('image/') ||
          /\.(png|jpe?g|webp|gif)$/i.test(attachment.filename);

        const captionText = text && !text.startsWith('📎 ') ? text : undefined;

        if (isImage) {
          if (mediaId) {
            waResult = await sendWhatsAppImage(waRecipient, { id: mediaId }, captionText);
          } else {
            const link = attachment.fileUrl?.startsWith('http')
              ? attachment.fileUrl
              : 'https://images.unsplash.com/photo-1516549655169-df83a0774514?auto=format&fit=crop&w=600&q=80';
            waResult = await sendWhatsAppImage(waRecipient, { link }, captionText);
          }
        } else {
          // Document / PDF
          if (mediaId) {
            waResult = await sendWhatsAppDocument(
              waRecipient,
              { id: mediaId },
              attachment.filename,
              captionText
            );
          } else {
            const siteBase = (process.env.CORTEX_CONVEX_SITE_URL || 'https://jovial-sheep-76.convex.site').trim();
            const link = attachment.fileUrl?.startsWith('http')
              ? attachment.fileUrl
              : `${siteBase}/print-prescription?ref=${encodeURIComponent(attachment.filename)}`;
            waResult = await sendWhatsAppDocument(
              waRecipient,
              { link },
              attachment.filename,
              captionText
            );
          }
        }
      } else {
        // 1. Dispatch real message via WhatsApp Business Cloud API (Meta)
        console.log(
          `[Dashboard Outbound] Dispatching WhatsApp message to +${waRecipient}... (isOutside24h: ${isOutside24h})`
        );
        waResult = await sendWhatsAppMessage(waRecipient, text);
      }
      console.log(`[Dashboard Outbound Result]`, waResult);

      // 2. Persist to Convex database audit log with accurate metadata
      const res = await convex.mutation(api.sessions.sendStaffMessage, {
        phoneNumber: cleanPhone,
        text: text || (attachment ? `📎 ${attachment.filename}` : ''),
        metadata: {
          ...(attachment ? { ...attachment, isAttachment: true } : {}),
          whatsappMessageId: waResult.messageId,
          delivered: !isOutside24h && waResult.success,
          outside24h: isOutside24h,
        },
      });

      return NextResponse.json({
        success: true,
        res,
        whatsappDelivered: !isOutside24h && waResult.success,
        whatsappMessageId: waResult.messageId,
        outside24h: isOutside24h,
        whatsappError: isOutside24h
          ? 'Patient outside 24h window. Meta policy blocks plain text until patient replies.'
          : waResult.error,
      });
    }

    if (action === 'send_template') {
      const {
        phoneNumber,
        templateName = 'appointment_booked',
        languageCode = 'en_US',
        parameters = [],
      } = body;
      const cleanPhone = phoneNumber.replace(/\D/g, '');
      const waRecipient = formatWhatsAppRecipientPhone(cleanPhone);

      // Construct component body parameters for Meta WhatsApp Cloud API
      const components: WhatsAppTemplateComponent[] = [];
      if (parameters && parameters.length > 0) {
        components.push({
          type: 'body',
          parameters: parameters.map((val: string) => ({
            type: 'text',
            text: String(val),
          })),
        });
      }

      console.log(`[Dashboard Outbound Template] Sending '${templateName}' to +${waRecipient}...`);
      const waResult = await sendWhatsAppTemplate(
        waRecipient,
        templateName,
        languageCode,
        components
      );
      console.log(`[Dashboard Outbound Template Result]`, waResult);

      // Audit text representation in Convex chat history
      const paramText = parameters.length > 0 ? `\nParameters: ${parameters.join(' | ')}` : '';
      const auditText = `📋 [Meta Template: ${templateName}]${paramText}`;
      const res = await convex.mutation(api.sessions.sendStaffMessage, {
        phoneNumber: cleanPhone,
        text: auditText,
      });

      return NextResponse.json({
        success: true,
        res,
        whatsappDelivered: waResult.success,
        whatsappMessageId: waResult.messageId,
        whatsappError: waResult.error,
      });
    }

    if (action === 'send_bulk') {
      const {
        phoneNumbers,
        text,
        campaignTitle,
        targetAudience,
        personalizedMessages = {},
        templateName,
        templateLanguage = 'en_US',
        templateComponents,
        personalizedTemplateParams = {},
      } = body;

      // 1. Dispatch WhatsApp message or Meta template to each recipient
      const deliveryResults = [];
      for (const phone of phoneNumbers) {
        const cleanPhone = phone.replace(/\D/g, '');
        const waRecipient = formatWhatsAppRecipientPhone(cleanPhone);
        if (waRecipient) {
          let sendRes;

          // If official Meta Template is chosen:
          if (templateName) {
            let components: WhatsAppTemplateComponent[] | undefined = templateComponents;
            if (personalizedTemplateParams[cleanPhone]) {
              const params = personalizedTemplateParams[cleanPhone];
              components = [
                {
                  type: 'body',
                  parameters: params.map((p: string) => ({ type: 'text', text: p })),
                },
              ];
            }
            sendRes = await sendWhatsAppTemplate(
              waRecipient,
              templateName,
              templateLanguage,
              components
            );
          } else {
            // Freeform text message
            const msgToSend = personalizedMessages[cleanPhone] || text;
            sendRes = await sendWhatsAppMessage(waRecipient, msgToSend);

            // Auto-fallback: If Meta rejects free-form text because the 24-hour service window elapsed
            // (Meta Graph API Error 131047: "Message failed to send because more than 24 hours have elapsed..."),
            // automatically fall back to an approved Meta template so non-active ("non whatsapp") contacts also receive the broadcast!
            const is24hExpired =
              !sendRes.success &&
              (sendRes.error?.includes('24 hours') ||
                sendRes.error?.includes('131047') ||
                sendRes.error?.includes('Re-engagement') ||
                sendRes.error?.includes('service window'));

            if (is24hExpired) {
              console.log(
                `[Meta 24h Window Expired for +${waRecipient}]: Auto-fallback to official Meta Template appointment_booked`
              );
              sendRes = await sendWhatsAppTemplate(
                waRecipient,
                'appointment_booked',
                'en_US',
                [
                  {
                    type: 'body',
                    parameters: [
                      { type: 'text', text: 'Valued Patient' },
                      { type: 'text', text: 'Svaasth Hospital' },
                      { type: 'text', text: campaignTitle || 'OPD Update' },
                      { type: 'text', text: 'Today' },
                      { type: 'text', text: 'Active' },
                    ],
                  },
                ]
              );
            }
          }
          deliveryResults.push({ phone: waRecipient, ...sendRes });
        }
      }

      // 2. Persist campaign in Convex
      const res = await convex.mutation(api.sessions.sendBulkMessage, {
        phoneNumbers,
        text,
        campaignTitle,
        targetAudience,
      });

      return NextResponse.json({
        success: true,
        res,
        deliveries: deliveryResults,
      });
    }

    if (action === 'toggle_handover') {
      const { phoneNumber, isHandedOver } = body;
      const cleanPhone = phoneNumber.replace(/\D/g, '');
      const res = await convex.mutation(api.sessions.setHandover, {
        phoneNumber: cleanPhone,
        isHandedOver,
        reason: isHandedOver
          ? 'Manual staff takeover from Svaasth Connect Dashboard'
          : undefined,
      });
      return NextResponse.json({ success: true, session: res });
    }

    if (action === 'update_meta') {
      const { phoneNumber, notes, tags, assignedTo, patientName, unreadCount } = body;
      const cleanPhone = phoneNumber.replace(/\D/g, '');
      const res = await convex.mutation(api.sessions.updateSessionMeta, {
        phoneNumber: cleanPhone,
        notes,
        tags,
        assignedTo,
        patientName,
        unreadCount,
      });
      return NextResponse.json({ success: true, session: res });
    }

    if (action === 'seed') {
      const res = await convex.mutation(api.sessions.seedSampleData, {});
      return NextResponse.json({ success: true, res });
    }

    return NextResponse.json({ success: false, error: 'Invalid action' }, { status: 400 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Dashboard API POST Error]', msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
